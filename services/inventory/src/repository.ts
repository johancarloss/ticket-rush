import type { Pool, PoolClient } from "pg";

export interface SectorInput {
  sector: string;
  price_cents: number;
  seat_ids: string[];
}

export interface EventInput {
  event_id: string;
  name: string;
  venue_id: string;
  starts_at: string;
  sectors: SectorInput[];
}

export interface VenueInput {
  venue_id: string;
  name: string;
  sectors: SectorInput[];
}

export interface EvaluationLoadInput {
  hold_ttl_seconds: number;
  venues: VenueInput[];
  events: Omit<EventInput, "sectors">[];
}

interface SeatRow {
  event_id: string;
  venue_id: string;
  seat_id: string;
  sector: string;
  row_label: string;
  seat_number: number;
  price_cents: number;
}

export interface EventRecord {
  event_id: string;
  name: string;
  venue_id: string;
  starts_at: Date | string;
}

export class EventAlreadyExistsError extends Error {}
export class InvalidLoadReferenceError extends Error {}

const INSERT_BATCH_SIZE = 500;
const SEAT_COLUMNS = [
  "event_id",
  "venue_id",
  "seat_id",
  "sector",
  "row_label",
  "seat_number",
  "price_cents",
] as const;

function extractSeatPosition(seatId: string): {
  venueId: string;
  sector: string;
  rowLabel: string;
  seatNumber: number;
} {
  const match = seatId.match(/^(.+)-([^-]+)-([0-9]+)-([0-9]+)$/);
  if (!match) {
    throw new InvalidLoadReferenceError(`seat_id ${seatId} does not encode venue, sector, row and number`);
  }

  const [, venueId, sector, rowLabel, seatNumberText] = match;
  const seatNumber = Number(seatNumberText);
  if (!venueId || !sector || !rowLabel || !Number.isSafeInteger(seatNumber) || seatNumber > 2_147_483_647) {
    throw new InvalidLoadReferenceError(`seat_id ${seatId} has invalid position components`);
  }

  return { venueId, sector, rowLabel, seatNumber };
}

export function rowsForEvent(event: Omit<EventInput, "sectors">, venues: VenueInput[]): SeatRow[] {
  const venue = venues.find((candidate) => candidate.venue_id === event.venue_id);
  if (!venue) {
    throw new InvalidLoadReferenceError(`event ${event.event_id} references unknown venue ${event.venue_id}`);
  }

  const rows: SeatRow[] = [];
  const seenSeatIds = new Set<string>();
  const seenPositions = new Set<string>();
  for (const sector of venue.sectors) {
    for (const seatId of sector.seat_ids) {
      if (seenSeatIds.has(seatId)) {
        throw new InvalidLoadReferenceError(`seat_id ${seatId} appears more than once for event ${event.event_id}`);
      }
      seenSeatIds.add(seatId);

      const position = extractSeatPosition(seatId);
      if (position.venueId !== event.venue_id || position.sector !== sector.sector) {
        throw new InvalidLoadReferenceError(
          `seat_id ${seatId} does not match venue ${event.venue_id} and sector ${sector.sector}`,
        );
      }
      const positionKey = `${position.sector}\u0000${position.rowLabel}\u0000${position.seatNumber}`;
      if (seenPositions.has(positionKey)) {
        throw new InvalidLoadReferenceError(`seat position is duplicated for event ${event.event_id}`);
      }
      seenPositions.add(positionKey);
      rows.push({
        event_id: event.event_id,
        venue_id: event.venue_id,
        seat_id: seatId,
        sector: sector.sector,
        row_label: position.rowLabel,
        seat_number: position.seatNumber,
        price_cents: sector.price_cents,
      });
    }
  }
  return rows;
}

export async function insertSeatRows(client: PoolClient, rows: SeatRow[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + INSERT_BATCH_SIZE);
    const values: unknown[] = [];
    const placeholders = batch.map((row, rowIndex) => {
      const rowValues = SEAT_COLUMNS.map((column) => row[column]);
      values.push(...rowValues);
      const firstParameter = rowIndex * SEAT_COLUMNS.length + 1;
      return `(${rowValues.map((_, columnIndex) => `$${firstParameter + columnIndex}`).join(", ")}, 'available')`;
    });
    await client.query(
      `INSERT INTO inventory.seats (${SEAT_COLUMNS.join(", ")}, status)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT (event_id, seat_id) DO NOTHING`,
      values,
    );
  }
}

