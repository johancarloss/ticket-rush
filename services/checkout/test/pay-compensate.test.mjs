import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { InventoryClient } from "../dist/clients/inventory.js";
import { PaymentClient } from "../dist/clients/payment.js";
import { createLogger } from "../dist/logger.js";
import { OrderRepository } from "../dist/orders-repository.js";
import { SerializedMemoryOrderDb } from "./helpers/memory-order-db.mjs";

test("an open Payment circuit leaves the purchase in PAYING without sending a charge", async () => {
  await withFullSagaHarness({ failCharge500: true }, async ({
    checkoutUrl, paymentClient, paymentCharges, orderRepository, setFailCharge500,
  }) => {
    const charge = { order_id: "99", amount_cents: 1000, currency: "BRL" };
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(paymentClient.createCharge("seed", charge), { status: 500 });
    }
    setFailCharge500(false);
    const headers = { "content-type": "application/json", "x-user-id": "buyer" };
    const reserved = await fetch(`${checkoutUrl}/api/orders`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "reserve" },
      body: JSON.stringify({ event_id: "E1", seat_ids: ["X1"] }),
    });
    assert.equal(reserved.status, 201);
    const { order_id: orderId } = await reserved.json();
    const paid = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "pay" },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(paid.status, 202);
    assert.equal((await paid.json()).status, "PAYING");
    assert.equal((await orderRepository.findById(orderId)).status, "PAYING");
    assert.equal(paymentCharges.length, 0);
  });
});

async function withFullSagaHarness(options, run) {
  const seatState = new Map(); // key `${event_id}:${seat_id}` -> { status: 'held'|'sold', buyerId }
  let failSell = options.failSell ?? false;
  let failRenew = options.failRenew ?? false;
  let failCharge500 = options.failCharge500 ?? false;
  const chargeDelayMs = options.chargeDelayMs ?? 0;

  const inventoryCalls = [];
  const paymentCharges = [];

  const inventoryServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    inventoryCalls.push({ method: req.method, url: req.url, body });

    if (req.method === "POST" && req.url === "/internal/holds") {
      for (const seatId of body.seat_ids) {
        const current = seatState.get(`${body.event_id}:${seatId}`);
        if (current && !(current.status === "held" && current.buyerId === body.buyer_id)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: "seat_unavailable",
            message: "seat unavailable",
            seat_ids: [seatId],
          }));
          return;
        }
      }
      for (const seatId of body.seat_ids) {
        seatState.set(`${body.event_id}:${seatId}`, { status: "held", buyerId: body.buyer_id });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        event_id: body.event_id,
        buyer_id: body.buyer_id,
        seats: body.seat_ids.map((seatId) => ({ seat_id: seatId, price_cents: 45000 })),
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/internal/holds/renew") {
      if (failRenew) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: "seat_unavailable",
          message: "hold expired in inventory",
          seat_ids: body.seat_ids,
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        event_id: body.event_id,
        buyer_id: body.buyer_id,
        seats: body.seat_ids.map((seatId) => ({ seat_id: seatId, price_cents: 45000 })),
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/internal/holds/sell") {
      if (failSell) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: "hold_owned_by_other",
          message: "cannot sell seat",
          seat_ids: body.seat_ids,
        }));
        return;
      }
      for (const seatId of body.seat_ids) {
        seatState.set(`${body.event_id}:${seatId}`, { status: "sold", buyerId: body.buyer_id });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        seats: body.seat_ids.map((seatId) => ({ seat_id: seatId, buyer_id: body.buyer_id })),
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/internal/holds/release") {
      for (const seatId of body.seat_ids) {
        const current = seatState.get(`${body.event_id}:${seatId}`);
        if (current && current.status === "held" && current.buyerId === body.buyer_id) {
          seatState.delete(`${body.event_id}:${seatId}`);
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ seat_ids: body.seat_ids }));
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
      if (chargeDelayMs > 0 || body.simulation === "delay") {
        await new Promise((resolve) => setTimeout(resolve, chargeDelayMs || 35));
      }
      if (failCharge500) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error", message: "simulated crash" }));
        return;
      }

      const declined = body.simulation === "decline";
      const charge = {
        id: `3f2b8c1e-9a4d-4e7b-8c21-${String(paymentCharges.length + 1).padStart(12, "0")}`,
        order_id: body.order_id,
        amount_cents: body.amount_cents,
        currency: "BRL",
        status: declined ? "declined" : "approved",
        decline_reason: declined ? "card_declined" : null,
        created_at: new Date().toISOString(),
        refunded_at: null,
        idempotency_key: req.headers["idempotency-key"],
        simulation: body.simulation ?? null,
      };
      paymentCharges.push(charge);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(charge));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  inventoryServer.listen(0, "127.0.0.1");
  paymentServer.listen(0, "127.0.0.1");
  await Promise.all([once(inventoryServer, "listening"), once(paymentServer, "listening")]);

  const db = new SerializedMemoryOrderDb();
  const orderRepository = new OrderRepository(db);
  const inventoryClient = new InventoryClient({
    baseUrl: `http://127.0.0.1:${inventoryServer.address().port}`,
    timeoutMs: 2000,
  });
  const paymentClient = new PaymentClient({
    baseUrl: `http://127.0.0.1:${paymentServer.address().port}`,
    timeoutMs: 2000,
  });

  const checkoutServer = createAppServer({
    logger: createLogger(() => {}),
    orderRepository,
    inventoryClient,
    paymentClient,
    evaluationMode: options.evaluationMode ?? false,
    holdTtlSeconds: options.holdTtlSeconds ?? 300,
  });
  checkoutServer.listen(0, "127.0.0.1");
  await once(checkoutServer, "listening");
  const checkoutUrl = `http://127.0.0.1:${checkoutServer.address().port}`;

  try {
    await run({
      checkoutUrl,
      orderRepository,
      seatState,
      inventoryCalls,
      paymentCharges,
      paymentClient,
      setFailSell: (v) => { failSell = v; },
      setFailRenew: (v) => { failRenew = v; },
      setFailCharge500: (v) => { failCharge500 = v; },
    });
  } finally {
    checkoutServer.closeAllConnections();
    inventoryServer.closeAllConnections();
    paymentServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => checkoutServer.close(() => resolve())),
      new Promise((resolve) => inventoryServer.close(() => resolve())),
      new Promise((resolve) => paymentServer.close(() => resolve())),
    ]);
  }
}

