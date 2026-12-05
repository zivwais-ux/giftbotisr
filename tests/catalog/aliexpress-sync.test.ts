import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSyncSettings, runAliExpressSync } from "../../src/catalog/aliexpress/sync.js";
import type { Logger } from "../../src/logger.js";
import { createTestDatabase } from "../db-helpers.js";

const ENV = { ALIEXPRESS_APP_KEY: "k", ALIEXPRESS_APP_SECRET: "SECRET-XYZ", ALIEXPRESS_TRACKING_ID: "t" };
const API = (n: number) => ({
  aliexpress_affiliate_product_query_response: {
    resp_result: {
      resp_code: 200,
      result: {
        products: {
          product: Array.from({ length: n }, (_, i) => ({
            product_id: 100 + i,
            product_title: `Coffee thing ${i}`,
            product_main_image_url: "https://ae01.alicdn.com/x.jpg",
            product_detail_url: `https://www.aliexpress.com/item/${100 + i}.html`,
            promotion_link: `https://s.click.aliexpress.com/e/_${i}`,
            target_sale_price: "10.50",
            target_sale_price_currency: "USD",
          })),
        },
      },
    },
  },
});
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function logs() {
  const out: { level: string; event: string; f?: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (level, event, f) => void out.push({ level, event, f }) };
  return { out, logger };
}

describe("AliExpress sync settings", () => {
  it("does nothing unless ALIEXPRESS_SYNC is dry/apply and all three credentials exist", () => {
    expect(readSyncSettings({})).toBeUndefined();
    expect(readSyncSettings({ ...ENV })).toBeUndefined();
    expect(readSyncSettings({ ...ENV, ALIEXPRESS_SYNC: "yes" })).toBeUndefined();
    expect(readSyncSettings({ ALIEXPRESS_SYNC: "dry", ALIEXPRESS_APP_KEY: "k" })).toBeUndefined();
    expect(readSyncSettings({ ...ENV, ALIEXPRESS_SYNC: "DRY" })?.mode).toBe("dry");
    expect(readSyncSettings({ ...ENV, ALIEXPRESS_SYNC: "apply" })?.mode).toBe("apply");
  });
});

/** A pending (unapproved) store, so these tests do not depend on the committed store's approval state. */
async function pendingStorePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ae-store-"));
  const path = join(dir, "store.json");
  await writeFile(
    path,
    JSON.stringify({
      slug: "aliexpress", name: "AliExpress", country: "CN", currency: "USD", websiteUrl: "https://www.aliexpress.com",
      dataSource: "aliexpress-affiliate-api", terms: { approvalStatus: "pending" }, defaults: { shipsTo: ["IL"] },
    }),
  );
  return path;
}

describe("AliExpress sync run", () => {
  it("dry run reports but writes nothing; apply stores hidden (unapproved) products; secrets never logged", async () => {
    const db = await createTestDatabase();
    const settings = readSyncSettings({ ...ENV, ALIEXPRESS_SYNC: "dry" })!;

    const dry = logs();
    const storePath = await pendingStorePath();
    await runAliExpressSync(db, settings, dry.logger, { storePath, fetchFn: async () => ok(API(3)) });
    expect(dry.out.find((l) => l.event === "aliexpress.import")?.f).toMatchObject({ mode: "dry", valid: 3, invalid: 0, store_approved: false });
    const none = await db.query<{ n: string }>("select count(*) as n from public.products");
    expect(Number(none.rows[0]!.n)).toBe(0);

    const applied = logs();
    await runAliExpressSync(db, { ...settings, mode: "apply" }, applied.logger, { storePath, fetchFn: async () => ok(API(3)) });
    const stored = await db.query<{ n: string }>("select count(*) as n from public.products");
    expect(Number(stored.rows[0]!.n)).toBe(3);

    expect(JSON.stringify([...dry.out, ...applied.out])).not.toContain("SECRET-XYZ");
    await db.close();
  });

  it("never throws: API failures are logged and the deploy goes on", async () => {
    const db = await createTestDatabase();
    const l = logs();
    const settings = readSyncSettings({ ...ENV, ALIEXPRESS_SYNC: "dry" })!;
    await runAliExpressSync(db, settings, l.logger, {
      storePath: await pendingStorePath(),
      fetchFn: async () => ok({ error_response: { code: 29, msg: "Invalid app Key" } }),
    });
    const fetched = l.out.find((x) => x.event === "aliexpress.fetched");
    expect(fetched?.level).toBe("warn");
    expect(JSON.stringify(fetched?.f)).toContain("Invalid app Key");
    await runAliExpressSync(db, settings, l.logger, { storePath: "does/not/exist.json" });
    expect(l.out.some((x) => x.event === "aliexpress.sync_failed")).toBe(true);
    await db.close();
  });
});
