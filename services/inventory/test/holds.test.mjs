import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { Pool } from "pg";
import { createAppServer } from "../dist/app.js";
import { registry } from "../dist/metrics.js";

const logger = { info() {}, error() {} };
const requiresDatabase = {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is not set; requires Compose PostgreSQL",
};

async function withInventory(run, { holdTtlSeconds = 300, evaluationMode = true } = {}) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
  const runtimeSettings = { holdTtlSeconds };
  const server = createAppServer(logger, pool, { evaluationMode, runtimeSettings });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const createdEvents = [];
  let changedTtl = false;
  let restoreTtl = null;
  const api = {
    pool,
    runtimeSettings,
    async createEvent(seatCount) {
      const suffix = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
      const venueId = `IT24${suffix}`;
      const eventId = `${venueId}-EV`;
      const seatIds = Array.from({ length: seatCount }, (_, index) =>
        `${venueId}-A-01-${String(index + 1).padStart(3, "0")}`);
      const response = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": "organizer" },
        body: JSON.stringify({
          event_id: eventId,
          name: "Evento #24",
          venue_id: venueId,
          starts_at: "2027-03-01T20:00:00Z",
          sectors: [{ sector: "A", price_cents: 45000, seat_ids: seatIds }],
        }),
      });
      assert.equal(response.status, 201);
      createdEvents.push({ eventId, venueId });
      return { eventId, seatIds };
    },
    async call(path, body) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
    },
    async setSharedTtl(seconds) {
      const previous = await pool.query("SELECT hold_ttl_seconds FROM inventory.hold_settings");
      restoreTtl = previous.rows[0]?.hold_ttl_seconds ?? null;
      await pool.query(
        `INSERT INTO inventory.hold_settings (singleton, hold_ttl_seconds) VALUES (true, $1)
         ON CONFLICT (singleton) DO UPDATE SET hold_ttl_seconds = EXCLUDED.hold_ttl_seconds`,
        [seconds],
      );
      changedTtl = true;
    },
    async seat(eventId, seatId) {
      const result = await pool.query(
        "SELECT status, held_by, sold_to, hold_until FROM inventory.seats WHERE event_id = $1 AND seat_id = $2",
        [eventId, seatId],
      );
      return result.rows[0];
    },
  };
  try {
    await run(api);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (changedTtl) {
      await (restoreTtl === null
        ? pool.query("DELETE FROM inventory.hold_settings")
        : pool.query("UPDATE inventory.hold_settings SET hold_ttl_seconds = $1", [restoreTtl]));
    }
    for (const { eventId, venueId } of createdEvents) {
      await pool.query("DELETE FROM inventory.events WHERE event_id = $1", [eventId]);
      await pool.query("DELETE FROM inventory.sectors WHERE venue_id = $1", [venueId]);
      await pool.query("DELETE FROM inventory.venues WHERE venue_id = $1", [venueId]);
    }
    await pool.end();
  }
}

test("hold wins a free seat, returns its price and refuses another buyer", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(2);
    const won = await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: [seatIds[0]] });
    assert.equal(won.status, 200);
    assert.deepEqual(won.body, {
      event_id: eventId,
      buyer_id: "A",
      seats: [{ seat_id: seatIds[0], price_cents: 45000 }],
    });
    assert.equal((await api.seat(eventId, seatIds[0])).held_by, "A");

    const lost = await api.call("/internal/holds", { event_id: eventId, buyer_id: "B", seat_ids: [seatIds[0]] });
    assert.equal(lost.status, 409);
    assert.equal(lost.body.error, "seat_unavailable");
    assert.deepEqual(lost.body.seat_ids, [seatIds[0]]);
  });
});

test("a multi-seat hold takes all seats or none", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(4);
    await api.call("/internal/holds", { event_id: eventId, buyer_id: "B", seat_ids: [seatIds[3]] });

    const refused = await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: seatIds });
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.body.seat_ids, [seatIds[3]]);
    for (const seatId of seatIds.slice(0, 3)) {
      assert.equal((await api.seat(eventId, seatId)).status, "available");
    }

    const unknown = await api.call("/internal/holds", {
      event_id: eventId,
      buyer_id: "A",
      seat_ids: [seatIds[0], "NO-SUCH-SEAT"],
    });
    assert.equal(unknown.status, 409);
    assert.deepEqual(unknown.body.seat_ids, ["NO-SUCH-SEAT"]);
    assert.equal((await api.seat(eventId, seatIds[0])).status, "available");
  });
});

