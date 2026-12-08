// CatalogRPC — private, service-binding-only entrypoint.
//
// Other Workers on the same Cloudflare account bind to it with
//   services: [{ binding: "EGGS", service: "eggs-api", entrypoint: "CatalogRPC" }]
// and call e.g. `await env.EGGS.walmartSearch({ query: "sofa" })`.
//
// Not reachable over public HTTP: this is a named WorkerEntrypoint export, and
// only the Worker's default export (the Hono app in src/index.ts) receives
// HTTP requests. This class deliberately defines NO fetch() handler, so even a
// service-binding `fetch()` against this entrypoint fails.
//
// All logic lives in CatalogService (src/rpc/catalog.ts) so it is testable
// without the Workers runtime. See docs/catalog-rpc.md.

import { WorkerEntrypoint } from 'cloudflare:workers'
import type { Env } from '../types/index.js'
import {
  CatalogService,
  type CatalogItem,
  type FirecrawlScrapeInput,
  type FirecrawlScrapeOutput,
  type TavilySearchInput,
  type TavilySearchOutput,
  type WalmartSearchInput,
} from './catalog.js'

export class CatalogRPC extends WorkerEntrypoint<Env> {
  /** Walmart Affiliate product search. Item `url` is the affiliate tracking URL. */
  async walmartSearch(input: WalmartSearchInput): Promise<CatalogItem[]> {
    return new CatalogService(this.env).walmartSearch(input)
  }

  /** Tavily web search (basic depth). */
  async tavilySearch(input: TavilySearchInput): Promise<TavilySearchOutput> {
    return new CatalogService(this.env).tavilySearch(input)
  }

  /** Firecrawl scrape with structured product extraction + full markdown. */
  async firecrawlScrape(input: FirecrawlScrapeInput): Promise<FirecrawlScrapeOutput> {
    return new CatalogService(this.env).firecrawlScrape(input)
  }
}
