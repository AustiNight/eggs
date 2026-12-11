// Price discovery for stores without an API.
//
//   1. DISCOVER  Google Shopping (Serper) → candidates for this store, ranked
//                by match to the requested item and amount (not "first with a
//                price").
//   2. RESOLVE   the retailer's own product page: Tavily search scoped to the
//                retailer's domain, then a Google `site:` search (Serper).
//   3. VERIFY    fetch the page (direct, then Firecrawl) and read the product's
//                own name and price TOGETHER (lib/product-block). The page's
//                product must itself be the requested item.
//
// The price returned from a verified page is the PAGE's price and the link is
// that page. When no page verifies, the index price is returned labelled
// 'shopping_index' with the reasons. When nothing matching was seen at all,
// price is null and the closest product is reported — no substitution.
//
// Nothing is dropped silently: `trail` says, step by step, what was tried.
import { SerperClient, type ShoppingCandidate } from '../integrations/serper.js'
import type { TavilyClient } from '../integrations/tavily.js'
import type { FirecrawlClient, FirecrawlAction } from '../integrations/firecrawl.js'
import { bannerDomain, getBindingRecipe, assertStoreBinding, type BindingRecipe } from '../integrations/store-binding.js'
import { extractProductBlock, type PageContent } from './product-block.js'
import { chooseBest, matchProduct, costForRequest, type ItemRequest, type RequestCost } from './product-match.js'
import { pickPackageSize, canonicalUnit } from './units.js'
import type { StoreIdentity, Provenance, PlanDiagnostics, CanonicalUnit } from '../types/index.js'

export interface DiscoveryRequest extends ItemRequest {
  /** Search words when they differ from the name (clarified items). Matching always uses `name`. */
  query?: string
  /**
   * Pages already claimed to be this product at this store (the AI research
   * step's source link). Checked first, by the same rules as any other page;
   * only pages on the retailer's own site are used.
   */
  knownUrls?: string[]
}

export interface DiscoveredPrice {
  unitPrice: number
  productTitle: string
  productUrl: string | null
  provenance: Extract<Provenance, 'store_page_verified' | 'page_verified_unbound' | 'shopping_index'>
  verifiedAt: number
  verifiedStoreId?: string
  /** Package size read from the product's own title; null when it states none. */
  pricedSize?: { quantity: number; unit: CanonicalUnit } | null
  /** Packages needed and line total for the requested amount. */
  cost?: RequestCost
  /** Why this product counts as the requested item. */
  matchReason?: string
  /** Variants the shopper did not ask for (organic…). */
  variants?: string[]
  /** The page says the product is out of stock. */
  outOfStock?: boolean
  /** Things the shopper should know about this price, in plain words. */
  notes: string[]
}

export interface DiscoveryOutcome {
  price: DiscoveredPrice | null
  /** When nothing matched: the nearest product seen and why it is not a match. */
  closest?: { name: string; price: number; sizeText: string; reason: string }
  /** What was tried, in order. */
  trail: string[]
}

export interface DiscoveryDeps {
  serper?: Pick<SerperClient, 'shopping'> & Partial<Pick<SerperClient, 'web'>>
  tavily?: Pick<TavilyClient, 'search'>
  firecrawl?: Pick<FirecrawlClient, 'scrape'>
  /** Direct Worker fetch of a product page → page HTML/text, or null on bot-wall/error. */
  directFetch: (url: string, headers?: Record<string, string>) => Promise<string | null>
  counters: PlanDiagnostics['discovery']
  /** Test seam: overrides getBindingRecipe lookup. */
  recipeOverride?: BindingRecipe
}

const money = (n: number) => `$${n.toFixed(2)}`

