/**
 * samplePlan — the fixed, invented plan shown on the public /demo page.
 *
 * Everything in here is made up: the four "Sample …" stores do not exist and
 * the prices were typed by hand, not read from any retailer. The page that
 * shows it says so. No request is made to build it: it is plain data, and the
 * totals are added up from the item prices below so they cannot drift apart.
 *
 * The shape is the app's own ShoppingPlan, so the real results components
 * render it unchanged, with their real labels ("Verified", "Website price",
 * "Google listing", "AI estimate", "Not found").
 *
 * Product links (shopUrl / proofUrl) are left out on purpose: the stores are
 * invented, so there is no page to open.
 */
import type {
  Candidate, Provenance, ShoppingPlan, StoreItem, StorePlan, WinnerResult, IngredientLine,
} from '../types'
import { TAX_RATE, round2 } from '../lib/planTotalsView'

interface Ask { id: string; name: string; quantity: number; unit: string }

/** The sample shopping list. */
export const SAMPLE_LIST: Ask[] = [
  { id: 'eggs', name: 'large eggs', quantity: 1, unit: 'dozen' },
  { id: 'bread', name: 'whole wheat bread', quantity: 1, unit: 'loaf' },
  { id: 'beef', name: 'ground beef 80/20', quantity: 1, unit: 'lb' },
  { id: 'milk', name: 'whole milk', quantity: 1, unit: 'gallon' },
  { id: 'bananas', name: 'bananas', quantity: 2, unit: 'lb' },
]

interface StoreDef {
  name: string
  distanceMiles: number
  /**
   * Internal source tag. It is never shown as a retailer name: a store tagged
   * 'kroger_api' is labelled "Live API" in the per-store panel, any other
   * "Web research + price check". Sample Market A uses it only to show the
   * "Live API" label.
   */
  priceSource: StorePlan['priceSource']
}

const STORE_A: StoreDef = { name: 'Sample Market A', distanceMiles: 1.2, priceSource: 'kroger_api' }
const STORE_B: StoreDef = { name: 'Sample Grocer B', distanceMiles: 2.4, priceSource: 'ai_estimated' }
const STORE_C: StoreDef = { name: 'Sample Foods C', distanceMiles: 3.1, priceSource: 'ai_estimated' }
const STORES = [STORE_A, STORE_B, STORE_C]

/** A store that was "found" but left out by the max-stores setting (shows the yellow box). */
const LEFT_OUT = 'Sample Co-op D'

interface Line {
  ask: Ask
  name: string
  unitPrice: number
  packages?: number
  provenance: Provenance
  size: { quantity: number; unit: string }
  sizeText: string
  matchNote: string
  quantityNote?: string
  priceNotes?: string[]
}

const BASE_FACTOR: Record<string, number> = { each: 1, lb: 453.592, oz: 28.3495, gal: 3785.41 }

const CONFIDENCE: Record<Provenance, StoreItem['confidence']> = {
  api: 'real',
  store_page_verified: 'real',
  page_verified_unbound: 'estimated_with_source',
  shopping_index: 'estimated_with_source',
  model_estimate: 'estimated',
}

function toItem(l: Line): StoreItem {
  const packages = l.packages ?? 1
  return {
    ingredientId: l.ask.id,
    name: l.name,
    quantity: l.ask.quantity,
    unit: l.ask.unit,
    unitPrice: l.unitPrice,
    lineTotal: round2(l.unitPrice * packages),
    confidence: CONFIDENCE[l.provenance],
    provenance: l.provenance,
    isLoyaltyPrice: false,
    pricedSize: l.size,
    sizeText: l.sizeText,
    packages,
    amountComparable: true,
    matchNote: l.matchNote,
    ...(l.quantityNote ? { quantityNote: l.quantityNote } : {}),
    ...(l.priceNotes ? { priceNotes: l.priceNotes } : {}),
  }
}

const [EGGS, BREAD, BEEF, MILK, BANANAS] = SAMPLE_LIST

const FEED_NOTE = ['Sample price, as if read from the store\'s own price feed.']
const PAGE_NOTE = ['Sample price, as if read from the store\'s product page. A website price is not confirmed for the store you would visit.']
const LISTING_NOTE = ['Sample price, as if taken from a Google Shopping listing with no product page to check it on.']

