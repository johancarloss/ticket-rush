import assert from "node:assert/strict";
import { once } from "node:events";
import { Pool } from "pg";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";

const logger = {
  info() {},
  error() {},
};

async function withServer(pool, evaluationMode, run, runtimeSettings) {
  const server = createAppServer(logger, pool, { evaluationMode, runtimeSettings });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function seatIds(venueId, sector, rows, seatsPerRow) {
  const ids = [];
  for (let row = 1; row <= rows; row += 1) {
    for (let number = 1; number <= seatsPerRow; number += 1) {
      ids.push(
        `${venueId}-${sector}-${String(row).padStart(2, "0")}-${String(number).padStart(3, "0")}`,
      );
    }
  }
  return ids;
}

function evaluationPayload(prefix) {
  const venues = [
    {
      venue_id: `${prefix}ARENA`,
      name: "Arena de integração",
      sectors: "ABCDEFGH".split("").map((sector, index) => ({
        sector,
        price_cents: 45000 + index * 1000,
        seat_ids: seatIds(`${prefix}ARENA`, sector, 25, 100),
      })),
    },
    {
      venue_id: `${prefix}TEATRO`,
      name: "Teatro de integração",
      sectors: [
        { sector: "PLATEIA", price_cents: 30000, seat_ids: seatIds(`${prefix}TEATRO`, "PLATEIA", 30, 20) },
        { sector: "BALCAO", price_cents: 25000, seat_ids: seatIds(`${prefix}TEATRO`, "BALCAO", 20, 20) },
        { sector: "CAMAROTE", price_cents: 50000, seat_ids: seatIds(`${prefix}TEATRO`, "CAMAROTE", 20, 10) },
      ],
    },
    {
      venue_id: `${prefix}CLUBE`,
      name: "Clube de integração",
      sectors: [{ sector: "PISTA", price_cents: 20000, seat_ids: seatIds(`${prefix}CLUBE`, "PISTA", 10, 20) }],
    },
    {
      venue_id: `${prefix}VIP`,
      name: "Sala VIP de integração",
      sectors: [{ sector: "SALA", price_cents: 100000, seat_ids: seatIds(`${prefix}VIP`, "SALA", 5, 10) }],
    },
  ];
  const venueIds = venues.map((venue) => venue.venue_id);
  const events = [
    { event_id: `${prefix}-E1`, name: "Arena", venue_id: venueIds[0], starts_at: "2027-01-01T20:00:00Z" },
    { event_id: `${prefix}-E2`, name: "Teatro", venue_id: venueIds[1], starts_at: "2027-01-02T20:00:00Z" },
    { event_id: `${prefix}-E3`, name: "Clube", venue_id: venueIds[2], starts_at: "2027-01-03T20:00:00Z" },
    { event_id: `${prefix}-E4`, name: "VIP", venue_id: venueIds[3], starts_at: "2027-01-04T20:00:00Z" },
    { event_id: `${prefix}-E5`, name: "Teatro novamente", venue_id: venueIds[1], starts_at: "2027-01-05T20:00:00Z" },
  ];
  return { hold_ttl_seconds: 20, venues, events };
}

test("event routes and evaluation load use the Compose PostgreSQL database", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is not set; requires Compose PostgreSQL",
}, async () => {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, "DATABASE_URL must point to the Compose inventory database");
  const pool = new Pool({ connectionString: databaseUrl });
  const suffix = `${Date.now()}${process.pid}`;
  const prefix = `IT23${suffix}`;
  const createdEventId = `${prefix}-CREATED`;
  const evaluation = evaluationPayload(prefix);
  const evaluationEventIds = evaluation.events.map((event) => event.event_id);
  const runtimeSettings = { holdTtlSeconds: 300 };
  const venueIds = [
    `${prefix}-LOCAL-CREATE`,
    ...evaluation.venues.map((venue) => venue.venue_id),
  ];
  const allEventIds = [createdEventId, ...evaluationEventIds];

  try {
    await pool.query("SELECT 1");
    await withServer(pool, true, async (baseUrl) => {
      const forbiddenByBuyer = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": "buyer" },
        body: "{}",
      });
      assert.equal(forbiddenByBuyer.status, 403);

      const forbiddenWithoutRole = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(forbiddenWithoutRole.status, 403);

      const forbiddenBySimilarRole = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": "preorganizer" },
        body: "{}",
      });
      assert.equal(forbiddenBySimilarRole.status, 403);

      const invalid = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": "organizer" },
        body: JSON.stringify({ event_id: createdEventId }),
      });
      assert.equal(invalid.status, 400);

      const invalidSeatId = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": "organizer" },
        body: JSON.stringify({
          event_id: `${createdEventId}-BAD-SEAT`,
          name: "Evento com ID de assento inválido",
          venue_id: venueIds[0],
          starts_at: "2027-02-01T20:00:00Z",
          sectors: [{ sector: "A", price_cents: 45000, seat_ids: ["not-a-seat"] }],
        }),
      });
      assert.equal(invalidSeatId.status, 400);
      const failedCreateCount = await pool.query(
        "SELECT count(*)::integer AS count FROM inventory.events WHERE event_id = $1",
        [`${createdEventId}-BAD-SEAT`],
      );
      assert.equal(failedCreateCount.rows[0].count, 0);

      const createPayload = {
        event_id: createdEventId,
        name: "Evento integração #23",
        venue_id: venueIds[0],
        starts_at: "2027-02-01T20:00:00Z",
        sectors: [{
          sector: "A",
          price_cents: 45000,
          seat_ids: [
            `${venueIds[0]}-A-01-001`,
            `${venueIds[0]}-A-01-002`,
            `${venueIds[0]}-A-01-003`,
          ],
        }],
      };
      const created = await fetch(`${baseUrl}/api/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-roles": " buyer, organizer " },
        body: JSON.stringify(createPayload),
      });
      assert.equal(created.status, 201);
      assert.equal((await created.json()).event_id, createdEventId);

      const seats = await fetch(`${baseUrl}/api/events/${createdEventId}/seats?sector=A`);
      assert.equal(seats.status, 200);
      assert.deepEqual((await seats.json()).seats, [
        { seat_id: `${venueIds[0]}-A-01-001`, status: "available" },
        { seat_id: `${venueIds[0]}-A-01-002`, status: "available" },
        { seat_id: `${venueIds[0]}-A-01-003`, status: "available" },
      ]);

      await pool.query(
        `UPDATE inventory.seats
         SET status = 'held', held_by = 'test-expired', hold_until = now() - interval '1 second'
         WHERE event_id = $1 AND seat_id = $2`,
        [createdEventId, `${venueIds[0]}-A-01-001`],
      );
      await pool.query(
        `UPDATE inventory.seats
         SET status = 'held', held_by = 'test-current', hold_until = now() + interval '1 hour'
         WHERE event_id = $1 AND seat_id = $2`,
        [createdEventId, `${venueIds[0]}-A-01-002`],
      );
      const map = await fetch(`${baseUrl}/api/events/${createdEventId}/seats?sector=A`);
      assert.equal(map.status, 200);
      assert.deepEqual((await map.json()).seats, [
        { seat_id: `${venueIds[0]}-A-01-001`, status: "available" },
        { seat_id: `${venueIds[0]}-A-01-002`, status: "held" },
        { seat_id: `${venueIds[0]}-A-01-003`, status: "available" },
      ]);

      const list = await fetch(`${baseUrl}/api/events`);
      assert.equal(list.status, 200);
      assert.ok((await list.json()).events.some((event) => event.event_id === createdEventId));

      const detail = await fetch(`${baseUrl}/api/events/${createdEventId}`);
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).event_id, createdEventId);

      const missing = await fetch(`${baseUrl}/api/events/${prefix}-MISSING`);
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error, "event_not_found");

      const loadStarted = performance.now();
      const loaded = await fetch(`${baseUrl}/internal/evaluation/load`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(evaluation),
      });
      const loadElapsedMs = performance.now() - loadStarted;
      assert.equal(loaded.status, 204);
      const ttl = await pool.query("SELECT hold_ttl_seconds FROM inventory.hold_settings");
      assert.equal(ttl.rows[0].hold_ttl_seconds, evaluation.hold_ttl_seconds);
      assert.ok(loadElapsedMs < 10_000, `21,450 kit seats loaded in ${loadElapsedMs.toFixed(0)}ms (limit 10,000ms)`);
      console.log(`21,450 kit seat IDs loaded in ${loadElapsedMs.toFixed(0)}ms`);
      assert.equal((await fetch(`${baseUrl}/api/events/${createdEventId}`)).status, 404);

      const loadedCounts = await pool.query(
        `SELECT
           (SELECT count(*)::integer FROM inventory.venues) AS venues,
           (SELECT count(*)::integer FROM inventory.sectors) AS sectors,
           (SELECT count(*)::integer FROM inventory.events) AS events,
           (SELECT count(*)::integer FROM inventory.seats) AS seats`,
      );
      assert.deepEqual(loadedCounts.rows[0], { venues: 4, sectors: 13, events: 5, seats: 22650 });
      console.log(`Inventory rows after kit load: venues=4, sectors=13, events=5, seats=${loadedCounts.rows[0].seats}`);

      const heldId = `${evaluation.venues[0].venue_id}-A-01-001`;
      const soldId = `${evaluation.venues[0].venue_id}-A-01-002`;
      await pool.query(
        `UPDATE inventory.seats
         SET status = 'held', held_by = 'preserve-held', hold_until = now() + interval '1 hour'
         WHERE event_id = $1 AND seat_id = $2`,
        [evaluationEventIds[0], heldId],
      );
      await pool.query(
        `UPDATE inventory.seats
         SET status = 'sold', sold_to = 'preserve-sold'
         WHERE event_id = $1 AND seat_id = $2`,
        [evaluationEventIds[0], soldId],
      );

      const repeated = await fetch(`${baseUrl}/internal/evaluation/load`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(evaluation),
      });
      assert.equal(repeated.status, 204);
      const afterRepeat = await pool.query(
        `SELECT seat_id, status, held_by, sold_to
         FROM inventory.seats
         WHERE event_id = $1 AND seat_id = ANY($2::text[])
         ORDER BY seat_id`,
        [evaluationEventIds[0], [heldId, soldId]],
      );
      assert.deepEqual(afterRepeat.rows.map((row) => [row.seat_id, row.status, row.held_by, row.sold_to]), [
        [heldId, "available", null, null],
        [soldId, "available", null, null],
      ]);
      const repeatedCount = await pool.query(
        `SELECT
           (SELECT count(*)::integer FROM inventory.venues) AS venues,
           (SELECT count(*)::integer FROM inventory.sectors) AS sectors,
           (SELECT count(*)::integer FROM inventory.events) AS events,
           (SELECT count(*)::integer FROM inventory.seats) AS seats`,
      );
      assert.deepEqual(repeatedCount.rows[0], { venues: 4, sectors: 13, events: 5, seats: 22650 });
    }, runtimeSettings);

    await withServer(pool, false, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/internal/evaluation/load`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(evaluation),
      });
      assert.equal(response.status, 404);
    });
  } finally {
    await pool.query("DELETE FROM inventory.events WHERE event_id = ANY($1::text[])", [allEventIds]);
    await pool.query("DELETE FROM inventory.sectors WHERE venue_id = ANY($1::text[])", [venueIds]);
    await pool.query("DELETE FROM inventory.venues WHERE venue_id = ANY($1::text[])", [venueIds]);
    await pool.end();
  }
});
