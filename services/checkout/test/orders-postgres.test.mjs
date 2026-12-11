import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { runMigrations } from "../dist/migrate.js";
import { OrderRepository } from "../dist/orders-repository.js";
import { buildTicketIssuedEvent, insertOutboxTicketIssued } from "../dist/outbox.js";

const requiresDatabase = {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is not set; requires Compose PostgreSQL",
};

test(
  "PostgreSQL integration: migrations create checkout.orders/order_seats and only one concurrent pay wins",
  requiresDatabase,
  async () => {
    const databaseUrl = process.env.DATABASE_URL;
    await runMigrations(databaseUrl, () => {});

    const pool = new Pool({ connectionString: databaseUrl, max: 10 });
    const repo = new OrderRepository(pool);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    let createdOrderId = null;

    try {
      const now = new Date();
      const holdUntil = new Date(now.getTime() + 300_000);
      const renewedHoldUntil = new Date(now.getTime() + 600_000);

      const created = await repo.createOrder({
        eventId: `EV-${suffix}`,
        userId: `buyer-${suffix}`,
        idempotencyKey: `idem-${suffix}`,
        requestFingerprint: `EV-${suffix}:S1,S2`,
        status: "RESERVED",
        held: true,
        totalCents: 90000,
        holdUntil,
        seats: [
          { seatId: "S1", priceCents: 45000 },
          { seatId: "S2", priceCents: 45000 },
        ],
        now,
      });
      createdOrderId = created.orderId;

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          repo.startPaying(created.orderId, {
            payIdempotencyKey: `pay-${idx}`,
            renewHoldUntil: renewedHoldUntil,
          }),
        ),
      );

      const winners = results.filter((r) => r.applied);
      const losers = results.filter((r) => !r.applied);

      assert.equal(winners.length, 1);
      assert.equal(losers.length, 9);
      assert.equal(winners[0].order.status, "PAYING");
      const metrics = await repo.readMetrics();
      assert.ok(metrics.counts.get("PAYING") >= 1);
      assert.ok(metrics.oldestRefundAgeSeconds >= 0);

      await repo.withPaymentLock(created.orderId, async () => {
        let secondLockAcquired = false;
        const secondRepo = new OrderRepository(pool);
        await secondRepo.withPaymentLock(created.orderId, async () => { secondLockAcquired = true; });
        assert.equal(secondLockAcquired, false);
      });
      assert.equal(await repo.withPaymentLock(created.orderId, async () => true), true);

      const confirmed = await repo.withPaymentLock(created.orderId, async (client) => {
        await assert.rejects(repo.confirmOrder(created.orderId, {
          withinTransaction: async () => { throw new Error("outbox write failed"); },
        }, client), /outbox write failed/);
        assert.equal((await repo.findById(created.orderId, client)).status, "PAYING");
        return repo.confirmOrder(created.orderId, {
          paymentChargeId: "charge-uuid-1",
          withinTransaction: (tx, order) => insertOutboxTicketIssued(tx, buildTicketIssuedEvent(order)),
        }, client);
      });
      assert.equal(confirmed.applied, true);
      assert.equal(confirmed.order.status, "CONFIRMED");
      const { rows: events } = await pool.query("SELECT payload FROM checkout.outbox WHERE order_id = $1", [created.orderId]);
      assert.equal(events.length, 1);
      assert.equal(JSON.parse(events[0].payload).order_id, created.orderId);

      const secondConfirm = await repo.confirmOrder(created.orderId);
      assert.equal(secondConfirm.applied, false);
      assert.equal(secondConfirm.reason, "status_changed");
    } finally {
      if (createdOrderId) {
        await pool.query("DELETE FROM checkout.orders WHERE order_id = $1", [createdOrderId]);
      }
      await pool.end();
    }
  },
);
