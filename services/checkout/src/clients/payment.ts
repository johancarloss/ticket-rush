import { measureSagaStep } from "../metrics.js";
import { readBaseUrl } from "../config.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { requestJson } from "./http.js";

export type PaymentSimulationMode = "approve" | "decline" | "delay";
export type ChargeStatus = "approved" | "declined" | "refunded";

export interface ChargeRequest {
  order_id: string;
  amount_cents: number;
  currency: "BRL";
  simulation?: PaymentSimulationMode;
}

export interface Charge {
  id: string;
  order_id: string;
  amount_cents: number;
  currency: "BRL";
  status: ChargeStatus;
  decline_reason: string | null;
  created_at: string;
  refunded_at: string | null;
}

export interface ChargeList {
  items: Charge[];
}

export interface Refund {
  id: string;
  charge_id: string;
  order_id: string;
  amount_cents: number;
  currency: "BRL";
  created_at: string;
}

export interface PaymentClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
}

export class PaymentClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly breaker = new CircuitBreaker("payment");

  constructor(options: PaymentClientOptions = {}) {
    this.baseUrl = readBaseUrl("PAYMENT_URL", options.baseUrl ?? process.env.PAYMENT_URL, "http://payment:8080");
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async createCharge(
    idempotencyKey: string,
    payload: ChargeRequest,
    headers?: Record<string, string>,
  ): Promise<Charge> {
    return measureSagaStep("charge", () => requestJson<Charge>({
      service: "payment",
      method: "POST",
      url: `${this.baseUrl}/charges`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers: {
        ...headers,
        "Idempotency-Key": idempotencyKey,
      },
      body: payload,
    }));
  }

  async listChargesByOrder(orderId: string, headers?: Record<string, string>): Promise<ChargeList> {
    const query = new URLSearchParams({ order_id: orderId });
    return measureSagaStep("lookup_charge", () => requestJson<ChargeList>({
      service: "payment",
      method: "GET",
      url: `${this.baseUrl}/charges?${query.toString()}`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
    }));
  }

  async createRefund(
    idempotencyKey: string,
    chargeId: string,
    headers?: Record<string, string>,
  ): Promise<Refund> {
    return measureSagaStep("refund", () => requestJson<Refund>({
      service: "payment",
      method: "POST",
      url: `${this.baseUrl}/refunds`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers: {
        ...headers,
        "Idempotency-Key": idempotencyKey,
      },
      body: { charge_id: chargeId },
    }));
  }
}
