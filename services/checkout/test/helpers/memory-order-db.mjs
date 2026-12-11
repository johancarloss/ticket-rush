/**
 * In-memory SQL adapter that executes OrderRepository and Outbox SQL statements
 * with serialized transaction-level locking (`BEGIN`..`COMMIT`) and full state rollback on
 * `ROLLBACK`, faithfully reproducing PostgreSQL's transactional guarantees.
 */
export class SerializedMemoryOrderDb {
  constructor() {
    this.nextId = 1;
    this.nextOutboxId = 1;
    this.orders = new Map();
    this.seats = new Map();
    this.outbox = new Map();
    this.lockChain = Promise.resolve();
    this.paymentLocks = new Set();
  }

  snapshot() {
    const ordersCopy = new Map();
    for (const [k, v] of this.orders.entries()) {
      ordersCopy.set(k, { ...v });
    }
    const seatsCopy = new Map();
    for (const [k, list] of this.seats.entries()) {
      seatsCopy.set(k, list.map((s) => ({ ...s })));
    }
    const outboxCopy = new Map();
    for (const [k, v] of this.outbox.entries()) {
      outboxCopy.set(k, { ...v });
    }
    return {
      nextId: this.nextId,
      nextOutboxId: this.nextOutboxId,
      orders: ordersCopy,
      seats: seatsCopy,
      outbox: outboxCopy,
    };
  }

  restore(snap) {
    this.nextId = snap.nextId;
    this.nextOutboxId = snap.nextOutboxId;
    this.orders = snap.orders;
    this.seats = snap.seats;
    this.outbox = snap.outbox;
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
    let txSnapshot = null;
    const paymentLocks = new Set();
    return {
      query: async (text, values = []) => {
        const normalized = text.replace(/\s+/g, " ").trim();
        if (normalized.startsWith("SELECT pg_try_advisory_lock")) {
          const [orderId] = values;
          const locked = !this.paymentLocks.has(orderId);
          if (locked) {
            this.paymentLocks.add(orderId);
            paymentLocks.add(orderId);
          }
          return { rows: [{ locked }], rowCount: 1 };
        }
        if (normalized.startsWith("SELECT pg_advisory_unlock")) {
          const [orderId] = values;
          const unlocked = paymentLocks.delete(orderId);
          if (unlocked) {
            this.paymentLocks.delete(orderId);
          }
          return { rows: [{ unlocked }], rowCount: 1 };
        }
        if (normalized === "BEGIN") {
          if (!releaseTx) {
            releaseTx = await this.acquireLock();
            txSnapshot = this.snapshot();
          }
          return { rows: [], rowCount: 0 };
        }
        if (normalized === "COMMIT") {
          const rel = releaseTx;
          releaseTx = null;
          txSnapshot = null;
          if (rel) {
            rel();
          }
          return { rows: [], rowCount: 0 };
        }
        if (normalized === "ROLLBACK") {
          if (txSnapshot) {
            this.restore(txSnapshot);
            txSnapshot = null;
          }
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
        for (const orderId of paymentLocks) {
          this.paymentLocks.delete(orderId);
        }
        if (releaseTx) {
          const rel = releaseTx;
          releaseTx = null;
          txSnapshot = null;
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
    if (normalized.startsWith("SELECT status, count(*) AS count,")) {
      const grouped = new Map();
      for (const order of this.orders.values()) {
        const group = grouped.get(order.status) ?? {
          status: order.status, count: 0, oldest_age_seconds: 0,
        };
        group.count++;
        group.oldest_age_seconds = Math.max(group.oldest_age_seconds, (Date.now() - order.updated_at) / 1000);
        grouped.set(order.status, group);
      }
      const rows = [...grouped.values()];
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith("SELECT pg_advisory_xact_lock")) {
      return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
    }

    if (normalized.startsWith("TRUNCATE TABLE checkout.")) {
      this.orders.clear();
      this.seats.clear();
      this.outbox.clear();
      this.nextId = 1;
      this.nextOutboxId = 1;
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith("INSERT INTO checkout.outbox")) {
      const [message_id, order_id, stream_name, payload, created_at] = values;
      for (const existing of this.outbox.values()) {
        if (String(existing.order_id) === String(order_id) || existing.message_id === message_id) {
          const err = new Error("duplicate outbox row");
          err.code = "23505";
          throw err;
        }
      }
      const id = String(this.nextOutboxId++);
      const row = {
        outbox_id: id,
        message_id,
        order_id: String(order_id),
        stream_name,
        payload,
        created_at,
        published_at: null,
      };
      this.outbox.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (normalized.includes("FROM checkout.outbox WHERE published_at IS NULL")) {
      const limit = Number(values[0] ?? 100);
      const rows = [...this.outbox.values()]
        .filter((r) => r.published_at === null)
        .sort((a, b) => Number(a.outbox_id) - Number(b.outbox_id))
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    if (normalized.startsWith("UPDATE checkout.outbox SET published_at = $2")) {
      const [ids, publishedAt] = values;
      let count = 0;
      for (const id of ids.map(String)) {
        const row = this.outbox.get(id);
        if (row) {
          row.published_at = publishedAt;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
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
      if (!row || row.status !== "RESERVED" || row.held || !row.hold_until || row.hold_until <= now) {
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

    if (normalized.startsWith("SELECT order_id FROM checkout.orders WHERE status = $1 AND updated_at <= $2")) {
      const [status, cutoff, after, limit] = values;
      const rows = [...this.orders.values()]
        .filter((row) => row.status === status && row.updated_at <= cutoff && Number(row.order_id) > Number(after))
        .sort((a, b) => Number(a.order_id) - Number(b.order_id))
        .slice(0, limit)
        .map(({ order_id }) => ({ order_id }));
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
