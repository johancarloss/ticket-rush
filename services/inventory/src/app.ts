import { trace } from "@opentelemetry/api";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { Logger } from "./logger.js";
import {
  createEvent,
  EventAlreadyExistsError,
  getEvent,
  InvalidLoadReferenceError,
  listEvents,
  loadEvaluationData,
  type EvaluationLoadInput,
  type EventInput,
  type SectorInput,
  type VenueInput,
} from "./repository.js";
import { holdSeats, releaseSeats, renewHold, resetHoldsAndSales, sellSeats, type HoldCommand } from "./holds.js";
import { observeRequest, recordHold, registry } from "./metrics.js";
import { readSeatMap } from "./seat-map-cache.js";

type JsonResponse = {
  status: number;
  route: string;
  body?: object;
  headers?: Record<string, string>;
};

export interface InventoryRuntimeSettings {
  holdTtlSeconds: number;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const EVENT_FIELDS = ["event_id", "name", "venue_id", "starts_at"] as const;

function respond(response: ServerResponse, result: JsonResponse): void {
  if (result.status === 204) {
    response.writeHead(204);
    response.end();
    return;
  }
  response.writeHead(result.status, { ...result.headers, "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(result.body ?? {}));
}

function errorResponse(status: number, error: string, message: string, route: string): JsonResponse {
  return { status, route, body: { error, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDateTime(value: unknown): value is string {
  return typeof value === "string" && value.includes("T") && Number.isFinite(Date.parse(value));
}

function parseSector(value: unknown): SectorInput | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sector", "price_cents", "seat_ids"])) {
    return undefined;
  }
  if (
    !nonEmptyString(value.sector)
    || typeof value.price_cents !== "number"
    || !Number.isSafeInteger(value.price_cents)
    || (value.price_cents as number) < 1
    || !Array.isArray(value.seat_ids)
    || value.seat_ids.length === 0
    || !value.seat_ids.every(nonEmptyString)
  ) {
    return undefined;
  }
  return {
    sector: value.sector,
    price_cents: value.price_cents as number,
    seat_ids: value.seat_ids,
  };
}

function parseEventFields(value: Record<string, unknown>): Omit<EventInput, "sectors"> | undefined {
  if (
    !hasOnlyKeys(value, EVENT_FIELDS)
    || !nonEmptyString(value.event_id)
    || !nonEmptyString(value.name)
    || !nonEmptyString(value.venue_id)
    || !isDateTime(value.starts_at)
  ) {
    return undefined;
  }
  return {
    event_id: value.event_id,
    name: value.name,
    venue_id: value.venue_id,
    starts_at: value.starts_at,
  };
}

function parseCreateEvent(value: unknown): EventInput | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, [...EVENT_FIELDS, "sectors"])) {
    return undefined;
  }
  const event = parseEventFields({
    event_id: value.event_id,
    name: value.name,
    venue_id: value.venue_id,
    starts_at: value.starts_at,
  });
  if (!event || !Array.isArray(value.sectors) || value.sectors.length === 0) {
    return undefined;
  }
  const sectors = value.sectors.map(parseSector);
  if (
    sectors.some((sector) => sector === undefined)
    || new Set((sectors as SectorInput[]).map((sector) => sector.sector)).size !== sectors.length
  ) {
    return undefined;
  }
  return { ...event, sectors: sectors as SectorInput[] };
}

function parseVenue(value: unknown): VenueInput | undefined {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, ["venue_id", "name", "sectors"])
    || !nonEmptyString(value.venue_id)
    || !nonEmptyString(value.name)
    || !Array.isArray(value.sectors)
    || value.sectors.length === 0
  ) {
    return undefined;
  }
  const sectors = value.sectors.map(parseSector);
  if (
    sectors.some((sector) => sector === undefined)
    || new Set((sectors as SectorInput[]).map((sector) => sector.sector)).size !== sectors.length
  ) {
    return undefined;
  }
  return { venue_id: value.venue_id, name: value.name, sectors: sectors as SectorInput[] };
}

