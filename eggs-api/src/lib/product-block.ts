/**
 * Product block extraction — find the product's own name and price on a
 * retailer page, TOGETHER.
 *
 * The old check accepted a price that appeared anywhere on the page, so a
 * "similar items" carousel price could "verify" an out-of-stock product (seen
 * live on wholefoodsmarket.com, 2026-12-11). Here a price only counts when it
 * belongs to the product:
 *
 *   1. the page's own structured product data (JSON-LD / Firecrawl `product`):
 *      one object holding name + offer price; or
 *   2. the text block that starts at the product's title (page heading, or a
 *      line that is the product name) and ends at the next heading. Prices
 *      inside links (other products) and struck-through "was" prices are ignored.
 *
 * The price returned is the page's price — the page is what the shopper opens.
 */
import type { FirecrawlProduct } from '../integrations/firecrawl.js'

export interface ProductBlock {
  /** Product name as the page states it. */
  title: string
  /** Price as the page states it. */
  price: number
  /** Unit the page attaches to the price ("lb", "each"), when it does. */
  priceUnit?: string
  /** The page says the product is out of stock / unavailable. */
  outOfStock?: boolean
  source: 'structured' | 'page_text'
}

export interface ProductBlockResult {
  block: ProductBlock | null
  /** Why no block was found, in plain words. */
  reason?: string
  /** Which location the page was showing prices for, when it says ("delivery to ZIP 20170"). */
  locationNote?: string
  /** A condition the page attaches to the price (member / loyalty-card price). */
  conditionNote?: string
}

export interface PageContent {
  markdown?: string
  html?: string
  product?: FirecrawlProduct | null
}

const OUT_OF_STOCK_RE = /out of stock|currently unavailable|sold out|temporarily unavailable|not available/i

function words(s: string): string[] {
  return s.toLowerCase().replace(/[®™*]/g, '').split(/[^a-z0-9%]+/).filter(w => w.length > 1 || /\d/.test(w))
}

/** Share of `of`'s words that appear in `inText`. */
function coverage(of: string, inText: string): number {
  const a = words(of)
  if (a.length === 0) return 0
  const b = new Set(words(inText))
  return a.filter(w => b.has(w)).length / a.length
}

/** HTML → text with headings kept as markdown headings and one block per line. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<h1[^>]*>/gi, '\n# ')
    .replace(/<h[2-6][^>]*>/gi, '\n## ')
    .replace(/<\/(h[1-6]|p|div|li|tr|section|article|ul|ol|table|nav|header|footer)>/gi, '\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<(p|div|li|tr|section|article|nav|header|footer)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#36;/g, '$').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
}

function jsonLdProduct(html: string): { title: string; price: number; outOfStock?: boolean } | null {
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown
    try { data = JSON.parse(m[1].trim()) } catch { continue }
    const queue: unknown[] = [data]
    while (queue.length) {
      const node = queue.shift()
      if (Array.isArray(node)) { queue.push(...node); continue }
      if (!node || typeof node !== 'object') continue
      const o = node as Record<string, unknown>
      if (Array.isArray(o['@graph'])) queue.push(...(o['@graph'] as unknown[]))
      const type = o['@type']
      const isProduct = type === 'Product' || (Array.isArray(type) && type.includes('Product'))
      if (!isProduct || typeof o.name !== 'string') continue
      const offers = Array.isArray(o.offers) ? o.offers[0] : o.offers
      if (!offers || typeof offers !== 'object') continue
      const off = offers as Record<string, unknown>
      const price = Number(off.price ?? off.lowPrice)
      if (!(price > 0)) continue
      const availability = typeof off.availability === 'string' ? off.availability : ''
      return { title: o.name, price, ...(/OutOfStock|SoldOut|Discontinued/i.test(availability) ? { outOfStock: true } : {}) }
    }
  }
  return null
}

function locationNoteOf(text: string): string | undefined {
  const zip = /deliver(?:y|ing)\s+to\s*(\d{5})\b/i.exec(text)
  if (zip) return `The page was showing prices for delivery to ZIP ${zip[1]}.`
  const opts = /shopping options for\s*(\d{5})\b/i.exec(text)
  if (opts) return `The page was showing prices for ZIP ${opts[1]}.`
  const store = /(?:you'?re shopping|my store:?|your store:?)\s+([^!\n.]{2,60})/i.exec(text.replace(/[‘’]/g, "'"))
  if (store) return `The page was showing prices for store: ${store[1].trim()}.`
  return undefined
}

const UNIT_WORDS: Record<string, string> = {
  lb: 'lb', lbs: 'lb', pound: 'lb', oz: 'oz', ounce: 'oz', ea: 'each', each: 'each', ct: 'each',
  gal: 'gal', gallon: 'gal', qt: 'qt', pt: 'pt', 'fl oz': 'fl oz',
}

function firstPrice(blockText: string): { price: number; priceUnit?: string } | null {
  const re = /\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:(?:\/|per)\s*(fl oz|lbs?|pound|ounce|oz|each|ea|ct|gallon|gal|qt|pt)\b|(each|ea)\b)?/gi
  let inParens: { price: number; priceUnit?: string } | null = null
  for (const m of blockText.matchAll(re)) {
    const price = Number(m[1].replace(/,/g, ''))
    if (!(price > 0)) continue
    const unitWord = (m[2] ?? m[3] ?? '').toLowerCase()
    const hit = { price, ...(unitWord && UNIT_WORDS[unitWord] ? { priceUnit: UNIT_WORDS[unitWord] } : {}) }
    const before = blockText.slice(Math.max(0, (m.index ?? 0) - 2), m.index ?? 0)
    // "($0.17 / ounce)" is a unit-price aside, not the price of the product.
    if (before.includes('(')) { inParens = inParens ?? hit; continue }
    return hit
  }
  return inParens
}

/**
 * Find the product's own title + price on a fetched page.
 * `expectedTitle` is the product we expect this page to be about (the index
 * candidate or search-result title); it is only used to recognise the product's
 * title line — the title and price returned are the page's.
 */
