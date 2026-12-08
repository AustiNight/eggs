// Catalog service behind the CatalogRPC service-binding entrypoint
// (src/rpc/catalog-rpc.ts). Lets other Workers on the same Cloudflare account
// reuse EGGs' Walmart Affiliate, Tavily and Firecrawl integrations without
// holding those keys themselves. See docs/catalog-rpc.md.
//
// Kept free of `cloudflare:workers` imports so it runs under plain Vitest.
//
// Error contract: every failure is a CatalogRpcError whose message starts with
// `[EGGS_CATALOG:<CODE>] <provider>:`. "No results" is NEVER an error: it is an
// empty array. An upstream failure is NEVER an empty array: it throws.

import type { Env, WalmartProduct } from '../types/index.js'
import { WalmartClient, WALMART_MAX_PAGE_SIZE } from '../integrations/walmart.js'
import { TavilyClient, type TavilyRawResponse } from '../integrations/tavily.js'
import { FirecrawlClient, type FirecrawlProduct, type FirecrawlProductScrape } from '../integrations/firecrawl.js'
import { CatalogRpcError, isCatalogRpcError, type CatalogProvider } from '../integrations/upstream-error.js'

// ── Public types (the RPC contract) ──────────────────────────────────────────

export interface WalmartSearchInput {
  query: string
  /** Total items wanted. Default 25 (one full Walmart page). Pages of 25 are fetched until reached or results run out. */
  limit?: number
  zip?: string
}

export interface CatalogItem {
  source: 'walmart'
  title: string
  /** Current price (salePrice, else msrp). null when Walmart lists no price. */
  price: number | null
  currency: 'USD'
  /** Affiliate tracking URL (productTrackingUrl). Falls back to productUrl only when Walmart sends no tracking URL — see `affiliateTracked`. */
  url: string
  /** true when `url` is Walmart's affiliate productTrackingUrl. */
  affiliateTracked: boolean
  image: string | null
  /** sellerInfo for marketplace listings, else "Walmart". */
  merchant: string
  id: string
  /** The untouched Walmart item. */
  raw: WalmartProduct
}

export interface TavilySearchInput {
  query: string
  /** Default 5 (EGGs' existing Tavily default). Passed straight to Tavily `max_results`. */
  maxResults?: number
  includeImages?: boolean
  includeDomains?: string[]
}

export interface TavilySearchResult {
  title: string
  url: string
  content: string
  score: number
  image?: string
}

export interface TavilySearchOutput {
  results: TavilySearchResult[]
  /** Present when includeImages was true and Tavily returned an images list. */
  images?: string[]
}

export interface FirecrawlScrapeInput {
  url: string
}

export interface FirecrawlScrapeOutput {
  title: string
  description: string
  /** First variant price from Firecrawl's `product` extraction. */
  price?: number
  currency?: string
  /** Pre-discount price, when the page shows a sale. */
  originalPrice?: number
  brand?: string
  inStock?: boolean | null
  /** Product images first, then og:image, then every other image on the page. Deduped, nothing dropped. */
  images: string[]
  /** Raw dimension text found in the product data / page markdown, one line per hit. */
  dimensions?: string
  /** Full page markdown, untrimmed. */
  markdown: string
  sourceUrl: string
  /** Firecrawl's structured `product` object as returned (null when the page had none). */
  product: FirecrawlProduct | null
}

// ── Input validation ─────────────────────────────────────────────────────────

function requireNonEmptyString(value: unknown, field: string, provider: CatalogProvider): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CatalogRpcError('INVALID_INPUT', provider, `\`${field}\` must be a non-empty string`)
  }
  return value.trim()
}

function optionalPositiveInt(value: unknown, field: string, provider: CatalogProvider): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new CatalogRpcError('INVALID_INPUT', provider, `\`${field}\` must be a positive integer`)
  }
  return value
}

function requireObject(input: unknown, provider: CatalogProvider): Record<string, unknown> {
  if (!input || typeof input !== 'object') {
    throw new CatalogRpcError('INVALID_INPUT', provider, 'argument must be an object')
  }
  return input as Record<string, unknown>
}

// ── Normalization (pure) ─────────────────────────────────────────────────────

export function normalizeWalmartItem(item: WalmartProduct): CatalogItem {
  const extra = item as WalmartProduct & { mediumImage?: string; sellerInfo?: string }
  const price = typeof item.salePrice === 'number'
    ? item.salePrice
    : typeof item.msrp === 'number' ? item.msrp : null
  const tracking = item.productTrackingUrl?.trim() || ''
  return {
    source: 'walmart',
    title: item.name ?? '',
    price,
    currency: 'USD',
    url: tracking || item.productUrl?.trim() || '',
    affiliateTracked: !!tracking,
    image: item.largeImage || extra.mediumImage || item.thumbnailImage || null,
    merchant: extra.sellerInfo?.trim() || 'Walmart',
    id: String(item.itemId),
    raw: item,
  }
}

