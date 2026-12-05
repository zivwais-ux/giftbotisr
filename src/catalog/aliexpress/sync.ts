import { readFile } from "node:fs/promises";
import type { Database } from "../../db/database.js";
import type { Logger } from "../../logger.js";
import { importCatalog } from "../import.js";
import { loadStoreConfig } from "../store-config.js";
import { collectRows, type AliExpressCredentials, type QueryPlanEntry } from "./client.js";

export type SyncMode = "dry" | "apply";

/** Reads ALIEXPRESS_SYNC ("dry" | "apply"). Anything else, or missing credentials, means do nothing. */
export function readSyncSettings(env: NodeJS.ProcessEnv): { mode: SyncMode; creds: AliExpressCredentials } | undefined {
  const mode = env.ALIEXPRESS_SYNC?.trim().toLowerCase();
  if (mode !== "dry" && mode !== "apply") return undefined;
  const appKey = env.ALIEXPRESS_APP_KEY?.trim();
  const appSecret = env.ALIEXPRESS_APP_SECRET?.trim();
  const trackingId = env.ALIEXPRESS_TRACKING_ID?.trim();
  if (!appKey || !appSecret || !trackingId) return undefined;
  return { mode, creds: { appKey, appSecret, trackingId } };
}

export interface SyncOptions {
  storePath?: string;
  queriesPath?: string;
  fetchFn?: typeof fetch;
}

/**
 * Pulls AliExpress products and imports them (or, in dry mode, only reports). Never throws: a failure here
 * must not block a deploy; it is logged instead. Logs counts and a few sample products, never credentials.
 */
export async function runAliExpressSync(
  db: Database,
  settings: { mode: SyncMode; creds: AliExpressCredentials },
  logger: Logger,
  options: SyncOptions = {},
): Promise<void> {
  try {
    const store = await loadStoreConfig(options.storePath ?? "catalog/stores/aliexpress.json");
    const plan = JSON.parse(await readFile(options.queriesPath ?? "catalog/aliexpress-queries.json", "utf8")) as QueryPlanEntry[];
    const failures: string[] = [];
    const rows = await collectRows(options.fetchFn ?? fetch, settings.creds, plan, (entry, err) =>
      failures.push(`${entry.keywords}: ${err.message}`),
    );
    logger.log(failures.length > 0 ? "warn" : "info", "aliexpress.fetched", {
      mode: settings.mode,
      queries: plan.length,
      products: rows.length,
      failed_queries: failures.slice(0, 5),
    });
    logger.log("info", "aliexpress.sample", {
      products: rows.slice(0, 5).map((r) => ({
        title: (r.title ?? "").slice(0, 60),
        price: r.price,
        currency: r.currency,
        has_affiliate_link: Boolean(r.affiliate_url),
        has_image: Boolean(r.image_link),
      })),
    });
    if (rows.length === 0) return;
    const report = await importCatalog(db, store, rows, { apply: settings.mode === "apply", sync: false });
    logger.log("info", "aliexpress.import", {
      mode: settings.mode,
      store_approved: report.storeApproved,
      valid: report.valid,
      invalid: report.invalid.length,
      created: report.created,
      updated: report.updated,
      invalid_examples: report.invalid.slice(0, 3).map((i) => i.errors.join("; ").slice(0, 160)),
    });
  } catch (err) {
    logger.log("error", "aliexpress.sync_failed", { error: (err as Error).message.slice(0, 300) });
  }
}
