import { trace } from "@opentelemetry/api";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "./logger.js";
import { observeRequest, registry } from "./metrics.js";

type JsonResponse = {
  status: number;
  route: string;
  body: Record<string, unknown>;
};

function respond(response: ServerResponse, result: JsonResponse): void {
  response.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(result.body));
}

function handle(request: IncomingMessage, pathname: string): JsonResponse {
  if (request.method === "GET" && pathname === "/health") {
    return { status: 200, route: "/health", body: { status: "ok" } };
  }

  if (request.method === "GET" && pathname === "/api/events") {
    return { status: 200, route: "/api/events", body: { events: [] } };
  }

  if (request.method === "GET" && /^\/api\/events\/[^/]+\/seats$/.test(pathname)) {
    return {
      status: 200,
      route: "/api/events/{event_id}/seats",
      body: { seats: [] },
    };
  }

  const eventMatch = pathname.match(/^\/api\/events\/([^/]+)$/);
  if (request.method === "GET" && eventMatch) {
    return {
      status: 404,
      route: "/api/events/{id}",
      body: {
        error: "event_not_found",
        message: `event ${eventMatch[1]} not found`,
      },
    };
  }

  if (request.method === "POST" && pathname === "/api/events") {
    request.resume();
    return {
      status: 501,
      route: "/api/events",
      body: {
        error: "not_implemented",
        message: "event creation is not implemented in the skeleton",
      },
    };
  }

  request.resume();
  return {
    status: 404,
    route: "unmatched",
    body: { error: "not_found", message: "route not found" },
  };
}

async function serveMetrics(response: ServerResponse, logger: Logger): Promise<void> {
  try {
    const body = await registry.metrics();
    response.writeHead(200, { "content-type": registry.contentType });
    response.end(body);
  } catch (error) {
    logger.error("metrics collection failed", { error: error instanceof Error ? error.message : String(error) });
    response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    response.end("metrics unavailable");
  }
}

export function createAppServer(logger: Logger): Server {
  return createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method === "GET" && pathname === "/metrics") {
      void serveMetrics(response, logger);
      return;
    }

    const startedAt = process.hrtime.bigint();
    const result = handle(request, pathname);
    // Name the span after the route pattern so Jaeger groups requests the same way the metrics do.
    const span = trace.getActiveSpan();
    span?.setAttribute("http.route", result.route);
    span?.updateName(`${request.method ?? "UNKNOWN"} ${result.route}`);
    response.once("finish", () => {
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      observeRequest(result.route, request.method ?? "UNKNOWN", result.status, seconds);
    });
    logger.info("http request handled", {
      method: request.method ?? "UNKNOWN",
      route: result.route,
      status: result.status,
    });
    respond(response, result);
  });
}
