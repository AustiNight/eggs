/**
 * Unit conversion utilities.
 *
 * All conversions funnel through SI base units:
 *   mass    → grams   (g)
 *   volume  → millilitres (ml)
 *   count   → units   (count)
 *
 * Cross-base conversions (e.g. oz → ml) always return null.
 * Multi-unit parse strings (e.g. "1 lb 4 oz") are normalized to the base unit.
 */

import type { CanonicalUnit } from '../types/index.js'

// Re-export so callers can import the type from here if they prefer.
export type { CanonicalUnit }

// ─── Conversion table ─────────────────────────────────────────────────────────

const TO_BASE: Record<CanonicalUnit, { base: 'g' | 'ml' | 'count'; factor: number }> = {
  g:      { base: 'g',     factor: 1 },
  kg:     { base: 'g',     factor: 1000 },
  oz:     { base: 'g',     factor: 28.3495 },
  lb:     { base: 'g',     factor: 453.592 },
  ml:     { base: 'ml',    factor: 1 },
  l:      { base: 'ml',    factor: 1000 },
  fl_oz:  { base: 'ml',    factor: 29.5735 },
  cup:    { base: 'ml',    factor: 236.588 },
  pt:     { base: 'ml',    factor: 473.176 },
  qt:     { base: 'ml',    factor: 946.353 },
  gal:    { base: 'ml',    factor: 3785.41 },
  each:   { base: 'count', factor: 1 },
  dozen:  { base: 'count', factor: 12 },
  bunch:  { base: 'count', factor: 1 },
  head:   { base: 'count', factor: 1 },
  clove:  { base: 'count', factor: 1 },
  pinch:  { base: 'count', factor: 1 },
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Maps every CanonicalUnit to its base dimension ('g', 'ml', or 'count').
 * Derived from TO_BASE — single source of truth, no duplication across adapters.
 */
export const BASE_DIMENSION: Record<CanonicalUnit, 'g' | 'ml' | 'count'> = Object.fromEntries(
  (Object.entries(TO_BASE) as Array<[CanonicalUnit, typeof TO_BASE[CanonicalUnit]]>).map(
    ([u, { base }]) => [u, base]
  )
) as Record<CanonicalUnit, 'g' | 'ml' | 'count'>

/**
 * Convert `qty` from one CanonicalUnit to another.
 * Returns null when the units have different base dimensions (cross-base).
 */
export function convert(qty: number, from: CanonicalUnit, to: CanonicalUnit): number | null {
  const fromEntry = TO_BASE[from]
  const toEntry = TO_BASE[to]
  if (fromEntry.base !== toEntry.base) return null
  return qty * (fromEntry.factor / toEntry.factor)
}

/**
 * Convert `qty` to the SI base for that unit's dimension.
 * Returns { qty: number; base: 'g' | 'ml' | 'count' }.
 */
export function toBase(
  qty: number,
  unit: CanonicalUnit,
): { qty: number; base: 'g' | 'ml' | 'count' } {
  const entry = TO_BASE[unit]
  return { qty: qty * entry.factor, base: entry.base }
}

/**
 * Compute price per base unit for a sized item.
 * Returns null if qty is zero or falsy (can't divide).
 */
export function pricePerBase(
  price: number,
  size: { qty: number; unit: CanonicalUnit },
): { pricePerBase: number; base: 'g' | 'ml' | 'count' } | null {
  if (!size.qty) return null
  const { qty: baseQty, base } = toBase(size.qty, size.unit)
  return { pricePerBase: price / baseQty, base }
}

// ─── parseSize internals ──────────────────────────────────────────────────────

/** Maps raw unit strings (from store data) to CanonicalUnit. */
const UNIT_ALIASES: Record<string, CanonicalUnit> = {
  // grams
  g: 'g', gram: 'g', grams: 'g',
  // kilograms
  kg: 'kg', kilogram: 'kg', kilograms: 'kg',
  // ounces (weight)
  oz: 'oz', ounce: 'oz', ounces: 'oz',
  // pounds
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  // millilitres
  ml: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml',
  // litres
  l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  // fluid ounces — handle "fl oz", "fl_oz", "floz"
  'fl oz': 'fl_oz', 'fl_oz': 'fl_oz', floz: 'fl_oz',
  'fluid oz': 'fl_oz', 'fluid ounce': 'fl_oz', 'fluid ounces': 'fl_oz',
  // cups
  cup: 'cup', cups: 'cup',
  // pints
  pt: 'pt', pint: 'pt', pints: 'pt',
  // quarts
  qt: 'qt', quart: 'qt', quarts: 'qt',
  // gallons
  gal: 'gal', gallon: 'gal', gallons: 'gal',
  // count
  each: 'each', ea: 'each', unit: 'each', units: 'each', ct: 'each', count: 'each',
  // dozen
  dozen: 'dozen', doz: 'dozen', dz: 'dozen',
  // gallons as some retailers write them
  gl: 'gal',
  // produce/culinary
  bunch: 'bunch', head: 'head', clove: 'clove', cloves: 'clove', pinch: 'pinch',
}

/**
 * Convert a quantity from a free-text unit string to another free-text unit string.
 *
 * Accepts the same aliases as UNIT_ALIASES (e.g. "lbs", "Each", "fl oz").
 * Returns null when:
 *   - either unit string is unrecognised
 *   - the units belong to different base dimensions (mass vs volume vs count)
 *
 * Examples:
 *   convertQuantity(1, 'lb', 'oz')     → 16
 *   convertQuantity(1, 'oz', 'g')      → ~28.35
 *   convertQuantity(1, 'lb', 'fl oz')  → null  (mass vs volume)
 *   convertQuantity(1, 'lbs', 'grams') → ~453.59
 *   convertQuantity(1, 'Each', 'ea')   → 1
 */
export function convertQuantity(
  value: number,
  fromUnit: string,
  toUnit: string,
): number | null {
  const fromKey = fromUnit.trim().toLowerCase()
  const toKey = toUnit.trim().toLowerCase()
  const from = UNIT_ALIASES[fromKey]
  const to = UNIT_ALIASES[toKey]
  if (!from || !to) return null
  return convert(value, from, to)
}

/**
 * Parse a store-returned size string into a { quantity, unit } pair.
 *
 * Handles:
 *   "32 oz"          → { quantity: 32, unit: 'oz' }
 *   "1.5 kg"         → { quantity: 1.5, unit: 'kg' }
 *   "500 ml"         → { quantity: 500, unit: 'ml' }
 *   "2 fl oz"        → { quantity: 2, unit: 'fl_oz' }
 *   "half gallon"    → { quantity: 0.5, unit: 'gal' }
 *   "1 lb 4 oz"      → best-effort: collapses to grams { quantity: ~566.99, unit: 'g' }
 *
 * Returns null for unrecognized or unparseable strings.
 */
export function parseSize(raw: string): { quantity: number; unit: CanonicalUnit } | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null

  // ── "half <unit>" shorthand ────────────────────────────────────────────────
  const halfMatch = s.match(/^half\s+(\w+)$/)
  if (halfMatch) {
    const unit = UNIT_ALIASES[halfMatch[1]]
    if (unit) return { quantity: 0.5, unit }
  }

  // ── Multi-unit: "1 lb 4 oz" → collapse to base ────────────────────────────
  // Pattern: two consecutive `<number> <unit>` blocks, same base dimension.
  // Strategy: parse each segment, convert both to base, sum, emit the base unit.
  const multiMatch = s.match(
    /^(\d+(?:\.\d+)?)\s+(fl\s+oz|\w+)\s+(\d+(?:\.\d+)?)\s+(fl\s+oz|\w+)$/,
  )
  if (multiMatch) {
    const qty1 = parseFloat(multiMatch[1])
    const unit1 = UNIT_ALIASES[multiMatch[2].replace(/\s+/, ' ')]
    const qty2 = parseFloat(multiMatch[3])
    const unit2 = UNIT_ALIASES[multiMatch[4].replace(/\s+/, ' ')]
    if (unit1 && unit2) {
      const b1 = toBase(qty1, unit1)
      const b2 = toBase(qty2, unit2)
      if (b1.base === b2.base) {
        // 'count' multi-unit (e.g. "1 dozen 6 each") is not representable as
        // a CanonicalUnit because 'count' is not in the CanonicalUnit union.
        if (b1.base === 'count') return null
        const baseUnit: CanonicalUnit = b1.base === 'g' ? 'g' : 'ml'
        const totalBaseQty = b1.qty + b2.qty
        return { quantity: totalBaseQty, unit: baseUnit }
      }
    }
  }

  // ── Standard: "<number> <unit>" with optional space inside unit ──────────
  // Handle "fl oz" as a two-word unit token.
  const stdMatch = s.match(/^(\d+(?:\.\d+)?)\s*(fl\s+oz|fl_oz|\w+)$/)
  if (stdMatch) {
    const qty = parseFloat(stdMatch[1])
    const unitKey = stdMatch[2].replace(/\s+/, ' ').toLowerCase()
    const unit = UNIT_ALIASES[unitKey]
    if (unit) return { quantity: qty, unit }
  }

  // ── Real store strings: "1/2 gal", "16oz", "12 ct / 24 oz", "20 oz Bag" ───
  // First "<number> <unit>" stated anywhere in the string. Numbers with no unit
  // ("1", "12 Large") and bare words are NOT sizes here — never a guess.
  return parseSizes(raw, { bareWords: false })[0] ?? null
}

