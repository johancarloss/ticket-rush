import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { createLogger } from "../dist/logger.js";
import { OrderRepository } from "../dist/orders-repository.js";
import {
  InvalidOrderTransitionError,
  ORDER_STATUSES,
  canTransition,
  isTerminalStatus,
  resolveEffectiveStatus,
  validateTransition,
} from "../dist/state-machine.js";

/**
 * In-memory SQL adapter that executes OrderRepository's SQL statements with serialized
 * row-level locking, reproducing PostgreSQL's atomic `UPDATE ... WHERE order_id = $1 AND status = $2`
 * semantics when multiple async requests race on the same order.
 */
class SerializedMemoryOrderDb {
  constructor() {
    this.nextId = 1;
    this.orders = new Map();
    this.seats = new Map();
    this.lockChain = Promise.resolve();
  }

  withLock(fn) {
    const next = this.lockChain.then(async () => {
      // Yield across the event loop while holding the row lock so concurrent callers queue up.
      await new Promise((resolve) => setImmediate(resolve));
      return fn();
    });
    this.lockChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async connect() {
    return {
      query: (text, values) => this.query(text, values),
      release() {},
    };
  }

  async query(text, values = []) {
    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    return this.withLock(() => {
      if (normalized.startsWith("TRUNCATE TABLE checkout.order_seats, checkout.orders")) {
        this.orders.clear();
        this.seats.clear();
        this.nextId = 1;
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("INSERT INTO checkout.orders")) {
        const [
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
          hold_until,
          now,
        ] = values;

        for (const existing of this.orders.values()) {
          if (existing.user_id === user_id && existing.idempotency_key === idempotency_key) {
            const err = new Error("duplicate key value violates unique constraint");
            err.code = "23505";
            throw err;
          }
        }

        const id = String(this.nextId++);
        const row = {
          order_id: id,
          event_id,
          event_name,
          user_id,
          buyer_email,
          idempotency_key,
          request_fingerprint,
          pay_idempotency_key: null,
          payment_charge_id: null,
          status,
          cancel_reason,
          held,
          total_cents,
          currency: "BRL",
          hold_until,
          created_at: now,
          updated_at: now,
        };
        this.orders.set(id, row);
        this.seats.set(id, []);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO checkout.order_seats")) {
        const [order_id, seat_id, position, price_cents] = values;
        const key = String(order_id);
        const list = this.seats.get(key) ?? [];
        list.push({ order_id: key, seat_id, position, price_cents });
        this.seats.set(key, list);
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("FROM checkout.order_seats WHERE order_id = ANY")) {
        const [ids] = values;
        const rows = [];
        for (const id of ids.map(String)) {
          for (const seat of this.seats.get(id) ?? []) {
            rows.push({ ...seat });
          }
        }
        rows.sort((a, b) => Number(a.order_id) - Number(b.order_id) || a.position - b.position);
        return { rows, rowCount: rows.length };
      }

      if (normalized.includes("FROM checkout.orders WHERE order_id = $1")) {
        const row = this.orders.get(String(values[0]));
        return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("FROM checkout.orders WHERE user_id = $1")) {
        const userId = values[0];
        const eventId = values.length > 1 ? values[1] : undefined;
        const rows = [...this.orders.values()]
          .filter((r) => r.user_id === userId && (!eventId || r.event_id === eventId))
          .sort(
            (a, b) =>
              b.created_at.getTime() - a.created_at.getTime() ||
              Number(b.order_id) - Number(a.order_id),
          )
          .map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }

      if (normalized.includes("FROM checkout.orders WHERE event_id = $1")) {
        const eventId = values[0];
        const rows = [...this.orders.values()]
          .filter((r) => r.event_id === eventId)
          .sort((a, b) => Number(a.order_id) - Number(b.order_id))
          .map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }

      if (normalized.startsWith("UPDATE checkout.orders SET status = $3")) {
        const [
          orderId,
          expectedFrom,
          nextStatus,
          cancelReason,
          renewHoldUntil,
          payIdempotencyKey,
          paymentChargeId,
          at,
        ] = values;
        const row = this.orders.get(String(orderId));
        if (!row || row.status !== expectedFrom) {
          return { rows: [], rowCount: 0 };
        }
        if (
          expectedFrom === "RESERVED" &&
          nextStatus === "PAYING" &&
          row.hold_until !== null &&
          row.hold_until.getTime() <= at.getTime()
        ) {
          return { rows: [], rowCount: 0 };
        }

        row.status = nextStatus;
        row.cancel_reason = cancelReason;
        if (renewHoldUntil !== null && renewHoldUntil !== undefined) {
          row.hold_until = renewHoldUntil;
        }
        if (payIdempotencyKey !== null && payIdempotencyKey !== undefined) {
          row.pay_idempotency_key = payIdempotencyKey;
        }
        if (paymentChargeId !== null && paymentChargeId !== undefined) {
          row.payment_charge_id = paymentChargeId;
        }
        row.updated_at = at;
        return { rows: [{ ...row }], rowCount: 1 };
      }

      throw new Error(`Unhandled SQL in test adapter: ${normalized}`);
    });
  }
}

test("all 6 ADR-001 arrows are allowed and all 19 remaining arrows are forbidden", () => {
  const expectedValidPairs = new Set([
    "RESERVED->PAYING",
    "RESERVED->CANCELLED",
    "PAYING->CONFIRMED",
    "PAYING->CANCELLED",
    "PAYING->AWAITING_REFUND",
    "AWAITING_REFUND->CANCELLED",
  ]);

  let validCount = 0;
  let forbiddenCount = 0;

  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      const key = `${from}->${to}`;
      if (expectedValidPairs.has(key)) {
        validCount += 1;
        assert.equal(canTransition(from, to), true, `expected ${key} to be allowed`);
      } else {
        forbiddenCount += 1;
        assert.equal(canTransition(from, to), false, `expected ${key} to be forbidden`);
        assert.throws(
          () => validateTransition({ from, to }),
          (error) =>
            error instanceof InvalidOrderTransitionError && error.code === "forbidden_transition",
          `expected validateTransition to reject ${key}`,
        );
      }
    }
  }

