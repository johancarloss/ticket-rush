import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { runMigrations } from "../dist/migrate.js";
import { OrderRepository } from "../dist/orders-repository.js";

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

      const confirmed = await repo.confirmOrder(created.orderId, {
        paymentChargeId: "charge-uuid-1",
      });
      assert.equal(confirmed.applied, true);
      assert.equal(confirmed.order.status, "CONFIRMED");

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
