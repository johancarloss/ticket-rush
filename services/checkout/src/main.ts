import { Redis } from "ioredis";
import { createPool } from "./db-pool.js";
import { createAppServer } from "./app.js";
import { InventoryClient } from "./clients/inventory.js";
import { PaymentClient } from "./clients/payment.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { runMigrations } from "./migrate.js";
import { OrderRepository } from "./orders-repository.js";
import { OutboxPublisher } from "./outbox.js";
import { PaymentSagaService } from "./payment-saga-service.js";
import { RecoveryWorker } from "./recovery-worker.js";
import { shutdownTracing } from "./tracing.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeServer(server: ReturnType<typeof createAppServer>): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function start(): Promise<void> {
  const logger = createLogger();
  const config = loadConfig();

  const pool = createPool({ connectionString: config.databaseUrl, max: config.databasePoolMax });
  const redis = new Redis(config.redisUrl, {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 1000,
  });
  redis.on("error", (error: Error) => logger.error("redis error", { error: errorMessage(error) }));

  const inventoryClient = new InventoryClient({
    baseUrl: config.inventoryUrl,
    timeoutMs: config.httpClientTimeoutMs,
  });
  const paymentClient = new PaymentClient({
    baseUrl: config.paymentUrl,
    timeoutMs: config.httpClientTimeoutMs,
  });

  let server: ReturnType<typeof createAppServer>;
  let outboxPublisher: OutboxPublisher;
  let recoveryWorker: RecoveryWorker;

  try {
    await pool.query("SELECT 1");
    await redis.connect().catch((error: unknown) => {
      logger.error("redis unavailable at startup, continuing with postgres as source of truth", {
        error: errorMessage(error),
      });
    });
    await runMigrations(config.databaseUrl, (message) => {
      logger.info("database migration", { message });
    });

    const orderRepository = new OrderRepository(pool);
    outboxPublisher = new OutboxPublisher({
      db: pool,
      redis,
      logger,
      pollIntervalMs: config.outboxPollIntervalMs,
    });

    const paymentSagaService = new PaymentSagaService({
      logger,
      orderRepository,
      inventoryClient,
      paymentClient,
      outboxPublisher,
      evaluationMode: config.evaluationMode,
      holdTtlSeconds: config.holdTtlSeconds,
    });
    recoveryWorker = new RecoveryWorker(
      orderRepository,
      paymentSagaService,
      logger,
      config.recoveryPollIntervalMs,
      config.recoveryPayingAgeSeconds * 1000,
    );
    server = createAppServer({
      logger,
      orderRepository,
      inventoryClient,
      paymentSagaService,
      evaluationMode: config.evaluationMode,
      holdTtlSeconds: config.holdTtlSeconds,
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", resolve);
      server.listen(config.port);
    });
  } catch (error) {
    logger.error("checkout startup failed", { error: errorMessage(error) });
    redis.disconnect();
    const closeResult = await Promise.allSettled([pool.end(), shutdownTracing()]);
    for (const result of closeResult) {
      if (result.status === "rejected") {
        logger.error("startup cleanup failed", { error: errorMessage(result.reason) });
      }
    }
    process.exitCode = 1;
    return;
  }

  outboxPublisher.start();
  recoveryWorker.start();

  logger.info("checkout listening", {
    port: config.port,
    inventory_url: inventoryClient.baseUrl,
    payment_url: paymentClient.baseUrl,
    evaluation_mode: config.evaluationMode,
  });

  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      logger.info("checkout shutdown started", { signal });
      const timeout = setTimeout(() => {
        logger.error("graceful shutdown timed out");
        server.closeAllConnections();
        redis.disconnect();
      }, 10000);
      timeout.unref();

      try {
        await Promise.all([closeServer(server), recoveryWorker.stop()]);
        await outboxPublisher.stop();
        const closeRedis =
          redis.status === "ready" ? redis.quit() : Promise.resolve(redis.disconnect());
        await Promise.all([pool.end(), closeRedis]);
        await shutdownTracing();
        logger.info("checkout stopped");
      } catch (error) {
        logger.error("checkout shutdown failed", { error: errorMessage(error) });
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
  logger.error("checkout startup failed", { error: errorMessage(error) });
  process.exitCode = 1;
});
