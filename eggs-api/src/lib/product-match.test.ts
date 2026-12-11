import { describe, it, expect } from 'vitest'
import { matchProduct, costForRequest, chooseBest } from './product-match.js'

// Titles below are real results captured from Kroger, Walmart and the Serper
// shopping index on 2026-12-11 (Dallas 75201).

describe('matchProduct — is this title the thing that was asked for?', () => {
  it('accepts a plain whole wheat loaf', () => {
    const m = matchProduct('whole wheat bread', "Nature's Own 100% Whole Wheat Bread")
    expect(m.matches).toBe(true)
    expect(m.missing).toEqual([])
  })
  it('rejects multigrain bread for whole wheat bread (live wrong pick at Whole Foods)', () => {
    const m = matchProduct('whole wheat bread', '365 by Whole Foods Market Multigrain Bread, 24 OZ', { banner: 'Whole Foods Market' })
    expect(m.matches).toBe(false)
    expect(m.missing).toContain('wheat')
  })
  it('does not let the store name supply a missing word ("Whole" Foods)', () => {
    const m = matchProduct('whole milk', '365 by Whole Foods Market, 2% Reduced Fat Milk, 1 Gallon', { banner: 'Whole Foods Market' })
    expect(m.matches).toBe(false)
  })
  it('rejects tortillas for bread (live wrong pick at Tom Thumb)', () => {
    const m = matchProduct('whole wheat bread', 'Mission Carb Balance Soft Taco Whole Wheat Tortillas')
    expect(m.matches).toBe(false)
    expect(m.missing).toContain('bread')
  })
  it('rejects a different kind of bread product (pita, english muffins, crumbs)', () => {
    expect(matchProduct('whole wheat bread', '365 by Whole Foods Market Whole Wheat Pita Bread, 12 OZ').matches).toBe(false)
    expect(matchProduct('whole wheat bread', "Joseph's™ Flax Oat Bran Whole Wheat Lavash Bread").matches).toBe(false)
  })
  it('accepts 80/20 beef written as "80% Lean/20% Fat"', () => {
    expect(matchProduct('ground beef 80/20', 'All Natural* 80% Lean/20% Fat Ground Beef Chuck, 1 lb Tray').matches).toBe(true)
    expect(matchProduct('ground beef 80/20', 'Kroger® 80/20 Ground Beef Tray 1 LB').matches).toBe(true)
  })
  it('rejects 93/7 beef for an 80/20 request (live wrong pick at Walmart)', () => {
    const m = matchProduct('ground beef 80/20', 'All Natural* 93% Lean/7% Fat Lean Ground Beef, 1 lb Tray')
    expect(m.matches).toBe(false)
    expect(m.conflicts.join(' ')).toMatch(/93/)
  })
  it('rejects patties and burgers for ground beef', () => {
    expect(matchProduct('ground beef 80/20', 'Kroger® 80/20 Ground Beef Patties').matches).toBe(false)
    expect(matchProduct('ground beef 80/20', 'Simple Truth® 80/20 Natural Beef Burgers').matches).toBe(false)
  })
  it('accepts large eggs, rejects extra large for a large request', () => {
    expect(matchProduct('large eggs', 'Kroger® Grade A Large White Eggs').matches).toBe(true)
    const xl = matchProduct('large eggs', 'Kroger® Grade A Extra Large White Eggs')
    expect(xl.matches).toBe(false)
    expect(xl.conflicts).toContain('extra large')
  })
  it('accepts bananas; rejects banana peppers, chips, smoothies, plantains', () => {
    expect(matchProduct('bananas', 'Fresh Bunch of Bananas – 5-7 Bananas').matches).toBe(true)
    expect(matchProduct('bananas', 'Fresh Banana, Each').matches).toBe(true)
    expect(matchProduct('bananas', 'Fresh Yellow Banana Peppers').matches).toBe(false)
    expect(matchProduct('bananas', 'Bare® Baked Crunchy Simply Banana Chips Dried Fruit Snack').matches).toBe(false)
    expect(matchProduct('bananas', 'Naked Boosted Smoothie Strawberry Banana Machine').matches).toBe(false)
    expect(matchProduct('bananas', 'Great Value Sliced Bananas, 16 oz Bag').matches).toBe(false)
    expect(matchProduct('bananas', 'Fresh Plantain - Single').matches).toBe(false)
  })
  it('accepts whole milk; rejects other fat levels', () => {
    expect(matchProduct('whole milk', 'Kroger® Vitamin D Whole Milk Gallon').matches).toBe(true)
    expect(matchProduct('whole milk', 'Kroger® 2% Reduced Fat Milk Gallon').matches).toBe(false)
  })
  it('flags variants the shopper did not ask for, without rejecting them', () => {
    const m = matchProduct('whole milk', 'Simple Truth Organic® Lactose Free Vitamin D Whole Milk Half Gallon')
    expect(m.matches).toBe(true)
    expect(m.variants).toEqual(expect.arrayContaining(['organic', 'lactose free']))
  })
  it('does not flag a variant the shopper asked for', () => {
    expect(matchProduct('organic whole milk', 'Simple Truth Organic® Vitamin D Whole Milk Gallon').variants).toEqual([])
  })
  it('explains itself in plain words', () => {
    expect(matchProduct('whole wheat bread', '365 Multigrain Bread, 24 OZ').reason).toMatch(/wheat/i)
    expect(matchProduct('whole wheat bread', "Nature's Own 100% Whole Wheat Bread").reason).toMatch(/whole, wheat, bread/i)
  })
})

