import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { InventoryClient } from "./clients/inventory.js";
import type { PaymentClient } from "./clients/payment.js";
import type { Logger } from "./logger.js";

export interface AppDependencies {
  logger: Logger;
  inventoryClient?: InventoryClient;
  paymentClient?: PaymentClient;
  evaluationMode?: boolean;
}

type RouteResult = {
  status: number;
  route: string;
  body?: Record<string, unknown>;
  userId?: string;
};

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const trimmed = raw[0]?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function respond(response: ServerResponse, result: RouteResult): void {
  if (result.body === undefined) {
    response.writeHead(result.status);
    response.end();
    return;
  }
  response.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(result.body));
}

function requireBuyerId(request: IncomingMessage, route: string): string | RouteResult {
  const userId = readHeader(request, "x-user-id");
  if (!userId) {
    request.resume();
    return {
      status: 401,
      route,
      body: {
        error: "unauthenticated",
        message: "missing authenticated user identity",
      },
    };
  }
  return userId;
}

function handle(request: IncomingMessage, url: URL, evaluationMode: boolean): RouteResult {
  const { pathname } = url;

  if (request.method === "GET" && pathname === "/health") {
    return { status: 200, route: "/health", body: { status: "ok" } };
  }

  if (pathname === "/api/orders") {
    if (request.method === "GET") {
      const auth = requireBuyerId(request, "/api/orders");
      if (typeof auth !== "string") {
        return auth;
      }
      return {
        status: 200,
        route: "/api/orders",
        userId: auth,
        body: { orders: [] },
      };
    }

    if (request.method === "POST") {
      const auth = requireBuyerId(request, "/api/orders");
      if (typeof auth !== "string") {
        return auth;
      }
      request.resume();
      return {
        status: 501,
        route: "/api/orders",
        userId: auth,
        body: {
          error: "not_implemented",
          message: "order reservation is not implemented in the skeleton",
        },
      };
    }
  }

  const orderPayMatch = pathname.match(/^\/api\/orders\/([^/]+)\/pay$/);
  if (request.method === "POST" && orderPayMatch) {
    const auth = requireBuyerId(request, "/api/orders/{id}/pay");
    if (typeof auth !== "string") {
      return auth;
    }
    request.resume();
    return {
      status: 501,
      route: "/api/orders/{id}/pay",
      userId: auth,
      body: {
        error: "not_implemented",
        message: "order payment is not implemented in the skeleton",
      },
    };
  }

  const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (request.method === "GET" && orderMatch) {
    const auth = requireBuyerId(request, "/api/orders/{id}");
    if (typeof auth !== "string") {
      return auth;
    }
    return {
      status: 404,
      route: "/api/orders/{id}",
      userId: auth,
      body: {
        error: "order_not_found",
        message: `order ${orderMatch[1]} not found`,
      },
    };
  }

  if (evaluationMode && request.method === "GET" && pathname === "/internal/evaluation/orders") {
    const eventId = url.searchParams.get("event_id")?.trim();
    if (!eventId) {
      return {
        status: 400,
        route: "/internal/evaluation/orders",
        body: {
          error: "invalid_request",
          message: "event_id query parameter is required",
        },
      };
    }
    return {
      status: 200,
      route: "/internal/evaluation/orders",
      body: { orders: [] },
    };
  }

  if (evaluationMode && request.method === "POST" && pathname === "/internal/evaluation/reset") {
    request.resume();
    return {
      status: 204,
      route: "/internal/evaluation/reset",
    };
  }

  request.resume();
  return {
    status: 404,
    route: "unmatched",
    body: { error: "not_found", message: "route not found" },
  };
}

export function createAppServer(deps: AppDependencies): Server {
  const evaluationMode = deps.evaluationMode ?? false;

  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const result = handle(request, url, evaluationMode);

    const logFields: Record<string, unknown> = {
      method: request.method ?? "UNKNOWN",
      route: result.route,
      status: result.status,
    };
    if (result.userId) {
      logFields.user_id = result.userId;
    }

    deps.logger.info("http request handled", logFields);
    respond(response, result);
  });
}
