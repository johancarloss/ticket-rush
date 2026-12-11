import assert from "node:assert/strict";
import { test } from "node:test";
import { UpstreamHttpError } from "../dist/clients/http.js";
import { OrderRepository } from "../dist/orders-repository.js";
import { PaymentSagaService } from "../dist/payment-saga-service.js";
import { RecoveryWorker } from "../dist/recovery-worker.js";
import { SerializedMemoryOrderDb } from "./helpers/memory-order-db.mjs";

function setup(paymentClient, inventoryClient) {
  const db = new SerializedMemoryOrderDb();
  const orders = new OrderRepository(db);
  const logger = { error() {} };
  const saga = new PaymentSagaService({
    orderRepository: orders,
    paymentClient,
    inventoryClient,
    logger,
    evaluationMode: false,
    holdTtlSeconds: 300,
  });
  return {
    db,
    orders,
    worker: new RecoveryWorker(orders, saga, logger, 2000, 10_000),
    newWorker: () => new RecoveryWorker(new OrderRepository(db), saga, logger, 2000, 10_000),
    async paying(key, ageMs = 20_000) {
      const now = new Date(Date.now() - ageMs);
      const order = await orders.createOrder({
        eventId: "event",
        eventName: "Show",
        userId: "buyer",
        idempotencyKey: key,
        requestFingerprint: key,
        status: "RESERVED",
        held: true,
        totalCents: 1000,
        holdUntil: new Date(Date.now() + 60_000),
        seats: [{ seatId: "ARENA-A-01-001", priceCents: 1000 }],
        now,
      });
      await orders.startPaying(order.orderId, { now });
      return order.orderId;
    },
  };
}

test("recovery completes stale paid and unpaid orders, leaving recent orders alone", async () => {
  const calls = [];
  const charges = new Map();
  const { db, orders, worker, paying } = setup({
    async listChargesByOrder(orderId) {
      calls.push(["lookup", orderId]);
      return { items: charges.get(orderId) ?? [] };
    },
  }, {
    async sellSeats(payload) { calls.push(["sell", payload]); },
    async releaseSeats(payload) { calls.push(["release", payload]); },
  });
  const paid = await paying("paid");
  const unpaid = await paying("unpaid");
  const declined = await paying("declined");
  const recent = await paying("recent", 0);
  charges.set(paid, [{ id: "charge-paid", status: "approved" }]);
  charges.set(declined, [{ id: "charge-declined", status: "declined" }]);

  await worker.runOnce();

  assert.equal((await orders.findById(paid)).status, "CONFIRMED");
  assert.equal((await orders.findById(paid)).paymentChargeId, "charge-paid");
  assert.equal((await orders.findById(unpaid)).cancelReason, "expired");
  assert.equal((await orders.findById(declined)).cancelReason, "payment_declined");
  assert.equal((await orders.findById(recent)).status, "PAYING");
  assert.deepEqual(calls.map(([operation]) => operation), ["lookup", "sell", "lookup", "release", "lookup", "release"]);
  assert.equal(db.outbox.size, 1);
  assert.equal(JSON.parse([...db.outbox.values()][0].payload).order_id, paid);
});

test("refund retries after Payment recovers and replicas do not refund concurrently", async () => {
  const attempts = [];
  let online = false;
  let beginRefund;
  const refundStarted = new Promise((resolve) => { beginRefund = resolve; });
  let finishRefund;
  const refundPending = new Promise((resolve) => { finishRefund = resolve; });
  let releases = 0;
  const { orders, worker, newWorker, paying } = setup({
    async createRefund(key, chargeId) {
      attempts.push([key, chargeId]);
      if (!online) {
        throw new Error("payment unavailable");
      }
      beginRefund();
      await refundPending;
    },
  }, {
    async releaseSeats() { releases++; },
  });
  const id = await paying("refund");
  await orders.markAwaitingRefund(id, { paymentChargeId: "charge-to-refund" });
  await worker.runOnce();
  assert.equal((await orders.findById(id)).status, "AWAITING_REFUND");

  online = true;
  const active = worker.runOnce();
  await refundStarted;
  try {
    await newWorker().runOnce();
    assert.deepEqual(attempts, Array(2).fill([`refund-${id}`, "charge-to-refund"]));
  } finally {
    finishRefund();
    await active;
  }
  await worker.runOnce();
  assert.equal(attempts.length, 2);
  assert.equal(releases, 1);
  assert.equal((await orders.findById(id)).cancelReason, "sale_failed");
});

test("recovery retries a lost sale response before deciding to refund", async () => {
  let paymentOnline = false;
  let sellAttempts = 0;
  const { orders, worker, paying } = setup({
    async listChargesByOrder() {
      if (!paymentOnline) {
        throw new Error("payment unavailable");
      }
      return { items: [{ id: "charge", status: "approved" }] };
    },
  }, {
    async sellSeats() {
      if (++sellAttempts === 1) {
        throw new Error("connection lost after sale");
      }
    },
  });
  const id = await paying("uncertain");
  await worker.runOnce();
  assert.equal(sellAttempts, 0);
  paymentOnline = true;
  await worker.runOnce();
  assert.equal((await orders.findById(id)).status, "PAYING");
  await worker.runOnce();
  assert.equal((await orders.findById(id)).status, "CONFIRMED");
});

test("recovery queues a refund after Inventory definitively rejects the sale", async () => {
  const { orders, worker, paying } = setup({
    async listChargesByOrder() { return { items: [{ id: "charge", status: "approved" }] }; },
  }, {
    async sellSeats() { throw new UpstreamHttpError("inventory", 409, "seat unavailable"); },
  });
  const id = await paying("sale-conflict");
  await worker.runOnce();
  const order = await orders.findById(id);
  assert.equal(order.status, "AWAITING_REFUND");
  assert.equal(order.paymentChargeId, "charge");
});
