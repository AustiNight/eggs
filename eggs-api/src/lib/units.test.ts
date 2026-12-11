import { describe, it, expect } from 'vitest'
import { convert, toBase, pricePerBase, parseSize, convertQuantity, BASE_DIMENSION } from './units.js'
import type { CanonicalUnit } from '../types/index.js'

// ─── BASE_DIMENSION ───────────────────────────────────────────────────────────

describe('BASE_DIMENSION', () => {
  it('oz maps to "g" (mass)', () => {
    expect(BASE_DIMENSION.oz).toBe('g')
  })
  it('fl_oz maps to "ml" (volume)', () => {
    expect(BASE_DIMENSION.fl_oz).toBe('ml')
  })
  it('each maps to "count"', () => {
    expect(BASE_DIMENSION.each).toBe('count')
  })
})

// ─── convert() ────────────────────────────────────────────────────────────────

describe('convert — mass↔mass', () => {
  it('oz → g', () => {
    expect(convert(1, 'oz', 'g')).toBeCloseTo(28.3495, 3)
  })
  it('g → oz', () => {
    expect(convert(28.3495, 'g', 'oz')).toBeCloseTo(1, 3)
  })
  it('lb → g', () => {
    expect(convert(1, 'lb', 'g')).toBeCloseTo(453.592, 3)
  })
  it('g → lb', () => {
    expect(convert(453.592, 'g', 'lb')).toBeCloseTo(1, 3)
  })
  it('oz → lb', () => {
    expect(convert(16, 'oz', 'lb')).toBeCloseTo(1, 3)
  })
  it('kg → g', () => {
    expect(convert(1, 'kg', 'g')).toBeCloseTo(1000, 3)
  })
  it('g → kg round-trip', () => {
    const val = convert(500, 'g', 'kg')!
    expect(convert(val, 'kg', 'g')).toBeCloseTo(500, 3)
  })
})

describe('convert — volume↔volume', () => {
  it('fl_oz → ml', () => {
    expect(convert(1, 'fl_oz', 'ml')).toBeCloseTo(29.5735, 3)
  })
  it('ml → fl_oz', () => {
    expect(convert(29.5735, 'ml', 'fl_oz')).toBeCloseTo(1, 3)
  })
  it('gal → ml', () => {
    expect(convert(1, 'gal', 'ml')).toBeCloseTo(3785.41, 3)
  })
  it('ml → l', () => {
    expect(convert(1000, 'ml', 'l')).toBeCloseTo(1, 3)
  })
  it('cup → fl_oz', () => {
    // 1 cup = 236.588 ml; 1 fl_oz = 29.5735 ml → 8 fl_oz
    expect(convert(1, 'cup', 'fl_oz')).toBeCloseTo(8, 2)
  })
  it('qt → gal round-trip', () => {
    const val = convert(4, 'qt', 'gal')!
    expect(convert(val, 'gal', 'qt')).toBeCloseTo(4, 3)
  })
})

describe('convert — count↔count', () => {
  it('dozen → each', () => {
    expect(convert(1, 'dozen', 'each')).toBeCloseTo(12, 3)
  })
  it('each → dozen', () => {
    expect(convert(12, 'each', 'dozen')).toBeCloseTo(1, 3)
  })
})

describe('convert — unconvertible cross-base pairs return null', () => {
  it('mass → volume returns null', () => {
    expect(convert(1, 'oz', 'ml')).toBeNull()
  })
  it('volume → mass returns null', () => {
    expect(convert(1, 'fl_oz', 'g')).toBeNull()
  })
  it('mass → count returns null', () => {
    expect(convert(1, 'lb', 'each')).toBeNull()
  })
  it('count → mass returns null', () => {
    expect(convert(1, 'each', 'oz')).toBeNull()
  })
  it('volume → count returns null', () => {
    expect(convert(1, 'gal', 'dozen')).toBeNull()
  })
  it('count → volume returns null', () => {
    expect(convert(1, 'each', 'fl_oz')).toBeNull()
  })
})

// ─── toBase() ─────────────────────────────────────────────────────────────────

