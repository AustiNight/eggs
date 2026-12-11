/**
 * Plan truth helpers (accuracy batch 2026-12) — pure functions used by the
 * price-plan route to say what was matched, on what basis a price rests, and
 * how much of a total is an estimate.
 */
import type {
  IngredientLine, ClarifiedAttributes, StoreItem, PriceBasis, TotalBasis, PlanLimits,
} from '../types/index.js'
import type { StoreFindResult } from '../integrations/StoreAdapter.js'
import type { DiscoveryRequest } from './price-discovery.js'
import { buildSearchQuery } from './query-builder.js'
import { costForRequest } from './product-match.js'
import { getShopUrl } from '../integrations/store-urls.js'

const round2 = (n: number) => Math.round(n * 100) / 100

/** Flat rate used for the tax line. An assumption — see TAX_NOTE. */
export const TAX_RATE = 0.0825
export const TAX_NOTE =
  'Tax is an assumption: a flat 8.25% applied to every item. It is not looked up for your address or per item, and many groceries are not taxed, so real tax is usually lower.'

/**
 * What to look for, per list line.
 *   name      — what a product must BE (the shopper's own words / the clarified base name)
 *   preferred — the shopper's clarification answers: used for searching and ranking,
 *               never as a hidden requirement
 *   query     — search words (answers + name)
 */
export function requestsFor(
  lines: IngredientLine[],
  resolvedClarifications: Record<string, ClarifiedAttributes | string> | undefined,
): Map<string, DiscoveryRequest> {
  const out = new Map<string, DiscoveryRequest>()
  for (const line of lines) {
    const clar = resolvedClarifications?.[line.id] as unknown
    const base = { quantity: line.quantity, unit: line.unit }
    if (typeof clar === 'string' && clar.length > 0) {
      // Legacy SPA bundles sent one flattened string.
      out.set(line.id, { ...base, name: line.name, query: clar })
    } else if (clar && typeof clar === 'object') {
      const c = clar as { baseName?: string; selectedOptions?: string[] }
      const name = (c.baseName || line.name).trim()
      const preferred = (c.selectedOptions ?? []).filter(o => typeof o === 'string' && o.trim().length > 0)
      out.set(line.id, { ...base, name, ...(preferred.length ? { preferred } : {}), query: buildSearchQuery(name, preferred) })
    } else {
      // The web app folds earlier answers into the name as "bread (Loaf, Sliced)".
      // The part in brackets is the shopper's answer, not part of what the product must be.
      const raw = (line.clarifiedName ?? line.name).trim()
      const folded = /^([^()]+?)\s*\((.+)\)\s*$/.exec(raw)
      if (folded) {
        const name = folded[1].trim()
        const preferred = folded[2].split(/,\s*(?![^()]*\))/).map(o => o.trim()).filter(Boolean)
        out.set(line.id, { ...base, name, ...(preferred.length ? { preferred } : {}), query: buildSearchQuery(name, preferred) })
      } else {
        out.set(line.id, { ...base, name: raw })
      }
    }
  }
  return out
}

/** A direct-API store's answer for one list line → the StoreItem shown to the shopper. */
export function itemFromFind(
  line: { id: string; quantity: number; unit: string },
  request: DiscoveryRequest,
  find: StoreFindResult,
  banner: string,
  now: number = Date.now(),
): StoreItem {
  const f = find.found
  if (!f) {
    const failed = find.errors.length > 0
    return {
      ingredientId: line.id,
      name: request.name,
      quantity: line.quantity,
      unit: line.unit,
      unitPrice: 0,
      lineTotal: 0,
      confidence: 'estimated',
      shopUrl: getShopUrl(banner, request.name),
      isLoyaltyPrice: false,
      notAvailable: true,
      pricedSize: null,
      notFoundReason: failed
        ? `${banner} could not be checked: ${find.errors.join('; ')}`
        : find.considered === 0
          ? `${banner}'s search returned no priced products for "${request.query ?? request.name}".`
          : `None of the ${find.considered} products ${banner} returned is "${request.name}".`,
      ...(find.closest ? { closestSeen: find.closest } : {}),
    }
  }
  const price = f.promoPrice ?? f.regularPrice
  const looked = find.totalAvailable !== undefined && find.totalAvailable > find.considered
    ? `Looked at the first ${find.considered} of ${find.totalAvailable} results ${banner} has for this search; ${find.matchedCount} matched.`
    : `Looked at ${find.considered} results; ${find.matchedCount} matched.`
  return {
    ingredientId: line.id,
    name: f.name,
    sku: f.sku,
    quantity: line.quantity,
    unit: line.unit,
    unitPrice: price,
    lineTotal: f.cost.lineTotal,
    confidence: 'real',
    shopUrl: f.productUrl,
    productUrl: f.productUrl,
    proofUrl: f.productUrl,
    isLoyaltyPrice: f.promoPrice !== null && f.promoPrice < f.regularPrice,
    nonMemberPrice: f.promoPrice !== null ? f.regularPrice : undefined,
    provenance: 'api',
    verifiedAt: now,
    pricedSize: f.pricedSize,
    sizeText: f.size,
    matchNote: f.matchReason,
    ...(f.variants.length ? { variants: f.variants } : {}),
    packages: f.cost.packages,
    amountComparable: f.cost.comparable,
    ...(f.cost.approximate ? { amountApproximate: true } : {}),
    ...(f.cost.note ? { quantityNote: f.cost.note } : {}),
    priceNotes: [looked],
    ...(f.unavailable ? { outOfStock: true } : {}),
  }
}

