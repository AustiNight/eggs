/**
 * Tests for plan-narrative.ts
 *
 * Verifies:
 *  - detectHumorOpportunity correctly classifies ingredient lists
 *  - buildNarrativePrompt encodes deterministic facts into the prompt text
 *  - fallbackNarrative produces honest, no-claim text without LLM
 */

import { describe, it, expect } from 'vitest'
import {
  ungroundedAmounts,
  detectHumorOpportunity,
  buildNarrativePrompt,
  fallbackNarrative,
  type NarrativeFacts,
} from './plan-narrative.js'

// ── detectHumorOpportunity ───────────────────────────────────────────────────

describe('detectHumorOpportunity', () => {
  it('returns "pun" when a pun-target word is in the list', () => {
    expect(detectHumorOpportunity(['chicken breast', 'lettuce', 'olive oil'])).toBe('pun')
  })

  it('returns "pun" for plural pun-targets (mushrooms)', () => {
    expect(detectHumorOpportunity(['mushrooms', 'garlic', 'onion'])).toBe('pun')
  })

  it('returns "pun" for thyme', () => {
    expect(detectHumorOpportunity(['fresh thyme', 'butter', 'salt'])).toBe('pun')
  })

  it('returns "lifestyle" for kombucha', () => {
    expect(detectHumorOpportunity(['kombucha', 'chicken', 'rice'])).toBe('lifestyle')
  })

  it('returns "lifestyle" for kefir', () => {
    expect(detectHumorOpportunity(['kefir', 'oats', 'honey'])).toBe('lifestyle')
  })

  it('returns "lifestyle" for chia seeds', () => {
    expect(detectHumorOpportunity(['chia seeds', 'almond milk', 'banana'])).toBe('lifestyle')
  })

  it('returns "lifestyle" for spirulina', () => {
    expect(detectHumorOpportunity(['spirulina powder', 'apple', 'ginger'])).toBe('lifestyle')
  })

  it('returns "lifestyle" when "organic" appears twice across ingredient names', () => {
    expect(detectHumorOpportunity(['organic spinach', 'organic chicken breast', 'rice'])).toBe('lifestyle')
  })

  it('returns "none" for a plain grocery list with no triggers', () => {
    expect(detectHumorOpportunity(['chicken', 'rice', 'onion', 'garlic', 'tomatoes'])).toBe('none')
  })

  it('returns "none" for an empty list', () => {
    expect(detectHumorOpportunity([])).toBe('none')
  })

  it('pun takes priority over lifestyle when both apply', () => {
    // "sage" is a pun-target AND "kefir" is lifestyle — pun wins
    expect(detectHumorOpportunity(['fresh sage', 'kefir'])).toBe('pun')
  })

  it('is case-insensitive for pun targets', () => {
    expect(detectHumorOpportunity(['Fresh Rosemary', 'olive oil'])).toBe('pun')
  })
})

// ── buildNarrativePrompt ─────────────────────────────────────────────────────

describe('buildNarrativePrompt', () => {
  const baseFacts: NarrativeFacts = {
    requested: 8,
    matched: 6,
    unmatchedNames: ['turkey breast', 'heavy cream'],
    stores: [
      { name: 'Kroger', source: 'live Kroger API', subtotal: 42.5 },
      { name: 'Walmart', source: 'live Walmart API', subtotal: 39.99 },
    ],
    total: 47.32,
    realCount: 5,
    estimatedCount: 1,
  }

  it('includes the matched/requested counts', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toContain('6 of 8')
  })

  it('lists all unmatched item names', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toContain('turkey breast')
    expect(prompt).toContain('heavy cream')
  })

  it('includes each store name and subtotal', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toContain('Kroger')
    expect(prompt).toContain('$42.50')
    expect(prompt).toContain('Walmart')
    expect(prompt).toContain('$39.99')
  })

  it('includes real vs estimated price counts', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toContain('5 from store price feeds or store-confirmed pages')
    expect(prompt).toContain('1 not confirmed for the store')
  })

  it('includes total', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toContain('$47.32')
  })

  it('instructs the LLM never to claim 100% confirmed', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toMatch(/never.*100%|100%.*never/i)
  })

  it('instructs the LLM to mention unmatched items by name', () => {
    const prompt = buildNarrativePrompt(baseFacts)
    expect(prompt).toMatch(/unmatched|not found|could not/i)
  })

  it('adds humor hint when ingredientNames contains a pun target', () => {
    const facts: NarrativeFacts = { ...baseFacts, ingredientNames: ['fresh thyme', 'garlic'] }
    const prompt = buildNarrativePrompt(facts)
    expect(prompt).toMatch(/pun|humor|wordplay/i)
  })

  it('adds lifestyle hint when ingredientNames contains a lifestyle marker', () => {
    const facts: NarrativeFacts = { ...baseFacts, ingredientNames: ['kombucha', 'chicken'] }
    const prompt = buildNarrativePrompt(facts)
    expect(prompt).toMatch(/lifestyle|free spirit|nature|judge/i)
  })

  it('omits humor hint when no triggers present', () => {
    const facts: NarrativeFacts = { ...baseFacts, ingredientNames: ['chicken', 'rice'] }
    const prompt = buildNarrativePrompt(facts)
    // no humor instruction
    expect(prompt).not.toMatch(/pun|wordplay/i)
    expect(prompt).not.toMatch(/lifestyle|free spirit/i)
  })

  it('handles zero unmatched items gracefully', () => {
    const allMatchedFacts: NarrativeFacts = {
      ...baseFacts,
      matched: 8,
      unmatchedNames: [],
    }
    const prompt = buildNarrativePrompt(allMatchedFacts)
    expect(prompt).toContain('8 of 8')
  })
})