describe('toBase()', () => {
  it('converts oz to grams', () => {
    const r = toBase(2, 'oz')
    expect(r.base).toBe('g')
    expect(r.qty).toBeCloseTo(56.699, 2)
  })
  it('converts gal to ml', () => {
    const r = toBase(1, 'gal')
    expect(r.base).toBe('ml')
    expect(r.qty).toBeCloseTo(3785.41, 1)
  })
  it('converts dozen to count', () => {
    const r = toBase(1, 'dozen')
    expect(r.base).toBe('count')
    expect(r.qty).toBeCloseTo(12, 3)
  })
  it('identity: g stays g', () => {
    const r = toBase(100, 'g')
    expect(r.base).toBe('g')
    expect(r.qty).toBe(100)
  })
})

// ─── pricePerBase() ───────────────────────────────────────────────────────────

describe('pricePerBase()', () => {
  it('computes price per gram for a mass item', () => {
    // $3.99 for 32 oz → pricePerGram = 3.99 / (32 * 28.3495) ≈ 0.004407
    const result = pricePerBase(3.99, { qty: 32, unit: 'oz' })
    expect(result).not.toBeNull()
    expect(result!.base).toBe('g')
    expect(result!.pricePerBase).toBeCloseTo(3.99 / (32 * 28.3495), 5)
  })
  it('computes price per ml for a volume item', () => {
    // $2.49 for 64 fl_oz
    const result = pricePerBase(2.49, { qty: 64, unit: 'fl_oz' })
    expect(result).not.toBeNull()
    expect(result!.base).toBe('ml')
    expect(result!.pricePerBase).toBeCloseTo(2.49 / (64 * 29.5735), 6)
  })
  it('returns null when qty is zero', () => {
    expect(pricePerBase(1.99, { qty: 0, unit: 'oz' })).toBeNull()
  })
})

// ─── parseSize() ──────────────────────────────────────────────────────────────

describe('parseSize()', () => {
  it('parses "32 oz"', () => {
    const r = parseSize('32 oz')
    expect(r).toEqual({ quantity: 32, unit: 'oz' })
  })
  it('parses "1 lb"', () => {
    const r = parseSize('1 lb')
    expect(r).toEqual({ quantity: 1, unit: 'lb' })
  })
  it('parses "500 ml"', () => {
    const r = parseSize('500 ml')
    expect(r).toEqual({ quantity: 500, unit: 'ml' })
  })
  it('parses "half gallon" → { quantity: 0.5, unit: "gal" }', () => {
    const r = parseSize('half gallon')
    expect(r).toEqual({ quantity: 0.5, unit: 'gal' })
  })
  it('parses "2 fl oz" (space in unit)', () => {
    const r = parseSize('2 fl oz')
    expect(r).toEqual({ quantity: 2, unit: 'fl_oz' })
  })
  it('parses "1.5 kg"', () => {
    const r = parseSize('1.5 kg')
    expect(r).toEqual({ quantity: 1.5, unit: 'kg' })
  })
  it('parses "1 dozen"', () => {
    const r = parseSize('1 dozen')
    expect(r).toEqual({ quantity: 1, unit: 'dozen' })
  })
  it('parses "2 each"', () => {
    const r = parseSize('2 each')
    expect(r).toEqual({ quantity: 2, unit: 'each' })
  })
  it('returns null for unrecognized input', () => {
    expect(parseSize('a bunch of stuff')).toBeNull()
  })
  it('returns null for empty string', () => {
    expect(parseSize('')).toBeNull()
  })
  // Multi-unit strings: best-effort — converts to base unit (grams)
  it('parses "1 lb 4 oz" → base grams as g quantity', () => {
    const r = parseSize('1 lb 4 oz')
    // 1 lb = 453.592g, 4 oz = 4 * 28.3495 = 113.398g → total ≈ 566.99g
    expect(r).not.toBeNull()
    expect(r!.unit).toBe('g')
    expect(r!.quantity).toBeCloseTo(566.99, 1)
  })
  it('returns null for count multi-unit "1 dozen 6 each" — count is not a CanonicalUnit', () => {
    expect(parseSize('1 dozen 6 each')).toBeNull()
  })
})

// ─── convertQuantity() ────────────────────────────────────────────────────────

