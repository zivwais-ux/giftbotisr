import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { InboundContent } from "../../src/conversation/messages.js";
import { SAMPLE_EXCHANGE_RATES, SAMPLE_REFERENCE_DATE } from "../../src/data/sample-products.js";
import { seedSampleCatalog } from "../../src/data/seed-sample.js";
import { clickReport, handleClick } from "../../src/db/click-repository.js";
import type { Database } from "../../src/db/database.js";
import { handleInboundMessage, type ConversationDeps } from "../../src/services/conversation-service.js";
import { createTestDatabase, resetTables } from "../db-helpers.js";

let db: Database;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await resetTables(db);
  await seedSampleCatalog(db);
});

const BASE = "https://giftbot.test";
const DEPS: ConversationDeps = {
  getExchangeRates: () => SAMPLE_EXCHANGE_RATES,
  engineOptions: { allowSampleProducts: true },
  trackingBaseUrl: BASE,
};
const tap = (id: string): InboundContent => ({ type: "choice", id });
const FLOW = [tap("r:colleague"), tap("o:housewarming"), tap("b:300"), tap("i:coffee"), tap("a:none"), tap("d:none"), tap("x:yes")];
const HUMAN = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari";

/** Runs a conversation and returns the tracking links the bot sent. */
async function trackingLinks(deps = DEPS): Promise<string[]> {
  let clock = SAMPLE_REFERENCE_DATE.getTime();
  let seq = 0;
  const send = async (content: InboundContent) => {
    clock += 1000;
    return handleInboundMessage(
      db,
      { messageId: `m${++seq}`, from: "972501234567", content, receivedAt: new Date(clock) },
      deps,
    );
  };
  await send({ type: "text", text: "היי" });
  let last = await send(FLOW[0]!);
  for (const step of FLOW.slice(1)) last = await send(step);
  return last.messages
    .filter((m) => m.type === "product")
    .map((m) => /https:\/\/giftbot\.test\/r\/[0-9a-f-]{36}/.exec((m as { caption: string }).caption)?.[0] ?? "");
}

describe("click tracking", () => {
  it("sends tracking links instead of the direct product links", async () => {
    const links = await trackingLinks();
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toMatch(/^https:\/\/giftbot\.test\/r\//);
  });

  it("without a base URL the direct link is used", async () => {
    const links = await trackingLinks({ ...DEPS, trackingBaseUrl: undefined });
    expect(links.every((l) => l === "")).toBe(true);
  });

  it("redirects to the product and records one click for a person", async () => {
    const [link] = await trackingLinks();
    const itemId = link!.split("/r/")[1]!;
    const target = await handleClick(db, itemId, HUMAN);
    expect(target).toMatch(/^https:\/\//);
    const events = await db.query<{ recommendation_item_id: string; properties: Record<string, string> }>(
      "select recommendation_item_id, properties from public.analytics_events where event_type = 'link_clicked'",
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.recommendation_item_id).toBe(itemId);
    expect(Object.keys(events.rows[0]!.properties).sort()).toEqual(["product_id", "store_id"]);
  });

  it("redirects but does not count link-preview fetchers and bots", async () => {
    const [link] = await trackingLinks();
    const itemId = link!.split("/r/")[1]!;
    for (const ua of ["WhatsApp/2.23.20.0", "facebookexternalhit/1.1", "Googlebot/2.1", undefined]) {
      expect(await handleClick(db, itemId, ua)).toMatch(/^https:\/\//);
    }
    const n = await db.query<{ n: string }>("select count(*) as n from public.analytics_events where event_type = 'link_clicked'");
    expect(Number(n.rows[0]!.n)).toBe(0);
  });

  it("rejects unknown and malformed ids", async () => {
    expect(await handleClick(db, "00000000-0000-4000-8000-000000000000", HUMAN)).toBeUndefined();
    expect(await handleClick(db, "not-a-uuid'; drop table x;--", HUMAN)).toBeUndefined();
  });

  it("reports shown vs clicked per product", async () => {
    const links = await trackingLinks();
    const itemId = links[0]!.split("/r/")[1]!;
    await handleClick(db, itemId, HUMAN);
    await handleClick(db, itemId, HUMAN);
    const report = await clickReport(db, new Date(SAMPLE_REFERENCE_DATE.getTime() - 86400000));
    expect(report.reduce((s, r) => s + r.clicks, 0)).toBe(2);
    expect(report.reduce((s, r) => s + r.shown, 0)).toBe(links.length);
  });
});

describe("GET /r/:id", () => {
  it("answers 302 with the destination and 404 for unknown ids", async () => {
    const server = createApp({
      resolveClick: async (id) => (id === "known" ? "https://shop.test/p" : undefined),
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ok = await fetch(`${base}/r/known`, { redirect: "manual" });
      expect(ok.status).toBe(302);
      expect(ok.headers.get("location")).toBe("https://shop.test/p");
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect((await fetch(`${base}/r/other`, { redirect: "manual" })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("publicBaseUrl config", () => {
  it("uses PUBLIC_BASE_URL, else Railway's domain, else nothing", () => {
    expect(loadConfig({ PUBLIC_BASE_URL: "https://bot.example.com/" }).publicBaseUrl).toBe("https://bot.example.com");
    expect(loadConfig({ RAILWAY_PUBLIC_DOMAIN: "giftbot-staging.up.railway.app" }).publicBaseUrl).toBe(
      "https://giftbot-staging.up.railway.app",
    );
    expect(loadConfig({}).publicBaseUrl).toBeUndefined();
    expect(() => loadConfig({ PUBLIC_BASE_URL: "http://bot.example.com" })).toThrow(/PUBLIC_BASE_URL/);
  });
});
