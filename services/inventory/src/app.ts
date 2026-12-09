import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "./logger.js";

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

export function createAppServer(logger: Logger): Server {
  return createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const result = handle(request, pathname);
    logger.info("http request handled", {
      method: request.method ?? "UNKNOWN",
      route: result.route,
      status: result.status,
    });
    respond(response, result);
  });
}
