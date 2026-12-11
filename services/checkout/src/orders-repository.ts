import {
  resolveEffectiveStatus,
  validateTransition,
  type CancelReason,
  type OrderStatus,
} from "./state-machine.js";

export const MAX_SEATS_PER_BUYER_PER_EVENT = 4;

export interface QueryResultLike<R> {
  rows: R[];
  rowCount: number | null;
}

export interface Queryable {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResultLike<R>>;
}

export interface TransactionalQueryable extends Queryable {
  connect(): Promise<
    Queryable & {
      release(destroy?: boolean): void;
    }
  >;
}

export interface OrderSeatInput {
  seatId: string;
  priceCents?: number;
}

export interface CreateOrderRecordInput {
  eventId: string;
  eventName?: string | null;
  userId: string;
  buyerEmail?: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  status: OrderStatus;
  cancelReason?: CancelReason | null;
  held: boolean;
  totalCents: number;
  holdUntil: Date | null;
  seats: OrderSeatInput[];
  now?: Date;
}

export interface ClaimReservationInput {
  eventId: string;
  userId: string;
  buyerEmail: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  seatIds: string[];
  holdUntil: Date;
  maxSeatsPerBuyer?: number;
  now?: Date;
}

export type ClaimReservationOutcome =
  | { kind: "created"; order: OrderRecord }
  | { kind: "existing"; order: OrderRecord }
  | { kind: "key_reused" }
  | { kind: "seat_limit"; order: OrderRecord };

export interface OrderSeatRecord {
  seatId: string;
  position: number;
  priceCents: number;
}

