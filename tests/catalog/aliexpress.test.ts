import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildRequestParams,
  collectRows,
  passesFilters,
  parseProductQueryResponse,
  queryProducts,
  signRequest,
  toFeedRow,
  type AliExpressCredentials,
} from "../../src/catalog/aliexpress/client.js";
import { mapRow } from "../../src/catalog/row-mapper.js";
import { loadStoreConfig } from "../../src/catalog/store-config.js";

const CREDS: AliExpressCredentials = { appKey: "KEY123", appSecret: "SECRET-VALUE-XYZ", trackingId: "track-1" };
const NOW = new Date("2026-12-05T12:00:00Z");

const API_OK = {
  aliexpress_affiliate_product_query_response: {
    resp_result: {
      resp_code: 200,
      result: {
        products: {
          product: [
            {
              product_id: 1005001,
              product_title: "Portable espresso coffee maker",
              product_main_image_url: "https://ae01.alicdn.com/kf/a.jpg",
              product_detail_url: "https://www.aliexpress.com/item/1005001.html",
              promotion_link: "https://s.click.aliexpress.com/e/_abc",
              target_sale_price: "23.40",
              target_sale_price_currency: "USD",
              first_level_category_name: "Home & Garden",
              second_level_category_name: "Kitchen",
            },
          ],
        },
      },
    },
  },
};

const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 502, json: async () => body }) as Response;

describe("AliExpress client", () => {
  it("signs the sorted key+value string with HMAC-SHA256, ignoring an existing sign", () => {
    const expected = createHmac("sha256", "s").update("a1b2").digest("hex").toUpperCase();
    expect(signRequest({ b: "2", a: "1" }, "s")).toBe(expected);
    expect(signRequest({ b: "2", a: "1", sign: "old" }, "s")).toBe(expected);
  });

  it("builds a signed request that carries the tracking id and never the secret", () => {
    const params = buildRequestParams(CREDS, { keywords: "coffee", maxPrice: 50 }, NOW);
    expect(params).toMatchObject({
      app_key: "KEY123",
      tracking_id: "track-1",
      keywords: "coffee",
      ship_to_country: "IL",
      sign_method: "sha256",
      method: "aliexpress.affiliate.product.query",
      max_sale_price: "5000",
    });
    expect(params.sign).toBe(signRequest(params, CREDS.appSecret));
    expect(JSON.stringify(params)).not.toContain(CREDS.appSecret);
  });

  it("parses products and surfaces API errors with their own message", () => {
    expect(parseProductQueryResponse(API_OK)).toHaveLength(1);
    expect(() => parseProductQueryResponse({ error_response: { code: 29, msg: "Invalid app Key" } })).toThrow(/Invalid app Key/);
    expect(() =>
      parseProductQueryResponse({ aliexpress_affiliate_product_query_response: { resp_result: { resp_code: 405, resp_msg: "no permission" } } }),
    ).toThrow(/405.*no permission/);
    expect(() => parseProductQueryResponse({ hello: "world" })).toThrow(/unexpected response/);
  });

  it("an empty result is not an error", () => {
    const empty = { aliexpress_affiliate_product_query_response: { resp_result: { resp_code: 200, result: {} } } };
    expect(parseProductQueryResponse(empty)).toEqual([]);
  });

  it("posts the request as a form body and fails clearly on HTTP errors", async () => {
    let sent: { url: string; body: string } | undefined;
    const ok = await queryProducts(async (url, init) => ((sent = { url, body: String(init?.body) }), json(API_OK)), CREDS, { keywords: "x" }, NOW);
    expect(ok).toHaveLength(1);
    expect(sent!.url).not.toContain("sign=");
    expect(sent!.body).toContain("sign=");
    expect(sent!.body).not.toContain(CREDS.appSecret);
    await expect(queryProducts(async () => json({}, false), CREDS, { keywords: "x" })).rejects.toThrow(/HTTP 502/);
  });
});

describe("AliExpress → catalog rows", () => {
  it("produces rows the shared importer accepts, with the affiliate link and the plan's tags", async () => {
    const store = await loadStoreConfig("catalog/stores/aliexpress.json");
    const [p] = parseProductQueryResponse(API_OK);
    const row = toFeedRow(p!, { keywords: "coffee", interests: ["coffee"], occasions: ["birthday"] });
    const mapped = mapRow(row, 1, store, NOW);
    expect(mapped.errors).toEqual([]);
    expect(mapped.product).toMatchObject({
      externalId: "ae-1005001",
      price: { amount: 23.4, currency: "USD" },
      affiliateUrl: "https://s.click.aliexpress.com/e/_abc",
      interests: ["coffee"],
      occasions: ["birthday"],
    });
  });

  it("the store config is valid, and an approved store records who decided and when", async () => {
    const store = await loadStoreConfig("catalog/stores/aliexpress.json");
    if (store.terms.approvalStatus === "approved") {
      expect(store.terms.reviewedAt).toBeTruthy();
      expect(store.terms.allowsMessagingLinks).toBe(true);
      expect(store.terms.notes ?? "").toMatch(/OWNER DECISION/);
    }
  });

  it("collects across queries, dedupes by product id, and keeps going after a failed query", async () => {
    const errors: string[] = [];
    let call = 0;
    const rows = await collectRows(
      async () => {
        call++;
        if (call === 2) return json({ error_response: { code: 1, msg: "boom" } });
        return json(API_OK);
      },
      CREDS,
      [{ keywords: "a", interests: ["coffee"] }, { keywords: "b" }, { keywords: "c", interests: ["cooking"] }],
      (entry, err) => errors.push(`${entry.keywords}:${err.message}`),
    );
    expect(rows).toHaveLength(1); // same product in query a and c: first wins
    expect(rows[0]!.interests).toBe("coffee");
    expect(errors).toEqual(["b:AliExpress API error: boom (code 1)"]);
  });
});

describe("AliExpress result filters", () => {
  const p = (title: string, price: string) => ({ product_title: title, target_sale_price: price });

  it("enforces the price cap on results even if the API ignored it", () => {
    const entry = { keywords: "x", maxPrice: 65 };
    expect(passesFilters(p("Nice mug", "64.99"), entry)).toBe(true);
    expect(passesFilters(p("Nice mug", "65"), entry)).toBe(true);
    expect(passesFilters(p("Nice mug", "65.01"), entry)).toBe(false);
    expect(passesFilters(p("Nice mug", "121.29"), entry)).toBe(false);
  });

  it("drops unusable prices and gift-unfriendly titles, with per-query extras", () => {
    const entry = { keywords: "x", excludeWords: ["keychain"] };
    expect(passesFilters(p("Mug", ""), entry)).toBe(false);
    expect(passesFilters(p("Mug", "0"), entry)).toBe(false);
    expect(passesFilters(p("Halloween Pumpkin Mug", "10"), entry)).toBe(false);
    expect(passesFilters(p("Anime Keychain", "5"), entry)).toBe(false);
    expect(passesFilters(p("Coffee Keychain", "5"), entry)).toBe(false);
    expect(passesFilters(p("Ceramic Coffee Mug", "5"), entry)).toBe(true);
  });
});
