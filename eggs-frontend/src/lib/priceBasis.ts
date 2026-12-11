/**
 * priceBasis — where each price comes from, and how much of a total rests on
 * each kind. Mirrors eggs-api/src/lib/plan-truth.ts; computed here as well
 * because the shopper can swap winners, which changes the make-up of the total.
 */
import type { StoreItem, PriceBasis, TotalBasis, WinnerResult, Candidate } from '../types'

export function basisOf(item: Pick<StoreItem, 'provenance' | 'confidence'>): PriceBasis {
  switch (item.provenance) {
    case 'api': return 'store_api'
    case 'store_page_verified':
    case 'page_verified_unbound': return 'product_page'
    case 'shopping_index': return 'shopping_listing'
    case 'model_estimate': return 'ai_estimate'
    default: return item.confidence === 'real' ? 'store_api' : 'ai_estimate'
  }
}

/** True when the price was not read from the store (feed or product page). */
export function isEstimate(item: Pick<StoreItem, 'provenance' | 'confidence'>): boolean {
  const b = basisOf(item)
  return b === 'ai_estimate' || b === 'shopping_listing'
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function basisOfBasket(winners: WinnerResult[], overrides: Record<string, Candidate>): TotalBasis {
  const out: TotalBasis = {
    store_api: { amount: 0, count: 0 },
    product_page: { amount: 0, count: 0 },
    shopping_listing: { amount: 0, count: 0 },
    ai_estimate: { amount: 0, count: 0 },
    notFound: [],
  }
  for (const wr of winners) {
    const current = wr.spec.id in overrides ? overrides[wr.spec.id] : wr.winner
    if (!current || current.item.notAvailable) {
      out.notFound.push(wr.requested?.name ?? wr.spec.displayName)
      continue
    }
    const b = out[basisOf(current.item)]
    b.amount = round2(b.amount + current.item.lineTotal)
    b.count++
  }
  return out
}

const money = (n: number) => `$${n.toFixed(2)}`
const items = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`

/** Lines for the total, most uncertain first. Empty amounts are left out. */
export function basisLines(basis: TotalBasis): Array<{ basis: PriceBasis; text: string }> {
  const lines: Array<{ basis: PriceBasis; text: string }> = []
  if (basis.ai_estimate.count) lines.push({ basis: 'ai_estimate', text: `${money(basis.ai_estimate.amount)} is AI estimates, not prices from a store (${items(basis.ai_estimate.count)})` })
  if (basis.shopping_listing.count) lines.push({ basis: 'shopping_listing', text: `${money(basis.shopping_listing.amount)} is Google Shopping listing prices not checked on a product page (${items(basis.shopping_listing.count)})` })
  if (basis.product_page.count) lines.push({ basis: 'product_page', text: `${money(basis.product_page.amount)} is read from store product pages (${items(basis.product_page.count)})` })
  if (basis.store_api.count) lines.push({ basis: 'store_api', text: `${money(basis.store_api.amount)} is from store price feeds (${items(basis.store_api.count)})` })
  return lines
}
