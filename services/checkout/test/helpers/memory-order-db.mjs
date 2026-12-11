/**
 * In-memory SQL adapter that executes OrderRepository's SQL statements with serialized
 * transaction-level locking (`BEGIN`..`COMMIT`), faithfully reproducing PostgreSQL's
 * `pg_advisory_xact_lock` and conditional `UPDATE ... WHERE order_id = $1 AND status = $2`
 * while letting external HTTP I/O run concurrently outside transactions.
 */
export class SerializedMemoryOrderDb {
  constructor() {
    this.nextId = 1;
    this.orders = new Map();
    this.seats = new Map();
    this.lockChain = Promise.resolve();
  }

  acquireLock() {
    let releaseLock;
    const gate = new Promise((resolve) => {
      releaseLock = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => gate);
    return prev.then(
      () =>
        new Promise((resolve) => {
          setImmediate(() => resolve(releaseLock));
        }),
    );
  }

  async connect() {
    let releaseTx = null;
    return {
      query: async (text, values = []) => {
        const normalized = text.replace(/\s+/g, " ").trim();
        if (normalized === "BEGIN") {
          if (!releaseTx) {
            releaseTx = await this.acquireLock();
          }
          return { rows: [], rowCount: 0 };
        }
        if (normalized === "COMMIT" || normalized === "ROLLBACK") {
          const rel = releaseTx;
          releaseTx = null;
          if (rel) {
            rel();
          }
          return { rows: [], rowCount: 0 };
        }
        if (releaseTx) {
          return this.executeUnlocked(normalized, values);
        }
        return this.query(text, values);
      },
      release: () => {
        if (releaseTx) {
          const rel = releaseTx;
          releaseTx = null;
          rel();
        }
      },
    };
  }

  async query(text, values = []) {
    const normalized = text.replace(/\s+/g, " ").trim();
    const release = await this.acquireLock();
    try {
      return this.executeUnlocked(normalized, values);
    } finally {
      release();
    }
  }

  executeUnlocked(normalized, values) {
    if (normalized.startsWith("SELECT pg_advisory_xact_lock")) {
      return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
    }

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

    if (normalized.startsWith("UPDATE checkout.order_seats SET price_cents = $3")) {
      const [order_id, seat_id, price_cents] = values;
      const list = this.seats.get(String(order_id)) ?? [];
      for (const seat of list) {
        if (seat.seat_id === seat_id) {
          seat.price_cents = price_cents;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("UPDATE checkout.orders SET held = TRUE")) {
      const [orderId, totalCents, holdUntil, now] = values;
      const row = this.orders.get(String(orderId));
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.held = true;
      row.total_cents = totalCents;
      row.hold_until = holdUntil;
      row.updated_at = now;
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (normalized.startsWith("UPDATE checkout.orders SET status = 'CANCELLED', cancel_reason = $2, held = FALSE")) {
      const [orderId, cancelReason, now] = values;
      const row = this.orders.get(String(orderId));
      if (!row || row.status !== "RESERVED") {
        return { rows: [], rowCount: 0 };
      }
      row.status = "CANCELLED";
      row.cancel_reason = cancelReason;
      row.held = false;
      row.hold_until = null;
      row.updated_at = now;
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (normalized.startsWith("DELETE FROM checkout.orders WHERE order_id = $1 AND held = FALSE")) {
      const key = String(values[0]);
      const row = this.orders.get(key);
      if (row && !row.held) {
        this.orders.delete(key);
        this.seats.delete(key);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (normalized.includes("SELECT COUNT(os.seat_id) AS active_seats")) {
      const [userId, eventId, now] = values;
      let count = 0;
      for (const order of this.orders.values()) {
        if (order.user_id !== userId || order.event_id !== eventId) {
          continue;
        }
        const isActive =
          order.status === "CONFIRMED" ||
          order.status === "PAYING" ||
          (order.status === "RESERVED" &&
            (order.hold_until === null || order.hold_until.getTime() > now.getTime()));
        if (isActive) {
          count += (this.seats.get(String(order.order_id)) ?? []).length;
        }
      }
      return { rows: [{ active_seats: count }], rowCount: 1 };
    }

    if (normalized.includes("FROM checkout.orders WHERE user_id = $1 AND idempotency_key = $2")) {
      const [userId, idemKey] = values;
      for (const row of this.orders.values()) {
        if (row.user_id === userId && row.idempotency_key === idemKey) {
          return { rows: [{ ...row }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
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
  }
}