const ITEMS: Array<{ store: StoreDef; lines: Line[]; missing?: StoreItem[] }> = [
  {
    store: STORE_A,
    lines: [
      { ask: EGGS, name: 'Large Grade A Eggs', unitPrice: 2.49, provenance: 'api', size: { quantity: 12, unit: 'each' }, sizeText: '12 ct', matchNote: 'Matches "large eggs": the product name has large, egg.', priceNotes: FEED_NOTE },
      { ask: MILK, name: 'Whole Milk', unitPrice: 3.29, provenance: 'api', size: { quantity: 1, unit: 'gal' }, sizeText: '1 gal', matchNote: 'Matches "whole milk": the product name has whole, milk.', priceNotes: FEED_NOTE },
      { ask: BREAD, name: '100% Whole Wheat Bread', unitPrice: 3.99, provenance: 'api', size: { quantity: 20, unit: 'oz' }, sizeText: '20 oz loaf', matchNote: 'Matches "whole wheat bread": the product name has whole, wheat, bread.', priceNotes: FEED_NOTE },
      { ask: BANANAS, name: 'Bananas', unitPrice: 0.59, packages: 2, provenance: 'api', size: { quantity: 1, unit: 'lb' }, sizeText: 'per lb', matchNote: 'Matches "bananas": the product name has banana.', quantityNote: '2 × 1 lb to cover 2 lb.', priceNotes: FEED_NOTE },
      { ask: BEEF, name: 'Ground Beef 80% Lean / 20% Fat', unitPrice: 6.99, provenance: 'api', size: { quantity: 1, unit: 'lb' }, sizeText: '16 oz', matchNote: 'Matches "ground beef 80/20": the product name has ground, beef, 80, 20.', priceNotes: FEED_NOTE },
    ],
  },
  {
    store: STORE_B,
    lines: [
      { ask: EGGS, name: 'Grade A Large White Eggs', unitPrice: 2.79, provenance: 'page_verified_unbound', size: { quantity: 12, unit: 'each' }, sizeText: '12 count', matchNote: 'Matches "large eggs": the product name has large, egg.', priceNotes: PAGE_NOTE },
      { ask: MILK, name: 'Vitamin D Whole Milk', unitPrice: 3.49, provenance: 'page_verified_unbound', size: { quantity: 1, unit: 'gal' }, sizeText: 'Gallon', matchNote: 'Matches "whole milk": the product name has whole, milk.', priceNotes: PAGE_NOTE },
      { ask: BREAD, name: 'Whole Wheat Sandwich Bread', unitPrice: 3.49, provenance: 'page_verified_unbound', size: { quantity: 20, unit: 'oz' }, sizeText: '20 oz', matchNote: 'Matches "whole wheat bread": the product name has whole, wheat, bread.', priceNotes: PAGE_NOTE },
      { ask: BANANAS, name: 'Fresh Bananas', unitPrice: 0.65, packages: 2, provenance: 'page_verified_unbound', size: { quantity: 1, unit: 'lb' }, sizeText: 'per lb', matchNote: 'Matches "bananas": the product name has banana.', quantityNote: '2 × 1 lb to cover 2 lb.', priceNotes: PAGE_NOTE },
      { ask: BEEF, name: '80/20 Ground Beef', unitPrice: 6.79, provenance: 'page_verified_unbound', size: { quantity: 1, unit: 'lb' }, sizeText: '1 lb', matchNote: 'Matches "ground beef 80/20": the product name has ground, beef, 80/20.', priceNotes: PAGE_NOTE },
    ],
  },
  {
    store: STORE_C,
    lines: [
      { ask: EGGS, name: 'Large Eggs, Dozen', unitPrice: 2.99, provenance: 'page_verified_unbound', size: { quantity: 12, unit: 'each' }, sizeText: '1 dozen', matchNote: 'Matches "large eggs": the product name has large, egg.', priceNotes: PAGE_NOTE },
      { ask: MILK, name: 'Whole Milk, Half Gallon', unitPrice: 1.89, packages: 2, provenance: 'page_verified_unbound', size: { quantity: 0.5, unit: 'gal' }, sizeText: '1/2 gal', matchNote: 'Matches "whole milk": the product name has whole, milk.', quantityNote: '2 × 0.5 gal to cover 1 gallon.', priceNotes: PAGE_NOTE },
      { ask: BANANAS, name: 'Bananas', unitPrice: 0.69, packages: 2, provenance: 'shopping_index', size: { quantity: 1, unit: 'lb' }, sizeText: 'per lb', matchNote: 'Matches "bananas": the product name has banana.', quantityNote: '2 × 1 lb to cover 2 lb.', priceNotes: LISTING_NOTE },
      { ask: BEEF, name: 'Ground Beef 80/20', unitPrice: 6.25, provenance: 'model_estimate', size: { quantity: 1, unit: 'lb' }, sizeText: '1 lb', matchNote: 'AI estimate. The AI named "Ground Beef 80/20" for "ground beef 80/20"; neither the product nor the price was read from a store page.' },
    ],
    missing: [{
      ingredientId: BREAD.id, name: BREAD.name, quantity: BREAD.quantity, unit: BREAD.unit,
      unitPrice: 0, lineTotal: 0, confidence: 'estimated', isLoyaltyPrice: false, notAvailable: true,
      notFoundReason: 'None of the 8 products Sample Foods C listed is "whole wheat bread".',
      closestSeen: { name: 'Whole Wheat Tortillas', price: 2.99, sizeText: '8 count', reason: 'It is a different product (tortilla).' },
    }],
  },
]

