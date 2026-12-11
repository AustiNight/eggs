import { describe, it, expect, vi } from 'vitest'
import { discoverPrice, looksLikeProductPage } from './price-discovery'
import type { StoreIdentity } from '../types/index.js'

const STORE: StoreIdentity = {
  banner: 'H-E-B', bannerNormalized: 'h-e-b', storeName: 'H-E-B Plano',
  storeAddress: '6001 Central Expy, Plano, TX 75023', retailerStoreId: '790',
}
const REQ = { name: 'chicken breast', quantity: 10, unit: 'oz' }

const CANDIDATE = { title: 'H-E-B Organics Chunk Chicken Breast 10 oz', price: 4.98, merchant: 'H-E-B' }
const PRODUCT_URL = 'https://www.heb.com/product-detail/x/1748922'
const page = (indicator: string, price = '$4.98 each') =>
  `${indicator}\n\n# H-E-B Organics Chunk Chicken Breast 10 oz\n\n${price}\n\n## You may also like\n\n[Other chicken $9.99](https://www.heb.com/product-detail/y/2)\n`
const BOUND_PAGE = page("You're shopping Plano H-E-B!")
const UNBOUND_PAGE = page("You're shopping Victoria H-E-B plus!")

function deps(overrides: Record<string, unknown> = {}) {
  return {
    serper: { shopping: vi.fn().mockResolvedValue([CANDIDATE]), web: vi.fn().mockResolvedValue([]) },
    tavily: { search: vi.fn().mockResolvedValue([{ url: PRODUCT_URL, title: CANDIDATE.title, content: '', score: 0.8 }]) },
    firecrawl: { scrape: vi.fn().mockResolvedValue({ markdown: BOUND_PAGE, statusCode: 200, sourceUrl: PRODUCT_URL }) },
    directFetch: vi.fn().mockResolvedValue(null), // default: direct fetch bot-walled
    counters: { serperQueries: 0, tavilyQueries: 0, firecrawlScrapes: 0, storeBound: 0, unbound: 0, indexOnly: 0, fallbackLlm: 0 },
    ...overrides,
  } as any
}

