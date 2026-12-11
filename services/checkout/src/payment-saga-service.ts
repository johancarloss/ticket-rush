import { UpstreamHttpError } from "./clients/http.js";
import type { InventoryClient } from "./clients/inventory.js";
import type { PaymentClient, PaymentSimulationMode } from "./clients/payment.js";
import type { Logger } from "./logger.js";
import {
  toPublicOrderDto,
  type OrderRecord,
  type OrderRepository,
  type Queryable,
} from "./orders-repository.js";
import {
  buildTicketIssuedEvent,
  insertOutboxTicketIssued,
  type OutboxPublisher,
  type TicketIssuedEvent,
} from "./outbox.js";
import type { HttpOutcome } from "./reservation-service.js";

export interface PayOrderRequestContext {
  orderId: string;
  authenticatedUserId: string;
  idempotencyKey?: string;
  traceparent?: string;
  rawBody: unknown;
  forwardHeaders?: Record<string, string>;
}

export interface PaymentSagaServiceOptions {
  orderRepository: OrderRepository;
  inventoryClient: InventoryClient;
  paymentClient: PaymentClient;
  logger: Logger;
  evaluationMode: boolean;
  holdTtlSeconds: number;
  outboxPublisher?: OutboxPublisher;
  writeOutboxEvent?: (client: Queryable, event: TicketIssuedEvent) => Promise<void>;
}

interface ParsedPayBody {
  method: "pix" | "card";
  kitSimulation?: "aprovar" | "recusar" | "atrasar";
}

