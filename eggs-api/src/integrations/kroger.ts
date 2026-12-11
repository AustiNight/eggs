import type { KrogerProduct, KrogerLocation } from '../types/index.js'
import type { StoreAdapter, StoreSearchInput, StoreSearchResult, StoreFindResult } from './StoreAdapter.js'
import { chooseBest, type ItemRequest } from '../lib/product-match.js'
import { matchesBrand } from '../lib/brands.js'
import { parseSize, BASE_DIMENSION } from '../lib/units.js'
import { stripUnitNoise } from '../lib/queryStrip.js'

const KROGER_BASE = 'https://api.kroger.com/v1'

/** Kroger product as the API returns it (fields this client reads). */
type KrogerRawProduct = KrogerProduct & {
  productPageURI?: string
  items?: Array<KrogerProduct['items'][number] & { inventory?: { stockLevel?: string } }>
}

const TOKEN_KV_KEY = 'kroger:token'
const LOCATIONS_TTL_SECONDS = 300

export class KrogerClient implements StoreAdapter {
  private accessToken: string | null = null
  private tokenExpiry = 0

  constructor(
    private clientId: string,
    private clientSecret: string,
    /** Optional fetch override — used in tests to avoid real network calls.
     *  Arrow wrapper avoids "Illegal invocation" on Cloudflare Workers when
     *  the default unbound `globalThis.fetch` is called as a method. */
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    /** Optional KV namespace for cross-invocation token + locations caching.
     *  Skipping it falls back to per-instance in-memory token caching only. */
    private kv?: KVNamespace,
    /** Pause between retries of a refused request (ms). Tests pass 0. */
    private retryDelayMs = 400
  ) {}