describe('costForRequest — what it costs to buy what was asked for', () => {
  it('one exact package: 1 gal asked, 128 fl oz jug', () => {
    const c = costForRequest(3.62, { name: 'whole milk', quantity: 1, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' })
    expect(c.lineTotal).toBe(3.62)
    expect(c.packages).toBe(1)
    expect(c.comparable).toBe(true)
  })
  it('two half gallons to cover a gallon, and says so', () => {
    const c = costForRequest(1.99, { name: 'whole milk', quantity: 1, unit: 'gal' }, { quantity: 0.5, unit: 'gal' })
    expect(c.lineTotal).toBe(3.98)
    expect(c.packages).toBe(2)
    expect(c.note).toMatch(/2 × 0\.5 gal/)
  })
  it('a 3 lb pack for a 1 lb request costs the whole pack, and says it is more than asked', () => {
    const c = costForRequest(20, { name: 'ground beef 80/20', quantity: 1, unit: 'lb' }, { quantity: 3, unit: 'lb' })
    expect(c.lineTotal).toBe(20)
    expect(c.overbuy).toBe(true)
    expect(c.note).toMatch(/3 lb.*asked for 1 lb/)
  })
  it('18 eggs for a dozen is flagged as more than asked', () => {
    const c = costForRequest(2.79, { name: 'large eggs', quantity: 1, unit: 'dozen' }, { quantity: 18, unit: 'each' })
    expect(c.overbuy).toBe(true)
    expect(c.packages).toBe(1)
  })
  it('12 eggs for a dozen is exact', () => {
    const c = costForRequest(1.89, { name: 'large eggs', quantity: 1, unit: 'dozen' }, { quantity: 12, unit: 'each' })
    expect(c.overbuy).toBe(false)
    expect(c.note).toBeUndefined()
  })
  it('bananas sold each for a 1 lb request: counts bananas by typical weight and labels it an estimate', () => {
    const c = costForRequest(0.2, { name: 'bananas', quantity: 1, unit: 'lb' }, { quantity: 1, unit: 'each' })
    expect(c.packages).toBe(4)
    expect(c.lineTotal).toBe(0.8)
    expect(c.approximate).toBe(true)
    expect(c.note).toMatch(/about 4/)
  })
  it('a unit that is not a measure (loaf) means that many packages', () => {
    expect(costForRequest(4.29, { name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, { quantity: 20, unit: 'oz' }).lineTotal).toBe(4.29)
    const two = costForRequest(4.29, { name: 'whole wheat bread', quantity: 2, unit: 'loaf' }, { quantity: 20, unit: 'oz' })
    expect(two.packages).toBe(2)
    expect(two.lineTotal).toBe(8.58)
  })
  it('unknown size: one package, not comparable, and says so', () => {
    const c = costForRequest(4.81, { name: 'whole milk', quantity: 1, unit: 'gal' }, null)
    expect(c.lineTotal).toBe(4.81)
    expect(c.comparable).toBe(false)
    expect(c.note).toMatch(/size not stated/i)
  })
  it('a size in another dimension with no known conversion is not comparable', () => {
    const c = costForRequest(4.81, { name: 'whole milk', quantity: 1, unit: 'gal' }, { quantity: 240, unit: 'g' })
    expect(c.comparable).toBe(false)
    expect(c.note).toMatch(/can.t be compared/i)
  })
  it('float dust does not buy an extra package (1 gal vs 128 fl oz)', () => {
    expect(costForRequest(3.3, { name: 'milk', quantity: 1, unit: 'gal' }, { quantity: 128, unit: 'fl_oz' }).packages).toBe(1)
  })
})

describe('chooseBest — pick by match, then by cost for the requested amount', () => {
  const eggs = [
    { title: 'Kroger® Grade A Large White Eggs', price: 2.79, sizeText: '18 ct', ref: 'a' },
    { title: 'Kroger® Grade A Large White Eggs', price: 1.89, sizeText: '12 ct', ref: 'b' },
    { title: "Eggland's Best Classic Large White Eggs", price: 4.49, sizeText: '12 ct', ref: 'c' },
    { title: 'Kroger® Grade A Extra Large White Eggs', price: 2.09, sizeText: '12 ct', ref: 'd' },
    { title: 'Kroger® Grade A Large White Eggs', price: 9.29, sizeText: '60 ct', ref: 'e' },
  ]
  it('a dozen eggs picks the 12 ct carton, not the first result (18 ct)', () => {
    const r = chooseBest({ name: 'large eggs', quantity: 1, unit: 'dozen' }, eggs)
    expect(r.chosen?.candidate.ref).toBe('b')
    expect(r.chosen?.pricedSize).toEqual({ quantity: 12, unit: 'each' })
    expect(r.considered).toBe(5)
    expect(r.matched.length).toBe(4)
  })
  it('1 lb of 80/20 beef picks a 1 lb pack over the 3 lb pack', () => {
    const r = chooseBest({ name: 'ground beef 80/20', quantity: 1, unit: 'lb' }, [
      { title: 'Kroger® 80/20 Ground Beef Packs 3 LB BIG DEAL!', price: 20, sizeText: '3 ct / 1 lb', ref: 1 },
      { title: 'Kroger® 80/20 Ground Beef Tray 1 LB', price: 7.29, sizeText: '1 lb', ref: 2 },
      { title: 'Kroger® 80/20 Ground Beef Roll 1 LB', price: 5.99, sizeText: '1 lb', ref: 3 },
      { title: 'Kroger® 80/20 Ground Beef Patties', price: 12, sizeText: '8 ct / 30.4 ounce', ref: 4 },
    ])
    expect(r.chosen?.candidate.ref).toBe(3)
    expect(r.chosen?.cost.lineTotal).toBe(5.99)
  })
  it('1 gal of whole milk picks a gallon over the half gallon listed first', () => {
    const r = chooseBest({ name: 'whole milk', quantity: 1, unit: 'gal' }, [
      { title: 'Borden Whole Vitamin D Milk', price: 4.81, sizeText: '1/2 gal', ref: 1 },
      { title: 'Kroger® Vitamin D Whole Milk Gallon', price: 3.19, sizeText: '1 gal', ref: 2 },
      { title: 'Simple Truth Organic® Vitamin D Whole Milk Gallon', price: 7.49, sizeText: '1 gal', ref: 3 },
    ])
    expect(r.chosen?.candidate.ref).toBe(2)
  })
  it('a plain product beats a cheaper variant nobody asked for', () => {
    const r = chooseBest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, [
      { title: 'Sara Lee Delightful Honey Whole Wheat Bread', price: 1.0, sizeText: '20 oz', ref: 1 },
      { title: "Nature's Own 100% Whole Wheat Bread", price: 4.29, sizeText: '20 oz', ref: 2 },
    ])
    expect(r.chosen?.candidate.ref).toBe(2)
  })
  it('when nothing matches it chooses nothing and reports the closest thing seen with the reason', () => {
    const r = chooseBest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, [
      { title: '365 by Whole Foods Market Multigrain Bread, 24 OZ', price: 3.39, ref: 1 },
      { title: 'Mission Carb Balance Soft Taco Whole Wheat Tortillas', price: 5.99, ref: 2 },
    ], { banner: 'Whole Foods Market' })
    expect(r.chosen).toBeNull()
    expect(r.closest?.candidate.title).toMatch(/Multigrain|Tortillas/)
    expect(r.closest?.match.reason).toBeTruthy()
  })
  it('an unavailable product is not chosen while an available match exists, but is chosen (and flagged) when it is the only match', () => {
    const both = chooseBest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, [
      { title: 'Sara Lee 100% Whole Wheat Bread, 20 oz', price: 1.57, sizeText: '20 oz Bag', unavailable: true, ref: 1 },
      { title: 'Great Value 100% Whole Wheat Bread 20oz WHSE', price: 2.02, sizeText: '20 oz', ref: 2 },
    ])
    expect(both.chosen?.candidate.ref).toBe(2)
    const only = chooseBest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf' }, [
      { title: 'Sara Lee 100% Whole Wheat Bread, 20 oz', price: 1.57, sizeText: '20 oz Bag', unavailable: true, ref: 1 },
    ])
    expect(only.chosen?.candidate.ref).toBe(1)
    expect(only.chosen?.candidate.unavailable).toBe(true)
  })
  it('a product with a known size beats one with no stated size at a lower sticker price', () => {
    const r = chooseBest({ name: 'whole milk', quantity: 1, unit: 'gal' }, [
      { title: 'Borden Whole Vitamin D Milk', price: 2.0, sizeText: '', ref: 1 },
      { title: 'Kroger® Vitamin D Whole Milk Gallon', price: 3.19, sizeText: '1 gal', ref: 2 },
    ])
    expect(r.chosen?.candidate.ref).toBe(2)
  })
  it('returns nothing chosen and no closest for an empty list', () => {
    const r = chooseBest({ name: 'bananas', quantity: 1, unit: 'lb' }, [])
    expect(r.chosen).toBeNull()
    expect(r.closest).toBeNull()
    expect(r.considered).toBe(0)
  })
})