export async function upsertVenueAndSectors(client: PoolClient, venue: VenueInput): Promise<void> {
  await client.query(
    `INSERT INTO inventory.venues (venue_id, name)
     VALUES ($1, $2)
     ON CONFLICT (venue_id) DO UPDATE SET name = EXCLUDED.name`,
    [venue.venue_id, venue.name],
  );
  for (const sector of venue.sectors) {
    await client.query(
      `INSERT INTO inventory.sectors (venue_id, sector, price_cents)
       VALUES ($1, $2, $3)
       ON CONFLICT (venue_id, sector) DO UPDATE SET price_cents = EXCLUDED.price_cents`,
      [venue.venue_id, sector.sector, sector.price_cents],
    );
  }
}

export async function listEvents(pool: Pool): Promise<EventRecord[]> {
  const result = await pool.query(
    `SELECT event_id, name, venue_id, starts_at
     FROM inventory.events
     ORDER BY starts_at, event_id`,
  );
  return result.rows as EventRecord[];
}

export async function getEvent(pool: Pool, eventId: string): Promise<EventRecord | undefined> {
  const result = await pool.query(
    `SELECT event_id, name, venue_id, starts_at
     FROM inventory.events
     WHERE event_id = $1`,
    [eventId],
  );
  return result.rows[0] as EventRecord | undefined;
}

export async function getEventSeats(
  pool: Pool,
  eventId: string,
  sector: string,
): Promise<{ eventExists: boolean; sectorExists: boolean; seats: unknown[] }> {
  const event = await pool.query(
    `SELECT e.event_id,
            EXISTS (
              SELECT 1 FROM inventory.sectors s
              WHERE s.venue_id = e.venue_id AND s.sector = $2
            ) AS sector_exists
     FROM inventory.events e
     WHERE e.event_id = $1`,
    [eventId, sector],
  );
  if (event.rowCount === 0) {
    return { eventExists: false, sectorExists: false, seats: [] };
  }
  if (!event.rows[0].sector_exists) {
    return { eventExists: true, sectorExists: false, seats: [] };
  }

  const result = await pool.query(
    `SELECT seat_id,
            CASE
              WHEN status = 'held' AND hold_until <= now() THEN 'available'
              ELSE status
            END AS status
     FROM inventory.seats
     WHERE event_id = $1 AND sector = $2
     ORDER BY row_label, seat_number`,
    [eventId, sector],
  );
  return { eventExists: true, sectorExists: true, seats: result.rows };
}

export async function createEvent(pool: Pool, event: EventInput): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const venue: VenueInput = {
      venue_id: event.venue_id,
      name: event.venue_id,
      sectors: event.sectors,
    };
    await upsertVenueAndSectors(client, venue);
    await client.query(
      `INSERT INTO inventory.events (event_id, name, venue_id, starts_at)
       VALUES ($1, $2, $3, $4)`,
      [event.event_id, event.name, event.venue_id, event.starts_at],
    );
    await insertSeatRows(client, rowsForEvent(event, [venue]));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new EventAlreadyExistsError(`event ${event.event_id} already exists`);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function loadEvaluationData(pool: Pool, input: EvaluationLoadInput): Promise<void> {
  const eventRows = input.events.flatMap((event) => rowsForEvent(event, input.venues));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM inventory.events");
    await client.query("DELETE FROM inventory.sectors");
    await client.query("DELETE FROM inventory.venues");

    for (const venue of input.venues) {
      await upsertVenueAndSectors(client, venue);
    }

    for (const event of input.events) {
      await client.query(
        `INSERT INTO inventory.events (event_id, name, venue_id, starts_at)
         VALUES ($1, $2, $3, $4)`,
        [event.event_id, event.name, event.venue_id, event.starts_at],
      );
    }
    await insertSeatRows(client, eventRows);
    await client.query(
      `INSERT INTO inventory.hold_settings (singleton, hold_ttl_seconds)
       VALUES (true, $1)
       ON CONFLICT (singleton) DO UPDATE SET hold_ttl_seconds = EXCLUDED.hold_ttl_seconds`,
      [input.hold_ttl_seconds],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
