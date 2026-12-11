import type { Logger } from "./logger.js";
import type { OrderRepository } from "./orders-repository.js";
import type { PaymentSagaService } from "./payment-saga-service.js";
import { traceOperation } from "./trace-context.js";

const PAGE_SIZE = 50;

export class RecoveryWorker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;

  constructor(
    private readonly orders: OrderRepository,
    private readonly saga: PaymentSagaService,
    private readonly logger: Logger,
    private readonly pollIntervalMs: number,
    private readonly payingAgeMs: number,
  ) {}

  start(): void {
    if (this.timer) {
      return;
    }
    this.stopping = false;
    this.timer = setInterval(() => void this.runOnce(), this.pollIntervalMs);
    this.timer.unref();
    void this.runOnce();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  runOnce(): Promise<void> {
    this.running ??= this.recoverPending().catch((error: unknown) => {
      this.logger.error("recovery scan failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async recoverPending(): Promise<void> {
    const now = Date.now();
    const payingBefore = new Date(now - this.payingAgeMs);
    const refundBefore = new Date(now);
    for (const [status, cutoff] of [
      ["AWAITING_REFUND", refundBefore],
      ["PAYING", payingBefore],
    ] as const) {
      let after = "0";
      while (!this.stopping) {
        const orderIds = await this.orders.listRecoveryIds(status, cutoff, after, PAGE_SIZE);
        for (const orderId of orderIds) {
          if (this.stopping) {
            return;
          }
          try {
            await traceOperation("checkout recover order", () => this.saga.recoverOrder(orderId, status, cutoff));
          } catch (error) {
            this.logger.error("order recovery failed; will retry", {
              order_id: orderId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (orderIds.length < PAGE_SIZE) {
          break;
        }
        after = orderIds[orderIds.length - 1];
      }
    }
  }
}
