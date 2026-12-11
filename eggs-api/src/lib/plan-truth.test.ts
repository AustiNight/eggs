import { describe, it, expect } from 'vitest'
import { requestsFor, itemFromFind, applyCost, basisOf, totalBasis, basisSentence, haversineMiles, planLimits } from './plan-truth.js'
import type { StoreItem, IngredientLine } from '../types/index.js'
import type { StoreFindResult } from '../integrations/StoreAdapter.js'

const line = (o: Partial<IngredientLine> = {}): IngredientLine => ({ id: 'i1', name: 'whole wheat bread', quantity: 1, unit: 'loaf', category: 'bakery', sources: [], ...o })
const item = (o: Partial<StoreItem>): StoreItem => ({
  ingredientId: 'i1', name: 'x', quantity: 1, unit: 'each', unitPrice: 1, lineTotal: 1, confidence: 'real',
  shopUrl: 'https://x', isLoyaltyPrice: false, pricedSize: null, ...o,
})

describe('requestsFor', () => {
  it('a clarified line is matched on its base name; the answers become preferences and search words', () => {
    const r = requestsFor([line()], { i1: { baseName: 'whole wheat bread', selectedOptions: ['Loaf (sliced or unsliced)'] } }).get('i1')!
    expect(r.name).toBe('whole wheat bread')
    expect(r.preferred).toEqual(['Loaf (sliced or unsliced)'])
    expect(r.query).toBe('loaf sliced or unsliced whole wheat bread')
    expect(r).toMatchObject({ quantity: 1, unit: 'loaf' })
  })
  it('an unclarified line is matched on what the shopper wrote', () => {
    const r = requestsFor([line({ name: 'ground beef 80/20', unit: 'lb' })], undefined).get('i1')!
    expect(r).toEqual({ name: 'ground beef 80/20', quantity: 1, unit: 'lb' })
  })
  it('answers folded into the name in brackets are preferences, not part of what the product must be', () => {
    const r = requestsFor([line({ name: 'whole wheat bread (Loaf (sliced or unsliced), Organic)' })], undefined).get('i1')!
    expect(r.name).toBe('whole wheat bread')
    expect(r.preferred).toEqual(['Loaf (sliced or unsliced)', 'Organic'])
  })
  it('tolerates the legacy flattened-string clarification', () => {
    const r = requestsFor([line()], { i1: 'sliced whole wheat bread' }).get('i1')!
    expect(r).toMatchObject({ name: 'whole wheat bread', query: 'sliced whole wheat bread' })
  })
})

