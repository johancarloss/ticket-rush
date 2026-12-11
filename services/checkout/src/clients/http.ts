import type { Span } from "@opentelemetry/api";
import { injectTrace, traceUpstream } from "../trace-context.js";
import type { CircuitBreaker } from "./circuit-breaker.js";

export class UpstreamHttpError extends Error {
  readonly service: string;
  readonly status: number;
  readonly errorCode: string | undefined;
  readonly body: unknown;

  constructor(service: string, status: number, message: string, errorCode?: string, body?: unknown) {
    super(message);
    this.name = "UpstreamHttpError";
    this.service = service;
    this.status = status;
    this.errorCode = errorCode;
    this.body = body;
  }
}

export interface JsonRequestOptions {
  service: string;
  method: "GET" | "POST" | "PUT";
  url: string;
  timeoutMs: number;
  breaker: CircuitBreaker;
  headers?: Record<string, string>;
  body?: unknown;
}

export function requestJson<T>(options: JsonRequestOptions): Promise<T> {
  return options.breaker.execute(
    () => traceUpstream(options.service, options.method, (span) => fetchJson<T>(options, span)),
    (error) => !(error instanceof UpstreamHttpError) || error.status >= 500,
  );
}

async function fetchJson<T>(options: JsonRequestOptions, span: Span): Promise<T> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...options.headers,
  };
  injectTrace(headers);

  let payload: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.body);
  }

  const response = await fetch(options.url, {
    method: options.method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(options.timeoutMs),
  });

  span.setAttribute("http.response.status_code", response.status);
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const errorObj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
    const errorCode = typeof errorObj?.error === "string" ? errorObj.error : undefined;
    const detail = typeof errorObj?.message === "string"
      ? errorObj.message
      : `${options.service} responded with status ${response.status}`;
    throw new UpstreamHttpError(options.service, response.status, detail, errorCode, parsed);
  }

  return parsed as T;
}
