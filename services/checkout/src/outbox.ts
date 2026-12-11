import { randomBytes, randomUUID } from "node:crypto";
import type { Logger } from "./logger.js";
import { activeTraceparent } from "./trace-context.js";
import type { OrderRecord, Queryable, TransactionalQueryable } from "./orders-repository.js";

export const TICKETS_ISSUED_STREAM = "tickets.issued";

export interface TicketIssuedSeat {
  seat_id: string;
  sector: string;
  row: string;
  number: number;
}

export interface TicketIssuedEvent {
  message_id: string;
  type: "TicketIssued";
  version: 1;
  occurred_at: string;
  trace_id: string;
  traceparent: string;
  order_id: string;
  buyer_id: string;
  buyer_email: string;
  event: {
    id: string;
    name: string;
  };
  seats: TicketIssuedSeat[];
  amount_cents: number;
  currency: "BRL";
}

export interface RedisStreamPublisher {
  xadd(stream: string, id: string, field: string, value: string): Promise<string | null>;
}

const W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function resolveTraceContext(incomingTraceparent?: string): {
  traceId: string;
  traceparent: string;
} {
  if (incomingTraceparent) {
    const match = incomingTraceparent.trim().match(W3C_TRACEPARENT_RE);
    if (match && match[1] !== "00000000000000000000000000000000") {
      const traceId = match[1].toLowerCase();
      const spanId = randomBytes(8).toString("hex");
      const flags = match[3].toLowerCase();
      return {
        traceId,
        traceparent: `00-${traceId}-${spanId}-${flags}`,
      };
    }
  }

  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  return {
    traceId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

export function parseSeatMetadata(seatId: string, fallbackNumber: number): TicketIssuedSeat {
  // Matches Inventory's `<VENUE>-<SECTOR>-<ROW>-<NUMBER>` format (e.g. `ARENA-A-01-001`)
  const fullMatch = seatId.match(/^.+?-([^-]+)-([^-]+)-(\d+)$/);
  if (fullMatch) {
    return {
      seat_id: seatId,
      sector: fullMatch[1],
      row: fullMatch[2],
      number: Number.parseInt(fullMatch[3], 10),
    };
  }

  // Matches `<ROW>-<NUMBER>` format (e.g. `A-12`)
  const shortMatch = seatId.match(/^([^-]+)-(\d+)$/);
  if (shortMatch) {
    return {
      seat_id: seatId,
      sector: "General",
      row: shortMatch[1],
      number: Number.parseInt(shortMatch[2], 10),
    };
  }

  return {
    seat_id: seatId,
    sector: "General",
    row: "A",
    number: fallbackNumber,
  };
}

export function buildTicketIssuedEvent(
  order: OrderRecord,
  options: {
    eventName?: string | null;
    traceparent?: string;
    occurredAt?: Date;
  } = {},
): TicketIssuedEvent {
  const occurredAt = options.occurredAt ?? new Date();
  const active = activeTraceparent();
  const { traceId, traceparent } = active
    ? { traceId: active.split("-")[1], traceparent: active }
    : resolveTraceContext(options.traceparent);
  const buyerEmail =
    order.buyerEmail && order.buyerEmail.trim().length > 0
      ? order.buyerEmail.trim()
      : `${order.userId}@ticketrush.local`;
  const eventName =
    (options.eventName && options.eventName.trim()) ||
    (order.eventName && order.eventName.trim()) ||
    order.eventId;

  return {
    message_id: randomUUID(),
    type: "TicketIssued",
    version: 1,
    occurred_at: occurredAt.toISOString(),
    trace_id: traceId,
    traceparent,
    order_id: order.orderId,
    buyer_id: order.userId,
    buyer_email: buyerEmail,
    event: {
      id: order.eventId,
      name: eventName,
    },
    seats: order.seats.map((seat, idx) => parseSeatMetadata(seat.seatId, idx + 1)),
    amount_cents: order.totalCents,
    currency: "BRL",
  };
}

export async function insertOutboxTicketIssued(
  client: Queryable,
  event: TicketIssuedEvent,
  now: Date = new Date(),
): Promise<void> {
  await client.query(
    `INSERT INTO checkout.outbox (message_id, order_id, stream_name, payload, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [event.message_id, event.order_id, TICKETS_ISSUED_STREAM, JSON.stringify(event), now],
  );
}

interface OutboxRow {
  outbox_id: string | number;
  message_id: string;
  order_id: string | number;
  stream_name: string;
  payload: string;
  created_at: Date | string;
  published_at: Date | string | null;
}

export interface OutboxPublisherOptions {
  db: TransactionalQueryable;
  redis: RedisStreamPublisher;
  logger: Logger;
  pollIntervalMs?: number;
  batchSize?: number;
}

export class OutboxPublisher {
  private readonly db: TransactionalQueryable;
  private readonly redis: RedisStreamPublisher;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<number> | undefined;

  constructor(options: OutboxPublisherOptions) {
    this.db = options.db;
    this.redis = options.redis;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.batchSize = options.batchSize ?? 100;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.flushPending();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.flushing) {
      await this.flushing.catch(() => undefined);
    }
  }

  nudge(): void {
    void this.flushPending();
  }

  async flushPending(): Promise<number> {
    if (this.flushing) {
      return this.flushing;
    }

    this.flushing = this.flushBatchOnce().catch((error: unknown) => {
      this.logger.error("outbox flush failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }).finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async flushBatchOnce(): Promise<number> {
    let totalPublished = 0;

    while (true) {
      const client = await this.db.connect();
      let batchCount = 0;
      let stoppedOnRedisError = false;

      try {
        await client.query("BEGIN");
        const pending = await client.query<OutboxRow>(
          `SELECT outbox_id, message_id, order_id, stream_name, payload, created_at, published_at
           FROM checkout.outbox
           WHERE published_at IS NULL
           ORDER BY outbox_id ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED`,
          [this.batchSize],
        );

        batchCount = pending.rows.length;
        if (batchCount === 0) {
          await client.query("COMMIT");
          break;
        }

        const publishedIds: string[] = [];
        for (const row of pending.rows) {
          try {
            await this.redis.xadd(row.stream_name, "*", "payload", row.payload);
            publishedIds.push(String(row.outbox_id));
          } catch (error) {
            stoppedOnRedisError = true;
            this.logger.error("outbox redis publish failed; pending events will retry", {
              order_id: String(row.order_id),
              error: error instanceof Error ? error.message : String(error),
            });
            break;
          }
        }

        if (publishedIds.length > 0) {
          await client.query(
            `UPDATE checkout.outbox
             SET published_at = $2
             WHERE outbox_id = ANY($1::bigint[])`,
            [publishedIds, new Date()],
          );
          totalPublished += publishedIds.length;
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        this.logger.error("outbox flush failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      } finally {
        client.release();
      }

      if (stoppedOnRedisError || batchCount < this.batchSize) {
        break;
      }
    }

    return totalPublished;
  }
}
