import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { InventoryClient } from "./clients/inventory.js";
import type { PaymentClient } from "./clients/payment.js";
import type { Logger } from "./logger.js";
import { createCheckoutMetrics } from "./metrics.js";
import { nameHttpRoute } from "./trace-context.js";
import {
  toEvaluationOrderDto,
  toPublicOrderDto,
  type OrderRepository,
} from "./orders-repository.js";
import type { OutboxPublisher } from "./outbox.js";
import { PaymentSagaService } from "./payment-saga-service.js";
import { ReservationService } from "./reservation-service.js";

const MAX_BODY_BYTES = 64 * 1024;

export interface AppDependencies {
  logger: Logger;
  orderRepository?: OrderRepository;
  inventoryClient?: InventoryClient;
  paymentClient?: PaymentClient;
  outboxPublisher?: OutboxPublisher;
  reservationService?: ReservationService;
  paymentSagaService?: PaymentSagaService;
  evaluationMode?: boolean;
  holdTtlSeconds?: number;
}

type RouteResult = {
  status: number;
  route: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown> | string;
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

async function readJsonBody(request: IncomingMessage): Promise<
  { ok: true; value: unknown } | { ok: false; message: string }
> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) {
      return { ok: false, message: "request body is too large" };
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return { ok: false, message: "request body must not be empty" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, message: "request body must be valid JSON" };
  }
}

