import { Redis } from "ioredis";
import { createPool } from "./db-pool.js";
import { createAppServer } from "./app.js";
import { createLogger } from "./logger.js";
import { runMigrations } from "./migrate.js";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
}

function readPort(): number {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

function readHoldTtlSeconds(): number {
  const seconds = Number(process.env.HOLD_TTL_SECONDS ?? "300");
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
    throw new Error("HOLD_TTL_SECONDS must be an integer between 1 and 3600");
  }
  return seconds;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeServer(server: ReturnType<typeof createAppServer>): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function start(): Promise<void> {
  const logger = createLogger();
  const pool = createPool({ connectionString: requiredEnv("DATABASE_URL") });
  const redis = new Redis(process.env.REDIS_URL ?? "redis://redis:6379", {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    // With Redis down, commands fail at once and the seat map is read from Postgres, instead of queueing
    // until Redis comes back.
    enableOfflineQueue: false,
    commandTimeout: 200,
  });
  redis.on("error", (error: Error) => logger.error("redis error", { error: error.message }));

  let server: ReturnType<typeof createAppServer>;
  const port = readPort();

  try {
    await pool.query("SELECT 1");
    // Redis is only a read cache, so the service starts without it and ioredis keeps reconnecting.
    await redis.connect().catch((error: unknown) => {
      logger.error("redis unavailable at startup, serving seat map from postgres", { error: errorMessage(error) });
    });
    await runMigrations(requiredEnv("DATABASE_URL"), (message) => {
      logger.info("database migration", { message });
    });

    server = createAppServer(logger, pool, {
      evaluationMode: process.env.EVALUATION_MODE === "true",
      holdTtlSeconds: readHoldTtlSeconds(),
      redis,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", resolve);
      server.listen(port);
    });
  } catch (error) {
    logger.error("inventory startup failed", { error: errorMessage(error) });
    redis.disconnect();
    const closeResult = await Promise.allSettled([pool.end()]);
    for (const result of closeResult) {
      if (result.status === "rejected") {
        logger.error("startup cleanup failed", { error: errorMessage(result.reason) });
      }
    }
    process.exitCode = 1;
    return;
  }

  logger.info("inventory listening", { port });
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      logger.info("inventory shutdown started", { signal });
      const timeout = setTimeout(() => {
        logger.error("graceful shutdown timed out");
        server.closeAllConnections();
        redis.disconnect();
      }, 10000);
      timeout.unref();

      try {
        await closeServer(server);
        await Promise.all([pool.end(), redis.quit()]);
        logger.info("inventory stopped");
      } catch (error) {
        logger.error("inventory shutdown failed", { error: errorMessage(error) });
        process.exitCode = 1;
      } finally {
        clearTimeout(timeout);
      }
    })();
    return shutdownPromise;
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

void start().catch((error: unknown) => {
  const logger = createLogger();
  logger.error("inventory startup failed", { error: errorMessage(error) });
  process.exitCode = 1;
});
