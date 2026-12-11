import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createSocket } from "node:net";
import { test } from "node:test";

test("a purchase exports a connected trace and publishes Checkout metrics", { timeout: 15_000 }, async () => {
  const socket = createSocket().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const collectorPort = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collectorPort}`;

  const { shutdownTracing } = await import("../dist/tracing.js");
  const { createServer } = await import("node:http");
  const { createAppServer } = await import("../dist/app.js");
  const { InventoryClient } = await import("../dist/clients/inventory.js");
  const { PaymentClient } = await import("../dist/clients/payment.js");
  const { OrderRepository } = await import("../dist/orders-repository.js");
  const { SerializedMemoryOrderDb } = await import("./helpers/memory-order-db.mjs");

  const exports = [];
  const collector = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    exports.push({
      path: request.url,
      contentType: request.headers["content-type"],
      body: Buffer.concat(chunks),
    });
    response.setHeader("content-type", "application/json");
    response.end("{}");
  }).listen(collectorPort, "127.0.0.1");
  await once(collector, "listening");

  const calls = [];
  const upstream = createServer((request, response) => {
    calls.push({ path: request.url, traceparent: request.headers.traceparent });
    request.resume();
    const body = request.url === "/charges"
      ? { id: "charge", status: "approved" }
      : { name: "Show", seats: [{ seat_id: "A-1", price_cents: 1000 }] };
    response.end(JSON.stringify(body));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const db = new SerializedMemoryOrderDb();
  const orders = new OrderRepository(db);
  const checkout = createAppServer({
    logger: { info() {}, error() {} },
    orderRepository: orders,
    inventoryClient: new InventoryClient({ baseUrl }),
    paymentClient: new PaymentClient({ baseUrl }),
  }).listen(0, "127.0.0.1");
  await once(checkout, "listening");
  const checkoutUrl = `http://127.0.0.1:${checkout.address().port}`;
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const headers = {
    "content-type": "application/json",
    "x-user-id": "buyer",
    traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
  };

  try {
    const reserved = await fetch(`${checkoutUrl}/api/orders`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "reserve" },
      body: JSON.stringify({ event_id: "event", seat_ids: ["A-1"] }),
    });
    assert.equal(reserved.status, 201);
    const { order_id: orderId } = await reserved.json();
    const payment = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "payment" },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(payment.status, 200);
    assert.equal((await payment.json()).status, "CONFIRMED");
    const event = JSON.parse([...db.outbox.values()][0].payload);
    assert.equal(event.trace_id, traceId);
    assert.ok(calls.some((call) => call.path === "/charges"));
    for (const call of calls) {
      assert.match(call.traceparent, new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
      assert.notEqual(call.traceparent, headers.traceparent);
    }

    const pending = await orders.createOrder({
      eventId: "event", userId: "other", idempotencyKey: "awaiting", requestFingerprint: "awaiting",
      status: "PAYING", held: true, totalCents: 1000, holdUntil: null, seats: [],
    });
    await orders.markAwaitingRefund(pending.orderId, {
      paymentChargeId: "pending-charge", now: new Date(Date.now() - 601_000),
    });
    await (await fetch(`${checkoutUrl}/health`)).text();
    const metrics = await fetch(`${checkoutUrl}/metrics`);
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get("content-type"), /^text\/plain/);
    const body = await metrics.text();
    assert.match(body, /checkout_orders\{status="CONFIRMED"\} 1/);
    assert.match(body, /checkout_orders\{status="AWAITING_REFUND"\} 1/);
    assert.ok(Number(body.match(/checkout_oldest_awaiting_refund_age_seconds ([\d.]+)/)?.[1]) > 600);
    assert.match(body, /checkout_http_requests_total\{route="\/api\/orders\/\{id\}\/pay",method="POST",status="200"\} 1/);
    assert.match(body, /checkout_saga_step_duration_seconds_count\{step="charge",result="success"\} 1/);

    await shutdownTracing();
    assert.ok(exports.length > 0);
    for (const batch of exports) {
      assert.equal(batch.path, "/v1/traces");
      assert.equal(batch.contentType, "application/json");
    }
    const spans = exports.flatMap(({ body }) => JSON.parse(body).resourceSpans)
      .flatMap((resource) => resource.scopeSpans)
      .flatMap((scope) => scope.spans);
    const pay = spans.find((span) => span.name === "POST /api/orders/{id}/pay");
    assert.equal(pay?.traceId, traceId);
    assert.equal(pay.parentSpanId, "00f067aa0ba902b7");
    const charge = spans.find((span) => span.name === "POST payment");
    assert.equal(charge?.traceId, traceId);
    assert.equal(charge.parentSpanId, pay.spanId);
    const confirmation = spans.find((span) => span.name === "checkout confirm");
    assert.equal(confirmation?.parentSpanId, pay.spanId);
    assert.equal(event.traceparent.split("-")[2], confirmation.spanId);
    assert.ok(!spans.some((span) => span.name === "GET /metrics" || span.name === "GET /health"));
  } finally {
    try {
      await shutdownTracing();
    } finally {
      await Promise.all([checkout, upstream, collector].map((server) =>
        new Promise((resolve) => server.close(resolve)),
      ));
    }
  }
});
