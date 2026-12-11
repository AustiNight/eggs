import { describe, it, expect } from 'vitest'
import { extractProductBlock, htmlToText } from './product-block.js'

// Page excerpts below are real Firecrawl output captured 2026-12-11.

const WF_BREAD = `[Grocery Pickup & Delivery](https://www.wholefoodsmarket.com/grocery)

Delivering to 20170

Update Location

![365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ 1](https://m.media-amazon.com/images/I/51YVt8YUEtL.jpg)

365 by Whole Foods Market

# 365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ

$3.39

($0.17 / ounce)

SNAP EBT eligible

Delivery to20170 Change Address

Add to Cart

## Description

- No hydrogenated fats

## Similar items available near you

[![Honey Wheat Bread](https://m.media-amazon.com/x.jpg)\\
\\
365 by Whole Foods Market Honey Wheat Bread, 24 OZ\\
\\
$4.29](https://www.wholefoodsmarket.com/grocery/product/honey-wheat)
`

const WF_MILK_OOS = `365 by Whole Foods Market

# Whole Milk, Gallon, 128 fl oz

Currently unavailable for delivery to 78704

Out of Stock

Add to Cart

## Similar items available near you

[![365 by Whole Foods Market Spring Water 1 GL, 1 GL](https://m.media-amazon.com/images/I/61r6.jpg)\\
\\
365 by Whole Foods Market Spring Water 1 GL, 1 GL\\
\\
$1.49](https://www.wholefoodsmarket.com/grocery/product/spring-water)

[![Lowfat 1% Milk, Gallon, 128 fl oz](https://m.media-amazon.com/images/I/51Dw.jpg)\\
\\
Lowfat 1% Milk, Gallon, 128 fl oz\\
\\
$5.69](https://www.wholefoodsmarket.com/grocery/product/lowfat)
`

const CM_MILK = `[Home](https://www.centralmarket.com/) [Dairy & Eggs](https://www.centralmarket.com/product-category/dairy-and-eggs/483468)

![](https://images.heb.com/is/image/HEBGrocery/000931316-1)

Central Market Organics Whole Milk, 1 gal

$7.48ea

Login to add

• Certified USDA Organic

## Customers Also Bought

[![](https://images.heb.com/is/image/HEBGrocery/000690986)\\
\\
Central Market Organics Whole Milk, 1/2 gal\\
\\
$3.97ea](https://www.centralmarket.com/product/x/690986)
`

const TT_CAROUSEL_FIRST = `![Signature SELECT Bread 100% Wheat - 20 Oz - Image 1](https://images.albertsons-media.com/a.jpg)

[Sara Lee Bread $4.99 , 1 of 5 ](https://www.tomthumb.com/shop/pd/1)

$4.99 $4.99

$1.00 off Bread When you buy Nabisco
`