function parseEvaluationLoad(value: unknown): EvaluationLoadInput | undefined {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, ["hold_ttl_seconds", "venues", "events"])
    || typeof value.hold_ttl_seconds !== "number"
    || !Number.isInteger(value.hold_ttl_seconds)
    || (value.hold_ttl_seconds as number) < 1
    || (value.hold_ttl_seconds as number) > 3600
    || !Array.isArray(value.venues)
    || value.venues.length === 0
    || !Array.isArray(value.events)
    || value.events.length === 0
  ) {
    return undefined;
  }

  const venues = value.venues.map(parseVenue);
  const events = value.events.map((candidate) =>
    isRecord(candidate) ? parseEventFields(candidate) : undefined);
  if (
    venues.some((venue) => venue === undefined)
    || events.some((event) => event === undefined)
    || new Set((venues as VenueInput[]).map((venue) => venue.venue_id)).size !== venues.length
    || new Set((events as EvaluationLoadInput["events"]).map((event) => event.event_id)).size !== events.length
  ) {
    return undefined;
  }
  return {
    hold_ttl_seconds: value.hold_ttl_seconds as number,
    venues: venues as VenueInput[],
    events: events as EvaluationLoadInput["events"],
  };
}

function parseHoldCommand(value: unknown): HoldCommand | undefined {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, ["event_id", "buyer_id", "seat_ids"])
    || !nonEmptyString(value.event_id)
    || !nonEmptyString(value.buyer_id)
    || !Array.isArray(value.seat_ids)
    || value.seat_ids.length === 0
    || !value.seat_ids.every(nonEmptyString)
  ) {
    return undefined;
  }
  return { event_id: value.event_id, buyer_id: value.buyer_id, seat_ids: value.seat_ids };
}

const HOLD_ROUTES = new Set([
  "/internal/holds",
  "/internal/holds/renew",
  "/internal/holds/sell",
  "/internal/holds/release",
]);

function conflict(route: string, error: string, seatIds: string[]): JsonResponse {
  const messages: Record<string, string> = {
    seat_unavailable: "one or more seats are unavailable",
    hold_owned_by_other: "hold belongs to another buyer",
    seat_already_sold: "seat was already sold",
  };
  return { status: 409, route, body: { error, message: messages[error] ?? error, seat_ids: seatIds } };
}

async function handleHoldOperation(
  request: IncomingMessage,
  route: string,
  pool: Pool,
  runtimeSettings: InventoryRuntimeSettings,
): Promise<JsonResponse> {
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return errorResponse(400, "invalid_request", "request body must be valid JSON", route);
  }
  const command = parseHoldCommand(body);
  if (!command) {
    return errorResponse(400, "invalid_request", "request body does not match the seat request schema", route);
  }

  if (route === "/internal/holds") {
    const outcome = await holdSeats(pool, command, runtimeSettings.holdTtlSeconds);
    const requestedSeats = new Set(command.seat_ids).size;
    recordHold(outcome.ok ? "won" : "unavailable", requestedSeats);
    if (!outcome.ok) {
      return conflict(route, outcome.error, outcome.seat_ids);
    }
    return {
      status: 200,
      route,
      headers: outcome.replayed ? { "idempotent-replayed": "true" } : undefined,
      body: { event_id: command.event_id, buyer_id: command.buyer_id, seats: outcome.seats },
    };
  }
  if (route === "/internal/holds/renew") {
    const outcome = await renewHold(pool, command, runtimeSettings.holdTtlSeconds);
    if (!outcome.ok) {
      return conflict(route, outcome.error, outcome.seat_ids);
    }
    return { status: 200, route, body: { event_id: command.event_id, buyer_id: command.buyer_id, seats: outcome.seats } };
  }
  if (route === "/internal/holds/sell") {
    const outcome = await sellSeats(pool, command);
    return outcome.ok
      ? { status: 200, route, body: { seats: outcome.seats } }
      : conflict(route, outcome.error, outcome.seat_ids);
  }
  const outcome = await releaseSeats(pool, command);
  return outcome.ok
    ? { status: 200, route, body: { seat_ids: outcome.seat_ids } }
    : conflict(route, outcome.error, outcome.seat_ids);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new SyntaxError("request body is too large");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function forbidden(): JsonResponse {
  return errorResponse(403, "forbidden", "only organizers can create events", "/api/events");
}