  assert.equal(validCount, 6);
  assert.equal(forbiddenCount, 19);
  assert.equal(isTerminalStatus("CONFIRMED"), true);
  assert.equal(isTerminalStatus("CANCELLED"), true);
  assert.equal(isTerminalStatus("RESERVED"), false);
  assert.equal(isTerminalStatus("PAYING"), false);
  assert.equal(isTerminalStatus("AWAITING_REFUND"), false);
});

test("validateTransition enforces cancelReason per source state and blocks expired RESERVED->PAYING", () => {
  const now = new Date("2026-12-10T15:00:00Z");
  const future = new Date("2026-12-10T15:05:00Z");
  const past = new Date("2026-12-10T14:59:59Z");

  assert.equal(
    validateTransition({ from: "RESERVED", to: "PAYING", currentHoldUntil: future, now }).to,
    "PAYING",
  );

  for (const reason of ["expired", "seat_unavailable", "seat_limit"]) {
    const res = validateTransition({ from: "RESERVED", to: "CANCELLED", cancelReason: reason, now });
    assert.equal(res.cancelReason, reason);
  }

  for (const reason of ["payment_declined", "expired"]) {
    const res = validateTransition({ from: "PAYING", to: "CANCELLED", cancelReason: reason, now });
    assert.equal(res.cancelReason, reason);
  }

  assert.equal(
    validateTransition({ from: "PAYING", to: "CONFIRMED", now }).cancelReason,
    null,
  );
  assert.equal(
    validateTransition({ from: "PAYING", to: "AWAITING_REFUND", now }).to,
    "AWAITING_REFUND",
  );
  assert.equal(
    validateTransition({
      from: "AWAITING_REFUND",
      to: "CANCELLED",
      cancelReason: "sale_failed",
      now,
    }).cancelReason,
    "sale_failed",
  );

  // Missing or wrong cancel reasons
  assert.throws(
    () => validateTransition({ from: "RESERVED", to: "CANCELLED", now }),
    (err) => err instanceof InvalidOrderTransitionError && err.code === "invalid_cancel_reason",
  );
  assert.throws(
    () =>
      validateTransition({
        from: "RESERVED",
        to: "CANCELLED",
        cancelReason: "payment_declined",
        now,
      }),
    (err) => err instanceof InvalidOrderTransitionError && err.code === "invalid_cancel_reason",
  );
  assert.throws(
    () =>
      validateTransition({
        from: "AWAITING_REFUND",
        to: "CANCELLED",
        cancelReason: "payment_declined",
        now,
      }),
    (err) => err instanceof InvalidOrderTransitionError && err.code === "invalid_cancel_reason",
  );
  assert.throws(
    () =>
      validateTransition({
        from: "PAYING",
        to: "CONFIRMED",
        cancelReason: "payment_declined",
        now,
      }),
    (err) => err instanceof InvalidOrderTransitionError && err.code === "invalid_cancel_reason",
  );

  // Expired hold cannot move to PAYING
  assert.throws(
    () => validateTransition({ from: "RESERVED", to: "PAYING", currentHoldUntil: past, now }),
    (err) => err instanceof InvalidOrderTransitionError && err.code === "reservation_expired",
  );

  // Lazy expiration view without timer (ADR-004)
  const expiredView = resolveEffectiveStatus(
    { status: "RESERVED", cancelReason: null, holdUntil: past },
    now,
  );
  assert.equal(expiredView.status, "CANCELLED");
  assert.equal(expiredView.cancelReason, "expired");
});

