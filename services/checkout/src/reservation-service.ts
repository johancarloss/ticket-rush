import { UpstreamHttpError } from "./clients/http.js";
import type { InventoryClient } from "./clients/inventory.js";
import type { Logger } from "./logger.js";
import {
  MAX_SEATS_PER_BUYER_PER_EVENT,
  toPublicOrderDto,
  type OrderRecord,
  type OrderRepository,
} from "./orders-repository.js";
import { isReservationExpired } from "./state-machine.js";

export interface HttpOutcome {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ReserveOrderRequestContext {
  authenticatedUserId: string;
  authorizationHeader?: string;
  idempotencyKey?: string;
  rawBody: unknown;
  forwardHeaders?: Record<string, string>;
}

export interface ReservationServiceOptions {
  orderRepository: OrderRepository;
  inventoryClient: InventoryClient;
  logger: Logger;
  evaluationMode: boolean;
  holdTtlSeconds: number;
  waitInFlightMs?: number;
}

interface ParsedCreateOrderBody {
  eventId: string;
  seatIds: string[];
  bodyUserId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractEmailFromBearerJwt(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice("Bearer ".length).trim();
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(json) as unknown;
    if (isPlainObject(payload) && typeof payload.email === "string" && payload.email.includes("@")) {
      return payload.email.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function parseCreateOrderBody(rawBody: unknown): ParsedCreateOrderBody | HttpOutcome {
  if (!isPlainObject(rawBody)) {
    return {
      status: 400,
      body: { error: "invalid_request", message: "request body must be a JSON object" },
    };
  }

  const allowedKeys = new Set(["event_id", "seat_ids", "user_id"]);
  for (const key of Object.keys(rawBody)) {
    if (!allowedKeys.has(key)) {
      return {
        status: 400,
        body: { error: "invalid_request", message: `unexpected field ${key}` },
      };
    }
  }

  const eventId = typeof rawBody.event_id === "string" ? rawBody.event_id.trim() : "";
  if (!eventId) {
    return {
      status: 400,
      body: { error: "invalid_request", message: "event_id must be a non-empty string" },
    };
  }

  if (!Array.isArray(rawBody.seat_ids) || rawBody.seat_ids.length === 0) {
    return {
      status: 400,
      body: { error: "invalid_request", message: "seat_ids must contain at least one seat" },
    };
  }

  const seatIds: string[] = [];
  const seen = new Set<string>();
  for (const item of rawBody.seat_ids) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return {
        status: 400,
        body: { error: "invalid_request", message: "each seat_id must be a non-empty string" },
      };
    }
    const trimmed = item.trim();
    if (seen.has(trimmed)) {
      return {
        status: 400,
        body: { error: "invalid_request", message: "seat_ids must not contain duplicates" },
      };
    }
    seen.add(trimmed);
    seatIds.push(trimmed);
  }

  let bodyUserId: string | undefined;
  if (rawBody.user_id !== undefined) {
    if (typeof rawBody.user_id !== "string" || rawBody.user_id.trim().length === 0) {
      return {
        status: 400,
        body: { error: "invalid_request", message: "user_id must be a non-empty string when provided" },
      };
    }
    bodyUserId = rawBody.user_id.trim();
  }

  return { eventId, seatIds, bodyUserId };
}

function buildRequestFingerprint(eventId: string, seatIds: string[]): string {
  return JSON.stringify({
    event_id: eventId,
    seat_ids: [...seatIds].sort(),
  });
}

function isPendingClaim(order: OrderRecord): boolean {
  return order.status === "RESERVED" && !order.held && !isReservationExpired(order);
}

function replaySettledOrder(order: OrderRecord): HttpOutcome {
  if (order.held) {
    return {
      status: 200,
      headers: { "idempotent-replayed": "true" },
      body: toPublicOrderDto(order) as unknown as Record<string, unknown>,
    };
  }

  if (order.status === "CANCELLED" && order.cancelReason === "seat_limit") {
    return {
      status: 422,
      headers: { "idempotent-replayed": "true" },
      body: {
        error: "seat_limit",
        message: `buyer cannot hold or buy more than ${MAX_SEATS_PER_BUYER_PER_EVENT} seats for event ${order.eventId}`,
      },
    };
  }

  return {
    status: 409,
    headers: { "idempotent-replayed": "true" },
    body: {
      error: "seat_unavailable",
      message: "one or more requested seats are not available",
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ReservationService {
  private readonly orderRepository: OrderRepository;
  private readonly inventoryClient: InventoryClient;
  private readonly logger: Logger;
  private readonly evaluationMode: boolean;
  private readonly holdTtlSeconds: number;
  private readonly waitInFlightMs: number;

  constructor(options: ReservationServiceOptions) {
    this.orderRepository = options.orderRepository;
    this.inventoryClient = options.inventoryClient;
    this.logger = options.logger;
    this.evaluationMode = options.evaluationMode;
    this.holdTtlSeconds = options.holdTtlSeconds;
    this.waitInFlightMs = options.waitInFlightMs ?? 5000;
  }

  private async waitForSettledClaim(orderId: string): Promise<OrderRecord | null> {
    const deadline = Date.now() + this.waitInFlightMs;
    while (Date.now() < deadline) {
      const current = await this.orderRepository.findById(orderId);
      if (!current) {
        return null;
      }
      if (!isPendingClaim(current)) {
        return current;
      }
      await sleep(15);
    }
    return this.orderRepository.findById(orderId);
  }

  async reserveOrder(ctx: ReserveOrderRequestContext): Promise<HttpOutcome> {
    const idempotencyKey = ctx.idempotencyKey?.trim();
    if (!idempotencyKey) {
      return {
        status: 400,
        body: {
          error: "missing_idempotency_key",
          message: "Idempotency-Key header is required",
        },
      };
    }
    if (idempotencyKey.length > 255) {
      return {
        status: 400,
        body: {
          error: "invalid_request",
          message: "Idempotency-Key must not exceed 255 characters",
        },
      };
    }

    const parsed = parseCreateOrderBody(ctx.rawBody);
    if ("status" in parsed) {
      return parsed;
    }

    const buyerId = this.evaluationMode && parsed.bodyUserId
      ? parsed.bodyUserId
      : ctx.authenticatedUserId;
    const buyerEmail =
      extractEmailFromBearerJwt(ctx.authorizationHeader) ?? `${buyerId}@ticketrush.local`;
    const fingerprint = buildRequestFingerprint(parsed.eventId, parsed.seatIds);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const now = new Date();
      const holdUntil = new Date(now.getTime() + this.holdTtlSeconds * 1000);

      const claim = await this.orderRepository.claimOrderReservation({
        eventId: parsed.eventId,
        userId: buyerId,
        buyerEmail,
        idempotencyKey,
        requestFingerprint: fingerprint,
        seatIds: parsed.seatIds,
        holdUntil,
        maxSeatsPerBuyer: MAX_SEATS_PER_BUYER_PER_EVENT,
        now,
      });

      if (claim.kind === "key_reused") {
        return {
          status: 409,
          body: {
            error: "idempotency_key_reused",
            message: "Idempotency-Key was already used with a different request body",
          },
        };
      }

      if (claim.kind === "seat_limit") {
        return {
          status: 422,
          body: {
            error: "seat_limit",
            message: `buyer cannot hold or buy more than ${MAX_SEATS_PER_BUYER_PER_EVENT} seats for event ${parsed.eventId}`,
          },
        };
      }

      if (claim.kind === "existing") {
        if (!isPendingClaim(claim.order)) {
          return replaySettledOrder(claim.order);
        }
        const settled = await this.waitForSettledClaim(claim.order.orderId);
        if (!settled) {
          // Leader deleted unheld claim after transient failure; retry claiming once.
          continue;
        }
        if (isPendingClaim(settled)) {
          return {
            status: 503,
            body: {
              error: "service_unavailable",
              message: "reservation with this Idempotency-Key is still in progress",
            },
          };
        }
        return replaySettledOrder(settled);
      }

      // Leader path: claim.kind === "created"
      try {
        const holdResult = await this.inventoryClient.holdSeats(
          {
            event_id: parsed.eventId,
            buyer_id: buyerId,
            seat_ids: parsed.seatIds,
          },
          ctx.forwardHeaders,
        );

        const priceBySeat = new Map<string, number>();
        for (const seat of holdResult.seats) {
          priceBySeat.set(seat.seat_id, Number(seat.price_cents));
        }

        const finalizedHoldUntil = new Date(Date.now() + this.holdTtlSeconds * 1000);
        const pricedSeats = parsed.seatIds.map((seatId) => ({
          seatId,
          priceCents: priceBySeat.get(seatId) ?? 0,
        }));

        const finalized = await this.orderRepository.finalizeOrderHold(
          claim.order.orderId,
          pricedSeats,
          finalizedHoldUntil,
        );
        if (!finalized) {
          return {
            status: 409,
            body: { error: "seat_unavailable", message: "reservation expired before the hold could be recorded" },
          };
        }

        return {
          status: 201,
          body: toPublicOrderDto(finalized) as unknown as Record<string, unknown>,
        };
      } catch (error) {
        if (error instanceof UpstreamHttpError) {
          if (error.status === 409) {
            await this.orderRepository.cancelUnheldReservation(
              claim.order.orderId,
              "seat_unavailable",
            );
            const conflictSeats = isPlainObject(error.body) && Array.isArray(error.body.seat_ids)
              ? error.body.seat_ids
              : undefined;
            return {
              status: 409,
              body: {
                error: "seat_unavailable",
                message: error.message,
                ...(conflictSeats ? { seat_ids: conflictSeats } : {}),
              },
            };
          }

          if (error.status === 404) {
            await this.orderRepository.deleteUnheldOrder(claim.order.orderId);
            return {
              status: 404,
              body: {
                error: "event_not_found",
                message: error.message,
              },
            };
          }
        }

        this.logger.error("inventory hold call failed", {
          order_id: claim.order.orderId,
          event_id: parsed.eventId,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.orderRepository.deleteUnheldOrder(claim.order.orderId).catch(() => undefined);
        return {
          status: 503,
          body: {
            error: "service_unavailable",
            message: "upstream inventory service is temporarily unavailable",
          },
        };
      }
    }

    return {
      status: 503,
      body: {
        error: "service_unavailable",
        message: "could not complete reservation",
      },
    };
  }
}