describe('convertQuantity() — same-dimension conversions', () => {
  it('1 lb → oz = 16', () => {
    expect(convertQuantity(1, 'lb', 'oz')).toBeCloseTo(16, 3)
  })
  it('1 oz → g ≈ 28.35', () => {
    expect(convertQuantity(1, 'oz', 'g')).toBeCloseTo(28.3495, 3)
  })
  it('same unit → same value (1 oz → oz)', () => {
    expect(convertQuantity(1, 'oz', 'oz')).toBeCloseTo(1, 3)
  })
  it('free-text alias: "lbs" → "grams"', () => {
    expect(convertQuantity(1, 'lbs', 'grams')).toBeCloseTo(453.592, 2)
  })
  it('free-text alias: case-insensitive "Each" → "ea"', () => {
    expect(convertQuantity(1, 'Each', 'ea')).toBeCloseTo(1, 3)
  })
  it('1 dozen → each = 12', () => {
    expect(convertQuantity(1, 'dozen', 'each')).toBeCloseTo(12, 3)
  })
  it('1 cup → fl oz ≈ 8', () => {
    expect(convertQuantity(1, 'cup', 'fl oz')).toBeCloseTo(8, 2)
  })
})

describe('convertQuantity() — cross-dimension returns null', () => {
  it('mass → volume: 1 lb → fl oz = null', () => {
    expect(convertQuantity(1, 'lb', 'fl oz')).toBeNull()
  })
  it('volume → mass: 1 ml → g = null', () => {
    expect(convertQuantity(1, 'ml', 'g')).toBeNull()
  })
  it('count → mass: 1 each → oz = null', () => {
    expect(convertQuantity(1, 'each', 'oz')).toBeNull()
  })
})

describe('convertQuantity() — unknown unit returns null', () => {
  it('unknown fromUnit → null', () => {
    expect(convertQuantity(1, 'furlong', 'oz')).toBeNull()
  })
  it('unknown toUnit → null', () => {
    expect(convertQuantity(1, 'lb', 'smidgen')).toBeNull()
  })
  it('both unknown → null', () => {
    expect(convertQuantity(1, 'furlong', 'smidgen')).toBeNull()
  })
})

// ─── Accuracy batch 2026-12: real store size strings ─────────────────────────
import { parseSizes, pickPackageSize } from './units.js'

describe('parseSize — size strings seen live at Kroger and Walmart', () => {
  it('reads a fraction: "1/2 gal" is half a gallon (was unparsed, then guessed as 240 g)', () => {
    expect(parseSize('1/2 gal')).toEqual({ quantity: 0.5, unit: 'gal' })
  })
  it('reads "16oz" with no space', () => {
    expect(parseSize('16oz')).toEqual({ quantity: 16, unit: 'oz' })
  })
  it('reads "1 lbs" and "2.25 lbs"', () => {
    expect(parseSize('1 lbs')).toEqual({ quantity: 1, unit: 'lb' })
    expect(parseSize('2.25 lbs')).toEqual({ quantity: 2.25, unit: 'lb' })
  })
  it('reads "8 count" and "18 ct" as a count', () => {
    expect(parseSize('8 count')).toEqual({ quantity: 8, unit: 'each' })
    expect(parseSize('18 ct')).toEqual({ quantity: 18, unit: 'each' })
  })
  it('reads the first size of "12 ct / 24 oz"', () => {
    expect(parseSize('12 ct / 24 oz')).toEqual({ quantity: 12, unit: 'each' })
  })
  it('ignores trailing packaging words: "20 oz Bag"', () => {
    expect(parseSize('20 oz Bag')).toEqual({ quantity: 20, unit: 'oz' })
  })
  it('reads "30.4 ounce" and "1 ea"', () => {
    expect(parseSize('30.4 ounce')).toEqual({ quantity: 30.4, unit: 'oz' })
    expect(parseSize('1 ea')).toEqual({ quantity: 1, unit: 'each' })
  })
  it('does not invent a size from a bare number or dimensions', () => {
    expect(parseSize('1')).toBeNull()
    expect(parseSize('Full')).toBeNull()
    expect(parseSize('12 Large')).toBeNull()
    expect(parseSize('9.063 x 4.000 x 5.375 in')).toBeNull()
  })
})

