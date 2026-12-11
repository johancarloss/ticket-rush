import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { InventoryClient } from "../dist/clients/inventory.js";
import { PaymentClient } from "../dist/clients/payment.js";
import { createLogger } from "../dist/logger.js";
import { OrderRepository } from "../dist/orders-repository.js";
import { OutboxPublisher, TICKETS_ISSUED_STREAM } from "../dist/outbox.js";
import { PaymentSagaService } from "../dist/payment-saga-service.js";
import { SerializedMemoryOrderDb } from "./helpers/memory-order-db.mjs";

class FakeRedisStream {
  constructor() {
    this.online = true;
    this.entries = [];
  }

  async xadd(stream, id, field, value) {
    if (!this.online) {
      throw new Error("Connection is closed.");
    }
    const entryId = `${Date.now()}-${this.entries.length}`;
    this.entries.push({ entryId, stream, id, field, value });
    return entryId;
  }
}

async function withMockUpstreams(run) {
  const inventoryServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "GET" && req.url?.startsWith("/api/events/")) {
      const eventId = decodeURIComponent(req.url.slice("/api/events/".length));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        event_id: eventId,
        name: "Show de Abertura",
        venue_id: "ARENA",
        starts_at: "2026-12-12T23:00:00Z",
      }));
      return;
    }

    if (req.method === "POST" && (req.url === "/internal/holds" || req.url === "/internal/holds/renew")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        event_id: body.event_id,
        buyer_id: body.buyer_id,
        seats: body.seat_ids.map((seatId) => ({ seat_id: seatId, price_cents: 45000 })),
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/internal/holds/sell") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        seats: body.seat_ids.map((seatId) => ({ seat_id: seatId, buyer_id: body.buyer_id })),
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const paymentServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && req.url === "/charges") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d",
        order_id: body.order_id,
        amount_cents: body.amount_cents,
        currency: "BRL",
        status: "approved",
        decline_reason: null,
        created_at: new Date().toISOString(),
        refunded_at: null,
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  inventoryServer.listen(0, "127.0.0.1");
  paymentServer.listen(0, "127.0.0.1");
  await Promise.all([once(inventoryServer, "listening"), once(paymentServer, "listening")]);

  try {
    await run({
      inventoryClient: new InventoryClient({
        baseUrl: `http://127.0.0.1:${inventoryServer.address().port}`,
      }),
      paymentClient: new PaymentClient({
        baseUrl: `http://127.0.0.1:${paymentServer.address().port}`,
      }),
    });
  } finally {
    inventoryServer.closeAllConnections();
    paymentServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => inventoryServer.close(() => resolve())),
      new Promise((resolve) => paymentServer.close(() => resolve())),
    ]);
  }
}

test("CONFIRMED without an outbox row is impossible: outbox failure rolls back CONFIRMED transition", async () => {
  await withMockUpstreams(async ({ inventoryClient, paymentClient }) => {
    const db = new SerializedMemoryOrderDb();
    const orderRepository = new OrderRepository(db);
    const logger = createLogger(() => {});

    const order = await orderRepository.createOrder({
      eventId: "E1",
      userId: "buyer-atomic",
      buyerEmail: "atomic@exemplo.com",
      idempotencyKey: "k-atomic",
      requestFingerprint: "E1:ARENA-A-01-012",
      status: "RESERVED",
      held: true,
      totalCents: 45000,
      holdUntil: new Date(Date.now() + 300_000),
      seats: [{ seatId: "ARENA-A-01-012", priceCents: 45000 }],
    });

    const failingOutboxSaga = new PaymentSagaService({
      orderRepository,
      inventoryClient,
      paymentClient,
      logger,
      evaluationMode: false,
      holdTtlSeconds: 300,
      writeOutboxEvent: async () => {
        throw new Error("simulated outbox write failure");
      },
    });

    await assert.rejects(
      () =>
        failingOutboxSaga.payOrder({
          orderId: order.orderId,
          authenticatedUserId: "buyer-atomic",
          idempotencyKey: "pay-atomic",
          rawBody: { method: "pix" },
        }),
      /simulated outbox write failure/,
    );

    // Because UPDATE status='CONFIRMED' and INSERT INTO checkout.outbox share one transaction,
    // the order MUST NOT be CONFIRMED when outbox insertion fails!
    const stored = await orderRepository.findById(order.orderId);
    assert.equal(stored?.status, "PAYING");
    assert.equal(db.outbox.size, 0);
  });
});

