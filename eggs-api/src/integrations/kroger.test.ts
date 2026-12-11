// ─── KrogerClient tests ────────────────────────────────────────────────────────
//
// All tests use a mocked fetchImpl — no real network calls.
// Mock responses match the Kroger Products v1 API JSON shape.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { KrogerClient } from './kroger.js'

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeProduct(overrides: {
  productId?: string
  description?: string
  brand?: string
  price?: number
  size?: string
}) {
  return {
    productId: overrides.productId ?? 'prod-1',
    description: overrides.description ?? 'Test Product',
    brand: overrides.brand ?? 'Test Brand',
    items: [{
      itemId: `item-${overrides.productId ?? 'prod-1'}`,
      price: { regular: overrides.price ?? 3.99, promo: undefined },
      size: overrides.size ?? '16 oz',
      soldBy: 'UNIT',
    }],
    images: [],
  }
}

function makeTokenResponse() {
  return {
    access_token: 'fake-token',
    expires_in: 1800,
  }
}

function makeSearchResponse(products: ReturnType<typeof makeProduct>[]) {
  return { data: products }
}

// A fetch mock that responds to token + products requests
function makeFetchMock(
  productMap: Record<string, ReturnType<typeof makeProduct>[]>
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input)

    // Token endpoint
    if (url.includes('/connect/oauth2/token')) {
      return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
    }

    // Products endpoint — extract query param to determine which fixture to return
    if (url.includes('/products')) {
      const u = new URL(url)
      const term = u.searchParams.get('filter.term') ?? ''
      const products = productMap[term] ?? []
      return new Response(JSON.stringify(makeSearchResponse(products)), { status: 200 })
    }

    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('KrogerClient.search — brand filter', () => {
  it('(a) brand present and matches → returns the matching result', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Whole Milk', brand: "Organic Valley", price: 4.99, size: '64 oz' }),
      makeProduct({ productId: 'p2', description: 'Whole Milk Store Brand', brand: 'Kroger', price: 2.99, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.search({ name: 'whole milk', brand: 'Organic Valley', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.brand).toBe('Organic Valley')
    expect(result!.regularPrice).toBe(4.99)
  })

  it('(b) brand present but no result matches → returns null', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Whole Milk', brand: 'Kroger', price: 2.99, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.search({ name: 'whole milk', brand: 'Tillamook', locationIds: ['loc-1'] })
    expect(result).toBeNull()
  })

  it('(c) no brand provided → returns first priced result regardless of brand', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Whole Milk Store Brand', brand: 'Kroger', price: 2.99, size: '64 oz' }),
      makeProduct({ productId: 'p2', description: 'Whole Milk', brand: "Organic Valley", price: 4.99, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.search({ name: 'whole milk', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.regularPrice).toBe(2.99)
  })
})

describe('KrogerClient.search — unit preference', () => {
  it('(a) prefers results whose parsed size is in the same base dimension as input.unit', async () => {
    // Two products: one measured in ml (volume), one in oz (mass)
    const products = [
      makeProduct({ productId: 'p-vol', description: 'Olive Oil 500ml', brand: 'Generic', price: 5.99, size: '500 ml' }),
      makeProduct({ productId: 'p-mass', description: 'Olive Oil 16oz', brand: 'Generic', price: 6.49, size: '16 oz' }),
    ]
    // Requesting unit=fl_oz (volume) → should prefer the 500ml product
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'olive oil': products }))
    const result = await client.search({ name: 'olive oil', unit: 'fl_oz', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.sku).toBe('item-p-vol')
  })

  it('(b) falls back to all results when no candidate matches the requested base dimension', async () => {
    // Only mass products; requested unit is volume (fl_oz) — no match → fall back to first priced
    const products = [
      makeProduct({ productId: 'p1', description: 'Olive Oil 16oz', brand: 'Generic', price: 5.99, size: '16 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'olive oil': products }))
    const result = await client.search({ name: 'olive oil', unit: 'fl_oz', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.sku).toBe('item-p1')
  })
})

describe('KrogerClient.search — cascade integration', () => {
  it('stripped query matches and raw query is skipped', async () => {
    // "1 head garlic" → stripped "garlic" returns results; raw query should never fire
    const fetchMock = makeFetchMock({
      'garlic': [makeProduct({ productId: 'p-garlic', description: 'Garlic Bulb', brand: 'Generic', price: 0.99, size: '1 each' })],
      '1 head garlic': [], // raw query returns nothing
    })
    const client = new KrogerClient('id', 'secret', fetchMock)
    const result = await client.search({ name: '1 head garlic', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.name).toContain('Garlic')
    // token call + 1 product call (stripped only — raw skipped)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('raw fallback is used when stripped query returns no priced results', async () => {
    // "bottle olive oil" → stripped "olive oil" returns nothing; raw returns results
    const fetchMock = makeFetchMock({
      'olive oil': [],
      'bottle olive oil': [makeProduct({ productId: 'p-oil', description: "Chef's Bottle Olive Oil", brand: 'Generic', price: 7.99, size: '500 ml' })],
    })
    const client = new KrogerClient('id', 'secret', fetchMock)
    const result = await client.search({ name: 'bottle olive oil', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.sku).toBe('item-p-oil')
    // token call + 2 product calls (stripped then raw)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('first-hit-only: stops iterating remaining locations once any has yielded candidates', async () => {
    // loc-1 returns a product; loc-2 must NOT be queried at all (subrequest savings).
    const queriedLocations: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/connect/oauth2/token')) {
        return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
      }
      if (url.includes('/products')) {
        const u = new URL(url)
        const locationId = u.searchParams.get('filter.locationId') ?? '?'
        queriedLocations.push(locationId)
        if (locationId === 'loc-1') {
          return new Response(JSON.stringify(makeSearchResponse([
            makeProduct({ productId: 'p1', description: 'Milk', brand: 'Kroger', price: 3.49, size: '64 oz' })
          ])), { status: 200 })
        }
        return new Response(JSON.stringify(makeSearchResponse([])), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const client = new KrogerClient('id', 'secret', fetchMock)
    const result = await client.search({ name: 'milk', locationIds: ['loc-1', 'loc-2'] })
    expect(result).not.toBeNull()
    expect(result!.matchedLocationId).toBe('loc-1')
    expect(queriedLocations).toEqual(['loc-1'])
  })

  it('first-hit-only: falls through to loc-2 when loc-1 has zero priced matches', async () => {
    // Trimming to first-hit doesn't mean "primary only" — it means "first
    // location with results wins." When loc-1 is empty, we should still try loc-2.
    const queriedLocations: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/connect/oauth2/token')) {
        return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
      }
      if (url.includes('/products')) {
        const u = new URL(url)
        const locationId = u.searchParams.get('filter.locationId') ?? '?'
        queriedLocations.push(locationId)
        if (locationId === 'loc-2') {
          return new Response(JSON.stringify(makeSearchResponse([
            makeProduct({ productId: 'p1', description: 'Milk', brand: 'Kroger', price: 3.49, size: '64 oz' })
          ])), { status: 200 })
        }
        return new Response(JSON.stringify(makeSearchResponse([])), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const client = new KrogerClient('id', 'secret', fetchMock)
    const result = await client.search({ name: 'milk', locationIds: ['loc-1', 'loc-2'] })
    expect(result).not.toBeNull()
    expect(result!.matchedLocationId).toBe('loc-2')
    expect(queriedLocations).toEqual(['loc-1', 'loc-2'])
  })
})

// Minimal in-memory KVNamespace stub for caching tests.
function makeKvStub(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string, type?: string) => {
      const raw = store.get(key)
      if (raw === undefined) return null
      return type === 'json' ? JSON.parse(raw) : raw
    }),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value) }),
    delete: vi.fn(async (key: string) => { store.delete(key) }),
    list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
  } as unknown as KVNamespace
  return { kv, store }
}

describe('KrogerClient — KV caching of token + locations', () => {
  it('reuses cached token across new client instances', async () => {
    const { kv } = makeKvStub()
    const fetchMock = makeFetchMock({ 'milk': [makeProduct({ productId: 'p1', description: 'Milk', price: 3.49 })] })
    const client1 = new KrogerClient('id', 'secret', fetchMock, kv)
    await client1.search({ name: 'milk', locationIds: ['loc-1'] })
    const tokenCallsAfterFirst = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => String(c[0]).includes('/connect/oauth2/token')).length
    expect(tokenCallsAfterFirst).toBe(1)

    // Second client (simulating a new request invocation) — should hit KV, not fetch a new token.
    const client2 = new KrogerClient('id', 'secret', fetchMock, kv)
    await client2.search({ name: 'milk', locationIds: ['loc-1'] })
    const tokenCallsAfterSecond = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => String(c[0]).includes('/connect/oauth2/token')).length
    expect(tokenCallsAfterSecond).toBe(1)
  })

  it('reuses cached locations for the same lat/lng/radius', async () => {
    const { kv } = makeKvStub()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/connect/oauth2/token')) {
        return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
      }
      if (url.includes('/locations')) {
        return new Response(JSON.stringify({ data: [{ locationId: 'loc-1', name: 'Kroger Foo', address: { addressLine1: '1 Main', city: 'X', state: 'TX' } }] }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const client1 = new KrogerClient('id', 'secret', fetchMock, kv)
    await client1.findNearbyLocations(32.7767, -96.7970, 10)
    const locCallsAfterFirst = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => String(c[0]).includes('/locations')).length
    expect(locCallsAfterFirst).toBe(1)

    const client2 = new KrogerClient('id', 'secret', fetchMock, kv)
    const result2 = await client2.findNearbyLocations(32.7767, -96.7970, 10)
    const locCallsAfterSecond = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => String(c[0]).includes('/locations')).length
    expect(locCallsAfterSecond).toBe(1)
    expect(result2).toHaveLength(1)
  })
})

describe('KrogerClient.search — empty-brand fallback (DESIGN.md §VI risk #5)', () => {
  it('returns a product whose brand field is empty when its name contains the target brand', async () => {
    const products = [
      // brand field is empty; product name contains the target brand "Fairlife"
      makeProduct({ productId: 'p1', description: 'Fairlife Whole Milk 52 fl oz', brand: '', price: 5.49, size: '52 fl oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.search({ name: 'whole milk', brand: 'Fairlife', locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.name).toContain('Fairlife')
  })

  it('excludes a product whose brand field is empty and name does not contain the target brand', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Great Value Whole Milk', brand: '', price: 2.99, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.search({ name: 'whole milk', brand: 'Fairlife', locationIds: ['loc-1'] })
    expect(result).toBeNull()
  })
})

describe('KrogerClient.search — synonym-map brand variants', () => {
  it('brand filter handles apostrophe vs no-apostrophe variants (Land O\'Lakes)', async () => {
    // Store returns brand "Land O Lakes" (no apostrophe)
    const products = [
      makeProduct({ productId: 'p1', description: 'Land O Lakes Butter', brand: 'Land O Lakes', price: 4.29, size: '16 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'butter': products, 'land o lakes butter': products }))
    // Caller passes brand with apostrophe — should match via synonym map
    const result = await client.search({ name: 'land o lakes butter', brand: "Land O'Lakes", locationIds: ['loc-1'] })
    expect(result).not.toBeNull()
    expect(result!.brand).toBe('Land O Lakes')
  })
})

describe('KrogerClient.getPriceForIngredient — legacy shim', () => {
  it('delegates to search and returns a compatible result shape', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Whole Milk', brand: 'Kroger', price: 2.99, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products, 'whole milk': products }))
    const result = await client.getPriceForIngredient('whole milk', 'loc-1')
    expect(result).not.toBeNull()
    expect(result!.regularPrice).toBe(2.99)
    expect(result!.matchedLocationId).toBe('loc-1')
  })

  it('accepts an array of locationIds as before', async () => {
    const products = [
      makeProduct({ productId: 'p1', description: 'Milk', brand: 'Kroger', price: 3.49, size: '64 oz' }),
    ]
    const client = new KrogerClient('id', 'secret', makeFetchMock({ 'milk': products }))
    const result = await client.getPriceForIngredient('milk', ['loc-1', 'loc-2'])
    expect(result).not.toBeNull()
    expect(result!.matchedLocationId).toBe('loc-1')
  })
})

// ─── Accuracy batch 2026-12: findForRequest ──────────────────────────────────

function kp(description: string, size: string, regular: number, extra: { promo?: number; uri?: string; stock?: string; id?: string } = {}) {
  const id = extra.id ?? description.replace(/\W+/g, '-').slice(0, 20) + size.replace(/\W+/g, '')
  return {
    productId: id,
    productPageURI: extra.uri,
    description,
    brand: 'Kroger',
    items: [{ itemId: `i-${id}`, price: { regular, promo: extra.promo ?? 0 }, size, soldBy: 'UNIT', inventory: { stockLevel: extra.stock ?? 'HIGH' } }],
    images: [],
  }
}

function sequenceFetch(productResponses: Array<() => Response>): { fetch: typeof fetch; productCalls: string[] } {
  const productCalls: string[] = []
  let n = 0
  const f = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/connect/oauth2/token')) return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
    if (url.includes('/products')) {
      productCalls.push(url)
      const r = productResponses[Math.min(n, productResponses.length - 1)]
      n++
      return r()
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
  return { fetch: f, productCalls }
}
const ok = (products: unknown[], total?: number) => () =>
  new Response(JSON.stringify({ data: products, meta: { pagination: { start: 0, limit: 50, total: total ?? products.length } } }), { status: 200 })
const denied = () => new Response('<HTML><TITLE>Access Denied</TITLE></HTML>', { status: 403 })

describe('KrogerClient.findForRequest — pick by match and requested amount', () => {
  const eggs = [
    kp('Kroger® Grade A Large White Eggs', '18 ct', 2.79, { uri: '/p/kroger-grade-a-large-white-eggs/0001111060933?cid=x' }),
    kp('Kroger® Grade A Large White Eggs', '12 ct', 1.89, { uri: '/p/kroger-grade-a-large-white-eggs/0001111060932?cid=x' }),
    kp('Kroger® Grade A Extra Large White Eggs', '12 ct', 1.09),
  ]

  it('a dozen large eggs returns the 12 ct carton, not the first result (18 ct) or the cheaper extra large', async () => {
    const { fetch, productCalls } = sequenceFetch([ok(eggs)])
    const client = new KrogerClient('id', 'secret', fetch)
    const r = await client.findForRequest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, { locationIds: ['loc-1'] })
    expect(r.found?.regularPrice).toBe(1.89)
    expect(r.found?.pricedSize).toEqual({ quantity: 12, unit: 'each' })
    expect(r.found?.size).toBe('12 ct')
    expect(r.found?.cost.lineTotal).toBe(1.89)
    expect(r.found?.matchReason).toMatch(/large, egg/)
    expect(r.considered).toBe(3)
    expect(r.matchedCount).toBe(2)
    expect(r.errors).toEqual([])
    expect(new URL(productCalls[0]).searchParams.get('filter.limit')).toBe('50')
  })

  it('links to the product page Kroger itself gives (productPageURI)', async () => {
    const { fetch } = sequenceFetch([ok(eggs)])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, { locationIds: ['loc-1'] })
    expect(r.found?.productUrl).toBe('https://www.kroger.com/p/kroger-grade-a-large-white-eggs/0001111060932?cid=x')
  })

  it('keeps the ratio in the search query (was stripped, which returned 93/7 beef)', async () => {
    const { fetch, productCalls } = sequenceFetch([ok([kp('Kroger® 80/20 Ground Beef Roll 1 LB', '1 lb', 6.99, { promo: 5.99 })])])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'ground beef 80/20', quantity: 1, unit: 'lb' }, { locationIds: ['loc-1'] })
    expect(new URL(productCalls[0]).searchParams.get('filter.term')).toBe('ground beef 80/20')
    expect(r.found?.promoPrice).toBe(5.99)
    expect(r.found?.cost.lineTotal).toBe(5.99)
  })

  it('a promo of 0 means no promo, not a free product', async () => {
    const { fetch } = sequenceFetch([ok([kp('Kroger® Vitamin D Whole Milk Gallon', '1 gal', 3.19, { promo: 0 })])])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'whole milk', quantity: 1, unit: 'gal' }, { locationIds: ['loc-1'] })
    expect(r.found?.promoPrice).toBeNull()
    expect(r.found?.cost.lineTotal).toBe(3.19)
  })

  it('when nothing matches: found is null and the closest product is reported with the reason', async () => {
    const { fetch } = sequenceFetch([ok([kp('Mission Carb Balance Soft Taco Size Whole Wheat Flour Tortillas', '8 count', 5.49)])])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, { locationIds: ['loc-1'] })
    expect(r.found).toBeNull()
    expect(r.closest?.name).toMatch(/Tortillas/)
    expect(r.closest?.reason).toMatch(/bread/)
    expect(r.considered).toBe(1)
  })

  it('says how many results Kroger has beyond the ones looked at', async () => {
    const { fetch } = sequenceFetch([ok(eggs, 209)])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, { locationIds: ['loc-1'] })
    expect(r.totalAvailable).toBe(209)
  })

  it('retries when Kroger answers 403 Access Denied (seen live, intermittent) and then succeeds', async () => {
    const { fetch, productCalls } = sequenceFetch([denied, denied, ok(eggs)])
    const r = await new KrogerClient('id', 'secret', fetch, undefined, 0).findForRequest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, { locationIds: ['loc-1'] })
    expect(r.found?.regularPrice).toBe(1.89)
    expect(productCalls.length).toBe(3)
    expect(r.errors).toEqual([])
  })

  it('reports the failure instead of "not carried" when Kroger keeps refusing', async () => {
    const { fetch } = sequenceFetch([denied])
    const r = await new KrogerClient('id', 'secret', fetch, undefined, 0).findForRequest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, { locationIds: ['loc-1'] })
    expect(r.found).toBeNull()
    expect(r.errors[0]).toMatch(/HTTP 403/)
    expect(r.errors[0]).toMatch(/Access Denied/)
  })

  it('a separate search query can be used while matching stays on the requested name', async () => {
    const { fetch, productCalls } = sequenceFetch([ok([kp('Kroger® 100% Whole Wheat Bread', '16oz', 2.69), kp('Kroger® White Bread', '20 oz', 1.5)])])
    const r = await new KrogerClient('id', 'secret', fetch).findForRequest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, { locationIds: ['loc-1'], query: 'bread' })
    expect(new URL(productCalls[0]).searchParams.get('filter.term')).toBe('bread')
    expect(r.found?.name).toBe('Kroger® 100% Whole Wheat Bread')
  })
})

