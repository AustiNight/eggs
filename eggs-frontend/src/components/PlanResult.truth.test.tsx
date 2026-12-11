import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import PlanResult from './PlanResult'
import type { ShoppingPlan, StoreItem, Candidate, WinnerResult } from '../types'

const item = (o: Partial<StoreItem>): StoreItem => ({
  ingredientId: 'x', name: 'x', quantity: 1, unit: 'each', unitPrice: 1, lineTotal: 1, confidence: 'real',
  shopUrl: 'https://store.example/p/1', isLoyaltyPrice: false, pricedSize: null, ...o,
})
const cand = (storeName: string, o: Partial<StoreItem>): Candidate => ({ storeName, storeBanner: storeName, distanceMiles: 2.1, item: item(o), parsedSize: null, pricePerBase: 1 })
const win = (id: string, name: string, quantity: number, unit: string, winner: Candidate | null, all: Candidate[] = []): WinnerResult => ({
  spec: { id, sourceText: name, displayName: name, brand: null, brandLocked: false, quantity, unit: 'l' },
  winner, eligibleCandidates: [], allCandidates: winner ? [winner, ...all] : all,
  requested: { name, quantity, unit },
})

const eggs = cand('Kroger', {
  ingredientId: 'eggs', name: 'Kroger® Grade A Large White Eggs', unitPrice: 1.89, lineTotal: 1.89, provenance: 'api',
  pricedSize: { quantity: 12, unit: 'each' }, sizeText: '12 ct', packages: 1, amountComparable: true,
  matchNote: 'Matches "large eggs": the product name has large, egg.',
})
const beef = cand('Tom Thumb', {
  ingredientId: 'beef', name: 'Ground Beef 80/20', unitPrice: 6, lineTotal: 6, confidence: 'estimated', provenance: 'model_estimate',
  matchNote: 'AI estimate. The AI named "Ground Beef 80/20" for "ground beef 80/20"; neither the product nor the price was read from a store page.',
})
const breadMissing = cand('Kroger', {
  ingredientId: 'bread', name: 'whole wheat bread', unitPrice: 0, lineTotal: 0, notAvailable: true, confidence: 'estimated',
  notFoundReason: 'None of the 10 products Kroger returned is "whole wheat bread".',
  closestSeen: { name: 'Mission Whole Wheat Tortillas', price: 5.49, sizeText: '8 count', reason: 'It is a different product (tortilla).' },
})

const plan: ShoppingPlan = {
  id: 'p1', generatedAt: '2026-12-11T00:00:00Z',
  meta: {
    location: { lat: 32.78, lng: -96.8 }, storesQueried: [{ name: 'Kroger', source: 'kroger_api' }], modelUsed: 'm', budgetMode: 'calculate',
    limits: { tier: 'free', items: [{ label: 'Web searches the AI may run per plan', free: '25', pro: '100', yours: '25' }] },
  },
  ingredients: [],
  stores: [],
  summary: {
    subtotal: 7.89, estimatedTax: 0.65, total: 8.54, realPriceCount: 1, estimatedPriceCount: 1,
    taxAssumption: { rate: 0.0825, note: 'Tax is an assumption: a flat 8.25% applied to every item.' },
    storesNotShown: [{ storeName: 'Aldi - Ross Ave', reason: 'Found by the web research, but your "max stores" setting is 2.' }],
    notices: ['Free plan limit: 50 other-store prices are checked against store pages per search.'],
  },
  winners: [
    win('milk', 'whole milk', 1, 'gallon', null),
    win('eggs', 'large eggs', 1, 'dozen', eggs),
    win('beef', 'ground beef 80/20', 1, 'lb', beef),
    win('bread', 'whole wheat bread', 1, 'loaf', null, [breadMissing]),
  ],
}

const show = () => render(<MemoryRouter><PlanResult plan={plan} onReset={() => {}} /></MemoryRouter>)

describe('PlanResult — what the shopper is told about the prices', () => {
  it('shows the amount the shopper asked for, not the resolver\'s unit', () => {
    show()
    expect(screen.getByText('1 gallon')).toBeInTheDocument()
    expect(screen.getByText('1 loaf')).toBeInTheDocument()
    expect(screen.queryByText('1 l')).not.toBeInTheDocument()
  })

  it('states under the total how much of it is AI estimates, and flags it in the headline', () => {
    show()
    const basis = screen.getByTestId('total-basis')
    expect(basis).toHaveTextContent('This total includes prices that are not confirmed')
    expect(basis).toHaveTextContent('$6.00 is AI estimates, not prices from a store (1 item)')
    expect(basis).toHaveTextContent('$1.89 is from store price feeds (1 item)')
    expect(basis).toHaveTextContent('Not found at any store, so not in the total: whole milk, whole wheat bread')
    expect(screen.getByTestId('hero-estimate-flag')).toHaveTextContent('1 of 4 items in it is priced from an estimate or unchecked listing.')
    expect(screen.getByText(/part estimated/i)).toBeInTheDocument()
  })

  it('labels an estimate that won a slot, on its row', () => {
    show()
    expect(screen.getByText('AI estimate')).toBeInTheDocument()
    expect(screen.getByText(/neither the product nor the price was read from a store page/)).toBeInTheDocument()
  })

  it('shows what was matched and why', () => {
    show()
    expect(screen.getByText('→ Kroger® Grade A Large White Eggs')).toBeInTheDocument()
    expect(screen.getByText('12 ct')).toBeInTheDocument()
    expect(screen.getByText(/the product name has large, egg/)).toBeInTheDocument()
  })

  it('an item found nowhere says so, with each store\'s reason and the closest product seen', () => {
    show()
    expect(screen.getAllByText('Not found at any store').length).toBe(2)
    expect(screen.getByText(/None of the 10 products Kroger returned/)).toBeInTheDocument()
    expect(screen.getByText('Mission Whole Wheat Tortillas')).toBeInTheDocument()
  })

  it('names stores left out by "max stores", shows applied limits and the tier limits table, and labels tax as an assumption', () => {
    show()
    expect(screen.getByTestId('stores-not-shown')).toHaveTextContent('Aldi - Ross Ave')
    expect(screen.getByTestId('stores-not-shown')).toHaveTextContent('"max stores" setting is 2')
    expect(screen.getByTestId('plan-notices')).toHaveTextContent('Free plan limit: 50')
    const limits = screen.getByTestId('plan-limits')
    expect(limits).toHaveTextContent('Limits on this search (free account)')
    expect(limits).toHaveTextContent('Web searches the AI may run per plan')
    expect(screen.getByTestId('tax-assumption')).toHaveTextContent('Tax is an assumption')
  })
})
