import { Pool, type PoolClient, type PoolConfig } from "pg";
import { Gauge, Histogram } from "prom-client";

// The pool hands out a fixed number of connections; requests above that wait inside this process.
// These metrics split that wait from the work done after getting a connection (#142).
export const poolAcquireDuration = new Histogram({
  name: "inventory_db_pool_acquire_seconds",
  help: "Time a request waited for a Postgres connection from the pool.",
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [],
});

type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

// pg's Pool.query also goes through connect(), so overriding it times every query, not only explicit transactions.
export class InstrumentedPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const end = poolAcquireDuration.startTimer();
    if (callback) {
      super.connect((error, client, done) => {
        end();
        callback(error, client, done);
      });
      return;
    }
    return super.connect().finally(() => end());
  }
}

// The service has one pool; the gauges read it when Prometheus scrapes.
let activePool: Pool | undefined;

export function createPool(config: PoolConfig): InstrumentedPool {
  const pool = new InstrumentedPool(config);
  activePool = pool;
  return pool;
}

const gauge = (name: string, help: string, value: (pool: Pool) => number) =>
  new Gauge({
    name,
    help,
    registers: [],
    collect() {
      this.set(activePool ? value(activePool) : 0);
    },
  });

export const poolMetrics = [
  poolAcquireDuration,
  gauge("inventory_db_pool_waiting", "Requests waiting for a free Postgres connection right now.", (pool) => pool.waitingCount),
  gauge("inventory_db_pool_connections", "Postgres connections open in the pool (busy or idle).", (pool) => pool.totalCount),
  gauge("inventory_db_pool_idle", "Open Postgres connections not in use.", (pool) => pool.idleCount),
];