describe('itemFromFind', () => {
  const req = { name: 'large eggs', quantity: 1, unit: 'dozen' }
  const found: StoreFindResult = {
    found: {
      sku: 's', name: 'Kroger® Grade A Large White Eggs', brand: 'Kroger', regularPrice: 2.49, promoPrice: 1.89,
      productUrl: 'https://www.kroger.com/p/x/1', size: '12 ct', pricedSize: { quantity: 12, unit: 'each' },
      cost: { lineTotal: 1.89, packages: 1, comparable: true, overbuy: false, approximate: false },
      matchReason: 'Matches "large eggs": the product name has large, egg.', variants: [],
    },
    considered: 50, matchedCount: 7, totalAvailable: 209, errors: [],
  }
  it('carries the matched product, its size, why it matched and how many results were looked at', () => {
    const it_ = itemFromFind({ id: 'i1', quantity: 1, unit: 'dozen' }, req, found, 'Kroger', 1)
    expect(it_).toMatchObject({
      name: 'Kroger® Grade A Large White Eggs', unitPrice: 1.89, lineTotal: 1.89, sizeText: '12 ct',
      pricedSize: { quantity: 12, unit: 'each' }, provenance: 'api', confidence: 'real',
      shopUrl: 'https://www.kroger.com/p/x/1', isLoyaltyPrice: true, nonMemberPrice: 2.49, packages: 1,
    })
    expect(it_.matchNote).toMatch(/large, egg/)
    expect(it_.priceNotes?.[0]).toBe('Looked at the first 50 of 209 results Kroger has for this search; 7 matched.')
  })
  it('nothing matched → not found, with the closest product and the reason', () => {
    const it_ = itemFromFind({ id: 'i1', quantity: 1, unit: 'loaf' }, { name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, {
      found: null, considered: 10, matchedCount: 0, errors: [],
      closest: { name: 'Whole Wheat Tortillas', price: 5.49, sizeText: '8 count', reason: 'It is a different product (tortilla).' },
    }, 'Kroger')
    expect(it_.notAvailable).toBe(true)
    expect(it_.lineTotal).toBe(0)
    expect(it_.notFoundReason).toBe('None of the 10 products Kroger returned is "whole wheat bread".')
    expect(it_.closestSeen?.name).toBe('Whole Wheat Tortillas')
  })
  it('a refused lookup is reported as "could not be checked", not as not carried', () => {
    const it_ = itemFromFind({ id: 'i1', quantity: 1, unit: 'dozen' }, req, { found: null, considered: 0, matchedCount: 0, errors: ['Kroger product search for "large eggs" HTTP 403: Access Denied'] }, 'Kroger')
    expect(it_.notFoundReason).toMatch(/could not be checked.*HTTP 403/)
  })
})

describe('applyCost', () => {
  it('3 lb pack for a 1 lb request: one pack, flagged as more than asked', () => {
    const it_ = item({ unitPrice: 14.99, pricedSize: { quantity: 3, unit: 'lb' } })
    applyCost(it_, { name: 'ground beef', quantity: 1, unit: 'lb' })
    expect(it_).toMatchObject({ lineTotal: 14.99, packages: 1, amountComparable: true })
    expect(it_.quantityNote).toMatch(/3 lb.*1 lb/)
  })
  it('unknown size: one package, flagged not comparable', () => {
    const it_ = item({ unitPrice: 2, pricedSize: null })
    applyCost(it_, { name: 'bread', quantity: 1, unit: 'loaf' })
    expect(it_).toMatchObject({ lineTotal: 2, amountComparable: false })
    expect(it_.quantityNote).toMatch(/size not stated/i)
  })
})

describe('totalBasis — how much of a total is an estimate', () => {
  const chosen = [
    { name: 'eggs', item: item({ provenance: 'api', lineTotal: 1.89 }) },
    { name: 'milk', item: item({ provenance: 'page_verified_unbound', confidence: 'estimated_with_source', lineTotal: 5.69 }) },
    { name: 'bread', item: item({ provenance: 'shopping_index', confidence: 'estimated_with_source', lineTotal: 3.69 }) },
    { name: 'bananas', item: item({ provenance: 'model_estimate', confidence: 'estimated', lineTotal: 0.59 }) },
    { name: 'beef', item: item({ provenance: 'model_estimate', confidence: 'estimated', lineTotal: 6.0 }) },
    { name: 'saffron', item: null },
  ]
  it('splits the amount and count by basis and lists what was not found', () => {
    const b = totalBasis(chosen)
    expect(b.store_api).toEqual({ amount: 1.89, count: 1 })
    expect(b.product_page).toEqual({ amount: 5.69, count: 1 })
    expect(b.shopping_listing).toEqual({ amount: 3.69, count: 1 })
    expect(b.ai_estimate).toEqual({ amount: 6.59, count: 2 })
    expect(b.notFound).toEqual(['saffron'])
  })
  it('says it in one sentence, estimates first', () => {
    const s = basisSentence(totalBasis(chosen))
    expect(s).toMatch(/^Of this subtotal: \$6\.59 \(2 items\) is AI estimates, not prices from a store; \$3\.69 \(1 item\) is Google Shopping listing prices/)
    expect(s).toMatch(/Not found at any store, so not in the total: saffron\.$/)
  })
  it('legacy items without provenance: real → store feed, anything else → estimate', () => {
    expect(basisOf({ confidence: 'real' })).toBe('store_api')
    expect(basisOf({ confidence: 'estimated_with_source' })).toBe('ai_estimate')
  })
})

describe('haversineMiles', () => {
  it('downtown Dallas to the Capitol Ave Kroger is about 2 miles', () => {
    const d = haversineMiles({ lat: 32.7767, lng: -96.797 }, { lat: 32.8065, lng: -96.789 })
    expect(d).toBeGreaterThan(1.9)
    expect(d).toBeLessThan(2.3)
  })
})

describe('planLimits — tier differences are listed, with the value in force', () => {
  it('free', () => {
    const l = planLimits('free', 3)
    expect(l.tier).toBe('free')
    expect(l.items.find(i => i.label.startsWith('Web searches'))).toEqual({ label: 'Web searches the AI may run per plan', free: '25', pro: '100', yours: '25' })
    expect(l.items.find(i => i.label.startsWith('Shopping plans'))).toMatchObject({ free: '3', pro: 'no limit', yours: '3' })
  })
  it('pro', () => {
    expect(planLimits('pro', 3).items.every(i => i.yours === i.pro)).toBe(true)
  })
})