function routeForRequest(method: string, pathname: string): string {
  if (method === "GET" && pathname === "/health") {
    return "/health";
  }
  if ((method === "GET" || method === "POST") && pathname === "/api/events") {
    return "/api/events";
  }
  if (method === "GET" && /^\/api\/events\/[^/]+\/seats$/.test(pathname)) {
    return "/api/events/{event_id}/seats";
  }
  if (method === "GET" && /^\/api\/events\/[^/]+$/.test(pathname)) {
    return "/api/events/{id}";
  }
  if (method === "POST" && pathname === "/internal/evaluation/load") {
    return "/internal/evaluation/load";
  }
  if (method === "POST" && pathname === "/internal/evaluation/reset") {
    return "/internal/evaluation/reset";
  }
  if (method === "POST" && HOLD_ROUTES.has(pathname)) {
    return pathname;
  }
  return "unmatched";
}

function nameActiveSpan(method: string, route: string): void {
  const span = trace.getActiveSpan();
  span?.setAttribute("http.route", route);
  span?.updateName(`${method} ${route}`);
}

async function handle(
  request: IncomingMessage,
  pathname: string,
  searchParams: URLSearchParams,
  pool: Pool,
  evaluationMode: boolean,
  runtimeSettings: InventoryRuntimeSettings,
  redis: Redis | undefined,
): Promise<JsonResponse> {
  if (request.method === "GET" && pathname === "/health") {
    return { status: 200, route: "/health", body: { status: "ok" } };
  }

  if (request.method === "GET" && pathname === "/api/events") {
    const events = await listEvents(pool);
    return { status: 200, route: "/api/events", body: { events } };
  }

  if (request.method === "POST" && pathname === "/api/events") {
    const roles = request.headers["x-user-roles"];
    const roleList = typeof roles === "string" ? roles.split(",").map((role) => role.trim()) : [];
    if (!roleList.includes("organizer")) {
      request.resume();
      return forbidden();
    }
    let body: unknown;
    try {
      body = await readJson(request);
    } catch {
      return errorResponse(400, "invalid_request", "request body must be valid JSON", "/api/events");
    }
    const event = parseCreateEvent(body);
    if (!event) {
      return errorResponse(400, "invalid_request", "request body does not match CreateEventRequest", "/api/events");
    }
    try {
      await createEvent(pool, event);
    } catch (error) {
      if (error instanceof EventAlreadyExistsError) {
        return errorResponse(409, "event_already_exists", error.message, "/api/events");
      }
      if (error instanceof InvalidLoadReferenceError) {
        return errorResponse(400, "invalid_request", error.message, "/api/events");
      }
      throw error;
    }
    return {
      status: 201,
      route: "/api/events",
      body: {
        event_id: event.event_id,
        name: event.name,
        venue_id: event.venue_id,
        starts_at: event.starts_at,
      },
    };
  }

  const seatsMatch = pathname.match(/^\/api\/events\/([^/]+)\/seats$/);
  if (request.method === "GET" && seatsMatch) {
    const eventId = decodeURIComponent(seatsMatch[1]);
    const sector = searchParams.get("sector");
    if (!sector) {
      return errorResponse(400, "invalid_request", "sector query parameter is required", "/api/events/{event_id}/seats");
    }
    const result = await readSeatMap(redis, pool, eventId, sector);
    if (!result.eventExists) {
      return errorResponse(404, "event_not_found", `event ${eventId} not found`, "/api/events/{event_id}/seats");
    }
    if (!result.sectorExists) {
      return errorResponse(
        404,
        "sector_not_found",
        `sector ${sector} not found for event ${eventId}`,
        "/api/events/{event_id}/seats",
      );
    }
    return { status: 200, route: "/api/events/{event_id}/seats", body: { seats: result.seats } };
  }

  const eventMatch = pathname.match(/^\/api\/events\/([^/]+)$/);
  if (request.method === "GET" && eventMatch) {
    const eventId = decodeURIComponent(eventMatch[1]);
    const event = await getEvent(pool, eventId);
    if (!event) {
      return errorResponse(404, "event_not_found", `event ${eventId} not found`, "/api/events/{id}");
    }
    return { status: 200, route: "/api/events/{id}", body: event };
  }

  if (request.method === "POST" && pathname === "/internal/evaluation/load") {
    if (!evaluationMode) {
      request.resume();
      return errorResponse(404, "not_found", "route not available", "/internal/evaluation/load");
    }
    let body: unknown;
    try {
      body = await readJson(request);
    } catch {
      return errorResponse(
        400,
        "invalid_request",
        "request body must be valid JSON",
        "/internal/evaluation/load",
      );
    }
    const load = parseEvaluationLoad(body);
    if (!load) {
      return errorResponse(
        400,
        "invalid_request",
        "request body does not match EvaluationLoadRequest",
        "/internal/evaluation/load",
      );
    }
    try {
      await loadEvaluationData(pool, load);
    } catch (error) {
      if (error instanceof InvalidLoadReferenceError) {
        return errorResponse(400, "invalid_request", error.message, "/internal/evaluation/load");
      }
      throw error;
    }
    runtimeSettings.holdTtlSeconds = load.hold_ttl_seconds;
    return { status: 204, route: "/internal/evaluation/load" };
  }

  if (request.method === "POST" && HOLD_ROUTES.has(pathname)) {
    return handleHoldOperation(request, pathname, pool, runtimeSettings);
  }

  if (request.method === "POST" && pathname === "/internal/evaluation/reset") {
    request.resume();
    if (!evaluationMode) {
      return errorResponse(404, "not_found", "route not available", "/internal/evaluation/reset");
    }
    await resetHoldsAndSales(pool);
    return { status: 204, route: "/internal/evaluation/reset" };
  }

  request.resume();
  return errorResponse(404, "not_found", "route not found", "unmatched");
}

