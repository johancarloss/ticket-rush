import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { InventoryClient } from "../dist/clients/inventory.js";
import { createLogger } from "../dist/logger.js";
import { OrderRepository } from "../dist/orders-repository.js";
import { SerializedMemoryOrderDb } from "./helpers/memory-order-db.mjs";

async function withCheckoutAndMockInventory(options, run) {
  const takenSeats = new Set(options.takenSeats ?? []);
  const prices = options.prices ?? {};
  const holdDelayMs = options.holdDelayMs ?? 0;
  let holdCalls = 0;

  const inventoryServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && req.url === "/internal/holds") {
      holdCalls += 1;
      if (holdDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, holdDelayMs));
      }

      const conflicts = body.seat_ids.filter((seatId) => takenSeats.has(`${body.event_id}:${seatId}`));
      if (conflicts.length > 0) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: "seat_unavailable",
          message: "one or more seats are unavailable",
          seat_ids: conflicts,
        }));
        return;
      }

      for (const seatId of body.seat_ids) {
        takenSeats.add(`${body.event_id}:${seatId}`);
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        event_id: body.event_id,
        buyer_id: body.buyer_id,
        seats: body.seat_ids.map((seatId) => ({
          seat_id: seatId,
          price_cents: prices[seatId] ?? 45000,
        })),
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  inventoryServer.listen(0, "127.0.0.1");
  await once(inventoryServer, "listening");
  const inventoryUrl = `http://127.0.0.1:${inventoryServer.address().port}`;

  const db = new SerializedMemoryOrderDb();
  const orderRepository = new OrderRepository(db);
  const inventoryClient = new InventoryClient({ baseUrl: inventoryUrl, timeoutMs: 2000 });

  const checkoutServer = createAppServer({
    logger: createLogger(() => {}),
    orderRepository,
    inventoryClient,
    evaluationMode: options.evaluationMode ?? false,
    holdTtlSeconds: options.holdTtlSeconds ?? 300,
  });
  checkoutServer.listen(0, "127.0.0.1");
  await once(checkoutServer, "listening");
  const checkoutUrl = `http://127.0.0.1:${checkoutServer.address().port}`;

  try {
    await run({
      checkoutUrl,
      db,
      orderRepository,
      getHoldCalls: () => holdCalls,
    });
  } finally {
    checkoutServer.closeAllConnections();
    inventoryServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => checkoutServer.close(() => resolve())),
      new Promise((resolve) => inventoryServer.close(() => resolve())),
    ]);
  }
}

