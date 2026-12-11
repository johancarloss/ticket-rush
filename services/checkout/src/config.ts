export interface CheckoutConfig {
  port: number;
  databaseUrl: string;
  databasePoolMax: number;
  redisUrl: string;
  inventoryUrl: string;
  paymentUrl: string;
  httpClientTimeoutMs: number;
  holdTtlSeconds: number;
  outboxPollIntervalMs: number;
  recoveryPollIntervalMs: number;
  recoveryPayingAgeSeconds: number;
  evaluationMode: boolean;
}

export function readPort(rawPort: string | undefined = process.env.PORT): number {
  const port = Number(rawPort ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function readBaseUrl(name: string, rawValue: string | undefined, fallback: string): string {
  const candidate = (rawValue ?? fallback).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https`);
  }
  return candidate.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CheckoutConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("missing required environment variable DATABASE_URL");
  }

  const timeoutMs = Number(env.HTTP_CLIENT_TIMEOUT_MS ?? "5000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 120000) {
    throw new Error("HTTP_CLIENT_TIMEOUT_MS must be an integer between 50 and 120000");
  }

  const evaluationMode = env.EVALUATION_MODE === "true";
  const defaultHoldTtl = evaluationMode ? "20" : "300";
  const holdTtlSeconds = Number(env.HOLD_TTL_SECONDS ?? defaultHoldTtl);
  if (!Number.isInteger(holdTtlSeconds) || holdTtlSeconds < 1 || holdTtlSeconds > 3600) {
    throw new Error("HOLD_TTL_SECONDS must be an integer between 1 and 3600");
  }

  const outboxPollIntervalMs = Number(env.OUTBOX_POLL_INTERVAL_MS ?? "500");
  if (!Number.isInteger(outboxPollIntervalMs) || outboxPollIntervalMs < 20 || outboxPollIntervalMs > 60000) {
    throw new Error("OUTBOX_POLL_INTERVAL_MS must be an integer between 20 and 60000");
  }

  const recoveryPollIntervalMs = Number(env.RECOVERY_POLL_INTERVAL_MS ?? "2000");
  if (!Number.isInteger(recoveryPollIntervalMs) || recoveryPollIntervalMs < 20 || recoveryPollIntervalMs > 60000) {
    throw new Error("RECOVERY_POLL_INTERVAL_MS must be an integer between 20 and 60000");
  }
  const defaultRecoveryAge = Math.max(10, Math.ceil(timeoutMs * 2 / 1000));
  const recoveryPayingAgeSeconds = Number(env.RECOVERY_PAYING_AGE_SECONDS ?? defaultRecoveryAge);
  if (!Number.isInteger(recoveryPayingAgeSeconds) || recoveryPayingAgeSeconds < 1 || recoveryPayingAgeSeconds > 3600) {
    throw new Error("RECOVERY_PAYING_AGE_SECONDS must be an integer between 1 and 3600");
  }

  // Each replica opens up to this many connections; the sum over all services must stay under Postgres max_connections.
  const databasePoolMax = Number(env.DATABASE_POOL_MAX ?? "10");
  if (!Number.isInteger(databasePoolMax) || databasePoolMax < 1 || databasePoolMax > 100) {
    throw new Error("DATABASE_POOL_MAX must be an integer between 1 and 100");
  }
  return {
    port: readPort(env.PORT),
    databaseUrl,
    databasePoolMax,
    redisUrl: (env.REDIS_URL ?? "redis://redis:6379").trim(),
    inventoryUrl: readBaseUrl("INVENTORY_URL", env.INVENTORY_URL, "http://inventory:8080"),
    paymentUrl: readBaseUrl("PAYMENT_URL", env.PAYMENT_URL, "http://payment:8080"),
    httpClientTimeoutMs: timeoutMs,
    holdTtlSeconds,
    outboxPollIntervalMs,
    recoveryPollIntervalMs,
    recoveryPayingAgeSeconds,
    evaluationMode,
  };
}