// ── fallbackNarrative ────────────────────────────────────────────────────────

describe('fallbackNarrative', () => {
  const baseFacts: NarrativeFacts = {
    requested: 8,
    matched: 6,
    unmatchedNames: ['turkey breast', 'heavy cream'],
    stores: [
      { name: 'Kroger', source: 'live Kroger API', subtotal: 42.5 },
    ],
    total: 47.32,
    realCount: 4,
    estimatedCount: 2,
  }

  it('returns a non-empty string', () => {
    expect(fallbackNarrative(baseFacts).length).toBeGreaterThan(0)
  })

  it('mentions the real and estimated price counts', () => {
    const text = fallbackNarrative(baseFacts)
    expect(text).toMatch(/4.*live|live.*4/i)
    expect(text).toMatch(/2.*estimated|estimated.*2/i)
  })

  it('mentions unmatched items by name', () => {
    const text = fallbackNarrative(baseFacts)
    expect(text).toContain('turkey breast')
    expect(text).toContain('heavy cream')
  })

  it('does NOT contain "100%"', () => {
    const text = fallbackNarrative(baseFacts)
    expect(text).not.toContain('100%')
  })

  it('works when there are no unmatched items', () => {
    const facts: NarrativeFacts = { ...baseFacts, matched: 8, unmatchedNames: [] }
    const text = fallbackNarrative(facts)
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toContain('100%')
  })
})

describe('ungroundedAmounts — narrative may only quote the plan\'s own figures', () => {
  const facts = {
    requested: 3, matched: 3, unmatchedNames: [],
    stores: [
      { name: 'Kroger', source: 'live Kroger API', subtotal: 28.77, itemsPriced: 2 },
      { name: 'Walmart', source: 'live Walmart API', subtotal: 41.49, itemsPriced: 3 },
    ],
    total: 46.02, totalKind: 'best_basket' as const, realCount: 6, estimatedCount: 0,
  }
  it('accepts a narrative that only quotes subtotals and the total', () => {
    expect(ungroundedAmounts('Kroger came to $28.77, Walmart $41.49; best basket $46.02 with tax.', facts)).toEqual([])
  })
  it('flags invented or recomputed amounts', () => {
    expect(ungroundedAmounts('You save $12.72 and pay about $31.14 at Kroger.', facts)).toEqual(['$12.72', '$31.14'])
  })
  it('prompt labels the best-basket total as not belonging to a single store, and shows item coverage', () => {
    const p = buildNarrativePrompt(facts)
    expect(p).toContain('Best-basket total (with tax): $46.02')
    expect(p).toContain('NOT the total at any single store')
    expect(p).toContain('pre-tax subtotal $28.77 for the 2 of 3 items it had')
  })
})

// ── Accuracy batch 2026-12: the summary says how much of the total is estimated ──

describe('narrative — estimated share of the total', () => {
  const facts: NarrativeFacts = {
    requested: 3, matched: 3, unmatchedNames: [],
    stores: [{ name: 'Kroger', source: 'live Kroger API', subtotal: 5.08 }],
    total: 12.2, totalKind: 'best_basket', realCount: 2, estimatedCount: 3,
    basis: {
      store_api: { amount: 5.08, count: 2 },
      product_page: { amount: 0, count: 0 },
      shopping_listing: { amount: 0, count: 0 },
      ai_estimate: { amount: 6.19, count: 1 },
      notFound: [],
    },
  }
  it('the prompt gives the estimated amount and requires it to be stated', () => {
    const prompt = buildNarrativePrompt(facts)
    expect(prompt).toContain('$6.19 (1 item) is AI estimates, not prices from a store')
    expect(prompt).toMatch(/6\. The total includes AI estimates\. You MUST say so/)
  })
  it('no estimate rule when nothing is estimated', () => {
    const prompt = buildNarrativePrompt({ ...facts, basis: { ...facts.basis!, ai_estimate: { amount: 0, count: 0 } } })
    expect(prompt).not.toMatch(/You MUST say so/)
  })
  it('the fallback summary states it too', () => {
    expect(fallbackNarrative(facts)).toContain('$6.19 (1 item) is AI estimates, not prices from a store')
  })
  it('the estimated amount is a known plan figure, not an invented one', () => {
    expect(ungroundedAmounts('About $6.19 of the $12.20 total is AI estimates.', facts)).toEqual([])
  })
})