test("an interrupted reservation replays as unavailable after its claim expires", async () => {
  await withCheckoutAndMockInventory({}, async ({ checkoutUrl, orderRepository, getHoldCalls }) => {
    const claim = await orderRepository.claimOrderReservation({
      eventId: "E1",
      userId: "buyer-1",
      buyerEmail: null,
      idempotencyKey: "interrupted",
      requestFingerprint: JSON.stringify({ event_id: "E1", seat_ids: ["S1"] }),
      seatIds: ["S1"],
      holdUntil: new Date(Date.now() - 1000),
      now: new Date(Date.now() - 21_000),
    });
    assert.equal(claim.kind, "created");

    const response = await fetch(`${checkoutUrl}/api/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-user-id": "buyer-1",
        "idempotency-key": "interrupted",
      },
      body: JSON.stringify({ event_id: "E1", seat_ids: ["S1"] }),
    });
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("idempotent-replayed"), "true");
    assert.equal((await response.json()).error, "seat_unavailable");
    assert.equal(getHoldCalls(), 0);
    assert.equal(await orderRepository.finalizeOrderHold(
      claim.order.orderId, [{ seatId: "S1", priceCents: 45000 }], new Date(Date.now() + 20_000),
    ), null);
    const stored = await orderRepository.findById(claim.order.orderId);
    assert.equal(stored.held, false);
    assert.equal(stored.seats[0].priceCents, 0);
  });
});

test("POST /api/orders reserves up to 4 seats, sums prices from Inventory, and refuses 5th seat with 422", async () => {
  await withCheckoutAndMockInventory(
    { prices: { S1: 30000, S2: 45000, S3: 50000, S4: 50000 } },
    async ({ checkoutUrl }) => {
      const first = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-1",
          "idempotency-key": "k-first",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["S1", "S2"] }),
      });
      assert.equal(first.status, 201);
      const firstBody = await first.json();
      assert.equal(firstBody.status, "RESERVED");
      assert.equal(firstBody.total_cents, 75000);
      assert.ok(firstBody.expires_at);

      const second = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-1",
          "idempotency-key": "k-second",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["S3", "S4"] }),
      });
      assert.equal(second.status, 201);

      // 5th seat for same buyer on same event is rejected with 422 seat_limit
      const fifth = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-1",
          "idempotency-key": "k-fifth",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["S5"] }),
      });
      assert.equal(fifth.status, 422);
      assert.equal((await fifth.json()).error, "seat_limit");

      // Single request asking for 5 seats at once also returns 422 seat_limit (not 400)
      const fiveAtOnce = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "buyer-2",
          "idempotency-key": "k-five-at-once",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["B1", "B2", "B3", "B4", "B5"] }),
      });
      assert.equal(fiveAtOnce.status, 422);
      assert.equal((await fiveAtOnce.json()).error, "seat_limit");
    },
  );
});

test("limit race: two simultaneous orders of 3 and 2 seats by same buyer never exceed 4 seats", async () => {
  await withCheckoutAndMockInventory({ holdDelayMs: 25 }, async ({ checkoutUrl }) => {
    const [resA, resB] = await Promise.all([
      fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "racer-1",
          "idempotency-key": "race-a",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["S1", "S2", "S3"] }),
      }),
      fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "racer-1",
          "idempotency-key": "race-b",
        },
        body: JSON.stringify({ event_id: "E1", seat_ids: ["S4", "S5"] }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 422]);
  });
});

test("5 parallel requests with same Idempotency-Key create 1 order, call Inventory once, and replay 200", async () => {
  await withCheckoutAndMockInventory({ holdDelayMs: 30 }, async ({ checkoutUrl, getHoldCalls }) => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${checkoutUrl}/api/orders`, {
          method: "POST",
          headers: {
            connection: "close",
            "content-type": "application/json",
            "x-user-id": "buyer-idem",
            "idempotency-key": "same-key-5x",
          },
          body: JSON.stringify({ event_id: "E1", seat_ids: ["A1", "A2"] }),
        }),
      ),
    );

    const bodies = await Promise.all(responses.map((r) => r.json()));
    const createdCount = responses.filter((r) => r.status === 201).length;
    const replayedCount = responses.filter(
      (r) => r.status === 200 && r.headers.get("idempotent-replayed") === "true",
    ).length;

    assert.equal(createdCount, 1);
    assert.equal(replayedCount, 4);
    assert.equal(getHoldCalls(), 1, "Inventory /internal/holds must be called exactly once");

    const uniqueOrderIds = new Set(bodies.map((b) => b.order_id));
    assert.equal(uniqueOrderIds.size, 1);

    // Reusing the same key with a different seat list returns 409 idempotency_key_reused
    const reused = await fetch(`${checkoutUrl}/api/orders`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-user-id": "buyer-idem",
        "idempotency-key": "same-key-5x",
      },
      body: JSON.stringify({ event_id: "E1", seat_ids: ["OTHER-SEAT"] }),
    });
    assert.equal(reused.status, 409);
    assert.equal((await reused.json()).error, "idempotency_key_reused");
  });
});

test("unavailable seat records CANCELLED (held=false) and expired holds free buyer quota without timer", async () => {
  await withCheckoutAndMockInventory(
    { takenSeats: ["E1:TAKEN-1"], evaluationMode: true, holdTtlSeconds: 1 },
    async ({ checkoutUrl }) => {
      const conflictRes = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "service-account",
          "idempotency-key": "k-conflict",
        },
        body: JSON.stringify({ event_id: "E1", user_id: "U001", seat_ids: ["TAKEN-1"] }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      assert.equal(conflictBody.error, "seat_unavailable");
      assert.deepEqual(conflictBody.seat_ids, ["TAKEN-1"]);

      // Evaluation orders reports held=false and cancel_reason=seat_unavailable
      const evalRes = await fetch(`${checkoutUrl}/internal/evaluation/orders?event_id=E1`, {
        headers: { connection: "close" },
      });
      const evalOrders = (await evalRes.json()).orders;
      assert.equal(evalOrders.length, 1);
      assert.equal(evalOrders[0].user_id, "U001");
      assert.equal(evalOrders[0].status, "CANCELLED");
      assert.equal(evalOrders[0].cancel_reason, "seat_unavailable");
      assert.equal(evalOrders[0].held, false);

      // Reserve 4 seats with 1-second TTL, let them expire without any timer, then reserve again
      const hold4 = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "service-account",
          "idempotency-key": "k-exp-1",
        },
        body: JSON.stringify({
          event_id: "E1",
          user_id: "U002",
          seat_ids: ["F1", "F2", "F3", "F4"],
        }),
      });
      assert.equal(hold4.status, 201);

      await new Promise((resolve) => setTimeout(resolve, 1100));

      const afterExpiry = await fetch(`${checkoutUrl}/api/orders`, {
        method: "POST",
        headers: {
          connection: "close",
          "content-type": "application/json",
          "x-user-id": "service-account",
          "idempotency-key": "k-exp-2",
        },
        body: JSON.stringify({ event_id: "E1", user_id: "U002", seat_ids: ["F5", "F6"] }),
      });
      assert.equal(afterExpiry.status, 201);
    },
  );
});