export function extractProductBlock(page: PageContent, expectedTitle: string): ProductBlockResult {
  const text = page.markdown ?? (page.html ? htmlToText(page.html) : '')
  const locationNote = locationNoteOf(text)
  const conditionNoteFor = (price: number): string | undefined => {
    const at = text.indexOf(`$${price.toFixed(2)}`)
    if (at < 0) return undefined
    const before = text.slice(Math.max(0, at - 160), at)
    return /member price|club price|with (?:card|membership|club card)|loyalty price|for u price/i.test(before)
      ? 'The page shows this as a member price (loyalty account needed); the price without it may be higher.'
      : undefined
  }
  const withLoc = <T extends ProductBlockResult>(r: T): T => {
    const conditionNote = r.block ? conditionNoteFor(r.block.price) : undefined
    return { ...r, ...(locationNote ? { locationNote } : {}), ...(conditionNote ? { conditionNote } : {}) }
  }

  // 1. Structured product data: name and price in one object.
  const variant = page.product?.variants?.find(v => (v.price?.amount ?? 0) > 0)
  if (page.product?.title && variant) {
    return withLoc({
      block: {
        title: page.product.title.trim(),
        price: variant.price!.amount as number,
        ...(variant.availability?.inStock === false ? { outOfStock: true } : {}),
        source: 'structured' as const,
      },
    })
  }
  if (page.html) {
    const ld = jsonLdProduct(page.html)
    if (ld) return withLoc({ block: { ...ld, title: ld.title.trim(), source: 'structured' as const } })
  }

  // 2. The text block under the product's title.
  const lines = text.split('\n')
  const expected = page.product?.title?.trim() || expectedTitle
  let anchor = -1
  let title = ''
  for (let i = 0; i < lines.length; i++) {
    const h1 = /^#\s+(.+?)\s*$/.exec(lines[i])
    if (!h1) continue
    if (coverage(expected, h1[1]) >= 0.5 || coverage(h1[1], expected) >= 0.5) { anchor = i; title = h1[1]; break }
  }
  if (anchor < 0) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line || line.length > 200 || /^(!\[|\[|#|[-*•]\s)/.test(line) || line.includes('](')) continue
      if (coverage(expected, line) >= 0.8 && coverage(line, expected) >= 0.5) { anchor = i; title = line; break }
    }
  }
  if (anchor < 0) {
    return withLoc({ block: null, reason: `The product name ("${expected}") was not found as a title on the page.` })
  }

  const blockLines: string[] = []
  for (let i = anchor + 1; i < lines.length && blockLines.length < 60; i++) {
    if (/^#{1,6}\s/.test(lines[i])) break
    blockLines.push(lines[i])
  }
  const blockText = blockLines.join('\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')      // images
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')        // links = other products / navigation
    .replace(/~~[^~]*~~/g, ' ')                  // struck-through "was" prices
  const outOfStock = OUT_OF_STOCK_RE.exec(blockText)
  const priced = firstPrice(blockText)
  if (!priced) {
    return withLoc({
      block: null,
      reason: outOfStock
        ? `The page shows no price for "${title}" — it says "${outOfStock[0]}".`
        : `The page shows no price next to the product name "${title}".`,
    })
  }
  return withLoc({
    block: { title, price: priced.price, ...(priced.priceUnit ? { priceUnit: priced.priceUnit } : {}), ...(outOfStock ? { outOfStock: true } : {}), source: 'page_text' as const },
  })
}
