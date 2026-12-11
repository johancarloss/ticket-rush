import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { UpstreamHttpError } from "../dist/clients/http.js";
import { InventoryClient } from "../dist/clients/inventory.js";
import { PaymentClient } from "../dist/clients/payment.js";
import { CircuitBreaker, CircuitOpenError } from "../dist/clients/circuit-breaker.js";

async function withMockUpstream(handler, run) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    handler(req, res, parsedBody);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("slow Payment opens its circuit and requests fail locally while Inventory stays available", async () => {
  let paymentRequests = 0;
  await withMockUpstream((req, res) => {
    if (req.url.startsWith("/charges")) {
      paymentRequests++;
      return;
    }
    res.end(JSON.stringify({ name: "Show" }));
  }, async (baseUrl) => {
    const payment = new PaymentClient({ baseUrl, timeoutMs: 150 });
    const inventory = new InventoryClient({ baseUrl });
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(payment.listChargesByOrder("7"), { name: "TimeoutError" });
    }
    await assert.rejects(payment.listChargesByOrder("7"), CircuitOpenError);
    assert.equal(paymentRequests, 3);
    assert.equal((await inventory.getEvent("event")).name, "Show");
  });
});

test("the circuit admits one probe, reopens on failure, and ignores stale failures", async () => {
  let now = 0;
  const breaker = new CircuitBreaker("payment", () => now, 1, 5000);
  const run = (operation) => breaker.execute(operation, () => true);
  const failure = new Error("offline");
  let failStale;
  const stale = run(() => new Promise((_, reject) => { failStale = reject; }));
  await assert.rejects(run(async () => { throw failure; }), failure);
  now = 5000;
  let finishProbe;
  const probe = run(() => new Promise((resolve) => { finishProbe = resolve; }));
  await assert.rejects(run(async () => true), CircuitOpenError);
  finishProbe(true);
  assert.equal(await probe, true);
  failStale(failure);
  await assert.rejects(stale, failure);
  assert.equal(await run(async () => true), true);
  await assert.rejects(run(async () => { throw failure; }), failure);
  now += 5000;
  await assert.rejects(run(async () => { throw failure; }), failure);
  await assert.rejects(run(async () => true), CircuitOpenError);
});

test("domain conflicts do not open the inventory circuit", async () => {
  let requests = 0;
  await withMockUpstream((_, res) => {
    requests++;
    res.writeHead(409);
    res.end(JSON.stringify({ error: "seat_unavailable" }));
  }, async (baseUrl) => {
    const inventory = new InventoryClient({ baseUrl });
    for (let attempt = 0; attempt < 4; attempt++) {
      await assert.rejects(inventory.holdSeats({ event_id: "event", buyer_id: "buyer", seat_ids: ["1"] }),
        { status: 409, errorCode: "seat_unavailable" });
    }
    assert.equal(requests, 4);
  });
});

test("InventoryClient reads INVENTORY_URL from environment and talks to mock server", async () => {
  await withMockUpstream(
    (req, res, body) => {
      if (req.method === "POST" && req.url === "/internal/holds") {
        if (body.seat_ids.includes("TAKEN")) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: "seat_unavailable",
            message: "seat TAKEN is unavailable",
            seat_ids: ["TAKEN"],
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          event_id: body.event_id,
          buyer_id: body.buyer_id,
          seats: body.seat_ids.map((id) => ({ seat_id: id, price_cents: 45000 })),
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (mockUrl) => {
      const prev = process.env.INVENTORY_URL;
      process.env.INVENTORY_URL = mockUrl;
      try {
        const client = new InventoryClient();
        assert.equal(client.baseUrl, mockUrl);

        const held = await client.holdSeats({
          event_id: "E1",
          buyer_id: "buyer-1",
          seat_ids: ["A1", "A2"],
        });
        assert.equal(held.seats.length, 2);
        assert.equal(held.seats[0].price_cents, 45000);

        await assert.rejects(
          () => client.holdSeats({ event_id: "E1", buyer_id: "buyer-1", seat_ids: ["TAKEN"] }),
          (error) => {
            assert.ok(error instanceof UpstreamHttpError);
            assert.equal(error.service, "inventory");
            assert.equal(error.status, 409);
            assert.equal(error.errorCode, "seat_unavailable");
            return true;
          },
        );
      } finally {
        if (prev === undefined) {
          delete process.env.INVENTORY_URL;
        } else {
          process.env.INVENTORY_URL = prev;
        }
      }
    },
  );
});

test("PaymentClient reads PAYMENT_URL from environment and sends Idempotency-Key", async () => {
  await withMockUpstream(
    (req, res, body) => {
      if (req.method === "POST" && req.url === "/charges") {
        assert.equal(req.headers["idempotency-key"], "charge-7");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d",
          order_id: body.order_id,
          amount_cents: body.amount_cents,
          currency: "BRL",
          status: body.simulation === "decline" ? "declined" : "approved",
          decline_reason: body.simulation === "decline" ? "card_declined" : null,
          created_at: "2026-12-02T15:00:04Z",
          refunded_at: null,
        }));
        return;
      }

      if (req.method === "GET" && req.url === "/charges?order_id=7") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [] }));
        return;
      }

      res.writeHead(404);
      res.end();
    },
    async (mockUrl) => {
      const prev = process.env.PAYMENT_URL;
      process.env.PAYMENT_URL = mockUrl;
      try {
        const client = new PaymentClient();
        assert.equal(client.baseUrl, mockUrl);

        const charge = await client.createCharge("charge-7", {
          order_id: "7",
          amount_cents: 45000,
          currency: "BRL",
          simulation: "approve",
        });
        assert.equal(charge.status, "approved");

        const list = await client.listChargesByOrder("7");
        assert.deepEqual(list.items, []);
      } finally {
        if (prev === undefined) {
          delete process.env.PAYMENT_URL;
        } else {
          process.env.PAYMENT_URL = prev;
        }
      }
    },
  );
});