  /**
   * GET with retries. Kroger's edge (Akamai) intermittently answers 403
   * "Access Denied" to Worker requests (seen live 2026-12-11: about 1 in 3),
   * and can answer 429/5xx. Up to 4 attempts; the last response is returned
   * either way so the caller can report its real status and body.
   */
  private async getWithRetry(url: string, token: string): Promise<Response> {
    const ATTEMPTS = 4
    let res!: Response
    for (let i = 0; i < ATTEMPTS; i++) {
      res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } })
      if (res.ok || !(res.status === 403 || res.status === 429 || res.status >= 500)) return res
      if (i < ATTEMPTS - 1) {
        console.warn('[kroger] HTTP', res.status, '— retrying', i + 1, 'of', ATTEMPTS - 1)
        if (this.retryDelayMs > 0) await new Promise(r => setTimeout(r, this.retryDelayMs * (i + 1)))
      }
    }
    return res
  }

  private async getToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) {
      return this.accessToken
    }

    if (this.kv) {
      const cached = await this.kv.get<{ accessToken: string; expiry: number }>(TOKEN_KV_KEY, 'json')
      if (cached && Date.now() < cached.expiry) {
        this.accessToken = cached.accessToken
        this.tokenExpiry = cached.expiry
        return cached.accessToken
      }
    }

    const creds = btoa(`${this.clientId}:${this.clientSecret}`)
    const res = await this.fetchImpl(`${KROGER_BASE}/connect/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${creds}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials&scope=product.compact'
    })

    if (!res.ok) {
      const err = await res.text()
      throw new Error(`Kroger auth failed: ${err}`)
    }

    const data = await res.json() as {
      access_token: string
      expires_in: number
    }
    this.accessToken = data.access_token
    this.tokenExpiry = Date.now() + (data.expires_in - 60) * 1000

    if (this.kv) {
      const ttlSeconds = Math.max(60, data.expires_in - 60)
      await this.kv.put(
        TOKEN_KV_KEY,
        JSON.stringify({ accessToken: this.accessToken, expiry: this.tokenExpiry }),
        { expirationTtl: ttlSeconds }
      )
    }

    return this.accessToken
  }

  async searchProducts(query: string, locationId: string): Promise<KrogerProduct[]> {
    const token = await this.getToken()
    const params = new URLSearchParams({
      'filter.term': query,
      'filter.locationId': locationId,
      'filter.limit': '10'
    })
    const res = await this.fetchImpl(`${KROGER_BASE}/products?${params}`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '<unreadable>')
      console.error('[kroger] searchProducts status', res.status, 'query:', query, 'body:', body.slice(0, 300))
      return []
    }
    const data = await res.json() as { data?: KrogerProduct[] }
    return data.data ?? []
  }

  async findNearbyLocations(
    lat: number,
    lng: number,
    radiusMiles: number
  ): Promise<KrogerLocation[]> {
    const cappedRadius = Math.min(radiusMiles, 100)
    const cacheKey = this.kv
      ? `kroger:locations:${lat.toFixed(2)}:${lng.toFixed(2)}:${cappedRadius}`
      : null

    if (cacheKey && this.kv) {
      const cached = await this.kv.get<KrogerLocation[]>(cacheKey, 'json')
      if (cached) return cached
    }

    const token = await this.getToken()
    const params = new URLSearchParams({
      'filter.lat.near': String(lat),
      'filter.lon.near': String(lng),
      'filter.radiusInMiles': String(cappedRadius),
      'filter.limit': '5'
    })
    const res = await this.getWithRetry(`${KROGER_BASE}/locations?${params}`, token)
    if (!res.ok) {
      // A refused lookup is not "no Kroger nearby" — say what happened.
      const body = await res.text().catch(() => '<unreadable>')
      throw new Error(`Kroger store lookup HTTP ${res.status}: ${body.replace(/\s+/g, ' ').trim()}`)
    }
    const data = await res.json() as { data?: KrogerLocation[] }
    const locations = data.data ?? []

    if (cacheKey && this.kv && locations.length > 0) {
      await this.kv.put(cacheKey, JSON.stringify(locations), { expirationTtl: LOCATIONS_TTL_SECONDS })
    }

    return locations
  }

  /**
   * StoreAdapter.search — structured product search with optional brand filter
   * and unit preference.
   *
   * Internal flow:
   *   1. Per-location cascade: stripped query first, then raw query (same as
   *      the legacy getPriceForIngredient), collecting ALL candidates across
   *      the cascade (not early-returning on the first priced hit).
   *   2. Brand filter (if input.brand) — only keep results whose
   *      normalizeBrand(result.brand) === normalizeBrand(input.brand).
   *      If zero matches: return null (brand-lock is exclusive).
   *   3. Unit preference (if input.unit) — prefer candidates in the same
   *      base dimension (mass/volume/count). Falls back to all eligible
   *      candidates if none match.
   *   4. Return first-priced from the final candidate set.
   */
  async search(input: StoreSearchInput): Promise<StoreSearchResult | null> {
    const { name, brand, unit, locationIds } = input
    const locations = locationIds ?? []
    if (!locations.length) return null

    const stripped = stripUnitNoise(name)
    const queries = stripped && stripped !== name
      ? [stripped, name]
      : [name]

    // First-hit-only cascade: try each location with the stripped→raw fallback,
    // but stop iterating remaining locations once any has yielded candidates.
    // Cross-location redundancy isn't worth the per-ingredient subrequest cost
    // (see plan 2026-04-26).
    const candidates: Array<{ product: KrogerProduct; locationId: string; query: string }> = []

    for (const locationId of locations) {
      for (const query of queries) {
        const products = await this.searchProducts(query, locationId)
        const priced = products.filter(p => p.items?.[0]?.price?.regular)
        for (const p of priced) {
          candidates.push({ product: p, locationId, query })
        }
        // Stripped query succeeded for this location — skip the raw fallback.
        if (priced.length > 0 && query === queries[0] && queries.length > 1) {
          break
        }
      }
      if (candidates.length > 0) break
    }

    if (!candidates.length) {
      console.log(`[kroger] no priced match for "${name}" across ${locations.length} location(s)`)
      return null
    }

    // ── Brand filter ─────────────────────────────────────────────────────────
    let eligible = candidates
    if (brand) {
      const brandFiltered = candidates.filter(
        c => matchesBrand({ brand: c.product.brand, name: c.product.description }, brand)
      )
      if (!brandFiltered.length) {
        console.log(`[kroger] brand-lock "${brand}" — no matching products for "${name}"`)
        return null
      }
      eligible = brandFiltered
    }

    // ── Unit preference ───────────────────────────────────────────────────────
    if (unit) {
      const requestedBase = BASE_DIMENSION[unit]
      if (requestedBase) {
        const unitMatches = eligible.filter(c => {
          const item = c.product.items?.[0]
          if (!item) return false
          const parsed = parseSize(item.size)
          if (!parsed) return false
          return BASE_DIMENSION[parsed.unit] === requestedBase
        })
        if (unitMatches.length) {
          eligible = unitMatches
        }
        // If no unit matches, fall through to all eligible candidates (soft preference)
      }
    }

    // ── Return first from eligible ────────────────────────────────────────────
    const best = eligible[0]!
    const priced = best.product
    const item = priced.items![0]!

    if (best.query !== name) {
      console.log(`[kroger] "${name}" → stripped "${best.query}" matched "${priced.description}" at ${best.locationId}`)
    } else if (best.locationId !== locations[0]) {
      console.log(`[kroger] "${name}" fell back to location ${best.locationId}`)
    }

    return {
      sku: item.itemId,
      name: priced.description,
      brand: priced.brand,
      regularPrice: item.price!.regular,
      promoPrice: item.price!.promo ?? null,
      productUrl: `https://www.kroger.com/p/${priced.description.toLowerCase().replace(/\s+/g, '-')}/${priced.productId}`,
      size: item.size,
      matchedLocationId: best.locationId
    }
  }

  /**
   * Find the requested item (name + amount) at the given locations.
   *
   * Looks at up to 50 results (Kroger's per-request maximum), keeps the ones
   * whose name is the requested product, and picks the one that costs least
   * for the requested amount. Returns found: null with the closest product
   * when nothing matches, and errors[] when Kroger refused the request — a
   * refusal is never reported as "not carried".
   */
  async findForRequest(
    request: ItemRequest,
    opts: { locationIds: string[]; query?: string },
  ): Promise<StoreFindResult> {
    const errors: string[] = []
    const query = (opts.query ?? request.name).trim()
    let token: string
    try {
      token = await this.getToken()
    } catch (err) {
      return { found: null, considered: 0, matchedCount: 0, errors: [err instanceof Error ? err.message : String(err)] }
    }

    let products: KrogerRawProduct[] = []
    let totalAvailable: number | undefined
    let locationId = opts.locationIds[0]
    for (const loc of opts.locationIds) {
      const params = new URLSearchParams({ 'filter.term': query, 'filter.locationId': loc, 'filter.limit': '50' })
      let res: Response
      try {
        res = await this.getWithRetry(`${KROGER_BASE}/products?${params}`, token)
      } catch (err) {
        errors.push(`Kroger product search for "${query}" failed: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '<unreadable>')
        errors.push(`Kroger product search for "${query}" HTTP ${res.status}: ${body.replace(/\s+/g, ' ').trim()}`)
        continue
      }
      const data = await res.json() as { data?: KrogerRawProduct[]; meta?: { pagination?: { total?: number } } }
      const priced = (data.data ?? []).filter(p => (p.items?.[0]?.price?.regular ?? 0) > 0)
      if (priced.length > 0) {
        products = priced
        totalAvailable = data.meta?.pagination?.total
        locationId = loc
        break
      }
    }
    if (products.length === 0) {
      // Every location answered and had nothing priced → genuinely nothing; else keep the errors.
      return { found: null, considered: 0, matchedCount: 0, errors }
    }

    const choice = chooseBest(
      request,
      products.map(p => {
        const item = p.items![0]!
        const regular = item.price!.regular
        const promo = item.price!.promo
        const hasPromo = typeof promo === 'number' && promo > 0 && promo < regular
        return {
          title: p.description,
          price: hasPromo ? promo : regular,
          sizeText: item.size,
          unavailable: item.inventory?.stockLevel === 'TEMPORARILY_OUT_OF_STOCK',
          ref: { p, regular, promo: hasPromo ? promo : null },
        }
      }),
      { banner: 'Kroger' },
    )

    const urlOf = (p: KrogerRawProduct) =>
      p.productPageURI
        ? `https://www.kroger.com${p.productPageURI}`
        : `https://www.kroger.com/p/${encodeURIComponent(p.description.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''))}/${p.productId}`

    const base = {
      considered: choice.considered,
      matchedCount: choice.matched.length,
      ...(totalAvailable !== undefined ? { totalAvailable } : {}),
      // The store answered with products, so earlier per-location errors did not hide anything.
      errors: [],
    }
    if (!choice.chosen) {
      const c = choice.closest
      return {
        found: null,
        ...base,
        ...(c ? { closest: { name: c.candidate.title, price: c.candidate.price, sizeText: c.candidate.sizeText ?? '', reason: c.match.reason, productUrl: urlOf(c.candidate.ref.p) } } : {}),
      }
    }
    const e = choice.chosen
    const { p, regular, promo } = e.candidate.ref
    const item = p.items![0]!
    return {
      found: {
        sku: item.itemId,
        name: p.description,
        brand: p.brand,
        regularPrice: regular,
        promoPrice: promo,
        productUrl: urlOf(p),
        size: item.size,
        matchedLocationId: locationId,
        pricedSize: e.pricedSize,
        cost: e.cost,
        matchReason: e.match.reason,
        variants: e.match.variants,
        ...(e.candidate.unavailable ? { unavailable: true } : {}),
      },
      ...base,
    }
  }

  /**
   * Legacy shim — kept for backward compatibility with existing callers.
   * Delegates to search(); callers may migrate to search() when ready.
   *
   * Get the best-available priced match for a single ingredient.
   */
  async getPriceForIngredient(
    ingredientName: string,
    locationIds: string | string[]
  ): Promise<StoreSearchResult | null> {
    const ids = Array.isArray(locationIds) ? locationIds : [locationIds]
    return this.search({ name: ingredientName, locationIds: ids })
  }
}
