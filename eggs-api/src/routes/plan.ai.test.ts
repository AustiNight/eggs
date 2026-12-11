/**
 * M5 — AI adapter pricedSize extension
 *
 * Tests the `validateAndNormalizeAiItems` pure helper extracted from
 * `searchNonApiStores`. We test the helper directly to avoid mocking the
 * Anthropic SDK.
 *
 * Design choices documented below:
 *   - Scenario 5 (invalid unit): pricedSize is nulled and confidence is
 *     downgraded to 'estimated' (same path as missing pricedSize). We do NOT
 *     throw — a single bad unit should not drop the entire item.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { validateAndNormalizeAiItems, applyDiscoveryResult, sizeFromTitle, downgradeUnverified, coerceToolStores, searchNonApiStores, computeLineTotal } from './plan.js'
import { extractContent } from '../providers/anthropic.js'
import type { CompletionResult, ModelProvider } from '../providers/index.js'
import type { StoreItem, StoreIdentity } from '../types/index.js'
import type { DiscoveredPrice } from '../lib/price-discovery.js'

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Shared raw-item factory ───────────────────────────────────────────────────

function makeRawItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ingredientId: 'ing-1',
    name: 'chicken breast',
    sku: '0001234',
    quantity: 2,
    unit: 'lb',
    unitPrice: 4.99,
    lineTotal: 9.98,
    confidence: 'real',
    shopUrl: 'https://example.com/product',
    proofUrl: 'https://www.wholefoods.com/products/chicken-breast',
    isLoyaltyPrice: false,
    nonMemberPrice: null,
    pricedSize: { quantity: 2.5, unit: 'lb' },
    ...overrides,
  }
}

// ── Scenario 1 ────────────────────────────────────────────────────────────────
// All items have valid pricedSize + confidence: 'real' → pricedSize preserved,
// confidence unchanged.

describe('validateAndNormalizeAiItems — scenario 1: real confidence with valid pricedSize', () => {
  it('preserves pricedSize and confidence unchanged', () => {
    const raw = [makeRawItem()]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    const item = result[0]
    expect(item.confidence).toBe('real')
    expect(item.pricedSize).toEqual({ quantity: 2.5, unit: 'lb' })
    expect(item.name).toBe('chicken breast')
    expect(item.unitPrice).toBe(4.99)
  })

  it('handles multiple items all with valid pricedSize', () => {
    const raw = [
      makeRawItem({ ingredientId: 'ing-1', name: 'chicken breast', pricedSize: { quantity: 2.5, unit: 'lb' }, confidence: 'real' }),
      makeRawItem({ ingredientId: 'ing-2', name: 'whole milk', unit: 'gal', pricedSize: { quantity: 1, unit: 'gal' }, confidence: 'real' }),
    ]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(2)
    expect(result[0].pricedSize).toEqual({ quantity: 2.5, unit: 'lb' })
    expect(result[0].confidence).toBe('real')
    expect(result[1].pricedSize).toEqual({ quantity: 1, unit: 'gal' })
    expect(result[1].confidence).toBe('real')
  })
})

// ── Scenario 2 ────────────────────────────────────────────────────────────────
// pricedSize: null + confidence: 'estimated' → null pricedSize preserved,
// confidence unchanged.

describe('validateAndNormalizeAiItems — scenario 2: estimated confidence with null pricedSize', () => {
  it('keeps pricedSize null and leaves confidence as estimated', () => {
    const raw = [makeRawItem({ pricedSize: null, confidence: 'estimated', proofUrl: null })]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    const item = result[0]
    expect(item.pricedSize).toBeNull()
    expect(item.confidence).toBe('estimated')
  })
})

// ── Scenario 3 ────────────────────────────────────────────────────────────────
// pricedSize: null + confidence: 'real' → downgraded to 'estimated', warning logged.

describe('validateAndNormalizeAiItems — scenario 3: real confidence with missing pricedSize → downgrade', () => {
  it('downgrades confidence to estimated and logs a warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const raw = [makeRawItem({ pricedSize: null, confidence: 'real' })]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    const item = result[0]
    expect(item.confidence).toBe('estimated')
    expect(item.pricedSize).toBeNull()

    expect(warnSpy).toHaveBeenCalledOnce()
    expect(warnSpy.mock.calls[0][0]).toMatch(/downgrading.*chicken breast.*real.*estimated/)
  })
})

// ── Scenario 4 ────────────────────────────────────────────────────────────────
// pricedSize: null + confidence: 'estimated_with_source' → downgraded to 'estimated'.

describe('validateAndNormalizeAiItems — scenario 4: estimated_with_source with null pricedSize → downgrade', () => {
  it('downgrades estimated_with_source to estimated when pricedSize is missing', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const raw = [makeRawItem({ pricedSize: null, confidence: 'estimated_with_source' })]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    const item = result[0]
    expect(item.confidence).toBe('estimated')
    expect(item.pricedSize).toBeNull()

    expect(warnSpy).toHaveBeenCalledOnce()
    expect(warnSpy.mock.calls[0][0]).toMatch(/downgrading.*chicken breast.*estimated_with_source.*estimated/)
  })
})

// ── Scenario 5 ────────────────────────────────────────────────────────────────
// pricedSize present but unit is not a CanonicalUnit (e.g. 'invalid').
// Design choice: pricedSize is nulled (invalid unit = unknown size) and since
// pricedSize ends up null on a 'real' item, confidence is downgraded to
// 'estimated'. We do NOT throw — one bad unit should not kill the item.

describe('validateAndNormalizeAiItems — scenario 5: invalid pricedSize unit → null + downgrade', () => {
  it('nulls pricedSize and downgrades confidence for an unknown unit', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const raw = [makeRawItem({ pricedSize: { quantity: 32, unit: 'invalid' }, confidence: 'real' })]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    const item = result[0]
    expect(item.pricedSize).toBeNull()
    expect(item.confidence).toBe('estimated')

    // Two warnings: one for unknown unit, one for confidence downgrade.
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy.mock.calls[0][0]).toMatch(/unknown pricedSize\.unit.*invalid/)
    expect(warnSpy.mock.calls[1][0]).toMatch(/downgrading.*chicken breast.*real.*estimated/)
  })

  it('nulls pricedSize for unknown unit but leaves confidence alone when already estimated', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const raw = [makeRawItem({ pricedSize: { quantity: 32, unit: 'tbsp' }, confidence: 'estimated' })]
    const result = validateAndNormalizeAiItems(raw)

    const item = result[0]
    expect(item.pricedSize).toBeNull()
    // Already 'estimated' — no further downgrade, only the unit warning.
    expect(item.confidence).toBe('estimated')
    expect(warnSpy).toHaveBeenCalledOnce()
    expect(warnSpy.mock.calls[0][0]).toMatch(/unknown pricedSize\.unit.*tbsp/)
  })
})

// ── Scenario 6 ────────────────────────────────────────────────────────────────
// Non-object elements (string, null, number) are skipped with a warning and
// filtered out; valid object items are returned normally.

describe('validateAndNormalizeAiItems — scenario 6: non-object items are skipped', () => {
  it('filters out non-object elements and logs a warning for each', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const raw = [makeRawItem(), 'not an object', null, 42]
    const result = validateAndNormalizeAiItems(raw)

    expect(result).toHaveLength(1)
    expect(result[0].name).toBe('chicken breast')

    // One warning per non-object element (string, null, number = 3).
    expect(warnSpy).toHaveBeenCalledTimes(3)
    expect(warnSpy.mock.calls[0][0]).toMatch(/skipping non-object item/)
    expect(warnSpy.mock.calls[1][0]).toMatch(/skipping non-object item/)
    expect(warnSpy.mock.calls[2][0]).toMatch(/skipping non-object item/)
  })
})

// ── Additional edge cases ─────────────────────────────────────────────────────

describe('validateAndNormalizeAiItems — edge cases', () => {
  it('returns empty array for empty input', () => {
    expect(validateAndNormalizeAiItems([])).toEqual([])
  })

  it('accepts all canonical units without warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const canonicalUnits = ['g', 'kg', 'ml', 'l', 'oz', 'lb', 'fl_oz', 'cup', 'pt', 'qt', 'gal', 'each', 'dozen', 'bunch', 'head', 'clove', 'pinch'] as const

    for (const unit of canonicalUnits) {
      const raw = [makeRawItem({ pricedSize: { quantity: 1, unit }, confidence: 'real' })]
      const result = validateAndNormalizeAiItems(raw)
      expect(result[0].pricedSize?.unit).toBe(unit)
    }

    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('passes through non-pricedSize fields unchanged', () => {
    const raw = [makeRawItem({
      pricedSize: { quantity: 64, unit: 'fl_oz' },
      confidence: 'estimated_with_source',
      sku: 'SKU-999',
      unitPrice: 3.49,
      lineTotal: 6.98,
      isLoyaltyPrice: true,
      nonMemberPrice: 4.29,
    })]
    const result = validateAndNormalizeAiItems(raw)
    const item = result[0]

    expect(item.sku).toBe('SKU-999')
    expect(item.unitPrice).toBe(3.49)
    expect(item.lineTotal).toBe(6.98)
    expect(item.isLoyaltyPrice).toBe(true)
    expect(item.nonMemberPrice).toBe(4.29)
    expect(item.pricedSize).toEqual({ quantity: 64, unit: 'fl_oz' })
    expect(item.confidence).toBe('estimated_with_source')
  })
})

// ── WS1: discovery-result mapping + honesty downgrade helpers ─────────────────
const baseItem = (): StoreItem => ({
  ingredientId: 'i1', name: 'chicken breast', quantity: 2, unit: 'lb',
  unitPrice: 5.99, lineTotal: 11.98, confidence: 'real',
  shopUrl: 'https://x', isLoyaltyPrice: false, pricedSize: { quantity: 1, unit: 'lb' },
})
const wsStore: StoreIdentity = { banner: 'H-E-B', bannerNormalized: 'h-e-b', storeName: 'H-E-B Plano', retailerStoreId: '790' }
const ing = { quantity: 2, unit: 'lb' }

describe('applyDiscoveryResult', () => {
  it('store_page_verified → confidence real, proofUrl set, provenance + verifiedStoreId carried, lineTotal recomputed', () => {
    const d: DiscoveredPrice = { unitPrice: 4.98, productTitle: 'HEB Chicken', productUrl: 'https://heb.com/p/1', provenance: 'store_page_verified', verifiedAt: 123, notes: [], verifiedStoreId: '790' }
    const item = applyDiscoveryResult(baseItem(), d, wsStore, ing)
    expect(item).toMatchObject({ unitPrice: 4.98, confidence: 'real', provenance: 'store_page_verified', proofUrl: 'https://heb.com/p/1', shopUrl: 'https://heb.com/p/1', verifiedStoreId: '790', verifiedAt: 123 })
    expect(item.lineTotal).toBeGreaterThan(0)
  })
  it('page_verified_unbound → estimated_with_source, product link kept, no verifiedStoreId', () => {
    const d: DiscoveredPrice = { unitPrice: 4.98, productTitle: 'HEB', productUrl: 'https://heb.com/p/1', provenance: 'page_verified_unbound', verifiedAt: 123, notes: [] }
    const item = applyDiscoveryResult(baseItem(), d, wsStore, ing)
    expect(item.confidence).toBe('estimated_with_source')
    expect(item.shopUrl).toBe('https://heb.com/p/1')
    expect(item.provenance).toBe('page_verified_unbound')
    expect(item.verifiedStoreId).toBeUndefined()
  })
  it('shopping_index → estimated_with_source, NO proofUrl, search-landing shopUrl', () => {
    const d: DiscoveredPrice = { unitPrice: 4.98, productTitle: 'HEB', productUrl: null, provenance: 'shopping_index', verifiedAt: 123, notes: [] }
    const item = applyDiscoveryResult(baseItem(), d, wsStore, ing)
    expect(item.confidence).toBe('estimated_with_source')
    expect(item.proofUrl).toBeUndefined()
    expect(item.shopUrl).toContain('heb.com')
  })
})

describe('downgradeUnverified', () => {
  it('unverified LLM item → estimated + model_estimate + search-landing shopUrl, no proofUrl', () => {
    const item = downgradeUnverified({ ...baseItem(), proofUrl: 'https://stale' }, 'H-E-B', 'chicken breast')
    expect(item.confidence).toBe('estimated')
    expect(item.provenance).toBe('model_estimate')
    expect(item.proofUrl).toBeUndefined()
    expect(item.shopUrl).toContain('heb.com')
  })
})

import { dropApiCoveredAiStores } from './plan'

describe('dropApiCoveredAiStores', () => {
  const mk = (storeBanner: string) => ({ storeBanner } as any)
  it('drops an AI store whose banner matches an API-covered banner exactly', () => {
    const out = dropApiCoveredAiStores([mk('Kroger'), mk('Target')], ['Kroger', 'Walmart'])
    expect(out.map(s => s.storeBanner)).toEqual(['Target'])
  })
  it('drops banner-family prefixes (Kroger Marketplace, Walmart Neighborhood Market)', () => {
    const out = dropApiCoveredAiStores(
      [mk('Kroger Marketplace'), mk('Walmart Neighborhood Market'), mk('H-E-B')],
      ['Kroger', 'Walmart'],
    )
    expect(out.map(s => s.storeBanner)).toEqual(['H-E-B'])
  })
  it('keeps unrelated stores and is case/punctuation-insensitive', () => {
    const out = dropApiCoveredAiStores([mk('kroger'), mk('Tom Thumb')], ['Kroger'])
    expect(out.map(s => s.storeBanner)).toEqual(['Tom Thumb'])
  })
  it('no API stores → keeps everything', () => {
    const out = dropApiCoveredAiStores([mk('Kroger'), mk('Aldi')], [])
    expect(out).toHaveLength(2)
  })
})

describe('applyDiscoveryResult — name and size come from the product that was priced', () => {
  it('replaces the LLM item name and package size with the discovered product title and its size', () => {
    // LLM described a 1 lb pack; discovery priced a different 10 oz product.
    const d: DiscoveredPrice = { unitPrice: 4.98, productTitle: 'H-E-B Organics Chunk Chicken Breast 10 oz', productUrl: 'https://heb.com/p/1', provenance: 'page_verified_unbound', verifiedAt: 123, notes: [] }
    const item = applyDiscoveryResult(baseItem(), d, wsStore, ing)
    expect(item.name).toBe('H-E-B Organics Chunk Chicken Breast 10 oz')
    expect(item.pricedSize).toEqual({ quantity: 10, unit: 'oz' })
    // 2 lb needed = 32 oz → 4 × 10 oz packs, not 2 × the LLM's 1 lb pack
    expect(item.lineTotal).toBe(19.92)
  })
  it('leaves size unknown (null) rather than keeping the LLM size when the title has none', () => {
    const d: DiscoveredPrice = { unitPrice: 4.98, productTitle: 'HEB Chicken Breast', productUrl: null, provenance: 'shopping_index', verifiedAt: 123, notes: [] }
    const item = applyDiscoveryResult(baseItem(), d, wsStore, ing)
    expect(item.name).toBe('HEB Chicken Breast')
    expect(item.pricedSize).toBeNull()
    expect(item.lineTotal).toBe(4.98)
  })
})

describe('sizeFromTitle', () => {
  it('reads the stated package size from a product title', () => {
    expect(sizeFromTitle('H-E-B Organics Chunk Chicken Breast 10 oz')).toEqual({ quantity: 10, unit: 'oz' })
    expect(sizeFromTitle('Great Value Whole Milk, 1 gal')).toEqual({ quantity: 1, unit: 'gal' })
    expect(sizeFromTitle('Simply Orange Juice 52 fl oz Bottle')).toEqual({ quantity: 52, unit: 'fl_oz' })
    expect(sizeFromTitle('Kerrygold Butter 8oz')).toEqual({ quantity: 8, unit: 'oz' })
  })
  it('returns null when the title states no size', () => {
    expect(sizeFromTitle('HEB Chicken Breast')).toBeNull()
    expect(sizeFromTitle('2% Reduced Fat Milk')).toBeNull()
  })
})


// ── Live failure 2026-12-11: pass 2 sent `stores` as one JSON string ─────────
// Plan 7a2fc829: "Web research crashed: rawStores.map is not a function".
// Worker log: "record_shopping_plan returned 7344 stores" (a string's length).

describe('coerceToolStores', () => {
  const store = { storeName: 'Tom Thumb', storeBanner: 'Tom Thumb', items: [] }
  it('passes a real array through', () => {
    expect(coerceToolStores({ stores: [store] })).toEqual({ stores: [store] })
  })
  it('parses stores sent as a JSON-encoded string', () => {
    expect(coerceToolStores({ stores: JSON.stringify([store]) })).toEqual({ stores: [store] })
  })
  it('parses a JSON string that wraps the list in { stores }', () => {
    expect(coerceToolStores({ stores: JSON.stringify({ stores: [store] }) })).toEqual({ stores: [store] })
  })
  it('reports the full text when the string is not JSON', () => {
    const r = coerceToolStores({ stores: 'Tom Thumb, Sprouts' })
    expect(r.stores).toEqual([])
    expect(r.problem).toContain('not valid JSON')
    expect(r.problem).toContain('Tom Thumb, Sprouts')
  })
  it('reports a missing stores field and a non-list value', () => {
    expect(coerceToolStores({}).problem).toContain('no "stores" field')
    expect(coerceToolStores(null).problem).toContain('no "stores" field')
    expect(coerceToolStores({ stores: 7 }).problem).toContain('number')
  })
})

describe('searchNonApiStores — pass 2 sends stores as a JSON string', () => {
  const researchText = 'Store: Tom Thumb\n' + '- ing-1 | Large Eggs 12 ct | $3.49 | https://www.tomthumb.com/p/eggs | FETCHED:yes\n'.repeat(3)
  const storeJson = [{
    storeName: 'Tom Thumb', storeBanner: 'Tom Thumb', storeType: 'physical', priceSource: 'ai_estimated',
    items: [{ ingredientId: 'ing-1', name: 'Large Eggs 12 ct', quantity: 1, unit: 'dozen', unitPrice: 3.49, lineTotal: 3.49,
      confidence: 'real', proofUrl: 'https://www.tomthumb.com/p/eggs', isLoyaltyPrice: false, pricedSize: { quantity: 1, unit: 'dozen' } }],
    subtotal: 3.49, estimatedTax: 0.29, grandTotal: 3.78,
  }]
  function fakeProvider(pass2Stores: unknown): ModelProvider {
    let call = 0
    return {
      async complete(): Promise<CompletionResult> {
        call++
        if (call === 1) {
          return {
            content: researchText, model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end_turn',
            citations: [{ url: 'https://www.tomthumb.com/p/eggs' }],
            serverTools: { webSearches: 2, webFetches: 1, errors: ['web_fetch: url_not_accessible'] },
          }
        }
        return {
          content: '', model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'tool_use',
          toolCalls: [{ id: 't1', name: 'record_shopping_plan', input: { stores: pass2Stores } }],
        }
      },
    }
  }
  const ingredients = [{ id: 'ing-1', name: 'large eggs', quantity: 1, unit: 'dozen' }] as never
  const body = { location: { lat: 32.78, lng: -96.8 }, settings: { radiusMiles: 10, maxStores: 3, includeDelivery: false } } as never

  it('returns the stores instead of crashing, and reports what the research did', async () => {
    const r = await searchNonApiStores(ingredients, body, null, fakeProvider(JSON.stringify(storeJson)) as never, ['Kroger', 'Walmart'])
    expect(r.pass1Failed).toBe(false)
    expect(r.pass2Failed).toBe(false)
    expect(r.stores.map(s => s.storeBanner)).toEqual(['Tom Thumb'])
    expect(r.stores[0].items[0].unitPrice).toBe(3.49)
    expect(r.research).toEqual({
      stopReason: 'end_turn', textChars: researchText.length, webSearches: 2, webFetches: 1, sources: 1,
      toolErrors: ['web_fetch: url_not_accessible'],
    })
  })

  it('an unreadable plan is a pass-2 failure with the real reason, not a pass-1 crash', async () => {
    const r = await searchNonApiStores(ingredients, body, null, fakeProvider('not json at all') as never, [])
    expect(r.stores).toEqual([])
    expect(r.pass1Failed).toBe(false)
    expect(r.pass2Failed).toBe(true)
    expect(r.failureReason).toContain('not valid JSON')
    expect(r.failureReason).toContain('not json at all')
  })
})

describe('anthropic extractContent — web tool activity and errors', () => {
  it('counts searches and fetches and records tool errors returned inside a 200', () => {
    const r = extractContent([
      { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', url: 'https://a.example/x', title: 'A' }] },
      { type: 'server_tool_use', id: 's2', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 's2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
      { type: 'server_tool_use', id: 'f1', name: 'web_fetch', input: {} },
      { type: 'web_fetch_tool_result', tool_use_id: 'f1', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' } },
      { type: 'text', text: 'done' },
    ])
    expect(r.text).toBe('done')
    expect(r.citations).toEqual([{ url: 'https://a.example/x', title: 'A' }])
    expect(r.serverTools).toEqual({
      webSearches: 2, webFetches: 1,
      errors: ['web_search: max_uses_exceeded', 'web_fetch: url_not_accessible'],
    })
  })
})


// ── Live root cause 2026-12-11 (plan c01d0929) ───────────────────────────────
// excludeStores = ['Kroger Fresh Fare - Capitol Ave', 'Kroger', 'Walmart'] was
// counted as 3 stores, so a default 3-store search told the model
// "Additional stores you must find via research: 0" and it searched nothing.

describe('searchNonApiStores — additional-store count', () => {
  const ingredients = [{ id: 'ing-1', name: 'large eggs', quantity: 1, unit: 'dozen' }] as never
  const body = (maxStores: number) => ({ location: { lat: 32.78, lng: -96.8 }, settings: { radiusMiles: 10, maxStores, includeDelivery: false } }) as never
  const aliases = ['Kroger Fresh Fare - Capitol Ave', 'Kroger', 'Walmart']
  function capturing() {
    const prompts: string[] = []
    const provider: ModelProvider = {
      async complete(params): Promise<CompletionResult> {
        prompts.push(String(params.messages[0].content))
        return { content: '', model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end_turn' }
      },
    }
    return { prompts, provider }
  }

  it('3 stores wanted, Kroger + Walmart covered (3 aliases) → asks for 1 more store, not 0', async () => {
    const { prompts, provider } = capturing()
    await searchNonApiStores(ingredients, body(3), null, provider as never, aliases, 2)
    expect(prompts[0]).toContain('Additional stores you must find via research: 1.')
  })

  it('without an explicit count, aliases of one banner are still counted once', async () => {
    const { prompts, provider } = capturing()
    await searchNonApiStores(ingredients, body(3), null, provider as never, ['Kroger', 'Kroger', 'Walmart'])
    expect(prompts[0]).toContain('Additional stores you must find via research: 1.')
  })

  it('store count already filled → no model call, and a stated reason', async () => {
    const { prompts, provider } = capturing()
    const r = await searchNonApiStores(ingredients, body(2), null, provider as never, aliases, 2)
    expect(prompts).toHaveLength(0)
    expect(r.pass1Failed).toBe(false)
    expect(r.pass2Failed).toBe(false)
    expect(r.skippedReason).toContain('already filled')
  })
})


// ── Live 2026-12-11 (plan 69e52aa9): Walmart's 1-gallon milk ($3.30) was billed
// as two jugs ($6.60) for "1 gal", because 1 gal converts to 128.0000…x fl oz
// and the package count was rounded up. The best basket then picked a dearer store.

describe('computeLineTotal — exact-fit packages are not doubled by float error', () => {
  it('1 gal needed, 128 fl oz jug → one jug', () => {
    expect(computeLineTotal(3.3, { quantity: 1, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' })).toBe(3.3)
  })
  it('1 lb needed, 16 oz pack → one pack; 2 gal needed → two jugs', () => {
    expect(computeLineTotal(7.49, { quantity: 1, unit: 'lb' }, { quantity: 16, unit: 'oz' })).toBe(7.49)
    expect(computeLineTotal(3.3, { quantity: 2, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' })).toBe(6.6)
  })
  it('still rounds up when genuinely more than one package is needed', () => {
    expect(computeLineTotal(2, { quantity: 1.01, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' })).toBe(4)
    expect(computeLineTotal(0.2, { quantity: 1, unit: 'lb' }, { quantity: 113, unit: 'g' })).toBe(1)
  })
})