describe('clarification answers — applied as a preference, never as a hidden requirement', () => {
  it('an answer word lets a product through that would otherwise be "a different product"', () => {
    expect(matchProduct('whole wheat bread', 'Sara Lee Whole Wheat Hamburger Buns, 8 ct').matches).toBe(false)
    expect(matchProduct('whole wheat bread', 'Sara Lee Whole Wheat Bread Buns, 8 ct', { preferred: ['Rolls or buns'] }).matches).toBe(true)
  })
  it('a title that has the answer ranks above a cheaper one that does not', () => {
    const r = chooseBest({ name: 'ground beef', quantity: 1, unit: 'lb', preferred: ['80/20'] }, [
      { title: 'Ground Beef 73/27 Roll 1 LB', price: 4.99, sizeText: '1 lb', ref: 1 },
      { title: 'Kroger® 80/20 Ground Beef Roll 1 LB', price: 5.99, sizeText: '1 lb', ref: 2 },
    ])
    expect(r.chosen?.candidate.ref).toBe(2)
    expect(r.chosen?.match.reason).toMatch(/your answer/i)
  })
  it('an answer no title mentions does not empty the result', () => {
    const r = chooseBest({ name: 'whole wheat bread', quantity: 1, unit: 'loaf', preferred: ['Loaf (sliced or unsliced)'] }, [
      { title: "Nature's Own 100% Whole Wheat Bread", price: 4.29, sizeText: '20 oz', ref: 1 },
    ])
    expect(r.chosen?.candidate.ref).toBe(1)
    expect(r.chosen?.match.reason).toMatch(/does not mention your answer/i)
  })
})
