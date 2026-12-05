/**
 * Pulls products from the AliExpress Affiliate API into the catalog.
 *
 *   npm run catalog:aliexpress -- [--apply] [--sync]
 *
 * Needs ALIEXPRESS_APP_KEY, ALIEXPRESS_APP_SECRET and ALIEXPRESS_TRACKING_ID in the environment.
 * Without --apply it is a dry run: it calls the API, validates the products and prints a report,
 * writing nothing. Products stay hidden from users until catalog/stores/aliexpress.json is approved.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { collectRows, type QueryPlanEntry } from "../src/catalog/aliexpress/client.js";
import { formatReport, importCatalog } from "../src/catalog/import.js";
import { loadStoreConfig } from "../src/catalog/store-config.js";
import { loadConfig, loadDotEnv } from "../src/config.js";
import { createPgDatabase } from "../src/db/database.js";

const { values } = parseArgs({
  options: {
    store: { type: "string", default: "catalog/stores/aliexpress.json" },
    queries: { type: "string", default: "catalog/aliexpress-queries.json" },
    apply: { type: "boolean", default: false },
    sync: { type: "boolean", default: false },
  },
});

loadDotEnv();
const appKey = process.env.ALIEXPRESS_APP_KEY?.trim();
const appSecret = process.env.ALIEXPRESS_APP_SECRET?.trim();
const trackingId = process.env.ALIEXPRESS_TRACKING_ID?.trim();
if (!appKey || !appSecret || !trackingId) {
  console.error("Missing ALIEXPRESS_APP_KEY, ALIEXPRESS_APP_SECRET or ALIEXPRESS_TRACKING_ID.");
  process.exit(1);
}
const { databaseUrl } = loadConfig();
if (!databaseUrl) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const store = await loadStoreConfig(values.store!);
const plan = JSON.parse(await readFile(values.queries!, "utf8")) as QueryPlanEntry[];
const rows = await collectRows(fetch, { appKey, appSecret, trackingId }, plan, (entry, err) =>
  console.error(`query "${entry.keywords}" failed: ${err.message}`),
);
console.log(`Fetched ${rows.length} unique products from ${plan.length} queries.`);

const db = createPgDatabase(databaseUrl);
try {
  const report = await importCatalog(db, store, rows, { apply: values.apply, sync: values.sync });
  console.log(formatReport(report));
  if (report.valid === 0) process.exitCode = 1;
} finally {
  await db.close();
}
