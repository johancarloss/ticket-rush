import { measureSagaStep } from "../metrics.js";
import { readBaseUrl } from "../config.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { requestJson } from "./http.js";

export interface InventoryEvent {
  event_id: string;
  name: string;
  venue_id: string;
  starts_at: string;
}

export interface BuyerSeatPayload {
  event_id: string;
  buyer_id: string;
  seat_ids: string[];
}

export interface HoldSeatPrice {
  seat_id: string;
  price_cents: number;
}

export interface HoldResult {
  event_id: string;
  buyer_id: string;
  seats: HoldSeatPrice[];
}

export interface SoldSeat {
  seat_id: string;
  buyer_id: string;
  sold_at?: string;
}

export interface SoldSeatList {
  seats: SoldSeat[];
}

export interface ReleasedSeatList {
  seat_ids: string[];
}

export interface InventoryClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
}

export class InventoryClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly breaker = new CircuitBreaker("inventory");

  constructor(options: InventoryClientOptions = {}) {
    this.baseUrl = readBaseUrl("INVENTORY_URL", options.baseUrl ?? process.env.INVENTORY_URL, "http://inventory:8080");
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async getEvent(eventId: string, headers?: Record<string, string>): Promise<InventoryEvent> {
    return requestJson<InventoryEvent>({
      service: "inventory",
      method: "GET",
      url: `${this.baseUrl}/api/events/${encodeURIComponent(eventId)}`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
    });
  }

  async holdSeats(payload: BuyerSeatPayload, headers?: Record<string, string>): Promise<HoldResult> {
    return measureSagaStep("hold", () => requestJson<HoldResult>({
      service: "inventory",
      method: "POST",
      url: `${this.baseUrl}/internal/holds`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
      body: payload,
    }));
  }

  async renewHold(payload: BuyerSeatPayload, headers?: Record<string, string>): Promise<HoldResult> {
    return measureSagaStep("renew_hold", () => requestJson<HoldResult>({
      service: "inventory",
      method: "POST",
      url: `${this.baseUrl}/internal/holds/renew`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
      body: payload,
    }));
  }

  async sellSeats(payload: BuyerSeatPayload, headers?: Record<string, string>): Promise<SoldSeatList> {
    return measureSagaStep("sell", () => requestJson<SoldSeatList>({
      service: "inventory",
      method: "POST",
      url: `${this.baseUrl}/internal/holds/sell`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
      body: payload,
    }));
  }

  async releaseSeats(payload: BuyerSeatPayload, headers?: Record<string, string>): Promise<ReleasedSeatList> {
    return measureSagaStep("release", () => requestJson<ReleasedSeatList>({
      service: "inventory",
      method: "POST",
      url: `${this.baseUrl}/internal/holds/release`,
      timeoutMs: this.timeoutMs,
      breaker: this.breaker,
      headers,
      body: payload,
    }));
  }
}