test("integration: simultaneous pay transitions on the same RESERVED order allow only one winner", async () => {
  const db = new SerializedMemoryOrderDb();
  const repo = new OrderRepository(db);
  const now = new Date("2026-12-10T15:00:00Z");
  const holdUntil = new Date("2026-12-10T15:05:00Z");
  const renewedHoldUntil = new Date("2026-12-10T15:06:00Z");

  const created = await repo.createOrder({
    eventId: "E1",
    eventName: "Festival de Verao",
    userId: "buyer-1",
    buyerEmail: "buyer1@ticketrush.local",
    idempotencyKey: "idem-reserve-1",
    requestFingerprint: "E1:ARENA-A-01-001,ARENA-A-01-002",
    status: "RESERVED",
    held: true,
    totalCents: 90000,
    holdUntil,
    seats: [
      { seatId: "ARENA-A-01-001", priceCents: 45000 },
      { seatId: "ARENA-A-01-002", priceCents: 45000 },
    ],
    now,
  });

  // Fire 5 simultaneous `pay` transitions (including the 2-way race required by #33)
  const attempts = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      repo.startPaying(created.orderId, {
        payIdempotencyKey: `pay-attempt-${idx}`,
        renewHoldUntil: renewedHoldUntil,
        now,
      }),
    ),
  );

  const winners = attempts.filter((item) => item.applied);
  const losers = attempts.filter((item) => !item.applied);

  assert.equal(winners.length, 1, "exactly one concurrent pay transition must win");
  assert.equal(losers.length, 4);
  assert.equal(winners[0].order.status, "PAYING");
  assert.deepEqual(winners[0].order.holdUntil, renewedHoldUntil);

  for (const loser of losers) {
    assert.equal(loser.reason, "status_changed");
    assert.equal(loser.current?.status, "PAYING");
  }

  // Follow the rest of the SAGA lifecycle: PAYING -> AWAITING_REFUND -> CANCELLED (sale_failed)
  const awaiting = await repo.markAwaitingRefund(created.orderId, {
    paymentChargeId: "3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d",
    now,
  });
  assert.equal(awaiting.applied, true);
  assert.equal(awaiting.order.status, "AWAITING_REFUND");

  const refunded = await repo.cancelOrder(created.orderId, "AWAITING_REFUND", "sale_failed", { now });
  assert.equal(refunded.applied, true);
  assert.equal(refunded.order.status, "CANCELLED");
  assert.equal(refunded.order.cancelReason, "sale_failed");
});

test("HTTP GET /api/orders and /api/orders/{id} enforce ownership and lazy expiration", async () => {
  const db = new SerializedMemoryOrderDb();
  const repo = new OrderRepository(db);
  const past = new Date(Date.now() - 60_000);

  const order = await repo.createOrder({
    eventId: "E1",
    userId: "buyer-owner",
    idempotencyKey: "k-1",
    requestFingerprint: "E1:S1",
    status: "RESERVED",
    held: true,
    totalCents: 45000,
    holdUntil: past,
    seats: [{ seatId: "S1", priceCents: 45000 }],
  });

  const server = createAppServer({
    logger: createLogger(() => {}),
    orderRepository: repo,
    evaluationMode: false,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Another buyer receives 403 Forbidden
    const forbidden = await fetch(`${baseUrl}/api/orders/${order.orderId}`, {
      headers: { connection: "close", "x-user-id": "other-buyer" },
    });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error, "forbidden");

    // Owner sees lazy expiration: status CANCELLED, cancel_reason expired
    const ownerRes = await fetch(`${baseUrl}/api/orders/${order.orderId}`, {
      headers: { connection: "close", "x-user-id": "buyer-owner" },
    });
    assert.equal(ownerRes.status, 200);
    const body = await ownerRes.json();
    assert.equal(body.order_id, order.orderId);
    assert.equal(body.status, "CANCELLED");
    assert.equal(body.cancel_reason, "expired");
    assert.deepEqual(body.seat_ids, ["S1"]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