describe('discoverPrice — reach the product page and read name + price together', () => {
  it('returns store_page_verified with the page link when the binding assertion passes', async () => {
    const d = deps()
    const out = await discoverPrice(REQ, STORE, 'Dallas, Texas, United States', d)
    expect(out.price).toMatchObject({
      unitPrice: 4.98,
      productTitle: 'H-E-B Organics Chunk Chicken Breast 10 oz',
      productUrl: PRODUCT_URL,
      provenance: 'store_page_verified',
      verifiedStoreId: '790',
      pricedSize: { quantity: 10, unit: 'oz' },
    })
    expect(d.counters.storeBound).toBe(1)
    expect(d.counters.serperQueries).toBe(1)
    expect(d.counters.tavilyQueries).toBe(1)
    expect(d.counters.firecrawlScrapes).toBe(1)
  })

  it('caps at page_verified_unbound when the page shows a different store, and says which', async () => {
    const d = deps({ firecrawl: { scrape: vi.fn().mockResolvedValue({ markdown: UNBOUND_PAGE, statusCode: 200, sourceUrl: PRODUCT_URL }) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('page_verified_unbound')
    expect(out.price?.verifiedStoreId).toBeUndefined()
    expect(out.price?.notes.join(' ')).toMatch(/Victoria/)
    expect(d.counters.unbound).toBe(1)
  })

  it('the price shown is the PAGE price when it differs from the shopping index, and the difference is noted', async () => {
    const d = deps({ firecrawl: { scrape: vi.fn().mockResolvedValue({ markdown: page('', '$5.48 each'), statusCode: 200, sourceUrl: PRODUCT_URL }) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.unitPrice).toBe(5.48)
    expect(out.price?.provenance).toBe('page_verified_unbound')
    expect(out.price?.notes.join(' ')).toMatch(/4\.98/)
  })

  it('a price that only appears in a carousel link elsewhere on the page does not verify (was: price anywhere on page)', async () => {
    const md = '# H-E-B Organics Chunk Chicken Breast 10 oz\n\nOut of Stock\n\n## Similar\n\n[Other chicken $4.98](https://www.heb.com/product-detail/y/2)\n'
    const d = deps({ firecrawl: { scrape: vi.fn().mockResolvedValue({ markdown: md, statusCode: 200, sourceUrl: PRODUCT_URL }) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('shopping_index')
    expect(out.price?.productUrl).toBeNull()
    expect(out.price?.notes.join(' ')).toMatch(/out of stock/i)
  })

  it('prefers direct fetch when it returns a readable product block (no Firecrawl spend)', async () => {
    const html = `<html><body><p>You're shopping Plano H-E-B!</p><h1>H-E-B Organics Chunk Chicken Breast 10 oz</h1><span>$4.98 each</span><h2>More</h2></body></html>`
    const d = deps({ directFetch: vi.fn().mockResolvedValue(html) })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('store_page_verified')
    expect(d.firecrawl.scrape).not.toHaveBeenCalled()
    expect(d.counters.firecrawlScrapes).toBe(0)
  })

  it('falls back to Firecrawl when the direct fetch returns a page with no product block (bot wall)', async () => {
    const d = deps({ directFetch: vi.fn().mockResolvedValue('<html><body><h1>JavaScript is disabled</h1></body></html>') })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(d.firecrawl.scrape).toHaveBeenCalledTimes(1)
    expect(out.price?.productUrl).toBe(PRODUCT_URL)
  })

  it('uses the page\'s structured product data when present', async () => {
    const d = deps({ firecrawl: { scrape: vi.fn().mockResolvedValue({
      markdown: '[Sara Lee Bread $9.99 , 1 of 5 ](https://x)\n', statusCode: 200, sourceUrl: PRODUCT_URL,
      product: { title: 'H-E-B Organics Chunk Chicken Breast, 10 oz', variants: [{ price: { amount: 4.98 } }] },
    }) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price).toMatchObject({ unitPrice: 4.98, productTitle: 'H-E-B Organics Chunk Chicken Breast, 10 oz', provenance: 'page_verified_unbound' })
  })

  it('chooses the index candidate that matches the request, not the first with a price (multigrain for whole wheat)', async () => {
    const WF: StoreIdentity = { banner: 'Whole Foods Market', bannerNormalized: 'whole foods market', storeName: 'Whole Foods Market - Uptown Dallas' }
    const shopping = vi.fn().mockResolvedValue([
      { title: '365 by Whole Foods Market Multigrain Bread, 24 OZ', price: 3.39, merchant: 'Whole Foods Market' },
      { title: '365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ', price: 3.69, merchant: 'Whole Foods Market' },
    ])
    const search = vi.fn().mockResolvedValue([])
    const d = deps({ serper: { shopping, web: vi.fn().mockResolvedValue([]) }, tavily: { search } })
    const out = await discoverPrice({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, WF, 'Dallas', d)
    expect(out.price?.productTitle).toBe('365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ')
    expect(out.price?.unitPrice).toBe(3.69)
    expect(out.price?.variants).toContain('organic')
    expect(search.mock.calls[0][0]).toBe('365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ')
  })

  it('nothing matching in the index and no page: no price, the closest product is reported (no substitution)', async () => {
    const TT: StoreIdentity = { banner: 'Tom Thumb', bannerNormalized: 'tom thumb', storeName: 'Tom Thumb - Field St' }
    const d = deps({
      serper: { shopping: vi.fn().mockResolvedValue([{ title: 'Mission Carb Balance Soft Taco Whole Wheat Tortillas', price: 5.99, merchant: 'Tom Thumb' }]), web: vi.fn().mockResolvedValue([]) },
      tavily: { search: vi.fn().mockResolvedValue([]) },
    })
    const out = await discoverPrice({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, TT, 'Dallas', d)
    expect(out.price).toBeNull()
    expect(out.closest?.name).toMatch(/Tortillas/)
    expect(out.closest?.reason).toMatch(/bread/)
  })

  it('still looks for a product page by the requested name when the index has no match, and uses it', async () => {
    const TT: StoreIdentity = { banner: 'Tom Thumb', bannerNormalized: 'tom thumb', storeName: 'Tom Thumb - Field St' }
    const url = 'https://www.tomthumb.com/shop/pd/signature-select-100-percent-whole-wheat-bread-24-oz/960197560'
    const d = deps({
      serper: { shopping: vi.fn().mockResolvedValue([]), web: vi.fn().mockResolvedValue([]) },
      tavily: { search: vi.fn().mockResolvedValue([{ url, title: 'Signature Select 100% Whole Wheat Bread - 24 Oz', content: '', score: 0.9 }]) },
      firecrawl: { scrape: vi.fn().mockResolvedValue({ markdown: 'x', statusCode: 200, sourceUrl: url, product: { title: 'Signature Select 100% Whole Wheat Bread - 24 Oz', variants: [{ price: { amount: 3.49 } }] } }) },
    })
    const out = await discoverPrice({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, TT, 'Dallas', d)
    expect(out.price).toMatchObject({ unitPrice: 3.49, productUrl: url, provenance: 'page_verified_unbound', pricedSize: { quantity: 24, unit: 'oz' } })
  })

  it('a page whose product is not the requested item is not used; the next page is tried', async () => {
    const WF: StoreIdentity = { banner: 'Whole Foods Market', bannerNormalized: 'whole foods market', storeName: 'WFM' }
    const u1 = 'https://www.wholefoodsmarket.com/grocery/product/lowfat-b1'
    const u2 = 'https://www.wholefoodsmarket.com/grocery/product/whole-b2'
    const scrape = vi.fn()
      .mockResolvedValueOnce({ markdown: '# Lowfat 1% Milk, Gallon, 128 fl oz\n\n$5.69\n', statusCode: 200, sourceUrl: u1 })
      .mockResolvedValueOnce({ markdown: '# 365 by Whole Foods Market Whole Milk, 1 GL\n\n$5.69\n\nDelivering to 20170\n', statusCode: 200, sourceUrl: u2 })
    const d = deps({
      serper: { shopping: vi.fn().mockResolvedValue([]), web: vi.fn().mockResolvedValue([]) },
      tavily: { search: vi.fn().mockResolvedValue([
        { url: u1, title: 'Whole Milk, Gallon', content: '', score: 0.9 },
        { url: u2, title: '365 by Whole Foods Market Whole Milk, 1 GL', content: '', score: 0.8 },
      ]) },
      firecrawl: { scrape },
    })
    const out = await discoverPrice({ name: 'whole milk', quantity: 1, unit: 'gal' }, WF, 'Dallas', d)
    expect(out.price).toMatchObject({ unitPrice: 5.69, productUrl: u2, pricedSize: { quantity: 1, unit: 'gal' } })
    expect(out.price?.notes.join(' ')).toMatch(/20170/)
  })

  it('uses a Serper web search (site:domain) when Tavily finds no product page', async () => {
    const web = vi.fn().mockResolvedValue([{ url: PRODUCT_URL, title: CANDIDATE.title, snippet: '' }])
    const d = deps({ serper: { shopping: vi.fn().mockResolvedValue([CANDIDATE]), web }, tavily: { search: vi.fn().mockResolvedValue([]) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(web.mock.calls[0][0]).toBe('site:heb.com H-E-B Organics Chunk Chicken Breast 10 oz')
    expect(out.price?.productUrl).toBe(PRODUCT_URL)
  })

  it('returns shopping_index (labelled, no link) when no product page can be found', async () => {
    const d = deps({ tavily: { search: vi.fn().mockResolvedValue([]) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price).toMatchObject({ unitPrice: 4.98, provenance: 'shopping_index', productUrl: null })
    expect(out.price?.notes.join(' ')).toMatch(/no product page/i)
    expect(d.counters.indexOnly).toBe(1)
  })

  it('returns shopping_index when tavily dep is absent and Serper web finds nothing', async () => {
    const d = deps({ tavily: undefined })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('shopping_index')
  })

  it('returns shopping_index when both fetch paths fail, and says the page could not be opened', async () => {
    const d = deps({ firecrawl: { scrape: vi.fn().mockResolvedValue(null) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('shopping_index')
    expect(out.price?.notes.join(' ')).toMatch(/could not be opened/i)
  })

  it('no price when serper has no candidates for the banner and no page is found', async () => {
    const d = deps({ serper: { shopping: vi.fn().mockResolvedValue([{ ...CANDIDATE, merchant: 'Kroger' }]), web: vi.fn().mockResolvedValue([]) }, tavily: { search: vi.fn().mockResolvedValue([]) } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price).toBeNull()
    expect(out.trail.length).toBeGreaterThan(0)
  })

  it('no price when serper is undefined (no key configured)', async () => {
    const out = await discoverPrice(REQ, STORE, 'Dallas', deps({ serper: undefined }))
    expect(out.price).toBeNull()
  })

  it('prefers product-detail URLs over category/search URLs from tavily results', async () => {
    const d = deps({
      tavily: { search: vi.fn().mockResolvedValue([
        { url: 'https://www.heb.com/category/chicken/490110', title: 'Chicken', content: '', score: 0.9 },
        { url: PRODUCT_URL, title: CANDIDATE.title, content: '', score: 0.8 },
      ]) },
    })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.productUrl).toBe(PRODUCT_URL)
    expect(d.firecrawl.scrape).toHaveBeenCalledTimes(1)
  })

  it('applies cookie binding recipe headers to direct fetch when available', async () => {
    const directFetch = vi.fn().mockResolvedValue(`<h1>H-E-B Organics Chunk Chicken Breast 10 oz</h1><p>$4.98</p><p>You're shopping Plano H-E-B!</p>`)
    const d = deps({ directFetch, recipeOverride: { kind: 'cookie', buildCookie: (id: string) => `CURR_STORE=${id}` } })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('store_page_verified')
    expect(directFetch).toHaveBeenCalledWith(PRODUCT_URL, { Cookie: 'CURR_STORE=790' })
  })

  it('never throws: a crashing fetch becomes a note', async () => {
    const d = deps({ directFetch: vi.fn().mockRejectedValue(new Error('boom')), firecrawl: undefined })
    const out = await discoverPrice(REQ, STORE, 'Dallas', d)
    expect(out.price?.provenance).toBe('shopping_index')
  })

  it('checks the AI research step\'s own source link first, by the same product-block rule', async () => {
    const known = 'https://www.heb.com/product-detail/known/55'
    const scrape = vi.fn().mockResolvedValue({ markdown: page('', '$4.50 each'), statusCode: 200, sourceUrl: known })
    const d = deps({ firecrawl: { scrape } })
    const out = await discoverPrice({ ...REQ, knownUrls: [known, 'https://www.instacart.com/products/1-chicken'] }, STORE, 'Dallas', d)
    expect(scrape.mock.calls[0][0]).toBe(known)
    expect(out.price).toMatchObject({ unitPrice: 4.5, productUrl: known })
    expect(out.trail.join(' ')).toMatch(/instacart\.com.*not on heb\.com/)
  })

  it('an AI source link that is an aisle or search page is not read as a product page', async () => {
    const aisle = 'https://www.heb.com/shop/aisles/fruits-vegetables/fresh-fruits/bananas.html'
    const scrape = vi.fn().mockResolvedValue({ markdown: BOUND_PAGE, statusCode: 200, sourceUrl: PRODUCT_URL })
    const d = deps({ firecrawl: { scrape } })
    const out = await discoverPrice({ ...REQ, knownUrls: [aisle] }, STORE, 'Dallas', d)
    expect(scrape.mock.calls.map(c => c[0])).not.toContain(aisle)
    expect(out.price?.productUrl).toBe(PRODUCT_URL)
    expect(out.trail.join(' ')).toMatch(/aisles.*aisle, category or search page/)
  })

  it('a clarified search query is used for searching while matching stays on the item name', async () => {
    const d = deps()
    await discoverPrice({ ...REQ, query: 'boneless chicken breast' }, STORE, 'Dallas', d)
    expect(d.serper.shopping.mock.calls[0][0]).toBe('boneless chicken breast H-E-B')
  })
})

describe('looksLikeProductPage', () => {
  it.each([
    ['https://www.heb.com/product-detail/x/1748922', true],
    ['https://www.target.com/p/good-gather-chicken/-/A-13473044', true],
    ['https://www.walmart.com/ip/Tyson-Chicken/12345', true],
    ['https://shop.sprouts.com/product/53842', true],
  ])('accepts product URL %s', (url, expected) => {
    expect(looksLikeProductPage(url as string)).toBe(expected as boolean)
  })
  it.each([
    ['https://www.heb.com/category/chicken/490110', false],
    ['https://www.target.com/c/chicken/-/N-xyz', false],
    ['https://shop.sprouts.com/collections/chicken', false],
    ['https://www.heb.com/search?q=chicken', false],
  ])('rejects non-product URL %s', (url, expected) => {
    expect(looksLikeProductPage(url as string)).toBe(expected as boolean)
  })
})
