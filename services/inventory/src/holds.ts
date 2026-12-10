import type { Pool } from "pg";

export interface HoldCommand {
  event_id: string;
  buyer_id: string;
  seat_ids: string[];
}

export interface HeldSeat {
  seat_id: string;
  price_cents: number;
}

export type ConflictCode = "seat_unavailable" | "hold_owned_by_other" | "seat_already_sold";

export type HoldOutcome =
  | { ok: true; seats: HeldSeat[]; replayed: boolean }
  | { ok: false; error: ConflictCode; seat_ids: string[] };

export type SellOutcome =
  | { ok: true; seats: { seat_id: string; buyer_id: string }[] }
  | { ok: false; error: ConflictCode; seat_ids: string[] };

export type ReleaseOutcome =
  | { ok: true; seat_ids: string[] }
  | { ok: false; error: ConflictCode; seat_ids: string[] };

interface LockedSeatRow {
  seat_id: string;
  status: "available" | "held" | "sold";
  held_by: string | null;
  hold_live: boolean;
  sold_to: string | null;
  price_cents: string | number;
  changed: boolean;
}

// Every operation below is a single statement: the CTE locks the requested rows in seat_id order (so two
// multi-seat requests never deadlock), decides whether ALL of them are eligible, and only then updates.
// One round trip, all-or-nothing, and the final word stays with Postgres (ADR-004).
const LOCK_REQUESTED = `
  locked AS (
    SELECT seat_id, status, held_by, hold_until, sold_to, price_cents
      FROM inventory.seats
     WHERE event_id = $1 AND seat_id = ANY($2::text[])
     ORDER BY seat_id
       FOR UPDATE
  )`;

const HOLD_SQL = `
  WITH ${LOCK_REQUESTED},
  verdict AS (
    SELECT count(*) = cardinality($2::text[])
           AND bool_and(
             status = 'available'
             OR (status = 'held' AND (hold_until <= now() OR held_by = $3))
           ) AS all_ok
      FROM locked
  ),
  applied AS (
    UPDATE inventory.seats s
       SET status = 'held',
           held_by = $3,
           hold_until = CASE
             WHEN l.status = 'held' AND l.held_by = $3 AND l.hold_until > now() THEN l.hold_until
             ELSE now() + make_interval(secs => coalesce((SELECT hold_ttl_seconds FROM inventory.hold_settings), $4))
           END
      FROM locked l, verdict v
     WHERE v.all_ok AND s.event_id = $1 AND s.seat_id = l.seat_id
    RETURNING s.seat_id
  )
  -- Data-modifying CTEs always run; the rows below are the state BEFORE the update, used to explain refusals
  -- and to recognise a replay.
  SELECT l.seat_id, l.status, l.held_by, l.hold_until > now() AS hold_live, l.sold_to, l.price_cents,
         coalesce((SELECT all_ok FROM verdict), false) AS changed
    FROM locked l
   ORDER BY l.seat_id`;

const RENEW_SQL = `
  WITH ${LOCK_REQUESTED},
  verdict AS (
    SELECT count(*) = cardinality($2::text[]) AND bool_and(status = 'held' AND held_by = $3) AS all_ok
      FROM locked
  ),
  applied AS (
    UPDATE inventory.seats s
       SET hold_until = now() + make_interval(secs => coalesce((SELECT hold_ttl_seconds FROM inventory.hold_settings), $4))
      FROM locked l, verdict v
     WHERE v.all_ok AND s.event_id = $1 AND s.seat_id = l.seat_id
    RETURNING s.seat_id
  )
  SELECT l.seat_id, l.status, l.held_by, l.hold_until > now() AS hold_live, l.sold_to, l.price_cents,
         coalesce((SELECT all_ok FROM verdict), false) AS changed
    FROM locked l
   ORDER BY l.seat_id`;

const SELL_SQL = `
  WITH ${LOCK_REQUESTED},
  verdict AS (
    SELECT count(*) = cardinality($2::text[])
           AND bool_and((status = 'held' AND held_by = $3) OR (status = 'sold' AND sold_to = $3)) AS all_ok
      FROM locked
  ),
  applied AS (
    UPDATE inventory.seats s
       SET status = 'sold', sold_to = $3, held_by = NULL, hold_until = NULL
      FROM locked l, verdict v
     WHERE v.all_ok AND l.status = 'held' AND s.event_id = $1 AND s.seat_id = l.seat_id
    RETURNING s.seat_id
  )
  SELECT l.seat_id, l.status, l.held_by, l.hold_until > now() AS hold_live, l.sold_to, l.price_cents,
         coalesce((SELECT all_ok FROM verdict), false) AS changed
    FROM locked l
   ORDER BY l.seat_id`;

// Release is a compensation: it frees whatever this buyer still holds and treats anything else as already
// released, so SAGA retries succeed. Only a seat already sold blocks it, because selling is irreversible here.
const RELEASE_SQL = `
  WITH ${LOCK_REQUESTED},
  verdict AS (
    SELECT coalesce(bool_and(status <> 'sold'), true) AS all_ok FROM locked
  ),
  applied AS (
    UPDATE inventory.seats s
       SET status = 'available', held_by = NULL, hold_until = NULL
      FROM locked l, verdict v
     WHERE v.all_ok AND l.status = 'held' AND l.held_by = $3 AND s.event_id = $1 AND s.seat_id = l.seat_id
    RETURNING s.seat_id
  )
  SELECT l.seat_id, l.status, l.held_by, l.hold_until > now() AS hold_live, l.sold_to, l.price_cents,
         coalesce((SELECT all_ok FROM verdict), false) AS changed
    FROM locked l
   ORDER BY l.seat_id`;

