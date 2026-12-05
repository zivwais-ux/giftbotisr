import { createHmac } from "node:crypto";
import type { FeedRow } from "../feed-parsers.js";

/**
 * AliExpress Affiliate API client (aliexpress.affiliate.product.query).
 *
 * ⚠️ Written from third-party documentation, NOT yet run against the real API (credentials pending).
 * Details that may need adjusting on first contact: the gateway URL, the signing method, and the
 * response field names. Every one of them is isolated in this file, and the first real call
 * (`npm run catalog:aliexpress` without --apply) shows exactly what comes back.
 */
export const ALIEXPRESS_GATEWAY = "https://api-sg.aliexpress.com/sync";
const METHOD = "aliexpress.affiliate.product.query";

export interface AliExpressCredentials {
  appKey: string;
  appSecret: string;
  trackingId: string;
}

export interface ProductQuery {
  keywords: string;
  pageNo?: number;
  pageSize?: number;
  shipToCountry?: string;
  targetCurrency?: string;
  targetLanguage?: string;
  minPrice?: number;
  maxPrice?: number;
}

/** The fields we read from each product in the response. */
export interface AliExpressProduct {
  product_id?: string | number;
  product_title?: string;
  product_main_image_url?: string;
  product_detail_url?: string;
  promotion_link?: string;
  target_sale_price?: string | number;
  target_sale_price_currency?: string;
  first_level_category_name?: string;
  second_level_category_name?: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** HMAC-SHA256 over the sorted "key+value" concatenation, upper-case hex (the AliExpress Open Platform scheme). */
export function signRequest(params: Record<string, string>, appSecret: string): string {
  const payload = Object.keys(params)
    .filter((k) => k !== "sign")
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join("");
  return createHmac("sha256", appSecret).update(payload).digest("hex").toUpperCase();
}

export function buildRequestParams(creds: AliExpressCredentials, q: ProductQuery, now: Date): Record<string, string> {
  const params: Record<string, string> = {
    app_key: creds.appKey,
    timestamp: String(now.getTime()),
    sign_method: "sha256",
    method: METHOD,
    tracking_id: creds.trackingId,
    keywords: q.keywords,
    page_no: String(q.pageNo ?? 1),
    page_size: String(Math.min(q.pageSize ?? 20, 50)),
    ship_to_country: q.shipToCountry ?? "IL",
    target_currency: q.targetCurrency ?? "USD",
    target_language: q.targetLanguage ?? "EN",
  };
  if (q.minPrice !== undefined) params.min_sale_price = String(Math.round(q.minPrice * 100));
  if (q.maxPrice !== undefined) params.max_sale_price = String(Math.round(q.maxPrice * 100));
  params.sign = signRequest(params, creds.appSecret);
  return params;
}

/** Pulls the product list out of the response, or throws with the API's own error message. */
export function parseProductQueryResponse(body: unknown): AliExpressProduct[] {
  const b = body as Record<string, any> | undefined;
  const err = b?.error_response;
  if (err) throw new Error(`AliExpress API error: ${String(err.msg ?? err.message ?? "unknown")} (code ${String(err.code ?? "?")})`);
  const resp = b?.aliexpress_affiliate_product_query_response?.resp_result;
  if (!resp) throw new Error("AliExpress API: unexpected response shape (no resp_result)");
  const code = Number(resp.resp_code);
  if (code !== 200) throw new Error(`AliExpress API: resp_code ${String(resp.resp_code)} — ${String(resp.resp_msg ?? "")}`.trim());
  const list = resp.result?.products?.product;
  return Array.isArray(list) ? (list as AliExpressProduct[]) : [];
}

export async function queryProducts(
  fetchFn: FetchLike,
  creds: AliExpressCredentials,
  query: ProductQuery,
  now: Date = new Date(),
): Promise<AliExpressProduct[]> {
  // POST body, not the URL: keeps request details out of proxy logs.
  const res = await fetchFn(ALIEXPRESS_GATEWAY, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(buildRequestParams(creds, query, now)).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`AliExpress API: HTTP ${res.status}`);
  return parseProductQueryResponse(await res.json());
}

export interface QueryPlanEntry {
  keywords: string;
  interests?: string[];
  occasions?: string[];
  recipients?: string[];
  /** How many products to take for this query (max 50). */
  limit?: number;
  minPrice?: number;
  /** Highest price in USD. Enforced in the request AND again on the results. */
  maxPrice?: number;
  /** Extra title words to drop, on top of DEFAULT_EXCLUDE_WORDS. */
  excludeWords?: string[];
}

/** Words that mark a result as not a gift for most people (fan merchandise, costumes, seasonal items). Matched in titles. */
export const DEFAULT_EXCLUDE_WORDS = [
  // seasonal / not relevant in Israel
  "halloween", "pumpkin", "costume", "christmas", "xmas", "santa", "snowman",
  // licensed characters and fan merchandise
  "cosplay", "anime", "deepspace", "scooby", "disney", "pokemon", "naruto", "marvel", "sanrio", "hello kitty", "genshin",
  // not a gift for most people
  "gothic", "skull", "beer", "adult toy",
];

/** The price/keyword rules applied to results, independent of what the API honoured. */
export function passesFilters(p: AliExpressProduct, entry: QueryPlanEntry): boolean {
  const price = Number(p.target_sale_price);
  if (!Number.isFinite(price) || price <= 0) return false;
  if (entry.maxPrice !== undefined && price > entry.maxPrice) return false;
  if (entry.minPrice !== undefined && price < entry.minPrice) return false;
  const title = (p.product_title ?? "").toLowerCase();
  return ![...DEFAULT_EXCLUDE_WORDS, ...(entry.excludeWords ?? [])].some((w) => title.includes(w.toLowerCase()));
}

/** API product → a row in the same shape the CSV/XML importer reads, so validation and tagging are shared. */
export function toFeedRow(p: AliExpressProduct, plan: QueryPlanEntry): FeedRow {
  const categories = [p.first_level_category_name, p.second_level_category_name].filter((c): c is string => Boolean(c));
  return {
    id: p.product_id === undefined ? "" : `ae-${String(p.product_id)}`,
    title: p.product_title ?? "",
    price: p.target_sale_price === undefined ? "" : String(p.target_sale_price),
    currency: p.target_sale_price_currency ?? "",
    link: p.product_detail_url ?? "",
    affiliate_url: p.promotion_link ?? "",
    image_link: p.product_main_image_url ?? "",
    product_type: categories.join(" > "),
    interests: (plan.interests ?? []).join("|"),
    occasions: (plan.occasions ?? []).join("|"),
    recipients: (plan.recipients ?? []).join("|"),
  };
}

/** Runs every query in the plan; one failing query is reported and skipped, the rest still import. */
export async function collectRows(
  fetchFn: FetchLike,
  creds: AliExpressCredentials,
  plan: QueryPlanEntry[],
  onError: (entry: QueryPlanEntry, error: Error) => void = () => {},
): Promise<FeedRow[]> {
  const rows = new Map<string, FeedRow>();
  for (const entry of plan) {
    try {
      const products = await queryProducts(fetchFn, creds, {
        keywords: entry.keywords,
        pageSize: entry.limit ?? 20,
        minPrice: entry.minPrice,
        maxPrice: entry.maxPrice,
      });
      for (const p of products) {
        if (!passesFilters(p, entry)) continue;
        const row = toFeedRow(p, entry);
        if (row.id && !rows.has(row.id)) rows.set(row.id, row); // first query wins on duplicates
      }
    } catch (err) {
      onError(entry, err as Error);
    }
  }
  return [...rows.values()];
}