export interface OrderRecord {
  orderId: string;
  eventId: string;
  eventName: string | null;
  userId: string;
  buyerEmail: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  payIdempotencyKey: string | null;
  paymentChargeId: string | null;
  status: OrderStatus;
  cancelReason: CancelReason | null;
  held: boolean;
  totalCents: number;
  currency: "BRL";
  holdUntil: Date | null;
  seats: OrderSeatRecord[];
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicOrderDto {
  order_id: string;
  event_id: string;
  user_id: string;
  status: OrderStatus;
  cancel_reason: CancelReason | null;
  seat_ids: string[];
  total_cents: number;
  currency: "BRL";
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EvaluationOrderDto {
  order_id: string;
  user_id: string;
  status: OrderStatus;
  cancel_reason: CancelReason | null;
  seat_ids: string[];
  total_cents: number;
  idempotency_key: string;
  expires_at: string | null;
  held: boolean;
}

export interface TransitionOrderOptions {
  to: OrderStatus;
  cancelReason?: CancelReason | null;
  renewHoldUntil?: Date | null;
  payIdempotencyKey?: string | null;
  paymentChargeId?: string | null;
  now?: Date;
}

export type TransitionOrderOutcome =
  | { applied: true; order: OrderRecord }
  | { applied: false; reason: "not_found" | "status_changed" | "expired"; current: OrderRecord | null };

interface OrderRow {
  order_id: string | number;
  event_id: string;
  event_name: string | null;
  user_id: string;
  buyer_email: string | null;
  idempotency_key: string;
  request_fingerprint: string;
  pay_idempotency_key: string | null;
  payment_charge_id: string | null;
  status: OrderStatus;
  cancel_reason: CancelReason | null;
  held: boolean;
  total_cents: string | number;
  currency: "BRL";
  hold_until: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SeatRow {
  order_id: string | number;
  seat_id: string;
  position: number;
  price_cents: string | number;
}

const ORDER_COLUMNS = `
  order_id,
  event_id,
  event_name,
  user_id,
  buyer_email,
  idempotency_key,
  request_fingerprint,
  pay_idempotency_key,
  payment_charge_id,
  status,
  cancel_reason,
  held,
  total_cents,
  currency,
  hold_until,
  created_at,
  updated_at
`;

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDate(value: Date | string | null): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toDate(value);
}

function isPositiveIntegerId(orderId: string): boolean {
  return /^[1-9]\d*$/.test(orderId);
}

function mapOrderRow(row: OrderRow, seats: OrderSeatRecord[]): OrderRecord {
  return {
    orderId: String(row.order_id),
    eventId: row.event_id,
    eventName: row.event_name,
    userId: row.user_id,
    buyerEmail: row.buyer_email,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    payIdempotencyKey: row.pay_idempotency_key,
    paymentChargeId: row.payment_charge_id,
    status: row.status,
    cancelReason: row.cancel_reason,
    held: Boolean(row.held),
    totalCents: Number(row.total_cents),
    currency: "BRL",
    holdUntil: toNullableDate(row.hold_until),
    seats,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

export function toPublicOrderDto(order: OrderRecord, now: Date = new Date()): PublicOrderDto {
  const effective = resolveEffectiveStatus(order, now);
  return {
    order_id: effective.orderId,
    event_id: effective.eventId,
    user_id: effective.userId,
    status: effective.status,
    cancel_reason: effective.cancelReason,
    seat_ids: effective.seats.map((seat) => seat.seatId),
    total_cents: effective.totalCents,
    currency: effective.currency,
    expires_at: effective.holdUntil ? effective.holdUntil.toISOString() : null,
    created_at: effective.createdAt.toISOString(),
    updated_at: effective.updatedAt.toISOString(),
  };
}

export function toEvaluationOrderDto(order: OrderRecord): EvaluationOrderDto {
  return {
    order_id: order.orderId,
    user_id: order.userId,
    status: order.status,
    cancel_reason: order.cancelReason,
    seat_ids: order.seats.map((seat) => seat.seatId),
    total_cents: order.totalCents,
    idempotency_key: order.idempotencyKey,
    expires_at: order.holdUntil ? order.holdUntil.toISOString() : null,
    held: order.held,
  };
}

export class OrderRepository {
  private readonly db: TransactionalQueryable;

  constructor(db: TransactionalQueryable) {
    this.db = db;
  }

  private async loadSeatsForOrders(
    queryable: Queryable,
    orderIds: Array<string | number>,
  ): Promise<Map<string, OrderSeatRecord[]>> {
    const seatsByOrder = new Map<string, OrderSeatRecord[]>();
    if (orderIds.length === 0) {
      return seatsByOrder;
    }

    const numericIds = orderIds.map((id) => String(id));
    const result = await queryable.query<SeatRow>(
      `SELECT order_id, seat_id, position, price_cents
       FROM checkout.order_seats
       WHERE order_id = ANY($1::bigint[])
       ORDER BY order_id ASC, position ASC`,
      [numericIds],
    );

    for (const row of result.rows) {
      const key = String(row.order_id);
      const list = seatsByOrder.get(key) ?? [];
      list.push({
        seatId: row.seat_id,
        position: Number(row.position),
        priceCents: Number(row.price_cents),
      });
      seatsByOrder.set(key, list);
    }

    return seatsByOrder;
  }

  private async insertOrderWithSeats(
    client: Queryable,
    input: CreateOrderRecordInput,
    now: Date,
  ): Promise<OrderRecord> {
    const orderRes = await client.query<OrderRow>(
      `INSERT INTO checkout.orders (
         event_id,
         event_name,
         user_id,
         buyer_email,
         idempotency_key,
         request_fingerprint,
         status,
         cancel_reason,
         held,
         total_cents,
         currency,
         hold_until,
         created_at,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'BRL', $11, $12, $12)
       RETURNING ${ORDER_COLUMNS}`,
      [
        input.eventId,
        input.eventName ?? null,
        input.userId,
        input.buyerEmail ?? null,
        input.idempotencyKey,
        input.requestFingerprint,
        input.status,
        input.cancelReason ?? null,
        input.held,
        input.totalCents,
        input.holdUntil,
        now,
      ],
    );

    const orderRow = orderRes.rows[0];
    const seats: OrderSeatRecord[] = [];
    for (let i = 0; i < input.seats.length; i += 1) {
      const seat = input.seats[i];
      const priceCents = seat.priceCents ?? 0;
      await client.query(
        `INSERT INTO checkout.order_seats (order_id, seat_id, position, price_cents)
         VALUES ($1, $2, $3, $4)`,
        [orderRow.order_id, seat.seatId, i, priceCents],
      );
      seats.push({
        seatId: seat.seatId,
        position: i,
        priceCents,
      });
    }

    return mapOrderRow(orderRow, seats);
  }

  async createOrder(input: CreateOrderRecordInput): Promise<OrderRecord> {
    if (input.status === "CANCELLED" && !input.cancelReason) {
      throw new Error("CANCELLED order requires cancelReason");
    }
    if (input.status !== "CANCELLED" && input.cancelReason) {
      throw new Error("non-CANCELLED order must not set cancelReason");
    }

    const now = input.now ?? new Date();
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const created = await this.insertOrderWithSeats(client, input, now);
      await client.query("COMMIT");
      return created;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically enforces idempotency (`user_id`, `idempotency_key`) AND the 4-seat-per-buyer-per-event
   * limit in PostgreSQL before calling Inventory ("grava antes de agir", ADR-001 & ADR-011).
   * Uses `pg_advisory_xact_lock` on `(user_id, idempotency_key)` and `(user_id, event_id)` in
   * deterministic order so two simultaneous requests from the same buyer cannot exceed 4 seats
   * even when the buyer had zero prior rows in `checkout.orders`.
   */
  async claimOrderReservation(input: ClaimReservationInput): Promise<ClaimReservationOutcome> {
    const now = input.now ?? new Date();
    const maxSeats = input.maxSeatsPerBuyer ?? MAX_SEATS_PER_BUYER_PER_EVENT;
    const client = await this.db.connect();

    try {
      await client.query("BEGIN");

      // Lock user's idempotency key and user's event quota in fixed order to avoid deadlocks.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [`idem:${input.userId}`, input.idempotencyKey],
      );
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [`quota:${input.userId}`, input.eventId],
      );

      const existingRes = await client.query<OrderRow>(
        `SELECT ${ORDER_COLUMNS}
         FROM checkout.orders
         WHERE user_id = $1 AND idempotency_key = $2`,
        [input.userId, input.idempotencyKey],
      );

      if (existingRes.rows.length > 0) {
        const existingRow = existingRes.rows[0];
        if (existingRow.request_fingerprint !== input.requestFingerprint) {
          await client.query("COMMIT");
          return { kind: "key_reused" };
        }
        const seatsMap = await this.loadSeatsForOrders(client, [existingRow.order_id]);
        await client.query("COMMIT");
        return {
          kind: "existing",
          order: mapOrderRow(existingRow, seatsMap.get(String(existingRow.order_id)) ?? []),
        };
      }

      const activeCountRes = await client.query<{ active_seats: string | number }>(
        `SELECT COUNT(os.seat_id) AS active_seats
         FROM checkout.orders o
         JOIN checkout.order_seats os ON os.order_id = o.order_id
         WHERE o.user_id = $1
           AND o.event_id = $2
           AND (
             o.status IN ('CONFIRMED', 'PAYING')
             OR (o.status = 'RESERVED' AND (o.hold_until IS NULL OR o.hold_until > $3))
           )`,
        [input.userId, input.eventId, now],
      );

      const activeSeats = Number(activeCountRes.rows[0]?.active_seats ?? 0);
      if (activeSeats + input.seatIds.length > maxSeats) {
        const rejected = await this.insertOrderWithSeats(
          client,
          {
            eventId: input.eventId,
            userId: input.userId,
            buyerEmail: input.buyerEmail,
            idempotencyKey: input.idempotencyKey,
            requestFingerprint: input.requestFingerprint,
            status: "CANCELLED",
            cancelReason: "seat_limit",
            held: false,
            totalCents: 0,
            holdUntil: null,
            seats: input.seatIds.map((seatId) => ({ seatId, priceCents: 0 })),
          },
          now,
        );
        await client.query("COMMIT");
        return { kind: "seat_limit", order: rejected };
      }

      const claimed = await this.insertOrderWithSeats(
        client,
        {
          eventId: input.eventId,
          userId: input.userId,
          buyerEmail: input.buyerEmail,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
          status: "RESERVED",
          held: false,
          totalCents: 0,
          holdUntil: input.holdUntil,
          seats: input.seatIds.map((seatId) => ({ seatId, priceCents: 0 })),
        },
        now,
      );

      await client.query("COMMIT");
      return { kind: "created", order: claimed };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finalizeOrderHold(
    orderId: string,
    pricedSeats: Array<{ seatId: string; priceCents: number }>,
    holdUntil: Date,
    now: Date = new Date(),
  ): Promise<OrderRecord | null> {
    const totalCents = pricedSeats.reduce((sum, seat) => sum + seat.priceCents, 0);
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      for (const seat of pricedSeats) {
        await client.query(
          `UPDATE checkout.order_seats
           SET price_cents = $3
           WHERE order_id = $1 AND seat_id = $2`,
          [orderId, seat.seatId, seat.priceCents],
        );
      }

      const orderRes = await client.query<OrderRow>(
        `UPDATE checkout.orders
         SET held = TRUE,
             total_cents = $2,
             hold_until = $3,
             updated_at = $4
         WHERE order_id = $1 AND status = 'RESERVED' AND NOT held AND hold_until > $4
         RETURNING ${ORDER_COLUMNS}`,
        [orderId, totalCents, holdUntil, now],
      );

      if (orderRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }

      const seatsMap = await this.loadSeatsForOrders(client, [orderId]);
      await client.query("COMMIT");
      return mapOrderRow(orderRes.rows[0], seatsMap.get(orderId) ?? []);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async cancelUnheldReservation(
    orderId: string,
    cancelReason: "seat_unavailable" | "seat_limit",
    now: Date = new Date(),
  ): Promise<void> {
    await this.db.query(
      `UPDATE checkout.orders
       SET status = 'CANCELLED',
           cancel_reason = $2,
           held = FALSE,
           hold_until = NULL,
           updated_at = $3
       WHERE order_id = $1 AND status = 'RESERVED'`,
      [orderId, cancelReason, now],
    );
  }

  async deleteUnheldOrder(orderId: string): Promise<void> {
    await this.db.query(
      `DELETE FROM checkout.orders
       WHERE order_id = $1 AND held = FALSE`,
      [orderId],
    );
  }

  async findById(orderId: string, queryable: Queryable = this.db): Promise<OrderRecord | null> {
    if (!isPositiveIntegerId(orderId)) {
      return null;
    }
    const result = await queryable.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM checkout.orders
       WHERE order_id = $1`,
      [orderId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    const seatsMap = await this.loadSeatsForOrders(queryable, [orderId]);
    return mapOrderRow(result.rows[0], seatsMap.get(orderId) ?? []);
  }

  async listByUser(userId: string, eventId?: string): Promise<OrderRecord[]> {
    const values: unknown[] = [userId];
    let whereClause = "WHERE user_id = $1";
    if (eventId) {
      values.push(eventId);
      whereClause += " AND event_id = $2";
    }

    const result = await this.db.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM checkout.orders
       ${whereClause}
       ORDER BY created_at DESC, order_id DESC`,
      values,
    );

    const seatsMap = await this.loadSeatsForOrders(
      this.db,
      result.rows.map((row) => row.order_id),
    );
    return result.rows.map((row) => mapOrderRow(row, seatsMap.get(String(row.order_id)) ?? []));
  }

  async listByEventForEvaluation(eventId: string): Promise<OrderRecord[]> {
    const result = await this.db.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM checkout.orders
       WHERE event_id = $1
       ORDER BY order_id ASC`,
      [eventId],
    );

    const seatsMap = await this.loadSeatsForOrders(
      this.db,
      result.rows.map((row) => row.order_id),
    );
    return result.rows.map((row) => mapOrderRow(row, seatsMap.get(String(row.order_id)) ?? []));
  }

  async readMetrics(): Promise<{
    counts: Map<OrderStatus, number>;
    oldestRefundAgeSeconds: number;
  }> {
    const { rows } = await this.db.query<{
      status: OrderStatus;
      count: string;
      oldest_age_seconds: number;
    }>(`SELECT status, count(*) AS count,
              GREATEST(0, EXTRACT(EPOCH FROM (now() - min(updated_at))))::float8 AS oldest_age_seconds
       FROM checkout.orders
       GROUP BY status`);
    return {
      counts: new Map(rows.map((row) => [row.status, Number(row.count)])),
      oldestRefundAgeSeconds: rows.find((row) => row.status === "AWAITING_REFUND")?.oldest_age_seconds ?? 0,
    };
  }

  async listRecoveryIds(
    status: "PAYING" | "AWAITING_REFUND",
    cutoff: Date,
    after: string,
    limit: number,
  ): Promise<string[]> {
    const { rows } = await this.db.query<{ order_id: string }>(
      `SELECT order_id FROM checkout.orders
       WHERE status = $1 AND updated_at <= $2 AND order_id > $3
       ORDER BY order_id LIMIT $4`,
      [status, cutoff, after, limit],
    );
    return rows.map((row) => row.order_id);
  }

  async withPaymentLock<T>(
    orderId: string,
    run: (client: Queryable) => Promise<T>,
  ): Promise<T | undefined> {
    const client = await this.db.connect();
    let destroy = true;
    try {
      // Single-bigint advisory locks have a separate namespace from reservation locks.
      const { rows } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [orderId],
      );
      if (!rows[0].locked) {
        destroy = false;
        return undefined;
      }
      try {
        return await run(client);
      } finally {
        const unlocked = await client.query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock($1::bigint) AS unlocked",
          [orderId],
        );
        destroy = !unlocked.rows[0].unlocked;
      }
    } finally {
      client.release(destroy);
    }
  }

  async resetAll(): Promise<void> {
    await this.db.query(
      "TRUNCATE TABLE checkout.outbox, checkout.order_seats, checkout.orders RESTART IDENTITY CASCADE",
    );
  }

  /**
   * Conditional state transition (`UPDATE ... WHERE order_id = $1 AND status = $2`, ADR-001 rule 3).
   */
  async transitionStatus(
    orderId: string,
    expectedFrom: OrderStatus,
    options: TransitionOrderOptions,
    queryable: Queryable = this.db,
  ): Promise<TransitionOrderOutcome> {
    const validated = validateTransition({
      from: expectedFrom,
      to: options.to,
      cancelReason: options.cancelReason,
      now: options.now,
    });

    if (!isPositiveIntegerId(orderId)) {
      return { applied: false, reason: "not_found", current: null };
    }

    const updateResult = await queryable.query<OrderRow>(
      `UPDATE checkout.orders
       SET status = $3,
           cancel_reason = $4,
           hold_until = COALESCE($5, hold_until),
           pay_idempotency_key = COALESCE($6, pay_idempotency_key),
           payment_charge_id = COALESCE($7, payment_charge_id),
           updated_at = $8
       WHERE order_id = $1
         AND status = $2
         AND ($2 <> 'RESERVED' OR $3 <> 'PAYING' OR hold_until IS NULL OR hold_until > $8)
       RETURNING ${ORDER_COLUMNS}`,
      [
        orderId,
        validated.from,
        validated.to,
        validated.cancelReason,
        options.renewHoldUntil ?? null,
        options.payIdempotencyKey ?? null,
        options.paymentChargeId ?? null,
        validated.at,
      ],
    );

    if (updateResult.rows.length === 1) {
      const seatsMap = await this.loadSeatsForOrders(queryable, [orderId]);
      return {
        applied: true,
        order: mapOrderRow(updateResult.rows[0], seatsMap.get(orderId) ?? []),
      };
    }

    const current = await this.findById(orderId, queryable);
    if (!current) {
      return { applied: false, reason: "not_found", current: null };
    }

    if (
      validated.from === "RESERVED" &&
      validated.to === "PAYING" &&
      current.status === "RESERVED" &&
      current.holdUntil !== null &&
      current.holdUntil.getTime() <= validated.at.getTime()
    ) {
      return { applied: false, reason: "expired", current };
    }

    return { applied: false, reason: "status_changed", current };
  }

  async startPaying(
    orderId: string,
    options: { payIdempotencyKey?: string; renewHoldUntil?: Date; now?: Date } = {},
    queryable: Queryable = this.db,
  ): Promise<TransitionOrderOutcome> {
    return this.transitionStatus(
      orderId,
      "RESERVED",
      {
        to: "PAYING",
        payIdempotencyKey: options.payIdempotencyKey,
        renewHoldUntil: options.renewHoldUntil,
        now: options.now,
      },
      queryable,
    );
  }

  async confirmOrder(
    orderId: string,
    options: {
      paymentChargeId?: string;
      now?: Date;
      withinTransaction?: (client: Queryable, confirmedOrder: OrderRecord) => Promise<void>;
    } = {},
    queryable?: Queryable,
  ): Promise<TransitionOrderOutcome> {
    if (!options.withinTransaction) {
      return this.transitionStatus(
        orderId,
        "PAYING",
        {
          to: "CONFIRMED",
          paymentChargeId: options.paymentChargeId,
          now: options.now,
        },
        queryable ?? this.db,
      );
    }

    const connection = queryable ? undefined : await this.db.connect();
    const client = queryable ?? connection!;
    try {
      await client.query("BEGIN");
      const outcome = await this.transitionStatus(
        orderId,
        "PAYING",
        {
          to: "CONFIRMED",
          paymentChargeId: options.paymentChargeId,
          now: options.now,
        },
        client,
      );
      if (outcome.applied) {
        await options.withinTransaction(client, outcome.order);
      }
      await client.query("COMMIT");
      return outcome;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      connection?.release();
    }
  }

  async markAwaitingRefund(
    orderId: string,
    options: { paymentChargeId?: string; now?: Date } = {},
    queryable: Queryable = this.db,
  ): Promise<TransitionOrderOutcome> {
    return this.transitionStatus(
      orderId,
      "PAYING",
      {
        to: "AWAITING_REFUND",
        paymentChargeId: options.paymentChargeId,
        now: options.now,
      },
      queryable,
    );
  }

  async cancelOrder(
    orderId: string,
    expectedFrom: "RESERVED" | "PAYING" | "AWAITING_REFUND",
    cancelReason: CancelReason,
    options: { now?: Date } = {},
    queryable: Queryable = this.db,
  ): Promise<TransitionOrderOutcome> {
    return this.transitionStatus(
      orderId,
      expectedFrom,
      {
        to: "CANCELLED",
        cancelReason,
        now: options.now,
      },
      queryable,
    );
  }
}
