// Tavily search client (WS1 resolution leg) — finds merchant product-page URLs
// for a Serper shopping candidate, scoped to the banner's domain.
import { CatalogRpcError, readErrorBody } from './upstream-error.js'

export interface TavilyResult {
  url: string
  title: string
  content: string
  score: number
}

export interface TavilySearchOptions {
  includeDomains?: string[]
  maxResults?: number
}

export interface TavilyStrictOptions {
  includeDomains?: string[]
  maxResults?: number
  includeImages?: boolean
}

/** Raw Tavily /search body, as far as the strict path reads it. */
export interface TavilyRawResponse {
  results: Array<Record<string, unknown>>
  /** Strings, or {url, description} objects when image descriptions are on. */
  images?: Array<string | { url?: string; description?: string }>
}

export class TavilyClient {
  /** Called with a human-readable message whenever a request fails, so callers
   *  can report the failure instead of treating it as "no results". */
  onError?: (message: string) => void

  constructor(
    private apiKey: string,
    /** Arrow wrapper avoids "Illegal invocation" on Cloudflare Workers. */
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    /** Per-request timeout (ms). Bounds the leg so a hung request can't stall
     *  the discovery pool slot. */
    private timeoutMs = 8000
  ) {}

  async search(query: string, opts: TavilySearchOptions = {}): Promise<TavilyResult[]> {
    const controller = new AbortController()
    const t = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl('https://api.tavily.com/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          search_depth: 'basic',
          max_results: opts.maxResults ?? 5,
          ...(opts.includeDomains?.length ? { include_domains: opts.includeDomains } : {}),
        }),
        signal: controller.signal,
      })
      if (!res.ok) {
        const errBody = await res.text().catch(() => '<unreadable>')
        console.warn('[tavily] search non-ok', res.status, errBody)
        this.onError?.(`Tavily search failed: HTTP ${res.status} ${errBody}`)
        return []
      }
      const data = (await res.json()) as { results?: Array<{ url?: string; title?: string; content?: string; score?: number }> }
      return (data.results ?? [])
        .filter(r => typeof r.url === 'string')
        .map(r => ({ url: r.url as string, title: r.title ?? '', content: r.content ?? '', score: r.score ?? 0 }))
    } catch (err) {
      console.warn('[tavily] search threw', err instanceof Error ? err.message : err)
      this.onError?.(`Tavily search failed: ${err instanceof Error ? err.message : String(err)}`)
      return []
    } finally {
      clearTimeout(t)
    }
  }

  /**
   * Strict variant used by the CatalogRPC entrypoint. Same request shape as
   * search() (basic depth, bearer auth) plus optional include_images, but it
   * THROWS a CatalogRpcError on any upstream failure instead of returning [],
   * and applies no client-side timeout. search() is unchanged.
   */
  async searchStrict(query: string, opts: TavilyStrictOptions = {}): Promise<TavilyRawResponse> {
    let res: Response
    try {
      res = await this.fetchImpl('https://api.tavily.com/search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          search_depth: 'basic',
          max_results: opts.maxResults ?? 5,
          ...(opts.includeDomains?.length ? { include_domains: opts.includeDomains } : {}),
          ...(opts.includeImages ? { include_images: true } : {}),
        }),
      })
    } catch (err) {
      throw new CatalogRpcError('UPSTREAM_NETWORK', 'tavily', `search request failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!res.ok) {
      throw new CatalogRpcError('UPSTREAM_HTTP', 'tavily', `search HTTP ${res.status}: ${await readErrorBody(res)}`, res.status)
    }
    let data: unknown
    try {
      data = await res.json()
    } catch (err) {
      throw new CatalogRpcError('UPSTREAM_BAD_RESPONSE', 'tavily', `search body was not JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
    const body = data as { results?: unknown; images?: unknown } | null
    if (!body || typeof body !== 'object' || !Array.isArray(body.results)) {
      throw new CatalogRpcError('UPSTREAM_BAD_RESPONSE', 'tavily', 'search body had no `results` array')
    }
    return {
      results: body.results as Array<Record<string, unknown>>,
      ...(Array.isArray(body.images) ? { images: body.images as TavilyRawResponse['images'] } : {}),
    }
  }
}
