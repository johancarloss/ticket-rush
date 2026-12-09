import { runner } from "node-pg-migrate";
import { fileURLToPath } from "node:url";

const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));

export async function runMigrations(
  databaseUrl: string,
  log: (message: string) => void,
): Promise<void> {
  await runner({
    databaseUrl,
    dir: migrationsDirectory,
    direction: "up",
    migrationsTable: "pgmigrations",
    schema: "inventory",
    migrationsSchema: "inventory",
    createSchema: false,
    createMigrationsSchema: false,
    advisoryLockMode: "wait",
    log,
  });
}
