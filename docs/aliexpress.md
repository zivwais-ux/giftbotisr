# AliExpress Affiliate API

Status: **code ready, not yet run against the real API** (credentials pending approval). It was written from
third-party documentation, so the first real run may need small adjustments in
`src/catalog/aliexpress/client.ts` (gateway URL, signing method, response field names).

## Credentials (never commit them)
Set in Railway (service `giftbot`) or a local `.env`:

- `ALIEXPRESS_APP_KEY`, `ALIEXPRESS_APP_SECRET` — from the AliExpress Open Platform app.
- `ALIEXPRESS_TRACKING_ID` — from the affiliate portal.

## First run
1. Dry run (writes nothing): `npm run catalog:aliexpress`
   It calls the API for every query in `catalog/aliexpress-queries.json`, validates each product with the same rules as
   CSV imports, and prints a report. Check the product count, prices/currency and that `promotion_link` values arrive.
2. If the API answers with an error, the message is printed as-is (code and text from AliExpress).
3. Apply: `npm run catalog:aliexpress -- --apply` (add `--sync` to deactivate products no longer returned).

## Before users see these products
`catalog/stores/aliexpress.json` starts as `pending`: products are stored but never shown. To approve, read the
affiliate advertising rules, fill in `terms` (messaging links, images, disclosure, `reviewedAt`) and set
`approvalStatus: "approved"`. Shipping to Israel takes weeks and prices are in USD (converted with Bank of Israel rates).

## Edit what gets pulled
`catalog/aliexpress-queries.json`: one entry per search (`keywords`, `interests`, `occasions`, `recipients`, `limit`,
`minPrice`/`maxPrice` in USD). Interests must match the ones offered in the bot (see `src/conversation/options.ts`).