test("repeating a successful hold changes nothing and is flagged as a replay", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(2);
    const request = { event_id: eventId, buyer_id: "A", seat_ids: seatIds };
    const first = await api.call("/internal/holds", request);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("idempotent-replayed"), null);
    const holdUntil = (await api.seat(eventId, seatIds[0])).hold_until.getTime();

    const again = await api.call("/internal/holds", request);
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(again.body, first.body);
    assert.equal((await api.seat(eventId, seatIds[0])).hold_until.getTime(), holdUntil);
  });
});

test("an expired hold counts as free without any job", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(1);
    await api.setSharedTtl(1);
    assert.equal((await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: seatIds })).status, 200);
    assert.equal((await api.call("/internal/holds", { event_id: eventId, buyer_id: "B", seat_ids: seatIds })).status, 409);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const taken = await api.call("/internal/holds", { event_id: eventId, buyer_id: "B", seat_ids: seatIds });
    assert.equal(taken.status, 200);
    assert.equal((await api.seat(eventId, seatIds[0])).held_by, "B");

    const late = await api.call("/internal/holds/sell", { event_id: eventId, buyer_id: "A", seat_ids: seatIds });
    assert.equal(late.status, 409);
    assert.equal(late.body.error, "hold_owned_by_other");
  });
});

test("renew, sell and release only work for the buyer who holds the seat", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(2);
    const mine = { event_id: eventId, buyer_id: "A", seat_ids: seatIds };
    const theirs = { ...mine, buyer_id: "B" };
    await api.call("/internal/holds", mine);

    for (const path of ["/internal/holds/renew", "/internal/holds/sell"]) {
      const refused = await api.call(path, theirs);
      assert.equal(refused.status, 409, path);
      assert.equal(refused.body.error, "hold_owned_by_other", path);
    }
    const foreignRelease = await api.call("/internal/holds/release", theirs);
    assert.equal(foreignRelease.status, 200);
    assert.equal((await api.seat(eventId, seatIds[0])).held_by, "A");

    const before = (await api.seat(eventId, seatIds[0])).hold_until.getTime();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const renewed = await api.call("/internal/holds/renew", mine);
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.seats.length, 2);
    assert.ok((await api.seat(eventId, seatIds[0])).hold_until.getTime() > before);

    const sold = await api.call("/internal/holds/sell", mine);
    assert.equal(sold.status, 200);
    assert.deepEqual(sold.body.seats, seatIds.map((seatId) => ({ seat_id: seatId, buyer_id: "A" })));
    assert.deepEqual(await api.seat(eventId, seatIds[0]), {
      status: "sold",
      held_by: null,
      sold_to: "A",
      hold_until: null,
    });
  });
});

test("sell and release are safe to retry, and a sold seat cannot be renewed, released or held", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(2);
    const sale = { event_id: eventId, buyer_id: "A", seat_ids: [seatIds[0]] };
    await api.call("/internal/holds", sale);
    assert.equal((await api.call("/internal/holds/sell", sale)).status, 200);
    assert.equal((await api.call("/internal/holds/sell", sale)).status, 200);

    for (const path of ["/internal/holds/renew", "/internal/holds/release"]) {
      const refused = await api.call(path, sale);
      assert.equal(refused.status, 409, path);
      assert.equal(refused.body.error, "seat_already_sold", path);
    }
    const holdSold = await api.call("/internal/holds", { ...sale, buyer_id: "B" });
    assert.equal(holdSold.status, 409);
    assert.equal(holdSold.body.error, "seat_already_sold");
    const sellSold = await api.call("/internal/holds/sell", { ...sale, buyer_id: "B" });
    assert.equal(sellSold.status, 409);
    assert.equal(sellSold.body.error, "seat_already_sold");

    const release = { event_id: eventId, buyer_id: "A", seat_ids: [seatIds[1]] };
    await api.call("/internal/holds", release);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const released = await api.call("/internal/holds/release", release);
      assert.equal(released.status, 200);
      assert.deepEqual(released.body, { seat_ids: [seatIds[1]] });
    }
    assert.equal((await api.seat(eventId, seatIds[1])).status, "available");
    const notHeld = await api.call("/internal/holds/sell", release);
    assert.equal(notHeld.status, 409);
    assert.equal(notHeld.body.error, "seat_unavailable");
  });
});

