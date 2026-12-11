// Firecrawl v2 scrape client (WS1 verification-fetch fallback).
// Used when direct Worker fetch hits a bot wall, or a binding recipe needs
// cookies/actions. Smoke-tested 2026-06-09: H-E-B product page on basic proxy.
import { CatalogRpcError, readErrorBody } from './upstream-error.js'

export type FirecrawlAction =
  | { type: 'wait'; milliseconds: number }
  | { type: 'click'; selector: string }
  | { type: 'write'; text: string }
  | { type: 'press'; key: string }
  | { type: 'executeJavascript'; script: string }
  | { type: 'scroll'; direction?: 'up' | 'down'; selector?: string }
  | { type: 'screenshot'; fullPage?: boolean }
  | { type: 'scrape' }
  // pdf action omitted — not needed for binding recipes

export interface ScrapeOptions {
  headers?: Record<string, string>
  actions?: FirecrawlAction[]
  /** Firecrawl API timeout in milliseconds (1000–300000). Default 30000: a product page behind a bot wall needs the browser path, which the old 9000 cut off. */
  timeoutMs?: number
}

export interface ScrapeResult {
  markdown: string
  /** The page's own structured product data (name + offer price), when it has any. */
  product?: FirecrawlProduct | null
  statusCode: number
  sourceUrl: string
}

/** Firecrawl v2 `product` format object (deterministic, from on-page structured data). */
export interface FirecrawlProduct {
  title?: string
  brand?: string
  category?: string
  url?: string
  description?: string
  variants?: Array<{
    id?: string
    sku?: string
    title?: string
    gtin?: string
    values?: Record<string, string>
    price?: { amount?: number; currency?: string; formatted?: string }
    sale?: { originalPrice?: { amount?: number; currency?: string; formatted?: string } }
    availability?: { inStock?: boolean | null; text?: string }
    images?: Array<{ url?: string; alt?: string }>
  }>
}

/** The parts of a Firecrawl v2 scrape `data` object the strict path reads. */
export interface FirecrawlProductScrape {
  markdown: string
  product: FirecrawlProduct | null
  images: string[]
  metadata: {
    title?: string
    description?: string
    ogTitle?: string
    ogDescription?: string
    ogImage?: string
    sourceURL?: string
    url?: string
    statusCode?: number
    [k: string]: unknown
  }
}

export class FirecrawlClient {
  /** Called with a human-readable message whenever a request fails, so callers
   *  can report the failure instead of treating it as "no results". */
  onError?: (message: string) => void

  constructor(
    private apiKey: string,
    /** Arrow wrapper avoids "Illegal invocation" on Cloudflare Workers. */
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  /** Returns null on any failure — caller treats null as "couldn't fetch". */
  async scrape(url: string, opts: ScrapeOptions = {}): Promise<ScrapeResult | null> {
    try {
      const res = await this.fetchImpl('https://api.firecrawl.dev/v2/scrape', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          formats: ['markdown', 'product'],
          onlyMainContent: true,
          proxy: 'auto',
          timeout: opts.timeoutMs ?? 30000,
          ...(opts.headers ? { headers: opts.headers } : {}),
          ...(opts.actions?.length ? { actions: opts.actions } : {}),
        }),
      })
      if (!res.ok) {
        const errBody = await res.text().catch(() => '<unreadable>')
        console.warn('[firecrawl] scrape non-ok', res.status, errBody)
        this.onError?.(`Firecrawl scrape failed: HTTP ${res.status} ${errBody}`)
        return null
      }
      const data = (await res.json()) as {
        success?: boolean
        error?: string
        data?: { markdown?: string; product?: FirecrawlProduct | null; metadata?: { statusCode?: number; sourceURL?: string } }
      }
      if (!data.success || !data.data?.markdown) {
        this.onError?.(`Firecrawl scrape of ${url} returned no page content${data.error ? `: ${data.error}` : ''}`)
        return null
      }
      const statusCode = data.data.metadata?.statusCode ?? 0
      if (statusCode < 200 || statusCode >= 300) {
        console.warn('[firecrawl] scrape non-2xx page status', statusCode, url)
        this.onError?.(`Firecrawl reached ${url} but the site answered HTTP ${statusCode}`)
        return null
      }
      return {
        markdown: data.data.markdown,
        product: data.data.product && typeof data.data.product === 'object' ? data.data.product : null,
        statusCode,
        sourceUrl: data.data.metadata?.sourceURL ?? url,
      }
    } catch (err) {
      console.warn('[firecrawl] scrape threw', err instanceof Error ? err.message : err)
      this.onError?.(`Firecrawl scrape failed: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /**
   * Strict product scrape used by the CatalogRPC entrypoint. Requests
   * markdown + Firecrawl's deterministic `product` structured extraction +
   * the page's `images` list. THROWS a CatalogRpcError on any failure
   * (network, non-2xx from Firecrawl, success:false, or a non-2xx target
   * page). No client-side timeout; Firecrawl's own default applies.
   * scrape() above is unchanged.
   */
  async scrapeProductStrict(url: string): Promise<FirecrawlProductScrape> {
    let res: Response
    try {
      res = await this.fetchImpl('https://api.firecrawl.dev/v2/scrape', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          formats: ['markdown', 'product', 'images'],
          onlyMainContent: true,
          proxy: 'auto',
        }),
      })
    } catch (err) {
      throw new CatalogRpcError('UPSTREAM_NETWORK', 'firecrawl', `scrape request failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!res.ok) {
      throw new CatalogRpcError('UPSTREAM_HTTP', 'firecrawl', `scrape HTTP ${res.status}: ${await readErrorBody(res)}`, res.status)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch (err) {
      throw new CatalogRpcError('UPSTREAM_BAD_RESPONSE', 'firecrawl', `scrape body was not JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
    const parsed = body as { success?: boolean; error?: string; data?: Record<string, unknown> } | null
    if (!parsed || typeof parsed !== 'object') {
      throw new CatalogRpcError('UPSTREAM_BAD_RESPONSE', 'firecrawl', 'scrape body was not a JSON object')
    }
    if (parsed.success === false || !parsed.data || typeof parsed.data !== 'object') {
      throw new CatalogRpcError('UPSTREAM_BAD_RESPONSE', 'firecrawl', `scrape unsuccessful: ${parsed.error ?? 'no data in response'}`)
    }
    const data = parsed.data
    const metadata = (data.metadata && typeof data.metadata === 'object' ? data.metadata : {}) as FirecrawlProductScrape['metadata']
    const statusCode = metadata.statusCode
    if (typeof statusCode === 'number' && (statusCode < 200 || statusCode >= 300)) {
      throw new CatalogRpcError('TARGET_HTTP_STATUS', 'firecrawl', `target page ${url} answered HTTP ${statusCode}`, statusCode)
    }
    return {
      markdown: typeof data.markdown === 'string' ? data.markdown : '',
      product: data.product && typeof data.product === 'object' ? (data.product as FirecrawlProduct) : null,
      images: Array.isArray(data.images) ? (data.images.filter(i => typeof i === 'string') as string[]) : [],
      metadata,
    }
  }
}