function imageUrlOf(v: unknown): string | undefined {
  if (typeof v === 'string' && v) return v
  if (v && typeof v === 'object' && typeof (v as { url?: unknown }).url === 'string') {
    return (v as { url: string }).url || undefined
  }
  return undefined
}

export function normalizeTavilyResponse(raw: TavilyRawResponse): TavilySearchOutput {
  const results: TavilySearchResult[] = raw.results.map(r => {
    const image = imageUrlOf(r.image) ?? (Array.isArray(r.images) ? imageUrlOf(r.images[0]) : undefined)
    return {
      title: typeof r.title === 'string' ? r.title : '',
      url: typeof r.url === 'string' ? r.url : '',
      content: typeof r.content === 'string' ? r.content : '',
      score: typeof r.score === 'number' ? r.score : 0,
      ...(image ? { image } : {}),
    }
  })
  if (!raw.images) return { results }
  const images = raw.images.map(imageUrlOf).filter((u): u is string => !!u)
  return { results, images }
}

const DIMENSION_LINE = /\bdimensions?\b|\b(?:width|height|depth|length)\b\s*[:|]|\d+(?:\.\d+)?\s*(?:"|''|′′|″|in\b|in\.|inch(?:es)?\b|cm\b|mm\b|ft\b|')?\s*[x×]\s*\d+(?:\.\d+)?/i

/** Collects raw dimension text: product variant values whose key mentions dimension/size, then matching markdown lines. */
export function extractDimensions(markdown: string, product: FirecrawlProduct | null): string | undefined {
  const hits: string[] = []
  const seen = new Set<string>()
  const add = (s: string) => {
    const t = s.trim()
    if (t && !seen.has(t)) { seen.add(t); hits.push(t) }
  }
  for (const v of product?.variants ?? []) {
    for (const [k, val] of Object.entries(v.values ?? {})) {
      if (/dimension|size/i.test(k) && typeof val === 'string') add(`${k}: ${val}`)
    }
  }
  for (const line of markdown.split('\n')) {
    // Drop link/image targets first so URLs like ".../800x600.jpg" don't count.
    const text = line.replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '')
    if (DIMENSION_LINE.test(text)) add(text)
  }
  return hits.length ? hits.join('\n') : undefined
}

export function normalizeFirecrawlScrape(scrape: FirecrawlProductScrape, requestedUrl: string): FirecrawlScrapeOutput {
  const { product, metadata, markdown } = scrape
  const variants = product?.variants ?? []
  const priced = variants.find(v => typeof v.price?.amount === 'number')
  const original = priced?.sale?.originalPrice?.amount

  const images: string[] = []
  const seen = new Set<string>()
  const add = (u: unknown) => {
    const url = imageUrlOf(u)
    if (url && !seen.has(url)) { seen.add(url); images.push(url) }
  }
  for (const v of variants) for (const img of v.images ?? []) add(img)
  add(metadata.ogImage)
  for (const img of scrape.images) add(img)

  const dimensions = extractDimensions(markdown, product)
  const out: FirecrawlScrapeOutput = {
    title: product?.title || metadata.title || metadata.ogTitle || '',
    description: product?.description || metadata.description || metadata.ogDescription || '',
    images,
    markdown,
    sourceUrl: metadata.sourceURL || metadata.url || requestedUrl,
    product,
  }
  if (priced) out.price = priced.price!.amount
  if (priced?.price?.currency) out.currency = priced.price.currency
  if (typeof original === 'number') out.originalPrice = original
  if (product?.brand) out.brand = product.brand
  if (priced?.availability && 'inStock' in priced.availability) out.inStock = priced.availability.inStock ?? null
  if (dimensions) out.dimensions = dimensions
  return out
}

// ── Service ──────────────────────────────────────────────────────────────────

export const WALMART_DEFAULT_LIMIT = WALMART_MAX_PAGE_SIZE

type CatalogEnv = Pick<
  Env,
  | 'WALMART_CONSUMER_ID' | 'WALMART_KEY_VERSION' | 'WALMART_PRIVATE_KEY' | 'WALMART_PUBLISHER_ID'
  | 'WALMART_BASE_URL' | 'TAVILY_API_KEY' | 'FIRECRAWL_API_KEY'
>

async function guarded<T>(provider: CatalogProvider, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (isCatalogRpcError(err)) {
      console.warn(`[catalog-rpc] ${provider} failed: ${err.message}`)
      throw err
    }
    const wrapped = new CatalogRpcError('INTERNAL', provider, err instanceof Error ? err.message : String(err))
    console.error(`[catalog-rpc] ${provider} internal error: ${wrapped.message}`)
    throw wrapped
  }
}