test("malformed requests get 400", requiresDatabase, async () => {
  await withInventory(async (api) => {
    for (const body of [{}, { event_id: "E", buyer_id: "A", seat_ids: [] }, { event_id: "E", buyer_id: "A", seat_ids: ["S"], extra: 1 }]) {
      assert.equal((await api.call("/internal/holds", body)).status, 400);
    }
  });
});

test("1000 buyers racing for one seat: exactly one wins", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(1);
    const results = await Promise.all(Array.from({ length: 1000 }, (_, index) =>
      api.call("/internal/holds", { event_id: eventId, buyer_id: `B${index}`, seat_ids: seatIds })));
    assert.equal(results.filter((result) => result.status === 200).length, 1);
    assert.equal(results.filter((result) => result.status === 409).length, 999);
  });
});

test("kit race: 500 buyers for 50 seats sell all 50, none twice", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(50);
    const buy = async (buyerId) => {
      for (const seatId of [...seatIds].sort(() => Math.random() - 0.5)) {
        const held = await api.call("/internal/holds", { event_id: eventId, buyer_id: buyerId, seat_ids: [seatId] });
        if (held.status === 200) {
          const sold = await api.call("/internal/holds/sell", { event_id: eventId, buyer_id: buyerId, seat_ids: [seatId] });
          assert.equal(sold.status, 200);
          return seatId;
        }
      }
      return undefined;
    };
    const bought = (await Promise.all(Array.from({ length: 500 }, (_, index) => buy(`K${index}`))))
      .filter((seatId) => seatId !== undefined);
    assert.equal(bought.length, 50);
    assert.equal(new Set(bought).size, 50);
    const sold = await api.pool.query(
      "SELECT count(*)::integer AS count FROM inventory.seats WHERE event_id = $1 AND status = 'sold'",
      [eventId],
    );
    assert.equal(sold.rows[0].count, 50);
  });
});

test("overlapping multi-seat holds never deadlock", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(4);
    const results = await Promise.all(Array.from({ length: 200 }, (_, index) => {
      const seats = index % 2 === 0 ? seatIds : [...seatIds].reverse();
      return api.call("/internal/holds", { event_id: eventId, buyer_id: `D${index}`, seat_ids: seats });
    }));
    assert.equal(results.filter((result) => result.status === 500).length, 0);
    assert.equal(results.filter((result) => result.status === 200).length, 1);
  });
});

test("the TTL set by the kit load reaches every replica, not only the one that got the load", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(1);
    await api.setSharedTtl(20);
    // This server never received the load and still has the 300 s default in memory.
    assert.equal(api.runtimeSettings.holdTtlSeconds, 300);
    await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: seatIds });
    const seconds = (await api.pool.query(
      "SELECT extract(epoch FROM hold_until - now())::integer AS left FROM inventory.seats WHERE event_id = $1",
      [eventId],
    )).rows[0].left;
    assert.ok(seconds > 15 && seconds <= 20, `hold lasts ${seconds}s, expected about 20`);
  });
});

test("evaluation reset frees holds and sales, and only exists in evaluation mode", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const { eventId, seatIds } = await api.createEvent(1);
    await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: seatIds });
    await api.call("/internal/holds/sell", { event_id: eventId, buyer_id: "A", seat_ids: seatIds });
    assert.equal((await api.call("/internal/evaluation/reset", {})).status, 204);
    assert.equal((await api.seat(eventId, seatIds[0])).status, "available");
  });
  await withInventory(async (api) => {
    assert.equal((await api.call("/internal/evaluation/reset", {})).status, 404);
  }, { evaluationMode: false });
});

test("hold attempts are counted per seat in the metrics", requiresDatabase, async () => {
  await withInventory(async (api) => {
    const read = async () => {
      const text = await registry.metrics();
      const value = (result) => Number(text.match(new RegExp(`inventory_holds_total\\{result="${result}"\\} (\\d+)`))[1]);
      return { won: value("won"), unavailable: value("unavailable") };
    };
    const { eventId, seatIds } = await api.createEvent(3);
    const before = await read();
    await api.call("/internal/holds", { event_id: eventId, buyer_id: "A", seat_ids: seatIds.slice(0, 2) });
    await api.call("/internal/holds", { event_id: eventId, buyer_id: "B", seat_ids: seatIds });
    const after = await read();
    assert.equal(after.won - before.won, 2);
    assert.equal(after.unavailable - before.unavailable, 3);
  });
});
