# CatalogRPC — EGGs catalog integrations over a service binding

`eggs-api` exposes a private RPC entrypoint, `CatalogRPC`, so other Workers on the
same Cloudflare account (first: Room Pallet) can use EGGs' Walmart Affiliate,
Tavily and Firecrawl integrations without holding those API keys.

- Code: `eggs-api/src/rpc/catalog-rpc.ts` (entrypoint), `eggs-api/src/rpc/catalog.ts` (logic + normalization), tests in `eggs-api/src/rpc/catalog.test.ts`.
- Exported from the Worker main module: `export { CatalogRPC } from './rpc/catalog-rpc.js'` in `eggs-api/src/index.ts`.
- Private: a named `WorkerEntrypoint` export is reachable only through a service binding from a Worker on this account. It is not routed over public HTTP (only the default export, the Hono app, gets HTTP requests), and the class defines no `fetch()` handler.

## Consumer setup

`wrangler.jsonc` of the calling Worker:

```jsonc
{
  "services": [
    { "binding": "EGGS", "service": "eggs-api", "entrypoint": "CatalogRPC" }
  ]
}
```

(`wrangler.toml` equivalent: `services = [{ binding = "EGGS", service = "eggs-api", entrypoint = "CatalogRPC" }]`.
For the staging Worker use `service: "eggs-api-staging"`.)

Calling it:

```ts
const items = await env.EGGS.walmartSearch({ query: 'mid century sofa', limit: 10 })
const web   = await env.EGGS.tavilySearch({ query: 'walnut sofa 84 inch', includeImages: true })
const page  = await env.EGGS.firecrawlScrape({ url: 'https://shop.example.com/harper' })
```

For types, copy the interfaces from `eggs-api/src/rpc/catalog.ts` or declare
`EGGS: Service<import('…').CatalogRPC>`.

## Methods

### `walmartSearch({ query, limit?, zip? }) → CatalogItem[]`

| Arg | Type | Notes |
|---|---|---|
| `query` | `string` | Required, non-empty. |
| `limit` | `number` | Positive integer. Default **25** (one full Walmart page). Larger values are fetched in pages of 25 (`start` offset) until the limit is reached or Walmart runs out. Duplicate item ids across pages are dropped. |
| `zip` | `string` | Passed as Walmart `zipCode` (best-effort; Walmart affiliate pricing is mostly national). |

```ts
interface CatalogItem {
  source: 'walmart'
  title: string
  price: number | null      // salePrice, else msrp; null when Walmart lists no price (item is kept)
  currency: 'USD'
  url: string               // productTrackingUrl (affiliate). Falls back to productUrl only if Walmart sent none
  affiliateTracked: boolean // true when url is the affiliate tracking URL
  image: string | null      // largeImage → mediumImage → thumbnailImage
  merchant: string          // sellerInfo (marketplace seller) or "Walmart"
  id: string                // Walmart itemId
  raw: object               // untouched Walmart item
}
```

### `tavilySearch({ query, maxResults?, includeImages?, includeDomains? }) → { results, images? }`

Same request pattern EGGs uses (`search_depth: "basic"`, bearer auth).
`maxResults` default 5 (EGGs' existing default), passed straight to Tavily `max_results`
(Tavily rejects values it does not support; that surfaces as `UPSTREAM_HTTP`).

```ts
{
  results: Array<{ title: string; url: string; content: string; score: number; image?: string }>
  images?: string[]   // present when includeImages: true and Tavily returned images
}
```

### `firecrawlScrape({ url }) → FirecrawlScrapeOutput`

Firecrawl v2 `/scrape` with `formats: ["markdown", "product", "images"]`,
`onlyMainContent: true`, `proxy: "auto"`. `product` is Firecrawl's deterministic
structured product extraction (from on-page structured data; no LLM).

```ts
{
  title: string            // product.title → metadata.title → og:title
  description: string      // product.description → metadata.description → og:description
  price?: number           // first variant with a price
  currency?: string        // only when the page states it
  originalPrice?: number   // pre-discount price when on sale
  brand?: string
  inStock?: boolean | null
  images: string[]         // product images, then og:image, then every other page image (deduped)
  dimensions?: string      // raw text: variant values named *dimension*/*size* + markdown lines that look like dimensions
  markdown: string         // full page markdown, never trimmed
  sourceUrl: string        // Firecrawl's sourceURL (after redirects), else the requested URL
  product: object | null   // Firecrawl's product object as returned
}
```

## Errors

"No results" is never an error: Walmart and Tavily return an empty array.
Any upstream failure throws. Every error's `message` starts with a stable prefix:

```
[EGGS_CATALOG:<CODE>] <provider>: <detail>
```

`provider` is `walmart`, `tavily` or `firecrawl`. Codes:

| Code | Meaning |
|---|---|
| `INVALID_INPUT` | Bad arguments (empty query, non-integer limit, non-http(s) URL…). Nothing was sent upstream. |
| `NOT_CONFIGURED` | The provider's secret is missing on eggs-api (names listed), or the Walmart key could not be used to sign. |
| `UPSTREAM_NETWORK` | The request to the provider failed (DNS, TLS, reset…). |
| `UPSTREAM_HTTP` | The provider answered non-2xx (e.g. 401, 402 out of credits, 429 rate limit). Detail includes status and the provider's full response body. |
| `UPSTREAM_BAD_RESPONSE` | 2xx but unusable body (not JSON, no `results`, Firecrawl `success:false`). |
| `TARGET_HTTP_STATUS` | Firecrawl only: Firecrawl reached the page but the page itself answered non-2xx (e.g. 404). |
| `INTERNAL` | Anything unexpected inside eggs-api. |

Match on the message prefix, e.g. `/^\[EGGS_CATALOG:(\w+)\] (\w+):/`. The error
object also carries `code`, `provider` and `status` own properties, but over RPC
those only survive when **both** Workers enable the `enhanced_error_serialization`
compatibility flag (default from compatibility date 2026-04-21). eggs-api is on
compatibility date 2024-11-01 without that flag, so rely on the message prefix.
`instanceof` checks never work across RPC.

## Shared quotas and cost

Callers use **EGGs' own** Walmart Affiliate, Tavily and Firecrawl accounts and keys:

- Every call counts against EGGs' Tavily credits, Firecrawl credits and Walmart
  Affiliate rate limits. Heavy use by another Worker can exhaust them and make
  EGGs' own price plans fall back (EGGs' internal paths treat these failures as
  "not found").
- `firecrawlScrape` requests the `product` and `images` formats in addition to
  markdown; check Firecrawl's pricing for any per-format surcharge.
- No rate limit, cap or cache is applied on this entrypoint. Add one in the
  consumer if needed.
- Walmart URLs carry EGGs' affiliate publisher id, so purchases through them
  credit EGGs' Walmart affiliate account.
