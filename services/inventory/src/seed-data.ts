import type { Pool } from "pg";
import {
  insertSeatRows,
  rowsForEvent,
  upsertVenueAndSectors,
  type EventInput,
  type VenueInput,
} from "./repository.js";

export async function ensureBotSeed(pool: Pool): Promise<void> {
  const venue: VenueInput = {
    venue_id: "BOTS",
    name: "Local de teste dos bots",
    sectors: [{
      sector: "A",
      price_cents: 45000,
      seat_ids: Array.from({ length: 500 }, (_, index) => {
        const row = String(Math.floor(index / 100) + 1).padStart(2, "0");
        const number = String((index % 100) + 1).padStart(3, "0");
        return `BOTS-A-${row}-${number}`;
      }),
    }],
  };
  const event: Omit<EventInput, "sectors"> = {
    event_id: "BOTS-TEST-500",
    name: "Evento de teste dos bots (500 assentos)",
    venue_id: venue.venue_id,
    starts_at: "2030-01-01T00:00:00Z",
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await upsertVenueAndSectors(client, venue);
    await client.query(
      `INSERT INTO inventory.events (event_id, name, venue_id, starts_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO UPDATE
         SET name = EXCLUDED.name, starts_at = EXCLUDED.starts_at
       WHERE inventory.events.venue_id = EXCLUDED.venue_id`,
      [event.event_id, event.name, event.venue_id, event.starts_at],
    );
    await insertSeatRows(client, rowsForEvent(event, [venue]));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
