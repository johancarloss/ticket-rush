import {
  context, propagation, trace, SpanKind, SpanStatusCode, type Span, type SpanOptions,
} from "@opentelemetry/api";

const tracer = trace.getTracer("ticket-rush.checkout");

export function traceOperation<T>(
  name: string,
  operation: (span: Span) => Promise<T>,
  options: SpanOptions = {},
): Promise<T> {
  return tracer.startActiveSpan(name, options, async (span) => {
    try {
      return await operation(span);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function traceUpstream<T>(
  service: string,
  method: string,
  operation: (span: Span) => Promise<T>,
): Promise<T> {
  return traceOperation(`${method} ${service}`, operation, {
    kind: SpanKind.CLIENT,
    attributes: { "http.request.method": method, "server.address": service },
  });
}

export function injectTrace(headers: Record<string, string>): void {
  propagation.inject(context.active(), headers);
}

export function activeTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  injectTrace(carrier);
  return carrier.traceparent;
}

export function nameHttpRoute(method: string, route: string): void {
  const span = trace.getActiveSpan();
  span?.setAttribute("http.route", route);
  span?.updateName(`${method} ${route}`);
}