const KIT_SIMULATION_MAP: Readonly<Record<"aprovar" | "recusar" | "atrasar", PaymentSimulationMode>> = {
  aprovar: "approve",
  recusar: "decline",
  atrasar: "delay",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePayOrderBody(rawBody: unknown): ParsedPayBody | HttpOutcome {
  if (!isPlainObject(rawBody)) {
    return {
      status: 400,
      body: { error: "invalid_request", message: "request body must be a JSON object" },
    };
  }

  const allowedKeys = new Set(["method", "simulation"]);
  for (const key of Object.keys(rawBody)) {
    if (!allowedKeys.has(key)) {
      return {
        status: 400,
        body: { error: "invalid_request", message: `unexpected field ${key}` },
      };
    }
  }

  let method: "pix" | "card" = "card";
  if (rawBody.method !== undefined) {
    if (rawBody.method !== "pix" && rawBody.method !== "card") {
      return {
        status: 400,
        body: { error: "invalid_request", message: "method must be 'pix' or 'card'" },
      };
    }
    method = rawBody.method;
  }

  let kitSimulation: "aprovar" | "recusar" | "atrasar" | undefined;
  if (rawBody.simulation !== undefined) {
    if (
      rawBody.simulation !== "aprovar" &&
      rawBody.simulation !== "recusar" &&
      rawBody.simulation !== "atrasar"
    ) {
      return {
        status: 400,
        body: {
          error: "invalid_request",
          message: "simulation must be 'aprovar', 'recusar' or 'atrasar'",
        },
      };
    }
    kitSimulation = rawBody.simulation;
  }

  return { method, kitSimulation };
}

function resolveExistingStateOutcome(
  current: OrderRecord,
  clientKey: string,
  now: Date,
): HttpOutcome {
  if (current.status === "PAYING" || current.status === "AWAITING_REFUND") {
    return {
      status: 202,
      body: toPublicOrderDto(current, now) as unknown as Record<string, unknown>,
    };
  }

  if (current.status === "CONFIRMED") {
    if (current.payIdempotencyKey === clientKey) {
      return {
        status: 200,
        headers: { "idempotent-replayed": "true" },
        body: toPublicOrderDto(current, now) as unknown as Record<string, unknown>,
      };
    }
    return {
      status: 409,
      body: {
        error: "order_already_paid",
        message: `order ${current.orderId} is already confirmed`,
      },
    };
  }

  // CANCELLED
  if (current.cancelReason === "payment_declined" && current.payIdempotencyKey === clientKey) {
    return {
      status: 402,
      headers: { "idempotent-replayed": "true" },
      body: {
        error: "payment_declined",
        message: "payment was declined and held seats were released",
      },
    };
  }

  if (current.cancelReason === "expired") {
    return {
      status: 409,
      body: {
        error: "order_expired",
        message: `order ${current.orderId} reservation has expired`,
      },
    };
  }

  return {
    status: 409,
    body: {
      error: "order_cancelled",
      message: `order ${current.orderId} is cancelled and cannot be paid`,
    },
  };
}

export class PaymentSagaService {
  private readonly orderRepository: OrderRepository;
  private readonly inventoryClient: InventoryClient;
  private readonly paymentClient: PaymentClient;
  private readonly logger: Logger;
  private readonly evaluationMode: boolean;
  private readonly holdTtlSeconds: number;
  private readonly outboxPublisher?: OutboxPublisher;
  private readonly writeOutboxEvent: (client: Queryable, event: TicketIssuedEvent) => Promise<void>;
  private readonly eventNameCache = new Map<string, string>();

  constructor(options: PaymentSagaServiceOptions) {
    this.orderRepository = options.orderRepository;
    this.inventoryClient = options.inventoryClient;
    this.paymentClient = options.paymentClient;
    this.logger = options.logger;
    this.evaluationMode = options.evaluationMode;
    this.holdTtlSeconds = options.holdTtlSeconds;
    this.outboxPublisher = options.outboxPublisher;
    this.writeOutboxEvent = options.writeOutboxEvent ?? insertOutboxTicketIssued;
  }

  private async resolveEventName(order: OrderRecord, forwardHeaders?: Record<string, string>): Promise<string> {
    if (order.eventName && order.eventName.trim().length > 0) {
      return order.eventName.trim();
    }
    const cached = this.eventNameCache.get(order.eventId);
    if (cached) {
      return cached;
    }
    try {
      const event = await this.inventoryClient.getEvent(order.eventId, forwardHeaders);
      if (event.name && event.name.trim().length > 0) {
        this.eventNameCache.set(order.eventId, event.name.trim());
        return event.name.trim();
      }
    } catch {
      // Fallback to eventId when event lookup is unavailable or mocked without GET /api/events/{id}.
    }
    return order.eventId;
  }

  async payOrder(ctx: PayOrderRequestContext): Promise<HttpOutcome> {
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

    const parsed = parsePayOrderBody(ctx.rawBody);
    if ("status" in parsed) {
      return parsed;
    }

    const existing = await this.orderRepository.findById(ctx.orderId);
    if (!existing) {
      return {
        status: 404,
        body: {
          error: "order_not_found",
          message: `order ${ctx.orderId} not found`,
        },
      };
    }

    if (!this.evaluationMode && existing.userId !== ctx.authenticatedUserId) {
      return {
        status: 403,
        body: {
          error: "forbidden",
          message: "order belongs to another buyer",
        },
      };
    }

    if (!existing.held) {
      return {
        status: 409,
        body: {
          error: "order_cancelled",
          message: `order ${ctx.orderId} is cancelled and cannot be paid`,
        },
      };
    }

    const now = new Date();
    if (existing.status !== "RESERVED") {
      return resolveExistingStateOutcome(existing, idempotencyKey, now);
    }

    const renewedHoldUntil = new Date(now.getTime() + this.holdTtlSeconds * 1000);
    const transition = await this.orderRepository.startPaying(ctx.orderId, {
      payIdempotencyKey: idempotencyKey,
      renewHoldUntil: renewedHoldUntil,
      now,
    });

    if (!transition.applied) {
      if (transition.reason === "not_found" || !transition.current) {
        return {
          status: 404,
          body: {
            error: "order_not_found",
            message: `order ${ctx.orderId} not found`,
          },
        };
      }
      if (transition.reason === "expired") {
        await this.orderRepository
          .cancelOrder(ctx.orderId, "RESERVED", "expired", { now })
          .catch(() => undefined);
        return {
          status: 409,
          body: {
            error: "order_expired",
            message: `order ${ctx.orderId} reservation has expired`,
          },
        };
      }
      return resolveExistingStateOutcome(transition.current, idempotencyKey, now);
    }

    const payingOrder = transition.order;
    const seatIds = payingOrder.seats.map((seat) => seat.seatId);
    const seatPayload = {
      event_id: payingOrder.eventId,
      buyer_id: payingOrder.userId,
      seat_ids: seatIds,
    };

    // 1. Renew hold in Inventory so seats cannot expire during payment.
    try {
      await this.inventoryClient.renewHold(seatPayload, ctx.forwardHeaders);
    } catch (error) {
      if (error instanceof UpstreamHttpError && error.status === 409) {
        // Hold expired or was lost before charging any money: safe to cancel without refund.
        await this.orderRepository
          .cancelOrder(payingOrder.orderId, "PAYING", "expired")
          .catch(() => undefined);
        return {
          status: 409,
          body: {
            error: "order_expired",
            message: `order ${payingOrder.orderId} reservation has expired`,
          },
        };
      }

      this.logger.error("inventory renewHold failed before charge; leaving order in PAYING for recovery", {
        order_id: payingOrder.orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        status: 202,
        body: toPublicOrderDto(payingOrder) as unknown as Record<string, unknown>,
      };
    }

    // 2. Charge in Payment using deterministic order-derived Idempotency-Key (ADR-001 rule 3).
    const mappedSimulation =
      this.evaluationMode && parsed.kitSimulation
        ? KIT_SIMULATION_MAP[parsed.kitSimulation]
        : undefined;

    let charge;
    try {
      charge = await this.paymentClient.createCharge(
        `charge-${payingOrder.orderId}`,
        {
          order_id: payingOrder.orderId,
          amount_cents: payingOrder.totalCents,
          currency: "BRL",
          ...(mappedSimulation ? { simulation: mappedSimulation } : {}),
        },
        ctx.forwardHeaders,
      );
    } catch (error) {
      // Unknown payment outcome (timeout, 500 error_after_charge_rate, network drop, open circuit):
      // NEVER cancel without knowing whether Payment charged; keep in PAYING for recovery job (#37).
      this.logger.error("payment charge outcome unknown; leaving order in PAYING for recovery", {
        order_id: payingOrder.orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        status: 202,
        body: toPublicOrderDto(payingOrder) as unknown as Record<string, unknown>,
      };
    }

    // 3. Payment declined -> compensate by releasing seats in Inventory -> CANCELLED (402).
    if (charge.status === "declined") {
      try {
        await this.inventoryClient.releaseSeats(seatPayload, ctx.forwardHeaders);
      } catch (error) {
        this.logger.error("inventory releaseSeats compensation failed after declined payment", {
          order_id: payingOrder.orderId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      await this.orderRepository.cancelOrder(
        payingOrder.orderId,
        "PAYING",
        "payment_declined",
      );

      return {
        status: 402,
        body: {
          error: "payment_declined",
          message: "payment was declined and held seats were released",
        },
      };
    }

    // 4. Payment approved -> sell seats in Inventory -> CONFIRMED (200) or AWAITING_REFUND (202).
    try {
      await this.inventoryClient.sellSeats(seatPayload, ctx.forwardHeaders);
    } catch (error) {
      this.logger.error("inventory sellSeats failed after approved charge; marking AWAITING_REFUND", {
        order_id: payingOrder.orderId,
        charge_id: charge.id,
        error: error instanceof Error ? error.message : String(error),
      });
      const awaiting = await this.orderRepository.markAwaitingRefund(payingOrder.orderId, {
        paymentChargeId: charge.id,
      });
      const orderView = awaiting.applied ? awaiting.order : payingOrder;
      return {
        status: 202,
        body: toPublicOrderDto(orderView) as unknown as Record<string, unknown>,
      };
    }

    const eventName = await this.resolveEventName(payingOrder, ctx.forwardHeaders);

    const confirmed = await this.orderRepository.confirmOrder(payingOrder.orderId, {
      paymentChargeId: charge.id,
      withinTransaction: async (client, confirmedOrder) => {
        const ticketEvent = buildTicketIssuedEvent(confirmedOrder, {
          eventName,
          traceparent: ctx.traceparent,
        });
        await this.writeOutboxEvent(client, ticketEvent);
      },
    });

    if (confirmed.applied) {
      this.outboxPublisher?.nudge();
    }

    const finalOrder = confirmed.applied ? confirmed.order : payingOrder;
    return {
      status: 200,
      body: toPublicOrderDto(finalOrder) as unknown as Record<string, unknown>,
    };
  }
}