describe('parseSizes — every size stated in a piece of text', () => {
  it('finds both sizes in "12 ct / 24 oz"', () => {
    expect(parseSizes('12 ct / 24 oz')).toEqual([{ quantity: 12, unit: 'each' }, { quantity: 24, unit: 'oz' }])
  })
  it('finds the count in a Walmart egg title', () => {
    expect(parseSizes('Great Value Cage-Free Large White Eggs, 12 Count')).toEqual([{ quantity: 12, unit: 'each' }])
  })
  it('reads a bare "Gallon" and "Half Gallon" in a title', () => {
    expect(parseSizes('Great Value Whole Vitamin D Milk, Gallon')).toEqual([{ quantity: 1, unit: 'gal' }])
    expect(parseSizes('Kroger® Vitamin D Whole Milk Half Gallon')).toEqual([{ quantity: 0.5, unit: 'gal' }])
  })
  it('reads "Gallon, 128 fl oz" as two statements of the same size', () => {
    expect(parseSizes('Whole Milk, Gallon, 128 fl oz')).toEqual([{ quantity: 1, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' }])
  })
  it('reads "16 fl. oz." and "1 GL"', () => {
    expect(parseSizes('Kroger® Vitamin D Whole Milk 16 fl. oz. Bottle')).toEqual([{ quantity: 16, unit: 'fl_oz' }])
    expect(parseSizes('365 by Whole Foods Market Whole Milk, 1 GL')).toEqual([{ quantity: 1, unit: 'gal' }])
  })
  it('reads "Each" and "Dozen" as counts', () => {
    expect(parseSizes('Fresh Banana, Each')).toEqual([{ quantity: 1, unit: 'each' }])
    expect(parseSizes('Farm Eggs, Dozen')).toEqual([{ quantity: 12, unit: 'each' }])
  })
  it('does not treat ratios, percentages or brand numbers as sizes', () => {
    expect(parseSizes('Kroger® 80/20 Ground Beef Tray 1 LB')).toEqual([{ quantity: 1, unit: 'lb' }])
    expect(parseSizes("Nature's Own 100% Whole Wheat Bread")).toEqual([])
    expect(parseSizes('Fresh Bunch of Bananas – 5-7 Bananas')).toEqual([{ quantity: 1, unit: 'bunch' }])
    expect(parseSizes('365 by Whole Foods Market, Ground Beef, 80/20, Step 1, 16 Ounce')).toEqual([{ quantity: 16, unit: 'oz' }])
  })
  it('returns nothing for text with no size', () => {
    expect(parseSizes('Borden Whole Vitamin D Milk')).toEqual([])
  })
})

describe('pickPackageSize — the size to compare against what was asked for', () => {
  it('uses the count for a dozen-eggs request from "12 ct / 24 oz"', () => {
    expect(pickPackageSize('12 ct / 24 oz', 'Simple Truth Large Brown Eggs', 'dozen')).toEqual({ quantity: 12, unit: 'each' })
  })
  it('falls back to the title when the size field says nothing usable ("12 Large")', () => {
    expect(pickPackageSize('12 Large', 'Great Value Cage-Free Large White Eggs, 12 Count', 'dozen')).toEqual({ quantity: 12, unit: 'each' })
  })
  it('prefers the title total over "3 ct / 1 lb" (three 1 lb packs = 3 lb)', () => {
    expect(pickPackageSize('3 ct / 1 lb', 'Kroger® 80/20 Ground Beef Packs 3 LB BIG DEAL!', 'lb')).toEqual({ quantity: 3, unit: 'lb' })
  })
  it('uses the weight of "8 ct / 30.4 ounce" for a weight request', () => {
    expect(pickPackageSize('8 ct / 30.4 ounce', 'Kroger® 80/20 Ground Beef Patties', 'lb')).toEqual({ quantity: 30.4, unit: 'oz' })
  })
  it('returns the first stated size when the request unit is not a real unit (loaf)', () => {
    expect(pickPackageSize('20 oz', "Nature's Own 100% Whole Wheat Bread", 'loaf')).toEqual({ quantity: 20, unit: 'oz' })
  })
  it('returns null when neither field states a size — never a guess', () => {
    expect(pickPackageSize('1', 'Marketside Fresh Organic Bananas', 'lb')).toBeNull()
  })
})