export class CatalogService {
  constructor(
    private env: CatalogEnv,
    /** Injected in tests; defaults to the global fetch (arrow avoids "Illegal invocation"). */
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  walmartSearch(input: WalmartSearchInput): Promise<CatalogItem[]> {
    return guarded('walmart', async () => {
      const args = requireObject(input, 'walmart')
      const query = requireNonEmptyString(args.query, 'query', 'walmart')
      const limit = optionalPositiveInt(args.limit, 'limit', 'walmart') ?? WALMART_DEFAULT_LIMIT
      let zip: string | undefined
      if (args.zip !== undefined && args.zip !== null && args.zip !== '') {
        zip = requireNonEmptyString(args.zip, 'zip', 'walmart')
      }

      const { WALMART_CONSUMER_ID, WALMART_KEY_VERSION, WALMART_PRIVATE_KEY, WALMART_PUBLISHER_ID } = this.env
      const missing = Object.entries({ WALMART_CONSUMER_ID, WALMART_KEY_VERSION, WALMART_PRIVATE_KEY, WALMART_PUBLISHER_ID })
        .filter(([, v]) => !v).map(([k]) => k)
      if (missing.length) {
        throw new CatalogRpcError('NOT_CONFIGURED', 'walmart', `missing secret(s): ${missing.join(', ')}`)
      }
      const client = new WalmartClient(
        WALMART_CONSUMER_ID, WALMART_KEY_VERSION, WALMART_PRIVATE_KEY, WALMART_PUBLISHER_ID,
        this.env.WALMART_BASE_URL, this.fetchImpl
      )

      // Paginate until `limit` is reached or Walmart runs out of results.
      const collected: WalmartProduct[] = []
      const seen = new Set<string>()
      let start = 1
      let pages = 0
      while (collected.length < limit) {
        const want = Math.min(WALMART_MAX_PAGE_SIZE, limit - collected.length)
        const page = await client.searchProductsStrict(query, {
          numItems: want,
          ...(start > 1 ? { start } : {}),
          ...(zip ? { zipCode: zip } : {}),
        })
        pages++
        let added = 0
        for (const item of page.items) {
          const id = String(item.itemId)
          if (seen.has(id)) continue
          seen.add(id)
          collected.push(item)
          added++
          if (collected.length >= limit) break
        }
        start += page.items.length
        if (page.items.length < want || added === 0) break
        if (page.totalResults !== undefined && start > page.totalResults) break
      }
      console.log(`[catalog-rpc] walmartSearch "${query}" limit=${limit} pages=${pages} → ${collected.length} item(s)`)
      return collected.map(normalizeWalmartItem)
    })
  }

  tavilySearch(input: TavilySearchInput): Promise<TavilySearchOutput> {
    return guarded('tavily', async () => {
      const args = requireObject(input, 'tavily')
      const query = requireNonEmptyString(args.query, 'query', 'tavily')
      const maxResults = optionalPositiveInt(args.maxResults, 'maxResults', 'tavily')
      if (args.includeImages !== undefined && typeof args.includeImages !== 'boolean') {
        throw new CatalogRpcError('INVALID_INPUT', 'tavily', '`includeImages` must be a boolean')
      }
      let includeDomains: string[] | undefined
      if (args.includeDomains !== undefined) {
        if (!Array.isArray(args.includeDomains) || args.includeDomains.some(d => typeof d !== 'string' || !d.trim())) {
          throw new CatalogRpcError('INVALID_INPUT', 'tavily', '`includeDomains` must be an array of non-empty strings')
        }
        includeDomains = (args.includeDomains as string[]).map(d => d.trim())
      }
      if (!this.env.TAVILY_API_KEY) {
        throw new CatalogRpcError('NOT_CONFIGURED', 'tavily', 'missing secret: TAVILY_API_KEY')
      }
      const raw = await new TavilyClient(this.env.TAVILY_API_KEY, this.fetchImpl).searchStrict(query, {
        ...(maxResults !== undefined ? { maxResults } : {}),
        ...(args.includeImages ? { includeImages: true } : {}),
        ...(includeDomains ? { includeDomains } : {}),
      })
      const out = normalizeTavilyResponse(raw)
      console.log(`[catalog-rpc] tavilySearch "${query}" → ${out.results.length} result(s)${out.images ? `, ${out.images.length} image(s)` : ''}`)
      return out
    })
  }

  firecrawlScrape(input: FirecrawlScrapeInput): Promise<FirecrawlScrapeOutput> {
    return guarded('firecrawl', async () => {
      const args = requireObject(input, 'firecrawl')
      const url = requireNonEmptyString(args.url, 'url', 'firecrawl')
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new CatalogRpcError('INVALID_INPUT', 'firecrawl', '`url` must be an absolute http(s) URL')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new CatalogRpcError('INVALID_INPUT', 'firecrawl', '`url` must be an absolute http(s) URL')
      }
      if (!this.env.FIRECRAWL_API_KEY) {
        throw new CatalogRpcError('NOT_CONFIGURED', 'firecrawl', 'missing secret: FIRECRAWL_API_KEY')
      }
      const scrape = await new FirecrawlClient(this.env.FIRECRAWL_API_KEY, this.fetchImpl).scrapeProductStrict(url)
      const out = normalizeFirecrawlScrape(scrape, url)
      console.log(`[catalog-rpc] firecrawlScrape ${url} → product=${out.product ? 'yes' : 'no'} price=${out.price ?? '-'} images=${out.images.length} markdown=${out.markdown.length}ch`)
      return out
    })
  }
}
