import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CatalogService,
  extractDimensions,
  normalizeFirecrawlScrape,
  normalizeTavilyResponse,
  normalizeWalmartItem,
} from './catalog.js'
import { CatalogRpcError } from '../integrations/upstream-error.js'
import type { WalmartProduct } from '../types/index.js'

// No live calls: every test injects a mocked fetch.

const ENV = {
  WALMART_CONSUMER_ID: 'consumer-x',
  WALMART_KEY_VERSION: '1',
  WALMART_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\naGVsbG8=\n-----END PRIVATE KEY-----',
  WALMART_PUBLISHER_ID: 'pub-x',
  TAVILY_API_KEY: 'tvly-x',
  FIRECRAWL_API_KEY: 'fc-x',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function fetchSeq(...responses: Array<Response | Error>) {
  const f = vi.fn()
  for (const r of responses) {
    if (r instanceof Error) f.mockRejectedValueOnce(r)
    else f.mockResolvedValueOnce(r)
  }
  return f
}

async function expectCatalogError(p: Promise<unknown>, code: string, provider: string, status?: number) {
  const err = await p.then(() => null, e => e)
  expect(err).toBeInstanceOf(CatalogRpcError)
  expect(err.code).toBe(code)
  expect(err.provider).toBe(provider)
  expect(err.message.startsWith(`[EGGS_CATALOG:${code}] ${provider}:`)).toBe(true)
  if (status !== undefined) expect(err.status).toBe(status)
  return err as CatalogRpcError
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const WM_ITEM_FULL: WalmartProduct & { sellerInfo: string; mediumImage: string } = {
  itemId: 123456,
  name: 'Mainstays 3-Seat Sofa, Gray',
  brandName: 'Mainstays',
  msrp: 299,
  salePrice: 249.0,
  productUrl: 'https://www.walmart.com/ip/123456',
  productTrackingUrl: 'https://goto.walmart.com/c/pub-x/123456?veh=aff&u=https%3A%2F%2Fwww.walmart.com%2Fip%2F123456',
  thumbnailImage: 'https://i5.walmartimages.com/thumb.jpg',
  mediumImage: 'https://i5.walmartimages.com/medium.jpg',
  largeImage: 'https://i5.walmartimages.com/large.jpg',
  sellerInfo: 'Walmart.com',
}

const WM_ITEM_SPARSE: WalmartProduct = {
  itemId: '789',
  name: 'Marketplace Lamp',
  msrp: 40,
  productUrl: 'https://www.walmart.com/ip/789',
  thumbnailImage: 'https://i5.walmartimages.com/lamp-thumb.jpg',
}

function wmItems(n: number, offset = 0): WalmartProduct[] {
  return Array.from({ length: n }, (_, i) => ({ itemId: offset + i + 1, name: `Item ${offset + i + 1}`, salePrice: 10 }))
}

// ── Walmart ─────────────────────────────────────────────────────────────────

describe('normalizeWalmartItem', () => {
  it('maps a full item and keeps the affiliate tracking URL', () => {
    const out = normalizeWalmartItem(WM_ITEM_FULL)
    expect(out).toEqual({
      source: 'walmart',
      title: 'Mainstays 3-Seat Sofa, Gray',
      price: 249,
      currency: 'USD',
      url: WM_ITEM_FULL.productTrackingUrl,
      affiliateTracked: true,
      image: 'https://i5.walmartimages.com/large.jpg',
      merchant: 'Walmart.com',
      id: '123456',
      raw: WM_ITEM_FULL,
    })
  })

  it('falls back to productUrl / msrp / thumbnail and flags the URL as untracked', () => {
    const out = normalizeWalmartItem(WM_ITEM_SPARSE)
    expect(out.url).toBe('https://www.walmart.com/ip/789')
    expect(out.affiliateTracked).toBe(false)
    expect(out.price).toBe(40)
    expect(out.image).toBe('https://i5.walmartimages.com/lamp-thumb.jpg')
    expect(out.merchant).toBe('Walmart')
    expect(out.id).toBe('789')
  })

  it('keeps unpriced items with price null instead of dropping them', () => {
    const out = normalizeWalmartItem({ itemId: 1, name: 'No price' })
    expect(out.price).toBeNull()
    expect(out.image).toBeNull()
    expect(out.url).toBe('')
  })
})

describe('CatalogService.walmartSearch', () => {
  beforeEach(() => {
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey)
    vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
  })
  afterEach(() => vi.restoreAllMocks())

  it('returns normalized items and sends query, publisherId, numItems=25 default and zipCode', async () => {
    const f = fetchSeq(json({ items: [WM_ITEM_FULL, WM_ITEM_SPARSE], totalResults: 2 }))
    const out = await new CatalogService(ENV, f).walmartSearch({ query: 'sofa', zip: '75201' })
    expect(out.map(i => i.id)).toEqual(['123456', '789'])
    expect(out[0].url).toBe(WM_ITEM_FULL.productTrackingUrl)
    const [url, init] = f.mock.calls[0]
    const u = new URL(url as string)
    expect(u.pathname.endsWith('/search')).toBe(true)
    expect(u.searchParams.get('query')).toBe('sofa')
    expect(u.searchParams.get('publisherId')).toBe('pub-x')
    expect(u.searchParams.get('numItems')).toBe('25')
    expect(u.searchParams.get('zipCode')).toBe('75201')
    expect(u.searchParams.has('start')).toBe(false)
    expect((init as RequestInit).headers).toHaveProperty('WM_SEC.AUTH_SIGNATURE')
  })

  it('treats a body with no items as "no results" (empty array, not an error)', async () => {
    const f = fetchSeq(json({ query: 'zzz', totalResults: 0 }))
    await expect(new CatalogService(ENV, f).walmartSearch({ query: 'zzz' })).resolves.toEqual([])
  })

  it('paginates in pages of 25 until the limit is met, deduping item ids', async () => {
    const f = fetchSeq(
      json({ items: wmItems(25), totalResults: 100 }),
      // second page overlaps item 25 once, then continues
      json({ items: [...wmItems(1, 24), ...wmItems(4, 25)], totalResults: 100 }),
      json({ items: wmItems(1, 29), totalResults: 100 }),
    )
    const out = await new CatalogService(ENV, f).walmartSearch({ query: 'chair', limit: 30 })
    expect(out).toHaveLength(30)
    expect(new Set(out.map(i => i.id)).size).toBe(30)
    const p1 = new URL(f.mock.calls[0][0] as string)
    const p2 = new URL(f.mock.calls[1][0] as string)
    expect(p1.searchParams.get('numItems')).toBe('25')
    expect(p2.searchParams.get('numItems')).toBe('5')
    expect(p2.searchParams.get('start')).toBe('26')
  })

  it('stops paginating when Walmart returns a short page', async () => {
    const f = fetchSeq(json({ items: wmItems(7), totalResults: 7 }))
    const out = await new CatalogService(ENV, f).walmartSearch({ query: 'rug', limit: 100 })
    expect(out).toHaveLength(7)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('throws UPSTREAM_HTTP (with status and body) on a non-2xx answer', async () => {
    const f = fetchSeq(new Response('{"errors":[{"code":401,"message":"bad signature"}]}', { status: 401 }))
    const err = await expectCatalogError(new CatalogService(ENV, f).walmartSearch({ query: 'sofa' }), 'UPSTREAM_HTTP', 'walmart', 401)
    expect(err.message).toContain('bad signature')
  })

  it('throws UPSTREAM_NETWORK when fetch rejects', async () => {
    const f = fetchSeq(new TypeError('network down'))
    await expectCatalogError(new CatalogService(ENV, f).walmartSearch({ query: 'sofa' }), 'UPSTREAM_NETWORK', 'walmart')
  })

  it('throws UPSTREAM_BAD_RESPONSE on a non-JSON body', async () => {
    const f = fetchSeq(new Response('<html>oops</html>', { status: 200 }))
    await expectCatalogError(new CatalogService(ENV, f).walmartSearch({ query: 'sofa' }), 'UPSTREAM_BAD_RESPONSE', 'walmart')
  })

  it('throws NOT_CONFIGURED naming the missing secrets, without calling Walmart', async () => {
    const f = vi.fn()
    const err = await expectCatalogError(
      new CatalogService({ ...ENV, WALMART_PRIVATE_KEY: '' }, f).walmartSearch({ query: 'sofa' }),
      'NOT_CONFIGURED', 'walmart'
    )
    expect(err.message).toContain('WALMART_PRIVATE_KEY')
    expect(f).not.toHaveBeenCalled()
  })

  it('rejects bad input with INVALID_INPUT', async () => {
    const svc = new CatalogService(ENV, vi.fn())
    await expectCatalogError(svc.walmartSearch({ query: '  ' }), 'INVALID_INPUT', 'walmart')
    await expectCatalogError(svc.walmartSearch({ query: 'x', limit: 0 }), 'INVALID_INPUT', 'walmart')
    await expectCatalogError(svc.walmartSearch({ query: 'x', limit: 2.5 }), 'INVALID_INPUT', 'walmart')
    await expectCatalogError(svc.walmartSearch(undefined as never), 'INVALID_INPUT', 'walmart')
  })
})

// ── Tavily ──────────────────────────────────────────────────────────────────

const TAVILY_FIXTURE = {
  query: 'mid century sofa',
  results: [
    { url: 'https://www.example.com/sofa', title: 'Mid Century Sofa', content: 'Walnut legs, 84" wide', score: 0.91 },
    { url: 'https://shop.example.org/couch', title: 'Couch', content: 'Velvet', score: 0.5, images: ['https://img.example.org/c.jpg'] },
  ],
  images: ['https://img.example.com/a.jpg', { url: 'https://img.example.com/b.jpg', description: 'b' }],
}

describe('normalizeTavilyResponse', () => {
  it('maps results and flattens image objects to URLs', () => {
    const out = normalizeTavilyResponse(TAVILY_FIXTURE)
    expect(out.results).toEqual([
      { url: 'https://www.example.com/sofa', title: 'Mid Century Sofa', content: 'Walnut legs, 84" wide', score: 0.91 },
      { url: 'https://shop.example.org/couch', title: 'Couch', content: 'Velvet', score: 0.5, image: 'https://img.example.org/c.jpg' },
    ])
    expect(out.images).toEqual(['https://img.example.com/a.jpg', 'https://img.example.com/b.jpg'])
  })

  it('omits images when Tavily returned none', () => {
    expect(normalizeTavilyResponse({ results: [] })).toEqual({ results: [] })
  })
})

describe('CatalogService.tavilySearch', () => {
  it('sends include_images / include_domains / max_results and returns normalized output', async () => {
    const f = fetchSeq(json(TAVILY_FIXTURE))
    const out = await new CatalogService(ENV, f).tavilySearch({
      query: 'mid century sofa', maxResults: 10, includeImages: true, includeDomains: ['example.com'],
    })
    expect(out.results).toHaveLength(2)
    expect(out.images).toHaveLength(2)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://api.tavily.com/search')
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tvly-x' })
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      query: 'mid century sofa', search_depth: 'basic', max_results: 10, include_domains: ['example.com'], include_images: true,
    })
  })

  it('defaults max_results to 5 and omits optional flags', async () => {
    const f = fetchSeq(json({ results: [] }))
    const out = await new CatalogService(ENV, f).tavilySearch({ query: 'q' })
    expect(out).toEqual({ results: [] })
    expect(JSON.parse((f.mock.calls[0][1] as RequestInit).body as string)).toEqual({ query: 'q', search_depth: 'basic', max_results: 5 })
  })

  it('throws UPSTREAM_HTTP on non-2xx, distinct from empty results', async () => {
    const f = fetchSeq(new Response('{"detail":{"error":"Unauthorized"}}', { status: 401 }))
    await expectCatalogError(new CatalogService(ENV, f).tavilySearch({ query: 'q' }), 'UPSTREAM_HTTP', 'tavily', 401)
  })

  it('throws UPSTREAM_BAD_RESPONSE when the body has no results array', async () => {
    const f = fetchSeq(json({ answer: 'x' }))
    await expectCatalogError(new CatalogService(ENV, f).tavilySearch({ query: 'q' }), 'UPSTREAM_BAD_RESPONSE', 'tavily')
  })

  it('throws UPSTREAM_NETWORK when fetch rejects', async () => {
    const f = fetchSeq(new TypeError('reset'))
    await expectCatalogError(new CatalogService(ENV, f).tavilySearch({ query: 'q' }), 'UPSTREAM_NETWORK', 'tavily')
  })

  it('throws NOT_CONFIGURED without TAVILY_API_KEY and INVALID_INPUT on bad args', async () => {
    const f = vi.fn()
    await expectCatalogError(new CatalogService({ ...ENV, TAVILY_API_KEY: undefined }, f).tavilySearch({ query: 'q' }), 'NOT_CONFIGURED', 'tavily')
    const svc = new CatalogService(ENV, f)
    await expectCatalogError(svc.tavilySearch({ query: '' }), 'INVALID_INPUT', 'tavily')
    await expectCatalogError(svc.tavilySearch({ query: 'q', includeDomains: [''] }), 'INVALID_INPUT', 'tavily')
    await expectCatalogError(svc.tavilySearch({ query: 'q', includeImages: 'yes' as never }), 'INVALID_INPUT', 'tavily')
    expect(f).not.toHaveBeenCalled()
  })
})

// ── Firecrawl ───────────────────────────────────────────────────────────────

const LONG_MARKDOWN = [
  '# Harper Sofa',
  '![hero](https://cdn.example.com/w_800x600/hero.jpg)',
  'A deep-seated sofa.',
  '| Dimensions | 84" W x 38" D x 34" H |',
  'Seat height: 18 in',
  'Width: 84 in',
  ...Array.from({ length: 2000 }, (_, i) => `Review line ${i} with plenty of text to make this long.`),
].join('\n')

const FIRECRAWL_PRODUCT_FIXTURE = {
  success: true,
  data: {
    markdown: LONG_MARKDOWN,
    images: ['https://cdn.example.com/p1.jpg', 'https://cdn.example.com/og.jpg', 'https://cdn.example.com/logo.svg'],
    product: {
      title: 'Harper Sofa',
      brand: 'Acme Home',
      url: 'https://shop.example.com/harper',
      description: 'Deep-seated three-seat sofa.',
      variants: [
        {
          sku: 'H-1',
          values: { color: 'Oat', Dimensions: '84 x 38 x 34 in' },
          price: { amount: 1299, currency: 'USD', formatted: '$1,299' },
          sale: { originalPrice: { amount: 1599, currency: 'USD' } },
          availability: { inStock: true, text: 'In stock' },
          images: [{ url: 'https://cdn.example.com/p1.jpg' }, { url: 'https://cdn.example.com/p2.jpg' }],
        },
      ],
    },
    metadata: {
      title: 'Harper Sofa | Example',
      description: 'meta description',
      ogImage: 'https://cdn.example.com/og.jpg',
      sourceURL: 'https://shop.example.com/harper?ref=x',
      statusCode: 200,
    },
  },
}

describe('extractDimensions', () => {
  it('collects variant dimension values and dimension-like markdown lines, ignoring URL sizes', () => {
    const md = '![x](https://cdn/x_800x600.jpg)\n| Dimensions | 84" W x 38" D |\nHeight: 34 in\nPrice $10\n30 x 20 cm box'
    const out = extractDimensions(md, { variants: [{ values: { Size: 'Queen' } }] })
    expect(out).toBe('Size: Queen\n| Dimensions | 84" W x 38" D |\nHeight: 34 in\n30 x 20 cm box')
  })

  it('returns undefined when nothing looks like a dimension', () => {
    expect(extractDimensions('Just a nice chair.\nPrice $40', null)).toBeUndefined()
  })
})

describe('normalizeFirecrawlScrape', () => {
  it('maps product data, keeps the full markdown, orders and dedupes images', () => {
    const d = FIRECRAWL_PRODUCT_FIXTURE.data
    const out = normalizeFirecrawlScrape(
      { markdown: d.markdown, product: d.product, images: d.images, metadata: d.metadata },
      'https://shop.example.com/harper'
    )
    expect(out.title).toBe('Harper Sofa')
    expect(out.description).toBe('Deep-seated three-seat sofa.')
    expect(out.price).toBe(1299)
    expect(out.currency).toBe('USD')
    expect(out.originalPrice).toBe(1599)
    expect(out.brand).toBe('Acme Home')
    expect(out.inStock).toBe(true)
    expect(out.images).toEqual([
      'https://cdn.example.com/p1.jpg',
      'https://cdn.example.com/p2.jpg',
      'https://cdn.example.com/og.jpg',
      'https://cdn.example.com/logo.svg',
    ])
    expect(out.dimensions).toContain('Dimensions: 84 x 38 x 34 in')
    expect(out.dimensions).toContain('| Dimensions | 84" W x 38" D x 34" H |')
    expect(out.markdown).toBe(LONG_MARKDOWN)
    expect(out.sourceUrl).toBe('https://shop.example.com/harper?ref=x')
    expect(out.product).toBe(d.product)
  })

  it('falls back to page metadata when there is no product object', () => {
    const out = normalizeFirecrawlScrape(
      { markdown: 'Plain page', product: null, images: [], metadata: { ogTitle: 'OG title', ogDescription: 'OG desc' } },
      'https://x.example/p'
    )
    expect(out).toEqual({
      title: 'OG title', description: 'OG desc', images: [], markdown: 'Plain page', sourceUrl: 'https://x.example/p', product: null,
    })
  })
})

describe('CatalogService.firecrawlScrape', () => {
  it('requests markdown + product + images and returns normalized output', async () => {
    const f = fetchSeq(json(FIRECRAWL_PRODUCT_FIXTURE))
    const out = await new CatalogService(ENV, f).firecrawlScrape({ url: 'https://shop.example.com/harper' })
    expect(out.price).toBe(1299)
    expect(out.markdown.length).toBe(LONG_MARKDOWN.length)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://api.firecrawl.dev/v2/scrape')
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer fc-x' })
    const body = JSON.parse((init as RequestInit).body as string)
    expect(body.url).toBe('https://shop.example.com/harper')
    expect(body.formats).toEqual(['markdown', 'product', 'images'])
    expect(body).not.toHaveProperty('timeout')
  })

  it('throws TARGET_HTTP_STATUS when the scraped page itself answered non-2xx', async () => {
    const f = fetchSeq(json({ success: true, data: { markdown: 'Not found', metadata: { statusCode: 404 } } }))
    await expectCatalogError(new CatalogService(ENV, f).firecrawlScrape({ url: 'https://x.example/gone' }), 'TARGET_HTTP_STATUS', 'firecrawl', 404)
  })

  it('throws UPSTREAM_HTTP when Firecrawl answers non-2xx (e.g. out of credits)', async () => {
    const f = fetchSeq(new Response('{"success":false,"error":"Insufficient credits"}', { status: 402 }))
    const err = await expectCatalogError(new CatalogService(ENV, f).firecrawlScrape({ url: 'https://x.example/p' }), 'UPSTREAM_HTTP', 'firecrawl', 402)
    expect(err.message).toContain('Insufficient credits')
  })

  it('throws UPSTREAM_BAD_RESPONSE on success:false', async () => {
    const f = fetchSeq(json({ success: false, error: 'Scrape failed' }))
    const err = await expectCatalogError(new CatalogService(ENV, f).firecrawlScrape({ url: 'https://x.example/p' }), 'UPSTREAM_BAD_RESPONSE', 'firecrawl')
    expect(err.message).toContain('Scrape failed')
  })

  it('throws UPSTREAM_NETWORK when fetch rejects', async () => {
    const f = fetchSeq(new TypeError('dns'))
    await expectCatalogError(new CatalogService(ENV, f).firecrawlScrape({ url: 'https://x.example/p' }), 'UPSTREAM_NETWORK', 'firecrawl')
  })

  it('rejects non-http URLs and a missing key before calling Firecrawl', async () => {
    const f = vi.fn()
    const svc = new CatalogService(ENV, f)
    await expectCatalogError(svc.firecrawlScrape({ url: 'not a url' }), 'INVALID_INPUT', 'firecrawl')
    await expectCatalogError(svc.firecrawlScrape({ url: 'file:///etc/passwd' }), 'INVALID_INPUT', 'firecrawl')
    await expectCatalogError(
      new CatalogService({ ...ENV, FIRECRAWL_API_KEY: undefined }, f).firecrawlScrape({ url: 'https://x.example/p' }),
      'NOT_CONFIGURED', 'firecrawl'
    )
    expect(f).not.toHaveBeenCalled()
  })
})

// ── Entrypoint surface ──────────────────────────────────────────────────────

describe('CatalogRPC entrypoint source', () => {
  const src = readFileSync(fileURLToPath(new URL('./catalog-rpc.ts', import.meta.url).href), 'utf8')

  it('extends WorkerEntrypoint and defines no fetch() handler (no HTTP surface)', () => {
    expect(src).toMatch(/export class CatalogRPC extends WorkerEntrypoint<Env>/)
    expect(src).not.toMatch(/^\s*(async\s+)?fetch\s*\(/m)
  })

  it('exposes exactly the three catalog methods', () => {
    const methods = [...src.matchAll(/^\s*async\s+(\w+)\s*\(/gm)].map(m => m[1])
    expect(methods).toEqual(['walmartSearch', 'tavilySearch', 'firecrawlScrape'])
  })

  it('is exported from the Worker main module alongside the default Hono app', () => {
    const index = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url).href), 'utf8')
    expect(index).toMatch(/export default app/)
    expect(index).toMatch(/export \{ CatalogRPC \} from '\.\/rpc\/catalog-rpc\.js'/)
  })
})