test("approved payment renews hold, charges once with order-derived key, sells seats, and replays 200", async () => {
  await withFullSagaHarness({}, async ({ checkoutUrl, paymentCharges, seatState }) => {
    const reserveRes = await fetch(`${checkoutUrl}/api/orders`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "buyer-1",
        "idempotency-key": "res-1",
      },
      body: JSON.stringify({ event_id: "E1", seat_ids: ["A1", "A2"] }),
    });
    assert.equal(reserveRes.status, 201);
    const reserved = await reserveRes.json();

    // Another buyer cannot pay this order (403)
    const wrongBuyer = await fetch(`${checkoutUrl}/api/orders/${reserved.order_id}/pay`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "intruder",
        "idempotency-key": "pay-intruder",
      },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(wrongBuyer.status, 403);
    assert.equal(paymentCharges.length, 0);

    // Owner pays -> 200 CONFIRMED
    const payRes = await fetch(`${checkoutUrl}/api/orders/${reserved.order_id}/pay`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "buyer-1",
        "idempotency-key": "pay-1",
      },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(payRes.status, 200);
    const confirmed = await payRes.json();
    assert.equal(confirmed.status, "CONFIRMED");
    assert.equal(confirmed.total_cents, 90000);

    assert.equal(paymentCharges.length, 1);
    assert.equal(paymentCharges[0].idempotency_key, `charge-${reserved.order_id}`);
    assert.equal(paymentCharges[0].amount_cents, 90000);
    assert.equal(seatState.get("E1:A1")?.status, "sold");
    assert.equal(seatState.get("E1:A2")?.status, "sold");

    // Replaying same Idempotency-Key returns 200 with Idempotent-Replayed: true and no extra charge
    const replayRes = await fetch(`${checkoutUrl}/api/orders/${reserved.order_id}/pay`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "buyer-1",
        "idempotency-key": "pay-1",
      },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.headers.get("idempotent-replayed"), "true");
    assert.equal(paymentCharges.length, 1);

    // Different Idempotency-Key after CONFIRMED returns 409 order_already_paid
    const secondDiffKey = await fetch(`${checkoutUrl}/api/orders/${reserved.order_id}/pay`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "buyer-1",
        "idempotency-key": "pay-different",
      },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(secondDiffKey.status, 409);
    assert.equal((await secondDiffKey.json()).error, "order_already_paid");
    assert.equal(paymentCharges.length, 1);
  });
});

test("declined payment translates kit simulation, releases held seats (compensation), and responds 402", async () => {
  await withFullSagaHarness(
    { evaluationMode: true },
    async ({ checkoutUrl, paymentCharges, seatState }) => {
      const reserveRes = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "eval-svc",
          "idempotency-key": "res-dec",
        },
        body: JSON.stringify({ event_id: "E1", user_id: "U100", seat_ids: ["B1"] }),
      });
      assert.equal(reserveRes.status, 201);
      const { order_id: orderId } = await reserveRes.json();
      assert.equal(seatState.get("E1:B1")?.status, "held");

      // Pay with kit simulation "recusar" -> mapped to "decline"
      const payRes = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "eval-svc",
          "idempotency-key": "pay-dec-1",
        },
        body: JSON.stringify({ method: "pix", simulation: "recusar" }),
      });
      assert.equal(payRes.status, 402);
      assert.equal((await payRes.json()).error, "payment_declined");
      assert.equal(paymentCharges.length, 1);
      assert.equal(paymentCharges[0].simulation, "decline");

      // Seat B1 was released immediately, so another buyer can now reserve B1!
      assert.equal(seatState.has("E1:B1"), false);
      const nextBuyer = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "eval-svc",
          "idempotency-key": "res-next",
        },
        body: JSON.stringify({ event_id: "E1", user_id: "U200", seat_ids: ["B1"] }),
      });
      assert.equal(nextBuyer.status, 201);

      // Replaying same Idempotency-Key on the declined order replays 402 without calling Payment again
      const replayDeclined = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "eval-svc",
          "idempotency-key": "pay-dec-1",
        },
        body: JSON.stringify({ method: "pix", simulation: "recusar" }),
      });
      assert.equal(replayDeclined.status, 402);
      assert.equal(replayDeclined.headers.get("idempotent-replayed"), "true");
      assert.equal(paymentCharges.length, 1);
    },
  );
});