describe('extractProductBlock — name and price must sit together', () => {
  it('reads title and price under the page heading (Whole Foods bread)', () => {
    const r = extractProductBlock({ markdown: WF_BREAD }, '365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ')
    expect(r.block).toMatchObject({ title: '365 by Whole Foods Market, Organic Whole Wheat Bread, 20 OZ', price: 3.39, source: 'page_text' })
    expect(r.locationNote).toMatch(/20170/)
  })

  it('does NOT take a "similar items" price when the product itself shows none (out of stock)', () => {
    const r = extractProductBlock({ markdown: WF_MILK_OOS }, 'Whole Milk, Gallon, 128 fl oz')
    expect(r.block).toBeNull()
    expect(r.reason).toMatch(/out of stock|unavailable/i)
    expect(r.locationNote).toMatch(/78704/)
  })

  it('finds the title on a plain line when the page has no heading (Central Market)', () => {
    const r = extractProductBlock({ markdown: CM_MILK }, 'Central Market Organics Whole Milk, 1 gal')
    expect(r.block).toMatchObject({ title: 'Central Market Organics Whole Milk, 1 gal', price: 7.48, priceUnit: 'each' })
  })

  it('prefers the page\'s own structured product data (Tom Thumb), ignoring carousel prices in the text', () => {
    const r = extractProductBlock({
      markdown: TT_CAROUSEL_FIRST,
      product: { title: 'Signature SELECT Bread 100% Wheat - 20 Oz', variants: [{ price: { amount: 3.99, currency: 'USD' }, availability: { inStock: true } }] },
    }, 'Signature SELECT Bread, 100% Whole Wheat - 20')
    expect(r.block).toMatchObject({ title: 'Signature SELECT Bread 100% Wheat - 20 Oz', price: 3.99, source: 'structured' })
  })

  it('a page with only carousel prices and no product title is not verified', () => {
    const r = extractProductBlock({ markdown: TT_CAROUSEL_FIRST }, 'Signature SELECT Bread 100% Wheat - 20 Oz')
    expect(r.block).toBeNull()
    expect(r.reason).toBeTruthy()
  })

  it('reads a per-pound price and its unit', () => {
    const r = extractProductBlock({ markdown: '# Organic Bananas\n\n$0.79 / lb\n\nAdd to Cart\n' }, 'Organic Bananas')
    expect(r.block).toMatchObject({ price: 0.79, priceUnit: 'lb' })
  })

  it('skips a struck-through "was" price and takes the current one', () => {
    const r = extractProductBlock({ markdown: '# Sara Lee Whole Wheat Bread 20 oz\n\n~~$4.49~~ $2.50\n' }, 'Sara Lee Whole Wheat Bread 20 oz')
    expect(r.block?.price).toBe(2.5)
  })

  it('a price in another product\'s link inside the block does not count', () => {
    const md = '# Kroger Whole Milk Gallon\n\n[Try Organic Milk $7.49](https://x.example/p/2)\n\nPrice unavailable online\n\n## Details\n'
    expect(extractProductBlock({ markdown: md }, 'Kroger Whole Milk Gallon').block).toBeNull()
  })

  it('reads JSON-LD Product data from raw HTML', () => {
    const html = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"H-E-B Whole Milk, 1 gal","offers":{"@type":"Offer","price":"3.56","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script></head><body><h1>H-E-B Whole Milk, 1 gal</h1><div>Other thing $9.99</div></body></html>`
    const r = extractProductBlock({ html }, 'H-E-B Whole Milk, 1 gal')
    expect(r.block).toMatchObject({ title: 'H-E-B Whole Milk, 1 gal', price: 3.56, source: 'structured' })
  })

  it('reads a heading + price from raw HTML with no structured data', () => {
    const html = '<html><body><nav>Deals $1.00</nav><h1>Sprouts Large Eggs, 12 ct</h1><div class="price"><span>$3.49</span></div><h2>You may also like</h2><div>Brown Eggs $5.99</div></body></html>'
    const r = extractProductBlock({ html }, 'Sprouts Large Eggs 12 ct')
    expect(r.block).toMatchObject({ title: 'Sprouts Large Eggs, 12 ct', price: 3.49 })
  })

  it('says so when the product name is not on the page at all', () => {
    const r = extractProductBlock({ markdown: '# Access Denied\n\nYou do not have permission.\n' }, 'Whole Milk, Gallon')
    expect(r.block).toBeNull()
    expect(r.reason).toMatch(/name/i)
  })
})

describe('htmlToText', () => {
  it('keeps headings as markdown headings and drops scripts', () => {
    const t = htmlToText('<h1>Title</h1><script>var x = "$1.00"</script><p>$2.00</p><h2>More</h2>')
    expect(t).toContain('# Title')
    expect(t).toContain('## More')
    expect(t).not.toContain('$1.00')
  })
})

describe('extractProductBlock — conditions the page attaches to the price', () => {
  const TT_EGGS = `# Lucerne Farms Eggs Large - 12 Count

Member PriceValid for orders through 12/17/2026

Your Price $1.29 each $1.29 ea $1.99 Original Price $1.99

Shopping Options for 76109 [Change ZIP](https://www.tomthumb.com/x)
`
  const product = { title: 'Lucerne Farms Eggs Large - 12 Count', variants: [{ price: { amount: 1.29 }, availability: { inStock: true } }] }

  it('says which ZIP the page was priced for ("Shopping Options for 76109")', () => {
    const r = extractProductBlock({ markdown: TT_EGGS, product }, 'Lucerne Farms Eggs Large - 12 Count')
    expect(r.block?.price).toBe(1.29)
    expect(r.locationNote).toMatch(/76109/)
  })

  it('says when the price is a member (loyalty) price', () => {
    const r = extractProductBlock({ markdown: TT_EGGS, product }, 'Lucerne Farms Eggs Large - 12 Count')
    expect(r.conditionNote).toMatch(/member price/i)
  })

  it('adds no member note when the page does not mention one', () => {
    const r = extractProductBlock({ markdown: '# Lucerne Farms Eggs Large - 12 Count\n\n$1.99 each\n', product: null }, 'Lucerne Farms Eggs Large - 12 Count')
    expect(r.conditionNote).toBeUndefined()
  })
})
