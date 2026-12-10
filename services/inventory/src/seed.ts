import { Pool } from "pg";
import { runMigrations } from "./migrate.js";
import { ensureBotSeed } from "./seed-data.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("missing required environment variable DATABASE_URL");
}

const pool = new Pool({ connectionString: databaseUrl });
try {
  await runMigrations(databaseUrl, (message) => console.log(message));
  await ensureBotSeed(pool);
  console.log("seeded event BOTS-TEST-500 with 500 seats");
} catch (error) {
  console.error("inventory seed failed", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await pool.end();
}
