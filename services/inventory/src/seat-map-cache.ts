import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { recordSeatMapCache } from "./metrics.js";
import { getEventSeats } from "./repository.js";

export type SeatMapResult = Awaited<ReturnType<typeof getEventSeats>>;

export const SEAT_MAP_TTL_MS = 2000;

export function seatMapKey(eventId: string, sector: string): string {
  return `inventory:seatmap:${eventId}:${sector}`;
}

// Cache-Aside (ADR-004): Redis only absorbs the read burst on the seat map. Postgres stays the source of truth,
// and any Redis failure falls back to Postgres instead of failing the request. Only found maps are cached,
// so a 404 for a mistyped event never sticks.
export async function readSeatMap(
  redis: Redis | undefined,
  pool: Pool,
  eventId: string,
  sector: string,
  ttlMs = SEAT_MAP_TTL_MS,
): Promise<SeatMapResult> {
  if (!redis) {
    return getEventSeats(pool, eventId, sector);
  }
  const key = seatMapKey(eventId, sector);
  try {
    const cached = await redis.get(key);
    if (cached !== null) {
      recordSeatMapCache("hit");
      return { eventExists: true, sectorExists: true, seats: JSON.parse(cached) as unknown[] };
    }
    recordSeatMapCache("miss");
  } catch {
    recordSeatMapCache("error");
    return getEventSeats(pool, eventId, sector);
  }

  const result = await getEventSeats(pool, eventId, sector);
  if (result.eventExists && result.sectorExists) {
    await redis.set(key, JSON.stringify(result.seats), "PX", ttlMs).catch(() => recordSeatMapCache("error"));
  }
  return result;
}
