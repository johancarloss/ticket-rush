import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import { poolMetrics } from "./db-pool.js";
import type { OrderRepository } from "./orders-repository.js";
import { ORDER_STATUSES } from "./state-machine.js";

const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

type SagaStep = "hold" | "renew_hold" | "charge" | "sell" | "release" | "lookup_charge" | "refund" | "confirm";
const sagaDuration = new Histogram({
  name: "checkout_saga_step_duration_seconds",
  help: "Duration of Checkout SAGA steps by step and result.",
  labelNames: ["step", "result"] as const,
  buckets: durationBuckets,
  registers: [],
});

export async function measureSagaStep<T>(step: SagaStep, run: () => Promise<T>): Promise<T> {
  const end = sagaDuration.startTimer({ step });
  let result = "error";
  try {
    const value = await run();
    result = "success";
    return value;
  } finally {
    end({ result });
  }
}

export function createCheckoutMetrics(orders?: OrderRepository) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  registry.registerMetric(sagaDuration);
  poolMetrics.forEach((metric) => registry.registerMetric(metric));

  const httpRequests = new Counter({
    name: "checkout_http_requests_total",
    help: "Completed HTTP requests by route, method and status.",
    labelNames: ["route", "method", "status"] as const,
    registers: [registry],
  });
  const httpDuration = new Histogram({
    name: "checkout_http_request_duration_seconds",
    help: "Duration of HTTP requests by route, method and status.",
    labelNames: ["route", "method", "status"] as const,
    buckets: durationBuckets,
    registers: [registry],
  });
  const ordersByStatus = new Gauge({
    name: "checkout_orders",
    help: "Number of persisted orders by state, shared by all Checkout replicas.",
    labelNames: ["status"] as const,
    registers: [registry],
  });
  const oldestRefund = new Gauge({
    name: "checkout_oldest_awaiting_refund_age_seconds",
    help: "Age of the oldest order awaiting a refund, or zero when the queue is empty.",
    registers: [registry],
  });
  return {
    contentType: registry.contentType,
    async render(): Promise<string> {
      if (orders) {
        const { counts, oldestRefundAgeSeconds } = await orders.readMetrics();
        for (const status of ORDER_STATUSES) {
          ordersByStatus.set({ status }, counts.get(status) ?? 0);
        }
        oldestRefund.set(oldestRefundAgeSeconds);
      }
      return registry.metrics();
    },
    observeRequest(route: string, method: string, status: number, seconds: number): void {
      const labels = { route, method, status: String(status) };
      httpRequests.inc(labels);
      httpDuration.observe(labels, seconds);
    },
  };
}