describe('KrogerClient.findNearbyLocations — failures are not "no stores"', () => {
  it('throws with the status and body when the lookup is refused after retries', async () => {
    const f = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/connect/oauth2/token')) return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
      return new Response('<H1>Access Denied</H1>', { status: 403 })
    }) as unknown as typeof fetch
    await expect(new KrogerClient('id', 'secret', f, undefined, 0).findNearbyLocations(32.77, -96.79, 10)).rejects.toThrow(/HTTP 403.*Access Denied/s)
  })
  it('retries a refused lookup and returns the stores', async () => {
    let n = 0
    const f = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/connect/oauth2/token')) return new Response(JSON.stringify(makeTokenResponse()), { status: 200 })
      n++
      if (n < 2) return new Response('<H1>Access Denied</H1>', { status: 403 })
      return new Response(JSON.stringify({ data: [{ locationId: '03500529', name: 'Kroger Fresh Fare - Capitol Ave', address: { addressLine1: '4241 Capitol Ave', city: 'Dallas', state: 'TX', zipCode: '75204' }, geolocation: { latitude: 32.8065, longitude: -96.789 } }] }), { status: 200 })
    }) as unknown as typeof fetch
    const locs = await new KrogerClient('id', 'secret', f, undefined, 0).findNearbyLocations(32.77, -96.79, 10)
    expect(locs[0].locationId).toBe('03500529')
  })
})