/** Which store wins each list line (the cheapest matching product for the amount asked). */
const WINNING_STORE: Record<string, StoreDef> = {
  eggs: STORE_A, milk: STORE_A, bread: STORE_B, bananas: STORE_A, beef: STORE_C,
}

function candidate(store: StoreDef, item: StoreItem): Candidate {
  const size = item.pricedSize ?? null
  const factor = size ? BASE_FACTOR[size.unit] : undefined
  return {
    storeName: store.name,
    storeBanner: store.name,
    distanceMiles: store.distanceMiles,
    item,
    parsedSize: size,
    pricePerBase: size && factor ? item.unitPrice / (size.quantity * factor) : null,
    ...(item.notAvailable ? { excludeReason: 'not_available' as const } : {}),
  }
}

function buildStores(): StorePlan[] {
  return ITEMS.map(({ store, lines, missing }) => {
    // Keep each store's rows in list order, found or not.
    const found = lines.map(toItem)
    const items = SAMPLE_LIST
      .map(a => found.find(i => i.ingredientId === a.id) ?? (missing ?? []).find(i => i.ingredientId === a.id))
      .filter((i): i is StoreItem => !!i)
    const subtotal = round2(items.reduce((s, i) => s + i.lineTotal, 0))
    const estimatedTax = round2(subtotal * TAX_RATE)
    return {
      storeName: store.name,
      storeBanner: store.name,
      distanceMiles: store.distanceMiles,
      storeType: 'physical',
      priceSource: store.priceSource,
      items,
      subtotal,
      estimatedTax,
      grandTotal: round2(subtotal + estimatedTax),
    }
  })
}

function buildWinners(stores: StorePlan[]): WinnerResult[] {
  return SAMPLE_LIST.map(ask => {
    const all = stores.map((s, idx) => {
      const item = s.items.find(i => i.ingredientId === ask.id)
      return item ? candidate(STORES[idx], item) : null
    }).filter((c): c is Candidate => !!c)
    const eligible = all.filter(c => !c.item.notAvailable)
    const winner = eligible.find(c => c.storeName === WINNING_STORE[ask.id].name) ?? null
    return {
      spec: { id: ask.id, sourceText: ask.name, displayName: ask.name, brand: null, brandLocked: false, quantity: ask.quantity, unit: ask.unit },
      winner,
      eligibleCandidates: eligible,
      allCandidates: all,
      requested: { name: ask.name, quantity: ask.quantity, unit: ask.unit },
    }
  })
}

export function buildSamplePlan(): ShoppingPlan {
  const stores = buildStores()
  const winners = buildWinners(stores)
  const subtotal = round2(winners.reduce((s, w) => s + (w.winner?.item.lineTotal ?? 0), 0))
  const estimatedTax = round2(subtotal * TAX_RATE)
  const priced = stores.flatMap(s => s.items).filter(i => !i.notAvailable)
  const confirmed = priced.filter(i => i.provenance === 'api').length
  const ingredients: IngredientLine[] = SAMPLE_LIST.map(a => ({ id: a.id, name: a.name, quantity: a.quantity, unit: a.unit, category: '', sources: [] }))

  return {
    id: 'sample-plan',
    generatedAt: '2026-12-11T00:00:00Z',
    meta: {
      location: { lat: 0, lng: 0, label: 'Sampleville' },
      // 'ai_estimated' for all three so the strategy report names no real retailer.
      storesQueried: STORES.map(s => ({ name: s.name, source: 'ai_estimated' as const })),
      modelUsed: 'sample data, no AI call',
      budgetMode: 'calculate',
      limits: {
        tier: 'free',
        items: [
          { label: 'Shopping plans per month', free: '3', pro: 'no limit', yours: '3' },
          { label: 'Web searches the AI may run per plan', free: '25', pro: '100', yours: '25' },
          { label: 'Other-store prices checked against store pages per plan', free: '50', pro: 'no limit', yours: '50' },
        ],
      },
    },
    ingredients,
    stores,
    summary: {
      subtotal,
      estimatedTax,
      total: round2(subtotal + estimatedTax),
      realPriceCount: confirmed,
      estimatedPriceCount: priced.length - confirmed,
      narrative: 'Sample plan with made-up stores and prices. It shows how a real result reads: every price says where it came from, and an AI estimate is never passed off as a store price.',
      taxAssumption: {
        rate: TAX_RATE,
        note: 'Tax is an assumption: a flat 8.25% applied to every item, not looked up for your address or per item.',
      },
      storesNotShown: [{
        storeName: LEFT_OUT,
        reason: 'Found by the web research, but your "max stores" setting is 3 and 3 stores were already included. Raise "max stores" to compare it.',
      }],
    },
    winners,
  }
}

export const SAMPLE_PLAN: ShoppingPlan = buildSamplePlan()