test("approved charge followed by failed seat sale moves order to AWAITING_REFUND", async () => {
  await withFullSagaHarness(
    { failSell: true },
    async ({ checkoutUrl, orderRepository, paymentCharges }) => {
      const reserveRes = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-refund",
          "idempotency-key": "res-ref",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["C1"] }),
      });
      const { order_id: orderId } = await reserveRes.json();

      const payRes = await fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-refund",
          "idempotency-key": "pay-ref",
        },
        body: JSON.stringify({ method: "card" }),
      });
      assert.equal(payRes.status, 202);
      const body = await payRes.json();
      assert.equal(body.status, "AWAITING_REFUND");

      const stored = await orderRepository.findById(orderId);
      assert.equal(stored?.status, "AWAITING_REFUND");
      assert.equal(stored?.paymentChargeId, paymentCharges[0].id);
    },
  );
});

test("5 simultaneous pay clicks on the same order produce 1 charge, 200 for winner, and 202 while PAYING", async () => {
  await withFullSagaHarness(
    { evaluationMode: true, chargeDelayMs: 40 },
    async ({ checkoutUrl, paymentCharges }) => {
      const reserveRes = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "eval-svc",
          "idempotency-key": "res-5x",
        },
        body: JSON.stringify({ event_id: "E1", user_id: "U500", seat_ids: ["D1"] }),
      });
      const { order_id: orderId } = await reserveRes.json();

      const payResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${checkoutUrl}/api/orders/${orderId}/pay`, {
            method: "POST",
            headers: {
              connection: "close",
              "content-type": "application/json",
              "x-user-id": "eval-svc",
              "idempotency-key": "pay-5x",
            },
            body: JSON.stringify({ method: "pix", simulation: "atrasar" }),
          }),
        ),
      );

      assert.equal(paymentCharges.length, 1, "double/5x parallel click must charge exactly once");
      assert.equal(paymentCharges[0].simulation, "delay");

      for (const r of payResponses) {
        assert.ok(r.status === 200 || r.status === 202, `unexpected status ${r.status}`);
      }
      assert.equal(payResponses.filter((r) => r.status === 200).length >= 1, true);

      // Polling GET /api/orders/{id} afterwards sees CONFIRMED
      const pollRes = await fetch(`${checkoutUrl}/api/orders/${orderId}`, {
        headers: { connection: "close", "x-user-id": "eval-svc" },
      });
      assert.equal(pollRes.status, 200);
      assert.equal((await pollRes.json()).status, "CONFIRMED");
    },
  );
});

test("expired hold answers 409 order_expired and unknown Payment 500 leaves order in PAYING (202)", async () => {
  await withFullSagaHarness(
    { failRenew: true },
    async ({ checkoutUrl, paymentCharges, setFailRenew, setFailCharge500 }) => {
      const res1 = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-exp",
          "idempotency-key": "res-exp-pay",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["X1"] }),
      });
      const { order_id: expiredId } = await res1.json();

      const payExp = await fetch(`${checkoutUrl}/api/orders/${expiredId}/pay`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-exp",
          "idempotency-key": "pay-exp-1",
        },
        body: JSON.stringify({ method: "pix" }),
      });
      assert.equal(payExp.status, 409);
      assert.equal((await payExp.json()).error, "order_expired");
      assert.equal(paymentCharges.length, 0);

      // Now renew succeeds, but Payment crashes with 500 -> stays PAYING (202)
      setFailRenew(false);
      setFailCharge500(true);
      const res2 = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-exp",
          "idempotency-key": "res-crash-pay",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["X2"] }),
      });
      const { order_id: crashId } = await res2.json();

      const payCrash = await fetch(`${checkoutUrl}/api/orders/${crashId}/pay`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-exp",
          "idempotency-key": "pay-crash-1",
        },
        body: JSON.stringify({ method: "pix" }),
      });
      assert.equal(payCrash.status, 202);
      assert.equal((await payCrash.json()).status, "PAYING");
    },
  );
});