function uniqueSeatIds(seatIds: string[]): string[] {
  return [...new Set(seatIds)].sort();
}

function missingSeats(requested: string[], rows: LockedSeatRow[]): string[] {
  const found = new Set(rows.map((row) => row.seat_id));
  return requested.filter((seatId) => !found.has(seatId));
}

// Picks the most specific reason, in the order the buyer can act on it: sold is final, a live hold of
// someone else may still expire, and everything else (missing seat, expired hold of another buyer) is
// simply unavailable.
function classifyConflict(requested: string[], rows: LockedSeatRow[], buyerId: string, operation: "hold" | "renew" | "sell"): {
  error: ConflictCode;
  seat_ids: string[];
} {
  const missing = missingSeats(requested, rows);
  if (missing.length > 0) {
    return { error: "seat_unavailable", seat_ids: missing };
  }
  const sold = rows.filter((row) => row.status === "sold" && !(operation === "sell" && row.sold_to === buyerId));
  if (sold.length > 0) {
    return { error: "seat_already_sold", seat_ids: sold.map((row) => row.seat_id) };
  }
  if (operation === "hold") {
    const taken = rows.filter((row) => row.status === "held" && row.held_by !== buyerId && row.hold_live);
    return { error: "seat_unavailable", seat_ids: taken.map((row) => row.seat_id) };
  }
  const notOwned = rows.filter((row) => !(row.status === "held" && row.held_by === buyerId)
    && !(operation === "sell" && row.status === "sold" && row.sold_to === buyerId));
  const ownedByOther = notOwned.filter((row) => row.status === "held");
  if (ownedByOther.length > 0) {
    return { error: "hold_owned_by_other", seat_ids: ownedByOther.map((row) => row.seat_id) };
  }
  return { error: "seat_unavailable", seat_ids: notOwned.map((row) => row.seat_id) };
}

async function run(pool: Pool, sql: string, command: HoldCommand, ttlSeconds?: number): Promise<{
  requested: string[];
  rows: LockedSeatRow[];
  applied: boolean;
}> {
  const requested = uniqueSeatIds(command.seat_ids);
  const params: unknown[] = [command.event_id, requested, command.buyer_id];
  if (ttlSeconds !== undefined) {
    params.push(ttlSeconds);
  }
  const result = await pool.query<LockedSeatRow>(sql, params);
  const rows = result.rows;
  const applied = rows.length === requested.length && rows.length > 0 && rows.every((row) => row.changed);
  return { requested, rows, applied };
}

function priced(rows: LockedSeatRow[]): HeldSeat[] {
  return rows.map((row) => ({ seat_id: row.seat_id, price_cents: Number(row.price_cents) }));
}

export async function holdSeats(pool: Pool, command: HoldCommand, ttlSeconds: number): Promise<HoldOutcome> {
  const { requested, rows, applied } = await run(pool, HOLD_SQL, command, ttlSeconds);
  if (!applied) {
    return { ok: false, ...classifyConflict(requested, rows, command.buyer_id, "hold") };
  }
  const replayed = rows.every((row) => row.status === "held" && row.held_by === command.buyer_id && row.hold_live);
  return { ok: true, seats: priced(rows), replayed };
}

export async function renewHold(pool: Pool, command: HoldCommand, ttlSeconds: number): Promise<HoldOutcome> {
  const { requested, rows, applied } = await run(pool, RENEW_SQL, command, ttlSeconds);
  if (!applied) {
    return { ok: false, ...classifyConflict(requested, rows, command.buyer_id, "renew") };
  }
  return { ok: true, seats: priced(rows), replayed: false };
}

export async function sellSeats(pool: Pool, command: HoldCommand): Promise<SellOutcome> {
  const { requested, rows, applied } = await run(pool, SELL_SQL, command);
  if (!applied) {
    return { ok: false, ...classifyConflict(requested, rows, command.buyer_id, "sell") };
  }
  return { ok: true, seats: rows.map((row) => ({ seat_id: row.seat_id, buyer_id: command.buyer_id })) };
}

export async function releaseSeats(pool: Pool, command: HoldCommand): Promise<ReleaseOutcome> {
  const { requested, rows } = await run(pool, RELEASE_SQL, command);
  const sold = rows.filter((row) => row.status === "sold");
  if (sold.length > 0) {
    return { ok: false, error: "seat_already_sold", seat_ids: sold.map((row) => row.seat_id) };
  }
  const found = new Set(rows.map((row) => row.seat_id));
  return { ok: true, seat_ids: requested.filter((seatId) => found.has(seatId)) };
}

export async function resetHoldsAndSales(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE inventory.seats
        SET status = 'available', held_by = NULL, hold_until = NULL, sold_to = NULL
      WHERE status <> 'available'`,
  );
}
