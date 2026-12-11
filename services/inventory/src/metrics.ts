import client from "prom-client";
import { poolMetrics } from "./db-pool.js";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });
poolMetrics.forEach((metric) => registry.registerMetric(metric));

export const httpRequests = new client.Counter({
  name: "inventory_http_requests_total",
  help: "HTTP requests handled, by route pattern, method and status.",
  labelNames: ["route", "method", "status"],
  registers: [registry],
});

export const httpDuration = new client.Histogram({
  name: "inventory_http_request_duration_seconds",
  help: "Duration of HTTP requests, by route pattern, method and status.",
  labelNames: ["route", "method", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

export type HoldResult = "won" | "unavailable";

// Hold logic calls recordHold once per request, with the number of seats it tried to hold.
export const holds = new client.Counter({
  name: "inventory_holds_total",
  help: "Seat hold attempts, by result (won or unavailable).",
  labelNames: ["result"],
  registers: [registry],
});

// Start both series at zero so the won/unavailable ratio exists before the first hold.
for (const result of ["won", "unavailable"] satisfies HoldResult[]) {
  holds.labels(result).inc(0);
}

export function recordHold(result: HoldResult, seats = 1): void {
  holds.labels(result).inc(seats);
}

export type SeatMapCacheResult = "hit" | "miss" | "error";

export const seatMapCache = new client.Counter({
  name: "inventory_seat_map_cache_total",
  help: "Seat map reads, by cache result (hit, miss, or error when Redis failed and Postgres answered).",
  labelNames: ["result"],
  registers: [registry],
});

for (const result of ["hit", "miss", "error"] satisfies SeatMapCacheResult[]) {
  seatMapCache.labels(result).inc(0);
}

export function recordSeatMapCache(result: SeatMapCacheResult): void {
  seatMapCache.labels(result).inc();
}

export function observeRequest(route: string, method: string, status: number, seconds: number): void {
  const labels = { route, method, status: String(status) };
  httpRequests.inc(labels);
  httpDuration.observe(labels, seconds);
}
