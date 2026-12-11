import { render, screen, fireEvent } from '@testing-library/react'
import PerStorePanels from './PerStorePanels'
import type { StorePlan, StoreItem } from '../types'

const mk = (o: Partial<StoreItem>): StoreItem => ({
  ingredientId: o.ingredientId!, name: o.name!, quantity: 1, unit: 'lb',
  unitPrice: o.unitPrice ?? 1, lineTotal: o.unitPrice ?? 1, confidence: o.confidence!,
  shopUrl: o.shopUrl!, isLoyaltyPrice: false, pricedSize: null, ...o,
})
const stores: StorePlan[] = [{
  storeName: 'H-E-B Plano', storeBanner: 'H-E-B', storeBannerNormalized: 'h-e-b',
  storeType: 'physical', priceSource: 'ai_estimated', subtotal: 0, estimatedTax: 0, grandTotal: 0,
  items: [
    mk({ ingredientId: '1', name: 'chicken', unitPrice: 4.98, confidence: 'real', provenance: 'store_page_verified', verifiedAt: Date.now(), shopUrl: 'https://heb.com/p/1', proofUrl: 'https://heb.com/p/1' }),
    mk({ ingredientId: '2', name: 'thyme', unitPrice: 2.5, confidence: 'estimated', provenance: 'model_estimate', shopUrl: 'https://www.heb.com/search?q=thyme' }),
    mk({ ingredientId: '3', name: 'butter', unitPrice: 3.99, confidence: 'estimated_with_source', provenance: 'page_verified_unbound', verifiedAt: Date.now(), shopUrl: 'https://heb.com/p/butter', proofUrl: 'https://heb.com/p/butter' }),
  ],
}]

it('honesty UI: verified vs online vs estimate render correct labels, subtexts, and links', () => {
  render(<PerStorePanels stores={stores} />)
  fireEvent.click(screen.getByText(/All Stores/i))      // expand section
  fireEvent.click(screen.getByText('H-E-B Plano'))       // expand store card

  expect(screen.getByText('Verified')).toBeInTheDocument()
  expect(screen.getByText('AI estimate')).toBeInTheDocument()
  expect(screen.getAllByText('Website price').length).toBeGreaterThanOrEqual(1)
  expect(screen.getByText(/AI estimate — not a price from the store/i)).toBeInTheDocument()
  expect(screen.getByText(/not confirmed for this store/i)).toBeInTheDocument()

  const links = screen.getAllByRole('link')
  const hrefs = links.map(a => a.getAttribute('href') ?? '')
  expect(hrefs).toContain('https://heb.com/p/1')                 // verified → product page
  expect(hrefs.some(h => h.includes('/search?q=thyme'))).toBe(true)  // estimate → search landing
})

it('a not-found item says why and shows the closest product seen; a found item shows what was matched', () => {
  const s: StorePlan[] = [{
    ...stores[0],
    items: [
      { ...mk({ ingredientId: '1', name: 'whole wheat bread', confidence: 'estimated', shopUrl: 'https://x' }), unitPrice: 0, lineTotal: 0, notAvailable: true,
        notFoundReason: 'None of the 10 products Kroger returned is "whole wheat bread".',
        closestSeen: { name: 'Mission Whole Wheat Tortillas', price: 5.49, sizeText: '8 count', reason: 'It is a different product (tortilla).' } },
      { ...mk({ ingredientId: '2', name: 'Kroger® Ground Beef 80/20, 3 lb', unitPrice: 14.99, confidence: 'real', provenance: 'api', shopUrl: 'https://kroger.com/p/b' }),
        sizeText: '3 lb', quantityNote: 'Pack is 3 lb; you asked for 1 lb.', matchNote: 'Matches "ground beef 80/20": the product name has ground, beef, 80/20.',
        priceNotes: ['Looked at the first 50 of 120 results Kroger has for this search; 9 matched.'] },
    ],
  }]
  render(<PerStorePanels stores={s} />)
  fireEvent.click(screen.getByText(/All Stores/i))
  fireEvent.click(screen.getByText('H-E-B Plano'))
  expect(screen.getByText('Not found')).toBeInTheDocument()
  expect(screen.getByText(/None of the 10 products Kroger returned/)).toBeInTheDocument()
  expect(screen.getByText('Mission Whole Wheat Tortillas')).toBeInTheDocument()
  expect(screen.getByText(/Pack is 3 lb; you asked for 1 lb\./)).toBeInTheDocument()
  expect(screen.getByText(/the product name has ground, beef, 80\/20/)).toBeInTheDocument()
  expect(screen.getByText(/first 50 of 120 results/)).toBeInTheDocument()
})
