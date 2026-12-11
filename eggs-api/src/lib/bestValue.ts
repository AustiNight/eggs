/**
 * Best-value selector — M7
 *
 * selectWinner() reduces multi-store results to one winner per ShoppableItemSpec,
 * applying brand rules (brand-locked / avoid_brands), countable-fallback for
 * count↔mass unit mismatches, and deterministic tie-breaking.
 *
 * Pure function — no side effects, no I/O.
 */

import type { ShoppableItemSpec } from '../types/spec.js'
import type { StoreItem, StorePlan, UserProfile, AlignmentGrade } from '../types/index.js'
import type { CanonicalUnit } from '../types/index.js'
import { parseSize, pricePerBase as computePricePerBase, BASE_DIMENSION, toBase } from './units.js'
import { matchesBrand, normalizeBrand } from './brands.js'
import { COUNTABLES } from '../data/countables.js'

// ─── Constants ────────────────────────────────────────────────────────────────

const PPB_PRECISION = 10_000   // 4 decimal places for price-per-base comparisons

/**
 * Synthetic pricePerBase multiplier applied when size is unparseable or unit
 * dimensions don't match (and no countable fallback applies).
 *
 * Multiplying lineTotal by 1000 produces a value large enough that any
 * legitimately-priced candidate at any reasonable grocery price will
 * sort above it (e.g. $0.001/g confident vs $5/g fallback is a 200× gap),
 * while still keeping pricePerBase non-null so the candidate survives the
 * pricedCandidates filter and remains eligible.
 *
 * INTERIM (replaced by Phase 2 size-resolver Task 5): see plan 2026-04-29.
 */
const FALLBACK_PPB_PENALTY = 1000

// ─── Public types ─────────────────────────────────────────────────────────────

export interface Candidate {
  storeName: string
  storeBanner: string
  distanceMiles: number | undefined
  item: StoreItem
  parsedSize: { quantity: number; unit: CanonicalUnit } | null
  pricePerBase: number | null        // null means excluded
  excludeReason?: 'unit_mismatch' | 'size_unparseable' | 'not_available' | 'avoid_brand' | 'brand_mismatch' | 'wrong_product'
  /** LLM alignment grade — set by P2.7 candidate-grader, consumed by selectWinner (P2.8). */
  alignmentGrade?: AlignmentGrade
}

export interface WinnerResult {
  spec: ShoppableItemSpec
  winner: Candidate | null           // null = no eligible candidates
  eligibleCandidates: Candidate[]    // for the swap selector
  allCandidates: Candidate[]         // for the per-store panels
  warning?: 'avoid_brand_lock_conflict' | 'all_avoided_fallback'
  /** What the shopper asked for, in their own words and units ("1 loaf"). Set by the plan route (2026-12+). */
  requested?: { name: string; quantity: number; unit: string }
}

// ─── Module-internal helpers ──────────────────────────────────────────────────

/**
 * Lighter normalizer than `normalizeBrand`: lowercases + collapses whitespace.
 * Used only for COUNTABLES canonicalName / synonym matching where punctuation
 * is not expected in keys.
 *
 * Normalize a label for countable lookup: lowercase, trim, collapse whitespace.
 */
