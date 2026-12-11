import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { createLogger } from "../dist/logger.js";

async function withServer(options, run) {
  const lines = [];
  const logger = createLogger((line) => lines.push(line));
  const server = createAppServer({ logger, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`, lines);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("health responds with 200 ok without authentication", async () => {
  await withServer({}, async (baseUrl, lines) => {
    const response = await fetch(`${baseUrl}/health`, { headers: { connection: "close" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });

    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.level, "INFO");
    assert.equal(entry.msg, "http request handled");
    assert.equal(entry.route, "/health");
    assert.equal(entry.status, 200);
  });
});

test("order routes reject requests missing X-User-Id with 401", async () => {
  await withServer({}, async (baseUrl) => {
    const listRes = await fetch(`${baseUrl}/api/orders`, { headers: { connection: "close" } });
    assert.equal(listRes.status, 401);
    assert.equal((await listRes.json()).error, "unauthenticated");

    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { connection: "close", "content-type": "application/json" },
      body: JSON.stringify({ event_id: "E1", seat_ids: ["A1"] }),
    });
    assert.equal(createRes.status, 401);

    const getRes = await fetch(`${baseUrl}/api/orders/7`, { headers: { connection: "close" } });
    assert.equal(getRes.status, 401);

    const payRes = await fetch(`${baseUrl}/api/orders/7/pay`, {
      method: "POST",
      headers: { connection: "close", "content-type": "application/json" },
      body: JSON.stringify({ method: "pix" }),
    });
    assert.equal(payRes.status, 401);
  });
});

test("order routes accept X-User-Id from Guard and record it in sanitized JSON logs", async () => {
  await withServer({}, async (baseUrl, lines) => {
    const listRes = await fetch(`${baseUrl}/api/orders`, {
      headers: {
        connection: "close",
        "x-user-id": "7e582f2d-a79f-41eb-bfe6-420d5ab589b2",
      },
    });
    assert.equal(listRes.status, 200);
    assert.deepEqual(await listRes.json(), { orders: [] });

    const logged = JSON.parse(lines[0]);
    assert.equal(logged.user_id, "7e582f2d-a79f-41eb-bfe6-420d5ab589b2");
    assert.equal(logged.route, "/api/orders");

    const getRes = await fetch(`${baseUrl}/api/orders/42`, {
      headers: { connection: "close", "x-user-id": "buyer-1" },
    });
    assert.equal(getRes.status, 404);
    assert.equal((await getRes.json()).error, "order_not_found");

    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { connection: "close", "x-user-id": "buyer-1" },
    });
    assert.equal(createRes.status, 501);

    const payRes = await fetch(`${baseUrl}/api/orders/42/pay`, {
      method: "POST",
      headers: { connection: "close", "x-user-id": "buyer-1" },
    });
    assert.equal(payRes.status, 501);
  });
});

test("internal evaluation routes respond 404 unless evaluationMode is enabled", async () => {
  await withServer({ evaluationMode: false }, async (baseUrl) => {
    const ordersRes = await fetch(`${baseUrl}/internal/evaluation/orders?event_id=E1`, {
      headers: { connection: "close" },
    });
    assert.equal(ordersRes.status, 404);

    const resetRes = await fetch(`${baseUrl}/internal/evaluation/reset`, {
      method: "POST",
      headers: { connection: "close" },
    });
    assert.equal(resetRes.status, 404);
  });

  await withServer({ evaluationMode: true }, async (baseUrl) => {
    const badOrdersRes = await fetch(`${baseUrl}/internal/evaluation/orders`, {
      headers: { connection: "close" },
    });
    assert.equal(badOrdersRes.status, 400);

    const ordersRes = await fetch(`${baseUrl}/internal/evaluation/orders?event_id=E1`, {
      headers: { connection: "close" },
    });
    assert.equal(ordersRes.status, 200);
    assert.deepEqual(await ordersRes.json(), { orders: [] });

    const resetRes = await fetch(`${baseUrl}/internal/evaluation/reset`, {
      method: "POST",
      headers: { connection: "close" },
    });
    assert.equal(resetRes.status, 204);
  });
});

test("loadConfig reads environment variables and validates upstream URLs", () => {
  const cfg = loadConfig({
    PORT: "9090",
    DATABASE_URL: "postgres://checkout_svc:secret@postgres:5432/ticketrush",
    REDIS_URL: "redis://redis:6379",
    INVENTORY_URL: "http://127.0.0.1:18081/",
    PAYMENT_URL: "http://127.0.0.1:18082/",
    EVALUATION_MODE: "true",
  });

  assert.equal(cfg.port, 9090);
  assert.equal(cfg.inventoryUrl, "http://127.0.0.1:18081");
  assert.equal(cfg.paymentUrl, "http://127.0.0.1:18082");
  assert.equal(cfg.evaluationMode, true);

  assert.throws(() => loadConfig({}), /DATABASE_URL/);
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgres://x", INVENTORY_URL: "ftp://bad" }),
    /INVENTORY_URL/,
  );
});

test("loadConfig sizes the Postgres pool from DATABASE_POOL_MAX, 10 by default", () => {
  const base = { DATABASE_URL: "postgres://x" };
  assert.equal(loadConfig(base).databasePoolMax, 10);
  assert.equal(loadConfig({ ...base, DATABASE_POOL_MAX: "25" }).databasePoolMax, 25);
  for (const bad of ["0", "101", "abc", "2.5"]) {
    assert.throws(() => loadConfig({ ...base, DATABASE_POOL_MAX: bad }), /DATABASE_POOL_MAX/);
  }
});