async function serveMetrics(response: ServerResponse, logger: Logger): Promise<void> {
  try {
    const body = await registry.metrics();
    response.writeHead(200, { "content-type": registry.contentType });
    response.end(body);
  } catch (error) {
    logger.error("metrics collection failed", { error: error instanceof Error ? error.message : String(error) });
    response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    response.end("metrics unavailable");
  }
}

export function createAppServer(
  logger: Logger,
  pool: Pool,
  options: {
    evaluationMode?: boolean;
    holdTtlSeconds?: number;
    runtimeSettings?: InventoryRuntimeSettings;
    redis?: Redis;
  } = {},
): Server {
  const runtimeSettings = options.runtimeSettings ?? {
    holdTtlSeconds: options.holdTtlSeconds ?? 300,
  };
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "UNKNOWN";
    if (method === "GET" && url.pathname === "/metrics") {
      void serveMetrics(response, logger);
      return;
    }

    const startedAt = process.hrtime.bigint();
    let resultRoute = routeForRequest(method, url.pathname);
    let resultStatus = 500;
    response.once("finish", () => {
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      observeRequest(resultRoute, method, resultStatus, seconds);
    });

    void (async () => {
      const result = await handle(
        request,
        url.pathname,
        url.searchParams,
        pool,
        options.evaluationMode ?? false,
        runtimeSettings,
        options.redis,
      );
      resultRoute = result.route;
      resultStatus = result.status;
      nameActiveSpan(method, result.route);
      logger.info("http request handled", {
        method,
        route: result.route,
        status: result.status,
      });
      respond(response, result);
    })().catch((error: unknown) => {
      nameActiveSpan(method, resultRoute);
      logger.error("http request failed", {
        method,
        route: resultRoute,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!response.headersSent) {
        respond(response, errorResponse(500, "internal_error", "an internal error occurred", resultRoute));
      } else {
        response.destroy();
      }
    });
  });
}
