import { describe, it, expect } from 'vitest'
import { basisOf, isEstimate, basisOfBasket, basisLines } from './priceBasis'
import type { WinnerResult, Candidate, StoreItem } from '../types'

const item = (o: Partial<StoreItem>): StoreItem => ({
  ingredientId: 'i', name: 'x', quantity: 1, unit: 'each', unitPrice: 1, lineTotal: 1, confidence: 'real', isLoyaltyPrice: false, ...o,
})
const cand = (o: Partial<StoreItem>, storeName = 'S'): Candidate => ({ storeName, storeBanner: storeName, distanceMiles: 1, item: item(o), parsedSize: null, pricePerBase: 1 })
const wr = (id: string, winner: Candidate | null, name = id): WinnerResult => ({
  spec: { id, sourceText: name, displayName: name, brand: null, brandLocked: false, quantity: 1, unit: 'each' },
  winner, eligibleCandidates: [], allCandidates: [], requested: { name, quantity: 1, unit: 'each' },
})

describe('priceBasis', () => {
  it('maps provenance to a basis', () => {
    expect(basisOf({ provenance: 'api', confidence: 'real' })).toBe('store_api')
    expect(basisOf({ provenance: 'page_verified_unbound', confidence: 'estimated_with_source' })).toBe('product_page')
    expect(basisOf({ provenance: 'shopping_index', confidence: 'estimated_with_source' })).toBe('shopping_listing')
    expect(basisOf({ provenance: 'model_estimate', confidence: 'estimated' })).toBe('ai_estimate')
    expect(basisOf({ confidence: 'estimated' })).toBe('ai_estimate')
    expect(isEstimate({ provenance: 'model_estimate', confidence: 'estimated' })).toBe(true)
    expect(isEstimate({ provenance: 'api', confidence: 'real' })).toBe(false)
  })

  const winners = [
    wr('eggs', cand({ provenance: 'api', lineTotal: 1.89 })),
    wr('beef', cand({ provenance: 'model_estimate', confidence: 'estimated', lineTotal: 6 })),
    wr('saffron', null),
  ]

  it('says how much of the basket is estimated and what was not found', () => {
    const b = basisOfBasket(winners, {})
    expect(b.ai_estimate).toEqual({ amount: 6, count: 1 })
    expect(b.store_api).toEqual({ amount: 1.89, count: 1 })
    expect(b.notFound).toEqual(['saffron'])
    expect(basisLines(b)[0]).toEqual({ basis: 'ai_estimate', text: '$6.00 is AI estimates, not prices from a store (1 item)' })
  })

  it('follows the shopper\'s swaps', () => {
    const b = basisOfBasket(winners, { beef: cand({ provenance: 'api', lineTotal: 6.93 }) })
    expect(b.ai_estimate.count).toBe(0)
    expect(b.store_api).toEqual({ amount: 8.82, count: 2 })
  })
})