/** Unit words that state a size on their own in a product title ("…Milk, Gallon"). */
const BARE_SIZE_WORDS: Array<{ re: RegExp; size: { quantity: number; unit: CanonicalUnit } }> = [
  { re: /\bhalf[\s-]+gallon\b/g, size: { quantity: 0.5, unit: 'gal' } },
  { re: /\bgallon\b/g, size: { quantity: 1, unit: 'gal' } },
  { re: /\bquart\b/g, size: { quantity: 1, unit: 'qt' } },
  { re: /\bpint\b/g, size: { quantity: 1, unit: 'pt' } },
  { re: /\bdozen\b/g, size: { quantity: 12, unit: 'each' } },
  { re: /\beach\b/g, size: { quantity: 1, unit: 'each' } },
  { re: /\bbunch\b/g, size: { quantity: 1, unit: 'bunch' } },
]

/**
 * Every package size stated in a piece of text (a store's size field or a
 * product title), in the order written. "12 ct / 24 oz" gives both; a title
 * like "Whole Milk, Gallon, 128 fl oz" gives 1 gal and 128 fl oz.
 *
 * Not sizes: ratios ("80/20"), percentages ("100%"), prices ("$4.29"), ranges
 * ("5-7 Bananas"), numbers with no unit ("12 Large"), dimensions ("4.0 x 5.3 in").
 * Returns [] when the text states no size.
 */
