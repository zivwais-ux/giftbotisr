/**
 * Release step, run by the host before each deploy (compiled: node dist/bin/release.js).
 * Applies pending migrations, imports the catalog listed in catalog/imports.json, then loads the ⚠️ sample catalog if SEED_SAMPLE_DATA=true.
 * Both steps are idempotent, so running on every deploy is safe.
 *
 * It deliberately reads only what it needs (DATABASE_URL, NODE_ENV): a mistake in an unrelated
 * setting such as WhatsApp must not block database migrations. The server itself validates the
 * full configuration at startup and reports exactly which value is wrong.
 */
import { readSyncSettings, runAliExpressSync } from "../catalog/aliexpress/sync.js";
import { runCatalogManifest } from "../catalog/manifest.js";
import { loadDotEnv } from "../config.js";
import { seedSampleCatalog } from "../data/seed-sample.js";
import { createPgDatabase } from "../db/database.js";
import { applyMigrations } from "../db/migrate.js";
import { consoleLogger as logger } from "../logger.js";

loadDotEnv();
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  logger.log("error", "release.invalid_database_url", { hint: "DATABASE_URL is missing or not a postgres:// URL" });
  process.exit(1);
}

/** pg's connection errors (AggregateError) often have an empty message; describe them usefully. */
function describeError(err: unknown): string {
  const e = err as { message?: string; code?: string; name?: string; errors?: { code?: string; message?: string }[] };
  const inner = e.errors?.map((x) => x.code ?? x.message).filter(Boolean).join(",");
  return [e.name, e.code, e.message, inner].filter(Boolean).join(" | ") || String(err);
}

/** A database that was asleep (Railway app sleeping) needs a few seconds to accept connections. */
async function waitForDatabase(database: ReturnType<typeof createPgDatabase>, attempts = 10, delayMs = 3000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await database.query("select 1");
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      logger.log("warn", "release.waiting_for_database", { attempt: i, reason: describeError(err) });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

const db = createPgDatabase(databaseUrl);
try {
  await waitForDatabase(db);
  const applied = await applyMigrations(db);
  logger.log("info", "release.migrations", { applied });
  await runCatalogManifest(db, "catalog/imports.json", logger);
  const aliexpress = readSyncSettings(process.env);
  if (aliexpress) await runAliExpressSync(db, aliexpress, logger);
  if (process.env.SEED_SAMPLE_DATA?.trim().toLowerCase() === "true") {
    if (process.env.NODE_ENV === "production") throw new Error("SEED_SAMPLE_DATA=true is not allowed with NODE_ENV=production");
    const ids = await seedSampleCatalog(db);
    logger.log("info", "release.sample_data_seeded", { products: ids.size });
  }
} catch (err) {
  logger.log("error", "release.failed", { error: describeError(err) });
  process.exitCode = 1;
} finally {
  await db.close();
}
