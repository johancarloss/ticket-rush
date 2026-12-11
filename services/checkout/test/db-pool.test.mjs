import assert from "node:assert/strict";
import test from "node:test";
import { createPool, poolMetrics } from "../dist/db-pool.js";

const [acquire, waiting, connections] = poolMetrics;
const value = async (metric) => (await metric.get()).values[0]?.value ?? 0;

test("pool metrics split the wait for a connection from the query itself", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is not set; requires Compose PostgreSQL",
}, async () => {
  acquire.reset();
  const pool = createPool({ connectionString: process.env.DATABASE_URL, max: 2 });
  try {
    const queries = Array.from({ length: 6 }, () => pool.query("SELECT pg_sleep(0.2)"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await value(waiting), 4, "6 queries on 2 connections leave 4 waiting");
    assert.equal(await value(connections), 2);
    await Promise.all(queries);

    const { values } = await acquire.get();
    const count = values.find((v) => v.metricName.endsWith("_count")).value;
    const sum = values.find((v) => v.metricName.endsWith("_sum")).value;
    assert.equal(count, 6, "every query is timed, including pool.query()");
    // Waits are ~0, ~0, ~0.2, ~0.2, ~0.4, ~0.4 s: about 1.2 s in total, none of it the 0.2 s of work itself.
    assert.ok(sum > 1.0 && sum < 1.6, `total wait ${sum.toFixed(3)} s, want about 1.2 s`);
    assert.equal(await value(waiting), 0);
  } finally {
    await pool.end();
  }
});

test("with no load nothing waits", async () => {
  assert.equal(await value(waiting), 0);
});