test("Redis outage: confirmed orders accumulate in outbox and publish TicketIssued when Redis recovers", async () => {
  await withMockUpstreams(async ({ inventoryClient, paymentClient }) => {
    const db = new SerializedMemoryOrderDb();
    const orderRepository = new OrderRepository(db);
    const redis = new FakeRedisStream();
    const logger = createLogger(() => {});
    const outboxPublisher = new OutboxPublisher({
      db,
      redis,
      logger,
      pollIntervalMs: 30,
    });

    const server = createAppServer({
      logger,
      orderRepository,
      inventoryClient,
      paymentClient,
      outboxPublisher,
      evaluationMode: false,
      holdTtlSeconds: 300,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const checkoutUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Simulate Redis offline during two purchases (ADR-013 & issue #36)
      redis.online = false;

      const incomingTrace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
      const jwtPayload = Buffer.from(JSON.stringify({ email: "comprador@exemplo.com" })).toString("base64url");
      const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;

      for (const idx of [1, 2]) {
        const resOrder = await fetch(`${checkoutUrl}/api/orders`, {
          method: "POST",
          headers: {
            connection: "close",
            "content-type": "application/json",
            "x-user-id": `buyer-${idx}`,
            authorization: `Bearer ${fakeJwt}`,
            "idempotency-key": `res-outbox-${idx}`,
          },
          body: JSON.stringify({ event_id: "E1", seat_ids: [`ARENA-A-01-00${idx}`] }),
        });
        assert.equal(resOrder.status, 201);
        const { order_id: orderId } = await resOrder.json();

        const payRes = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
          method: "POST",
          headers: {
            connection: "close",
            "content-type": "application/json",
            "x-user-id": `buyer-${idx}`,
            "idempotency-key": `pay-outbox-${idx}`,
            traceparent: incomingTrace,
          },
          body: JSON.stringify({ method: "pix" }),
        });
        assert.equal(payRes.status, 200);
        assert.equal((await payRes.json()).status, "CONFIRMED");
      }

      await outboxPublisher.flushPending();
      assert.equal(redis.entries.length, 0, "no stream messages while Redis is down");
      assert.equal(db.outbox.size, 2, "both events accumulated safely in checkout.outbox");
      for (const row of db.outbox.values()) {
        assert.equal(row.published_at, null);
      }

      // Bring Redis back online and flush pending outbox events
      redis.online = true;
      const publishedCount = await outboxPublisher.flushPending();
      assert.equal(publishedCount, 2);
      assert.equal(redis.entries.length, 2);

      for (const row of db.outbox.values()) {
        assert.notEqual(row.published_at, null);
      }

      const firstEntry = redis.entries[0];
      assert.equal(firstEntry.stream, TICKETS_ISSUED_STREAM);
      assert.equal(firstEntry.field, "payload");

      const parsed = JSON.parse(firstEntry.value);
      assert.equal(parsed.type, "TicketIssued");
      assert.equal(parsed.version, 1);
      assert.equal(parsed.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
      assert.match(parsed.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
      assert.equal(parsed.order_id, "1");
      assert.equal(parsed.buyer_id, "buyer-1");
      assert.equal(parsed.buyer_email, "comprador@exemplo.com");
      assert.deepEqual(parsed.event, { id: "E1", name: "Show de Abertura" });
      assert.deepEqual(parsed.seats, [
        { seat_id: "ARENA-A-01-001", sector: "A", row: "01", number: 1 },
      ]);
      assert.equal(parsed.amount_cents, 45000);
      assert.equal(parsed.currency, "BRL");
    } finally {
      await outboxPublisher.stop();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });
});