/** Recompute an item's cost for the requested amount from its (possibly newly resolved) package size. */
export function applyCost(item: StoreItem, request: { name: string; quantity: number; unit: string }): void {
  if (item.notAvailable) return
  const cost = costForRequest(item.unitPrice, request, item.pricedSize)
  item.lineTotal = cost.lineTotal
  item.packages = cost.packages
  item.amountComparable = cost.comparable
  if (cost.approximate) item.amountApproximate = true
  else delete item.amountApproximate
  if (cost.note) item.quantityNote = cost.note
  else delete item.quantityNote
}

export function basisOf(item: Pick<StoreItem, 'provenance' | 'confidence'>): PriceBasis {
  switch (item.provenance) {
    case 'api': return 'store_api'
    case 'store_page_verified':
    case 'page_verified_unbound': return 'product_page'
    case 'shopping_index': return 'shopping_listing'
    case 'model_estimate': return 'ai_estimate'
    // Legacy items with no provenance: 'real' came from an API; anything else is an estimate.
    default: return item.confidence === 'real' ? 'store_api' : 'ai_estimate'
  }
}

/** How much of a set of chosen items rests on each kind of price. */
export function totalBasis(
  chosen: Array<{ name: string; item: StoreItem | null }>,
): TotalBasis {
  const out: TotalBasis = {
    store_api: { amount: 0, count: 0 },
    product_page: { amount: 0, count: 0 },
    shopping_listing: { amount: 0, count: 0 },
    ai_estimate: { amount: 0, count: 0 },
    notFound: [],
  }
  for (const { name, item } of chosen) {
    if (!item || item.notAvailable) { out.notFound.push(name); continue }
    const b = out[basisOf(item)]
    b.amount = round2(b.amount + item.lineTotal)
    b.count++
  }
  return out
}

/** One plain sentence for the total: how much of it is not a checked price. */
export function basisSentence(basis: TotalBasis): string {
  const money = (n: number) => `$${n.toFixed(2)}`
  const items = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`
  const parts: string[] = []
  if (basis.ai_estimate.count) parts.push(`${money(basis.ai_estimate.amount)} (${items(basis.ai_estimate.count)}) is AI estimates, not prices from a store`)
  if (basis.shopping_listing.count) parts.push(`${money(basis.shopping_listing.amount)} (${items(basis.shopping_listing.count)}) is Google Shopping listing prices not checked on a product page`)
  if (basis.product_page.count) parts.push(`${money(basis.product_page.amount)} (${items(basis.product_page.count)}) is read from store product pages`)
  if (basis.store_api.count) parts.push(`${money(basis.store_api.amount)} (${items(basis.store_api.count)}) is from store price feeds`)
  let s = parts.length ? `Of this subtotal: ${parts.join('; ')}.` : ''
  if (basis.notFound.length) s += `${s ? ' ' : ''}Not found at any store, so not in the total: ${basis.notFound.join(', ')}.`
  return s
}

/** Great-circle distance in miles. */
export function haversineMiles(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 3958.7613
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * Every search setting that differs between free and Pro, with the value this
 * search ran under. Single source for the route (which applies them) and the
 * UI (which shows them).
 */
export const TIER_LIMITS = {
  webSearches: { free: 25, pro: 100 },
  webFetches: { free: 12, pro: 50 },
  researchTokens: { free: 8000, pro: 64000 },
  formatTokens: { free: 16000, pro: 64000 },
  /** Other-store items checked against Google Shopping / product pages. null = no limit. */
  priceChecks: { free: 50 as number | null, pro: null as number | null },
} as const

export function planLimits(tier: 'free' | 'pro', freeMonthlyPlans: number): PlanLimits {
  const n = (v: number | null) => (v === null ? 'no limit' : v.toLocaleString('en-US'))
  const row = (label: string, free: number | null, pro: number | null) => ({
    label, free: n(free), pro: n(pro), yours: n(tier === 'pro' ? pro : free),
  })
  return {
    tier,
    items: [
      row('Shopping plans per month', freeMonthlyPlans, null),
      row('Web searches the AI may run per plan', TIER_LIMITS.webSearches.free, TIER_LIMITS.webSearches.pro),
      row('Pages the AI may open per plan', TIER_LIMITS.webFetches.free, TIER_LIMITS.webFetches.pro),
      row('Length of the AI research write-up (tokens)', TIER_LIMITS.researchTokens.free, TIER_LIMITS.researchTokens.pro),
      row('Length of the AI structured answer (tokens)', TIER_LIMITS.formatTokens.free, TIER_LIMITS.formatTokens.pro),
      row('Other-store prices checked against store pages per plan', TIER_LIMITS.priceChecks.free, TIER_LIMITS.priceChecks.pro),
    ],
  }
}