export function parseSizes(
  text: string,
  opts: { bareWords?: boolean } = {},
): Array<{ quantity: number; unit: CanonicalUnit }> {
  const bareWords = opts.bareWords ?? true
  const s = text
    .toLowerCase()
    .replace(/fl\.?\s*oz\.?/g, 'fl_oz')
    .replace(/fluid\s+ounces?/g, 'fl_oz')
    .replace(/\bgl\b/g, 'gal')
  const found: Array<{ at: number; end: number; size: { quantity: number; unit: CanonicalUnit } }> = []

  const numeric = /(\d+\/\d+|\d+(?:\.\d+)?)\s*-?\s*([a-z_]+)/g
  for (const m of s.matchAll(numeric)) {
    const at = m.index ?? 0
    const before = s[at - 1] ?? ''
    // part of a price, a ratio, a decimal or a range — not a size
    if (before === '$' || before === '/' || before === '.' || before === '-' || /\d/.test(before)) continue
    const unit = UNIT_ALIASES[m[2]]
    if (!unit) continue
    let quantity: number
    if (m[1].includes('/')) {
      const [n, d] = m[1].split('/').map(Number)
      if (!d || n >= d) continue // "80/20" style ratios are not fractions of a unit
      quantity = n / d
    } else {
      quantity = parseFloat(m[1])
    }
    if (!(quantity > 0)) continue
    found.push({ at, end: at + m[0].length, size: { quantity, unit } })
  }

  if (bareWords) {
    for (const { re, size } of BARE_SIZE_WORDS) {
      for (const m of s.matchAll(re)) {
        const at = m.index ?? 0
        const end = at + m[0].length
        if (found.some(f => at < f.end && end > f.at)) continue // already read with its number
        found.push({ at, end, size })
      }
    }
  }

  found.sort((a, b) => a.at - b.at)
  const out: Array<{ quantity: number; unit: CanonicalUnit }> = []
  for (const f of found) {
    if (!out.some(o => o.quantity === f.size.quantity && o.unit === f.size.unit)) out.push({ ...f.size })
  }
  return out
}

/** Base dimension of a free-text unit ("lbs", "dozen"), or null if it is not a real unit ("loaf"). */
export function unitDimension(unit: string): 'g' | 'ml' | 'count' | null {
  const canonical = UNIT_ALIASES[unit.trim().toLowerCase()]
  return canonical ? BASE_DIMENSION[canonical] : null
}

/** Free-text unit → CanonicalUnit, or null when it is not a real unit ("loaf"). */
export function canonicalUnit(unit: string): CanonicalUnit | null {
  return UNIT_ALIASES[unit.trim().toLowerCase()] ?? null
}

/**
 * The package size to compare against what the shopper asked for.
 *
 * Reads the store's size field and the product title. A size in the same
 * dimension as the requested unit (weight / volume / count) is preferred:
 *   - "12 ct / 24 oz" for a dozen-eggs request → 12 each
 *   - "8 ct / 30.4 ounce" for a 1 lb request   → 30.4 oz
 *   - "3 ct / 1 lb" with a title saying "3 LB"  → 3 lb (the title states the total)
 * Falls back to the first size stated anywhere. Null when none is stated.
 */
export function pickPackageSize(
  sizeText: string,
  title: string,
  requestedUnit: string,
): { quantity: number; unit: CanonicalUnit } | null {
  const fromSize = parseSizes(sizeText)
  const fromTitle = parseSizes(title)
  const dim = unitDimension(requestedUnit)
  if (dim) {
    const s = fromSize.filter(x => BASE_DIMENSION[x.unit] === dim)
    const t = fromTitle.filter(x => BASE_DIMENSION[x.unit] === dim)
    const multiPack = /\d\s*(ct|count|pk|pack)\s*\/\s*\d/i.test(sizeText)
    if (multiPack && t.length) return t[0]
    if (s.length) return s[0]
    if (t.length) return t[0]
  }
  return fromSize[0] ?? fromTitle[0] ?? null
}
