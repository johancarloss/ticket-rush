import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createAppServer } from "../dist/app.js";
import { registry } from "../dist/metrics.js";

const logger = { info() {}, error() {} };
const requiresServices = {
  skip: (!process.env.DATABASE_URL || !process.env.REDIS_URL)
    && "DATABASE_URL and REDIS_URL are not set; requires Compose PostgreSQL and Redis",
};

function redisClient(url) {
  return new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    commandTimeout: 200,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
}

async function cacheCounters() {
  const text = await registry.metrics();
  const value = (result) =>
    Number(text.match(new RegExp(`inventory_seat_map_cache_total\\{result="${result}"\\} (\\d+)`))[1]);
  return { hit: value("hit"), miss: value("miss"), error: value("error") };
}

async function withInventory(redis, run) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  let seatQueries = 0;
  const query = pool.query.bind(pool);
  pool.query = (...args) => {
    if (typeof args[0] === "string" && args[0].includes("WHERE event_id = $1 AND sector = $2")) {
      seatQueries += 1;
    }
    return query(...args);
  };
  const server = createAppServer(logger, pool, { redis });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const venueId = `IT25${suffix}`;
  const eventId = `${venueId}-EV`;
  try {
    const created = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-roles": "organizer" },
      body: JSON.stringify({
        event_id: eventId,
        name: "Evento #25",
        venue_id: venueId,
        starts_at: "2027-03-01T20:00:00Z",
        sectors: [{ sector: "A", price_cents: 45000, seat_ids: [`${venueId}-A-01-001`, `${venueId}-A-01-002`] }],
      }),
    });
    assert.equal(created.status, 201);
    await run({
      eventId,
      seatQueries: () => seatQueries,
      map: async (sector = "A", event = eventId) => {
        const response = await fetch(`${baseUrl}/api/events/${event}/seats?sector=${sector}`, {
          headers: { connection: "close" },
        });
        return { status: response.status, body: await response.json() };
      },
      hold: (seatId) => fetch(`${baseUrl}/internal/holds`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ event_id: eventId, buyer_id: "A", seat_ids: [seatId] }),
      }),
      seatId: `${venueId}-A-01-001`,
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await query("DELETE FROM inventory.events WHERE event_id = $1", [eventId]);
    await query("DELETE FROM inventory.sectors WHERE venue_id = $1", [venueId]);
    await query("DELETE FROM inventory.venues WHERE venue_id = $1", [venueId]);
    await pool.end();
  }
}

test("a second map read within 2 s comes from Redis, not from Postgres", requiresServices, async () => {
  const redis = redisClient(process.env.REDIS_URL);
  await redis.connect();
  try {
    await withInventory(redis, async (api) => {
      const before = await cacheCounters();
      const first = await api.map();
      assert.equal(first.status, 200);
      assert.equal(api.seatQueries(), 1);

      const second = await api.map();
      assert.equal(second.status, 200);
      assert.deepEqual(second.body, first.body);
      assert.equal(api.seatQueries(), 1, "second read must not reach Postgres");

      const after = await cacheCounters();
      assert.equal(after.miss - before.miss, 1);
      assert.equal(after.hit - before.hit, 1);
    });
  } finally {
    redis.disconnect();
  }
});

test("the map can lag a hold for up to 2 s, then Postgres is read again", requiresServices, async () => {
  const redis = redisClient(process.env.REDIS_URL);
  await redis.connect();
  try {
    await withInventory(redis, async (api) => {
      await api.map();
      assert.equal((await api.hold(api.seatId)).status, 200);
      assert.equal((await api.map()).body.seats[0].status, "available");

      await new Promise((resolve) => setTimeout(resolve, 2100));
      assert.equal((await api.map()).body.seats[0].status, "held");
      assert.equal(api.seatQueries(), 2);
    });
  } finally {
    redis.disconnect();
  }
});

test("unknown events and sectors are not cached", requiresServices, async () => {
  const redis = redisClient(process.env.REDIS_URL);
  await redis.connect();
  try {
    await withInventory(redis, async (api) => {
      assert.equal((await api.map("Z")).status, 404);
      assert.equal(await redis.exists(`inventory:seatmap:${api.eventId}:Z`), 0);
    });
  } finally {
    redis.disconnect();
  }
});

test("with Redis down the map still answers 200 from Postgres", requiresServices, async () => {
  const deadRedis = redisClient("redis://127.0.0.1:1");
  await deadRedis.connect().catch(() => {});
  try {
    await withInventory(deadRedis, async (api) => {
      const before = await cacheCounters();
      const started = Date.now();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const map = await api.map();
        assert.equal(map.status, 200);
        assert.equal(map.body.seats.length, 2);
      }
      assert.ok(Date.now() - started < 1000, "a dead Redis must not slow the map down");
      assert.equal(api.seatQueries(), 2);
      assert.equal((await cacheCounters()).error - before.error, 2);
    });
  } finally {
    deadRedis.disconnect();
  }
});