function respond(response: ServerResponse, result: RouteResult): void {
  const extraHeaders = result.headers ?? {};
  if (result.body === undefined) {
    response.writeHead(result.status, extraHeaders);
    response.end();
    return;
  }
  response.writeHead(result.status, {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  response.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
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

async function handle(
  request: IncomingMessage,
  url: URL,
  deps: AppDependencies,
  reservationService: ReservationService | undefined,
  paymentSagaService: PaymentSagaService | undefined,
  evaluationMode: boolean,
  metrics: ReturnType<typeof createCheckoutMetrics>,
): Promise<RouteResult> {
  const { pathname } = url;

  if (request.method === "GET" && pathname === "/health") {
    return { status: 200, route: "/health", body: { status: "ok" } };
  }
  if (request.method === "GET" && pathname === "/metrics") {
    return {
      status: 200,
      route: "/metrics",
      headers: { "content-type": metrics.contentType },
      body: await metrics.render(),
    };
  }

  if (pathname === "/api/orders") {
    if (request.method === "GET") {
      const auth = requireBuyerId(request, "/api/orders");
      if (typeof auth !== "string") {
        return auth;
      }
      const eventId = url.searchParams.get("event_id")?.trim() || undefined;
      const orders = deps.orderRepository
        ? await deps.orderRepository.listByUser(auth, eventId)
        : [];
      const now = new Date();
      return {
        status: 200,
        route: "/api/orders",
        userId: auth,
        body: { orders: orders.map((order) => toPublicOrderDto(order, now)) },
      };
    }

    if (request.method === "POST") {
      const auth = requireBuyerId(request, "/api/orders");
      if (typeof auth !== "string") {
        return auth;
      }
      if (!reservationService) {
        request.resume();
        return {
          status: 501,
          route: "/api/orders",
          userId: auth,
          body: {
            error: "not_implemented",
            message: "order reservation service is not configured",
          },
        };
      }

      const idempotencyKey = readHeader(request, "idempotency-key");
      if (!idempotencyKey) {
        request.resume();
        return {
          status: 400,
          route: "/api/orders",
          userId: auth,
          body: {
            error: "missing_idempotency_key",
            message: "Idempotency-Key header is required",
          },
        };
      }

      const bodyRes = await readJsonBody(request);
      if (!bodyRes.ok) {
        return {
          status: 400,
          route: "/api/orders",
          userId: auth,
          body: {
            error: "invalid_request",
            message: bodyRes.message,
          },
        };
      }

      const outcome = await reservationService.reserveOrder({
        authenticatedUserId: auth,
        authorizationHeader: readHeader(request, "authorization"),
        idempotencyKey,
        rawBody: bodyRes.value,
      });

      return {
        status: outcome.status,
        route: "/api/orders",
        headers: outcome.headers,
        body: outcome.body,
        userId: auth,
      };
    }
  }

  const orderPayMatch = pathname.match(/^\/api\/orders\/([^/]+)\/pay$/);
  if (request.method === "POST" && orderPayMatch) {
    const auth = requireBuyerId(request, "/api/orders/{id}/pay");
    if (typeof auth !== "string") {
      return auth;
    }
    if (!paymentSagaService) {
      request.resume();
      return {
        status: 501,
        route: "/api/orders/{id}/pay",
        userId: auth,
        body: {
          error: "not_implemented",
          message: "order payment service is not configured",
        },
      };
    }

    const idempotencyKey = readHeader(request, "idempotency-key");
    if (!idempotencyKey) {
      request.resume();
      return {
        status: 400,
        route: "/api/orders/{id}/pay",
        userId: auth,
        body: {
          error: "missing_idempotency_key",
          message: "Idempotency-Key header is required",
        },
      };
    }

    const bodyRes = await readJsonBody(request);
    if (!bodyRes.ok) {
      return {
        status: 400,
        route: "/api/orders/{id}/pay",
        userId: auth,
        body: {
          error: "invalid_request",
          message: bodyRes.message,
        },
      };
    }

    const outcome = await paymentSagaService.payOrder({
      orderId: decodeURIComponent(orderPayMatch[1]),
      authenticatedUserId: auth,
      idempotencyKey,
      traceparent: readHeader(request, "traceparent"),
      rawBody: bodyRes.value,
    });

    return {
      status: outcome.status,
      route: "/api/orders/{id}/pay",
      headers: outcome.headers,
      body: outcome.body,
      userId: auth,
    };
  }

  const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (request.method === "GET" && orderMatch) {
    const auth = requireBuyerId(request, "/api/orders/{id}");
    if (typeof auth !== "string") {
      return auth;
    }
    const orderId = decodeURIComponent(orderMatch[1]);
    const order = deps.orderRepository ? await deps.orderRepository.findById(orderId) : null;
    if (!order) {
      return {
        status: 404,
        route: "/api/orders/{id}",
        userId: auth,
        body: {
          error: "order_not_found",
          message: `order ${orderId} not found`,
        },
      };
    }

    if (!evaluationMode && order.userId !== auth) {
      return {
        status: 403,
        route: "/api/orders/{id}",
        userId: auth,
        body: {
          error: "forbidden",
          message: "order belongs to another buyer",
        },
      };
    }

    return {
      status: 200,
      route: "/api/orders/{id}",
      userId: auth,
      body: toPublicOrderDto(order) as unknown as Record<string, unknown>,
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
    const orders = deps.orderRepository
      ? await deps.orderRepository.listByEventForEvaluation(eventId)
      : [];
    return {
      status: 200,
      route: "/internal/evaluation/orders",
      body: { orders: orders.map((order) => toEvaluationOrderDto(order)) },
    };
  }

  if (evaluationMode && request.method === "POST" && pathname === "/internal/evaluation/reset") {
    request.resume();
    if (deps.orderRepository) {
      await deps.orderRepository.resetAll();
    }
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
  const metrics = createCheckoutMetrics(deps.orderRepository);
  const evaluationMode = deps.evaluationMode ?? false;
  const holdTtlSeconds = deps.holdTtlSeconds ?? (evaluationMode ? 20 : 300);
  const reservationService =
    deps.reservationService ??
    (deps.orderRepository && deps.inventoryClient
      ? new ReservationService({
          orderRepository: deps.orderRepository,
          inventoryClient: deps.inventoryClient,
          logger: deps.logger,
          evaluationMode,
          holdTtlSeconds,
        })
      : undefined);

  const paymentSagaService =
    deps.paymentSagaService ??
    (deps.orderRepository && deps.inventoryClient && deps.paymentClient
      ? new PaymentSagaService({
          orderRepository: deps.orderRepository,
          inventoryClient: deps.inventoryClient,
          paymentClient: deps.paymentClient,
          outboxPublisher: deps.outboxPublisher,
          logger: deps.logger,
          evaluationMode,
          holdTtlSeconds,
        })
      : undefined);

  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const started = performance.now();
    const method = request.method ?? "UNKNOWN";
    let route = "error";
    response.once("finish", () => {
      metrics.observeRequest(route, method, response.statusCode, (performance.now() - started) / 1000);
    });
    void handle(request, url, deps, reservationService, paymentSagaService, evaluationMode, metrics)
      .then((result) => {
        route = result.route;
        nameHttpRoute(method, route);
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
      })
      .catch((error: unknown) => {
        deps.logger.error("http request failed", {
          method: request.method ?? "UNKNOWN",
          path: url.pathname,
          error: error instanceof Error ? error.message : String(error),
        });
        respond(response, {
          status: 500,
          route: "error",
          body: {
            error: "internal_error",
            message: "unexpected internal error",
          },
        });
      });
  });
}
