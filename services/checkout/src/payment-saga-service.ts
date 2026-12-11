import { measureSagaStep } from "./metrics.js";
import { traceOperation } from "./trace-context.js";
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

function seatPayload(order: OrderRecord) {
  return {
    event_id: order.eventId,
    buyer_id: order.userId,
    seat_ids: order.seats.map((seat) => seat.seatId),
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

    const result = await this.orderRepository.withPaymentLock(existing.orderId, (client) =>
      this.runPayment(ctx, idempotencyKey, parsed, client),
    );
    if (result) {
      return result;
    }
    const current = await this.orderRepository.findById(existing.orderId);
    if (current && current.status !== "RESERVED") {
      return resolveExistingStateOutcome(current, idempotencyKey, new Date());
    }
    return { status: 202, body: { ...toPublicOrderDto(current ?? existing) } };
  }

  private async runPayment(
    ctx: PayOrderRequestContext,
    idempotencyKey: string,
    parsed: ParsedPayBody,
    client: Queryable,
  ): Promise<HttpOutcome> {
    const now = new Date();
    const renewedHoldUntil = new Date(now.getTime() + this.holdTtlSeconds * 1000);
    const transition = await this.orderRepository.startPaying(ctx.orderId, {
      payIdempotencyKey: idempotencyKey,
      renewHoldUntil: renewedHoldUntil,
      now,
    }, client);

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
          .cancelOrder(ctx.orderId, "RESERVED", "expired", { now }, client)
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
    // 1. Renew hold in Inventory so seats cannot expire during payment.
    try {
      await this.inventoryClient.renewHold(seatPayload(payingOrder), ctx.forwardHeaders);
    } catch (error) {
      if (error instanceof UpstreamHttpError && error.status === 409) {
        // Hold expired or was lost before charging any money: safe to cancel without refund.
        await this.orderRepository
          .cancelOrder(payingOrder.orderId, "PAYING", "expired", {}, client)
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
        await this.releaseSeats(payingOrder, ctx.forwardHeaders);
      } catch (error) {
        this.logger.error("inventory releaseSeats compensation failed after declined payment", {
          order_id: payingOrder.orderId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { status: 202, body: { ...toPublicOrderDto(payingOrder) } };
      }

      await this.orderRepository.cancelOrder(
        payingOrder.orderId,
        "PAYING",
        "payment_declined",
        {},
        client,
      );

      return {
        status: 402,
        body: {
          error: "payment_declined",
          message: "payment was declined and held seats were released",
        },
      };
    }

    const finalOrder = await this.sellAndConfirm(payingOrder, charge.id, client, ctx);
    return {
      status: finalOrder.status === "CONFIRMED" ? 200 : 202,
      body: { ...toPublicOrderDto(finalOrder) },
    };
  }

  async recoverOrder(
    orderId: string,
    status: "PAYING" | "AWAITING_REFUND",
    cutoff: Date,
  ): Promise<void> {
    await this.orderRepository.withPaymentLock(orderId, async (client) => {
      const order = await this.orderRepository.findById(orderId, client);
      if (!order || order.status !== status || order.updatedAt > cutoff) {
        return;
      }

      if (status === "AWAITING_REFUND") {
        if (!order.paymentChargeId) {
          throw new Error("order is missing its payment charge ID");
        }
        try {
          await this.paymentClient.createRefund(`refund-${orderId}`, order.paymentChargeId);
        } catch (error) {
          if (!(error instanceof UpstreamHttpError && error.errorCode === "charge_already_refunded")) {
            throw error;
          }
        }
        await this.releaseSeats(order);
        await this.orderRepository.cancelOrder(orderId, status, "sale_failed", {}, client);
        return;
      }

      const { items } = await this.paymentClient.listChargesByOrder(orderId);
      const approved = items.find((charge) => charge.status === "approved");
      if (approved) {
        await this.sellAndConfirm(order, approved.id, client);
        return;
      }

      await this.releaseSeats(order);
      const reason = items.some((charge) => charge.status === "declined") ? "payment_declined" : "expired";
      await this.orderRepository.cancelOrder(orderId, status, reason, {}, client);
    });
  }

  private async releaseSeats(order: OrderRecord, headers?: Record<string, string>): Promise<void> {
    const payload = seatPayload(order);
    while (payload.seat_ids.length > 0) {
      try {
        await this.inventoryClient.releaseSeats(payload, headers);
        return;
      } catch (error) {
        if (!(error instanceof UpstreamHttpError && error.errorCode === "seat_already_sold")) {
          throw error;
        }
        // Inventory rejects the whole release if any requested seat was sold.
        const sold = (error.body as { seat_ids?: unknown })?.seat_ids;
        const remaining = Array.isArray(sold)
          ? payload.seat_ids.filter((seatId) => !sold.includes(seatId))
          : payload.seat_ids;
        if (remaining.length === payload.seat_ids.length) {
          throw error;
        }
        payload.seat_ids = remaining;
      }
    }
  }

  private async sellAndConfirm(
    order: OrderRecord,
    chargeId: string,
    client: Queryable,
    ctx?: PayOrderRequestContext,
  ): Promise<OrderRecord> {
    try {
      await this.inventoryClient.sellSeats(seatPayload(order), ctx?.forwardHeaders);
    } catch (error) {
      // A lost response may hide a successful sale. Recovery replays the idempotent sell.
      if (!(error instanceof UpstreamHttpError && error.status === 409)) {
        if (!ctx) {
          throw error;
        }
        this.logger.error("inventory sale outcome unknown; leaving order in PAYING", {
          order_id: order.orderId,
          error: error instanceof Error ? error.message : String(error),
        });
        return order;
      }
      const awaiting = await this.orderRepository.markAwaitingRefund(
        order.orderId, { paymentChargeId: chargeId }, client,
      );
      return awaiting.applied ? awaiting.order : order;
    }

    const eventName = await this.resolveEventName(order, ctx?.forwardHeaders);
    const confirmed = await measureSagaStep("confirm", () => traceOperation("checkout confirm", () =>
      this.orderRepository.confirmOrder(order.orderId, {
        paymentChargeId: chargeId,
        withinTransaction: async (tx, confirmedOrder) => {
          const event = buildTicketIssuedEvent(confirmedOrder, {
            eventName,
            traceparent: ctx?.traceparent,
          });
          await this.writeOutboxEvent(tx, event);
        },
      }, client),
    ));
    if (confirmed.applied) {
      this.outboxPublisher?.nudge();
    }
    return confirmed.applied ? confirmed.order : order;
  }
}