function normalizeLabel(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Find a COUNTABLES entry matching spec.displayName via canonicalName or synonyms.
 */
function findCountable(displayName: string) {
  const needle = normalizeLabel(displayName)
  return (
    COUNTABLES.find(
      (e) =>
        normalizeLabel(e.canonicalName) === needle ||
        e.synonyms.some((syn) => normalizeLabel(syn) === needle),
    ) ?? null
  )
}

/**
 * Countable cross-base fallback for count↔mass mismatches.
 *
 * Returns pricePerBase in the spec's base dimension, or null when conversion
 * is not possible (unknown countable or non-count/mass dimensions).
 *
 * Cases:
 *   A) spec base = 'g', parsed base = 'count'  → each → grams
 *   B) spec base = 'count', parsed base = 'g'  → grams → each
 */
function countableFallback(
  spec: ShoppableItemSpec,
  parsed: { quantity: number; unit: CanonicalUnit },
  lineTotal: number,
): number | null {
  const specBase = BASE_DIMENSION[spec.unit]
  const parsedBase = BASE_DIMENSION[parsed.unit]

  // Only handle mass↔count cross-base mismatches
  if (!(specBase === 'g' && parsedBase === 'count') &&
      !(specBase === 'count' && parsedBase === 'g')) {
    return null
  }

  const entry = findCountable(spec.displayName)
  if (!entry) return null

  if (specBase === 'g' && parsedBase === 'count') {
    // each → grams: normalize parsed quantity to its base count first (e.g. 1 dozen → 12 each)
    const { qty: parsedEachCount } = toBase(parsed.quantity, parsed.unit)
    const totalGrams = parsedEachCount * entry.typicalEachWeightG
    if (totalGrams === 0) return null
    return lineTotal / totalGrams
  }

  // specBase === 'count' && parsedBase === 'g'
  // grams → each: normalize parsed quantity to its base grams first (e.g. 1 lb → 453.592 g)
  const { qty: parsedGrams } = toBase(parsed.quantity, parsed.unit)
  const eachCount = parsedGrams / entry.typicalEachWeightG
  if (eachCount === 0) return null
  return lineTotal / eachCount
}

/**
 * Build a Candidate for one (store, item) pair, resolving parsedSize and
 * computing pricePerBase (with countable fallback on mismatch).
 */
function buildCandidate(
  store: StorePlan,
  item: StoreItem,
  spec: ShoppableItemSpec,
): Candidate {
  const base = {
    storeName: store.storeName,
    storeBanner: store.storeBanner,
    distanceMiles: store.distanceMiles,
    item,
    // Copy alignmentGrade from the StoreItem (set by P2.7 candidate-grader in plan.ts)
    ...(item.alignmentGrade !== undefined ? { alignmentGrade: item.alignmentGrade } : {}),
  }

  // Not available
  if (item.notAvailable === true) {
    return { ...base, parsedSize: null, pricePerBase: null, excludeReason: 'not_available' }
  }

  // Effective size: pricedSize (M5 AI field) wins when present, else parse item.unit
  const effectiveSize: { quantity: number; unit: CanonicalUnit } | null =
    item.pricedSize ?? parseSize(item.unit ?? '')

  if (!effectiveSize) {
    // INTERIM (replaced by Phase 2 size-resolver Task 5): see plan 2026-04-29.
    // Size could not be parsed — assign a synthetic fallback pricePerBase so this
    // candidate is NOT silently dropped at the gradedCandidates filter. The large
    // penalty value pushes it to the bottom of price-asc ranking behind any
    // candidate with a confident pricePerBase.
    return {
      ...base,
      parsedSize: null,
      pricePerBase: item.lineTotal * FALLBACK_PPB_PENALTY,
      excludeReason: 'size_unparseable',
    }
  }

  // Direct pricePerBase (same base dimension)
  // Price per unit = price of ONE package over the size of one package.
  // (lineTotal covers every package needed, so it overstated the unit price
  // whenever more than one package was needed.)
  const packagePrice = item.unitPrice > 0 ? item.unitPrice : item.lineTotal
  const ppbResult = computePricePerBase(packagePrice, {
    qty: effectiveSize.quantity,
    unit: effectiveSize.unit,
  })

  if (ppbResult !== null) {
    const specBase = BASE_DIMENSION[spec.unit]
    if (ppbResult.base === specBase) {
      // Matching base — use directly
      return { ...base, parsedSize: effectiveSize, pricePerBase: ppbResult.pricePerBase }
    }

    // Base dimension mismatch — try countable fallback
    const fallbackPpb = countableFallback(spec, effectiveSize, packagePrice)
    if (fallbackPpb !== null) {
      return { ...base, parsedSize: effectiveSize, pricePerBase: fallbackPpb }
    }

    // INTERIM (replaced by Phase 2 size-resolver Task 5): see plan 2026-04-29.
    // Unit dimension doesn't match spec and no countable cross-conversion applies.
    // Use synthetic fallback so candidate survives gradedCandidates filter.
    return {
      ...base,
      parsedSize: effectiveSize,
      pricePerBase: item.lineTotal * FALLBACK_PPB_PENALTY,
      excludeReason: 'unit_mismatch',
    }
  }

  // computePricePerBase returned null — zero or missing quantity
  // INTERIM (replaced by Phase 2 size-resolver Task 5): see plan 2026-04-29.
  return {
    ...base,
    parsedSize: effectiveSize,
    pricePerBase: item.lineTotal * FALLBACK_PPB_PENALTY,
    excludeReason: 'size_unparseable',
  }
}

/**
 * Check whether a store item's name matches a brand.
 * StoreItem has no dedicated brand field, so we pass brand: '' which triggers
 * the empty-brand fallback in matchesBrand() — it searches the product name.
 */
function itemMatchesBrand(item: StoreItem, brand: string): boolean {
  return matchesBrand({ brand: '', name: item.name }, brand)
}

/**
 * Check whether a store item's name contains any of the avoided brands.
 */
function itemIsAvoided(item: StoreItem, normalizedAvoidBrands: string[]): boolean {
  if (normalizedAvoidBrands.length === 0) return false
  const nameNorm = normalizeBrand(item.name)
  return normalizedAvoidBrands.some((avoided) => nameNorm.includes(avoided))
}

/**
 * Neutral grade applied when a candidate has no alignmentGrade (legacy / partial-failure path).
 * Score 50 places it below 'exact' (90-100) and above nothing — falls through to price ranking.
 */
const UNGRADED_FALLBACK: AlignmentGrade = { score: 50, category: 'substitute', reason: 'ungraded' }

/**
 * Extract effective alignment score for sorting, substituting the neutral fallback when absent.
 */
function effectiveScore(c: Candidate): number {
  return (c.alignmentGrade ?? UNGRADED_FALLBACK).score
}

/**
 * Sort eligible candidates by:
 *   1. Alignment score descending; scores within ±5 count as the same band.
 *   2. Candidates whose package size can be compared with the request come
 *      before those whose size is unknown (their cost is for one package of
 *      unknown size).
 *   3. What the shopper pays for the requested amount (lineTotal), to the cent.
 *   4. Price per unit (cheaper per gram / ml / each).
 *   5. Nearest store (distanceMiles, Infinity when absent).
 *   6. Alphabetical storeName (case-insensitive, trimmed).
 *
 * Until 2026-12 step 3 was "price per base unit within ±$0.005", which for a
 * gallon of milk is a ±$18.90 band: nearly every price tied and distance picked
 * the winner. Cost now decides before distance does.
 */
function tieBreakSort(candidates: Candidate[]): Candidate[] {
  const SCORE_BAND = 5
  const cents = (n: number) => Math.round(n * 100)
  // plan.ts records on each item whether its package size could be compared
  // with the requested amount; older plans fall back to the unit check above.
  const sizeKnown = (c: Candidate) =>
    (c.item.amountComparable ?? (c.excludeReason === undefined)) ? 0 : 1

  return [...candidates].sort((a, b) => {
    const aScore = effectiveScore(a)
    const bScore = effectiveScore(b)
    if (Math.abs(aScore - bScore) > SCORE_BAND) return bScore - aScore

    if (sizeKnown(a) !== sizeKnown(b)) return sizeKnown(a) - sizeKnown(b)

    const aCost = cents(a.item.lineTotal)
    const bCost = cents(b.item.lineTotal)
    if (aCost !== bCost) return aCost - bCost

    const aPpb = Math.round(a.pricePerBase! * PPB_PRECISION * 100) / (PPB_PRECISION * 100)
    const bPpb = Math.round(b.pricePerBase! * PPB_PRECISION * 100) / (PPB_PRECISION * 100)
    if (aPpb !== bPpb) return aPpb - bPpb

    const aDist = a.distanceMiles ?? Infinity
    const bDist = b.distanceMiles ?? Infinity
    if (aDist !== bDist) return aDist - bDist

    return a.storeName.toLowerCase().trim().localeCompare(b.storeName.toLowerCase().trim())
  })
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Select the best-value candidate for a single ShoppableItemSpec across all
 * store results, applying brand rules (brand-locked / avoid_brands),
 * countable-fallback for count↔mass mismatches, and deterministic tie-breaking.
 */
export function selectWinner(
  spec: ShoppableItemSpec,
  storeResults: StorePlan[],
  user: UserProfile,
): WinnerResult {
  // ── Step 1: Build all candidates from every store ─────────────────────────
  const allCandidates: Candidate[] = []
  for (const store of storeResults) {
    for (const item of store.items) {
      if (item.ingredientId === spec.id) {
        allCandidates.push(buildCandidate(store, item, spec))
      }
    }
  }

  // Drop candidates graded 'wrong' — wrong product class entirely.
  // These are excluded before brand rules and never appear in eligibleCandidates.
  // They remain in allCandidates for per-store debug panels.
  for (const c of allCandidates) {
    if (c.alignmentGrade?.category === 'wrong') {
      c.excludeReason = 'wrong_product'
      c.pricePerBase = null
    }
  }

  // Candidates not excluded by wrong-category or size/availability issues
  const gradedCandidates = allCandidates.filter((c) => c.pricePerBase !== null)

  // ── Step 2: Apply brand rules ─────────────────────────────────────────────
  const normalizedAvoidBrands = (user.avoid_brands ?? []).map(normalizeBrand)

  let eligibleCandidates: Candidate[]
  let warning: WinnerResult['warning']

  if (spec.brandLocked && spec.brand !== null) {
    // Brand-locked: filter to only candidates whose name matches spec.brand
    const brandMatched = gradedCandidates.filter((c) => itemMatchesBrand(c.item, spec.brand!))

    // Mark non-matching priced candidates as brand_mismatch.
    // Note: mutates candidates in-place. allCandidates and gradedCandidates share
    // the same object references, so exclusion reasons propagate to both — which is
    // what the UI per-store panels need.
    for (const c of allCandidates) {
      if (c.pricePerBase !== null && !brandMatched.includes(c)) {
        c.excludeReason = 'brand_mismatch'
        c.pricePerBase = null
      }
    }

    if (brandMatched.length === 0) {
      return { spec, winner: null, eligibleCandidates: [], allCandidates }
    }

    // Conflict check: locked brand is also on avoid list
    if (normalizedAvoidBrands.includes(normalizeBrand(spec.brand!))) {
      warning = 'avoid_brand_lock_conflict'
    }

    eligibleCandidates = brandMatched
  } else {
    // Not brand-locked: exclude avoid_brands candidates
    const eligible: Candidate[] = []
    const avoided: Candidate[] = []

    for (const c of gradedCandidates) {
      if (itemIsAvoided(c.item, normalizedAvoidBrands)) {
        avoided.push(c)
      } else {
        eligible.push(c)
      }
    }

    if (eligible.length === 0 && avoided.length > 0) {
      // All candidates excluded by avoid_brands — relax filter, emit warning
      warning = 'all_avoided_fallback'
      eligibleCandidates = avoided
      // Do NOT mark them as avoid_brand — they're eligible under fallback
    } else {
      // Mark the avoided candidates as excluded
      for (const c of avoided) {
        c.excludeReason = 'avoid_brand'
        c.pricePerBase = null
      }
      eligibleCandidates = eligible
    }
  }

  if (eligibleCandidates.length === 0) {
    return { spec, winner: null, eligibleCandidates: [], allCandidates }
  }

  // ── Step 3: Tie-break and pick winner ─────────────────────────────────────
  const sorted = tieBreakSort(eligibleCandidates)
  const winner = sorted[0]

  const result: WinnerResult = {
    spec,
    winner,
    eligibleCandidates: sorted.slice(1),
    allCandidates,
  }
  if (warning !== undefined) result.warning = warning

  return result
}