export async function discoverPrice(
  request: DiscoveryRequest,
  store: StoreIdentity,
  locationLabel: string | undefined,
  deps: DiscoveryDeps,
): Promise<DiscoveryOutcome> {
  const trail: string[] = []
  try {
    if (!deps.serper) return { price: null, trail: ['Shopping search is not configured.'] }
    const matchOpts = { banner: store.banner, preferred: request.preferred }

    // 1. DISCOVER — index prices are candidates only, never store-trusted.
    deps.counters.serperQueries++
    const searchWords = (request.query ?? request.name).trim()
    const all = await deps.serper.shopping(`${searchWords} ${store.banner}`, locationLabel)
    const forStore = SerperClient.filterByMerchant(all, store.banner).filter(c => c.price !== null)
    const choice = chooseBest<ShoppingCandidate>(
      request,
      forStore.map(c => ({ title: c.title, price: c.price as number, ref: c })),
      { banner: store.banner },
    )
    const index = choice.chosen
    trail.push(
      `Google Shopping: ${all.length} results, ${forStore.length} from ${store.banner} with a price, ${choice.matched.length} matching "${request.name}".`,
    )

    // 2. RESOLVE — the retailer's own product page(s).
    const domain = bannerDomain(store.banner)
    const lookFor = index ? index.candidate.title : request.name
    const found: Array<{ url: string; title: string }> = []
    let skippedNonProduct = 0
    const take = (results: Array<{ url: string; title: string }>) => {
      for (const r of results) {
        if (found.some(f => f.url === r.url)) continue
        if (looksLikeProductPage(r.url)) found.push({ url: r.url, title: r.title })
        else skippedNonProduct++
      }
    }
    for (const u of request.knownUrls ?? []) {
      let host = ''
      try { host = new URL(u).hostname.toLowerCase() } catch { /* not a URL */ }
      const onSite = domain ? host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host.replace(/^www\./, '')}`) : host.length > 0
      if (onSite && !looksLikeProductPage(u)) {
        trail.push(`The AI's source link ${u} is an aisle, category or search page, not a product page, so no price was read from it.`)
        continue
      }
      if (onSite) found.push({ url: u, title: '' })
      else trail.push(`The AI's source link ${u} is not on ${domain ?? store.banner}'s own site, so it was not used as a price source.`)
    }
    if (!domain) {
      trail.push(`No website is on file for ${store.banner}, so no product page was looked for.`)
    } else {
      if (deps.tavily) {
        deps.counters.tavilyQueries++
        take(await deps.tavily.search(lookFor, { includeDomains: [domain], maxResults: 5 }))
      }
      if (!found.some(f => f.title !== '') && deps.serper.web) {
        deps.counters.serperQueries++
        take(await deps.serper.web(`site:${domain} ${lookFor}`, locationLabel))
      }
      trail.push(
        found.length
          ? `Found ${found.length} product page(s) on ${domain} for "${lookFor}".`
          : `No product page was found on ${domain} for "${lookFor}"${skippedNonProduct ? ` (${skippedNonProduct} search/category pages were not product pages)` : ''}.`,
      )
    }
    // Pages whose search-result title is the requested item go first.
    const known = found.filter(f => f.title === '')
    const searched = found.filter(f => f.title !== '')
    const ordered = [
      ...known,
      ...searched.filter(f => matchProduct(request.name, f.title, matchOpts).matches),
      ...searched.filter(f => !matchProduct(request.name, f.title, matchOpts).matches),
    ]

    // 3. VERIFY — read the product's own name + price from the page.
    const recipe = deps.recipeOverride ?? getBindingRecipe(store.banner)
    const cookie =
      recipe.kind === 'cookie' && store.retailerStoreId ? recipe.buildCookie(store.retailerStoreId) : undefined
    const actions: FirecrawlAction[] | undefined =
      recipe.kind === 'actions' ? recipe.buildActions(store) : undefined
    const pageNotes: string[] = []

    for (const page of ordered) {
      const fetchUrl =
        recipe.kind === 'url' && store.retailerStoreId ? recipe.buildUrl(page.url, store.retailerStoreId) : page.url
      let content: PageContent | null = null
      let rawText = ''
      let block = null as ReturnType<typeof extractProductBlock> | null
      try {
        // Direct fetch can't run actions scripts — those need Firecrawl's browser.
        const direct = actions ? null : await deps.directFetch(fetchUrl, cookie ? { Cookie: cookie } : undefined)
        if (direct) {
          const c: PageContent = direct.includes('<') ? { html: direct } : { markdown: direct }
          const b = extractProductBlock(c, page.title || lookFor)
          if (b.block) { content = c; rawText = direct; block = b }
        }
      } catch (err) {
        trail.push(`Direct fetch of ${page.url} failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!block?.block && deps.firecrawl) {
        deps.counters.firecrawlScrapes++
        const scraped = await deps.firecrawl.scrape(fetchUrl, {
          ...(cookie ? { headers: { Cookie: cookie } } : {}),
          ...(actions ? { actions } : {}),
        })
        if (scraped) {
          content = { markdown: scraped.markdown, product: scraped.product ?? null }
          rawText = scraped.markdown
          block = extractProductBlock(content, page.title || lookFor)
        }
      }
      if (!content || !block) {
        pageNotes.push(`The product page ${page.url} could not be opened.`)
        continue
      }
      if (!block.block) {
        pageNotes.push(`${block.reason ?? 'No price was found next to the product name.'} (${page.url})`)
        continue
      }
      const b = block.block
      const match = matchProduct(request.name, b.title, matchOpts)
      if (!match.matches) {
        pageNotes.push(`The page ${page.url} is for "${b.title}", which is not the requested item: ${match.reason}`)
        continue
      }

      const perUnit = b.priceUnit && b.priceUnit !== 'each' ? canonicalUnit(b.priceUnit) : null
      const pricedSize = perUnit ? { quantity: 1, unit: perUnit } : pickPackageSize('', b.title, request.unit)
      const cost = costForRequest(b.price, request, pricedSize)
      const notes: string[] = []
      if (index && Math.abs(index.candidate.price - b.price) >= 0.005) {
        notes.push(`Google Shopping listed ${money(index.candidate.price)}; the product page shows ${money(b.price)}. The page price is used.`)
      }
      if (block.locationNote) notes.push(block.locationNote)
      if (block.conditionNote) notes.push(block.conditionNote)
      if (b.outOfStock) notes.push('The page says this product is out of stock.')
      const bound = assertStoreBinding(rawText, store)
      if (!bound) {
        notes.push(`This is the price on ${domain}. The page did not confirm it is the price at ${store.storeName}.`)
      }
      trail.push(...pageNotes, `Read "${b.title}" at ${money(b.price)} from ${page.url}.`)
      if (bound) deps.counters.storeBound++
      else deps.counters.unbound++
      return {
        price: {
          unitPrice: b.price,
          productTitle: b.title,
          productUrl: page.url,
          provenance: bound ? 'store_page_verified' : 'page_verified_unbound',
          verifiedAt: Date.now(),
          ...(bound ? { verifiedStoreId: store.retailerStoreId } : {}),
          pricedSize,
          cost,
          matchReason: match.reason,
          variants: match.variants,
          ...(b.outOfStock ? { outOfStock: true } : {}),
          notes,
        },
        trail,
      }
    }
    trail.push(...pageNotes)

    // No page verified.
    if (index) {
      deps.counters.indexOnly++
      const notes = [
        `This price is from Google Shopping's listing for ${store.banner}, not from a product page.`,
        ...(found.length === 0 ? [`No product page was found${domain ? ` on ${domain}` : ''} to check it against.`] : pageNotes),
      ]
      return {
        price: {
          unitPrice: index.candidate.price,
          productTitle: index.candidate.title,
          productUrl: null,
          provenance: 'shopping_index',
          verifiedAt: Date.now(),
          pricedSize: index.pricedSize,
          cost: index.cost,
          matchReason: index.match.reason,
          variants: index.match.variants,
          notes,
        },
        trail,
      }
    }
    const c = choice.closest
    return {
      price: null,
      ...(c ? { closest: { name: c.candidate.title, price: c.candidate.price, sizeText: c.candidate.sizeText ?? '', reason: c.match.reason } } : {}),
      trail,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[price-discovery] threw', message)
    return { price: null, trail: [...trail, `The lookup failed: ${message}`] }
  }
}

/** Heuristic: product-detail URLs over category/search/listing pages. */
export function looksLikeProductPage(url: string): boolean {
  return /product|\/p\/|\/ip\/|item|pd\//i.test(url) &&
    !/search|category|collections?|storefront|\/s\?|\/c\//i.test(url)
}
