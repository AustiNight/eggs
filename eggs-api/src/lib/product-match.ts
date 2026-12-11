/**
 * Product matching — is a store product the thing the shopper asked for, and
 * what does it cost to buy the amount they asked for?
 *
 * Used for every source (Kroger, Walmart, the shopping index, retailer pages)
 * so the pick is never "the first result with a price". Three pure functions:
 *
 *   matchProduct(request, title)   name / key-attribute match, with the reason in words
 *   costForRequest(price, request, size)   packages needed and the line total, with a note
 *   chooseBest(request, candidates)        best match, or nothing + the closest thing seen
 *
 * Nothing here drops a result silently: a non-match keeps its reason, and the
 * caller shows "not found at this store" together with the closest product.
 */
import type { CanonicalUnit } from '../types/index.js'
import { BASE_DIMENSION, canonicalUnit, convert, pickPackageSize, toBase } from './units.js'
import { COUNTABLES } from '../data/countables.js'

// ─── Words ────────────────────────────────────────────────────────────────────

const STOP_WORDS = new Set(['the', 'and', 'of', 'a', 'an', 'or', 'for', 'with', 'fresh', 'in', 'by'])

/** A different kind of product, whatever was asked for — unless the request itself says the word. */
const OTHER_PRODUCT_WORDS = [
  'nectar', 'almondmilk', 'oatmilk', 'sunscreen', 'lotion', 'shampoo', 'soap', 'gel', 'spray', 'blended',
  'chip', 'dried', 'smoothie', 'juice', 'pepper', 'squash', 'leaf', 'leave', 'plantain', 'snack',
  'baby', 'flavored', 'flavor', 'candy', 'cookie', 'cereal', 'bar', 'yogurt', 'pudding', 'cake',
  'pie', 'ice', 'drink', 'beverage', 'sauce', 'seasoning', 'mix', 'powder', 'powdered', 'extract',
  'supplement', 'pet', 'frozen', 'canned', 'puree', 'jerky', 'broth', 'soup',
]

/** A different kind of product for a specific requested thing (keyed by a word of the request). */
const OTHER_PRODUCT_BY_HEAD: Record<string, string[]> = {
  bread: ['roll', 'bun', 'pita', 'lavash', 'muffin', 'bagel', 'crumb', 'stick', 'tortilla', 'crouton',
    'stuffing', 'dough', 'flatbread', 'naan', 'wrap', 'cracker', 'biscuit'],
  milk: ['chocolate', 'strawberry', 'vanilla', 'almond', 'oat', 'soy', 'coconut', 'evaporated',
    'condensed', 'buttermilk', 'goat', 'shake', 'creamer', 'kefir', 'cashew', 'rice', 'pea', 'banana'],
  egg: ['noodle', 'liquid', 'substitute', 'salad', 'boiled', 'cooked', 'roll', 'bite', 'patty',
    'sandwich', 'pasta', 'nog', 'dye', 'chocolate', 'plant'],
  beef: ['patty', 'burger', 'meatball', 'sausage', 'taco', 'seasoned', 'stew', 'roast', 'steak',
    'frank', 'ravioli', 'chili', 'bouillon', 'stick', 'plant', 'slider'],
}

/** Phrases that mean a different product for a requested thing. */
const OTHER_PRODUCT_PHRASES_BY_HEAD: Record<string, RegExp[]> = {
  egg: [/egg\s+whites?/],
}

/** "sliced" is a different product for produce (sliced frozen bananas) but normal for these. */
const SLICED_IS_NORMAL_FOR = new Set(['bread', 'loaf', 'cheese', 'ham', 'turkey', 'bacon', 'salami',
  'pepperoni', 'bagel', 'almond', 'mushroom', 'olive', 'pickle', 'beef', 'chicken', 'pork'])

/** Variants a shopper may not want: allowed, shown, and ranked after the plain product. */
const VARIANT_PHRASES = [
  'organic', 'lactose free', 'cage free', 'free range', 'pasture raised', 'grass fed', 'grassfed',
  'grassmilk', 'wagyu', 'angus', 'brown', 'omega', 'dha', 'ultra filtered', 'a2', 'gluten free',
  'sugar free', 'keto', 'carb balance', 'sprouted', 'honey', 'seeded', 'thin sliced', 'small slice',
  'half loaf', 'low sodium', 'unsalted', 'plant based', 'extra lean',
]

const SIZE_GRADES = ['small', 'medium', 'large', 'jumbo']

const MILK_FAT_OTHER = /\b[12]\s*%|skim|low\s*fat|lowfat|reduced\s+fat|fat\s+free|non-?fat/

// ─── Text helpers ─────────────────────────────────────────────────────────────

function singular(t: string): string {
  if (t.length <= 3 || /\d/.test(t)) return t
  if (t.endsWith('ies')) return t.slice(0, -3) + 'y'
  if (t.endsWith('oes')) return t.slice(0, -2)
  if (t.endsWith('ss') || t.endsWith('us')) return t
  if (t.endsWith('s')) return t.slice(0, -1)
  return t
}

function clean(text: string): string {
  return text.toLowerCase().replace(/[®™*]/g, '').replace(/[‐-―−]/g, '-').replace(/[‘’]/g, "'")
}

function tokens(text: string): string[] {
  return clean(text)
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9%/']+/)
    .map(t => t.replace(/^'+|'+$/g, '').replace(/'s$/, ''))
    .filter(Boolean)
    .map(singular)
}

function isRatio(t: string): boolean {
  return /^\d{1,2}\/\d{1,2}$/.test(t)
}

/** Remove the store's own name from a title so "Whole Foods" cannot supply the word "whole". */
function stripBanner(title: string, banner?: string): string {
  let t = clean(title)
  const names = new Set<string>()
  if (banner) {
    const b = clean(banner).trim()
    if (b) names.add(b)
    names.add(b.replace(/\s+(market|farmers market|supermarket|stores?)$/, ''))
  }
  names.add('365 by whole foods market')
  names.add('whole foods market')
  names.add('whole foods')
  for (const n of [...names].filter(Boolean).sort((a, b) => b.length - a.length)) {
    t = t.split(n).join(' ')
  }
  return t
}

// ─── matchProduct ─────────────────────────────────────────────────────────────

export interface MatchResult {
  matches: boolean
  /** Words of the request the title does not have. */
  missing: string[]
  /** Words in the title that make it a different product or a contradicting attribute. */
  conflicts: string[]
  /** Variants nobody asked for (organic, lactose free…). Allowed; shown; ranked after plain. */
  variants: string[]
  /** How many words of the shopper's clarification answer the title has. */
  preferredHits: number
  /** One plain sentence saying why it matched or did not. */
  reason: string
}

export interface MatchOptions {
  /** Store name, removed from the title before matching. */
  banner?: string
  /**
   * The shopper's clarification answers ("Loaf (sliced or unsliced)"). These
   * words are never required of a title, but a title that has them ranks higher
   * and they cannot count against it as "a different product".
   */
  preferred?: string[]
}

export function matchProduct(requestName: string, title: string, opts: MatchOptions = {}): MatchResult {
  const reqTokens = tokens(requestName).filter(t => !STOP_WORDS.has(t))
  const preferredTokens = [...new Set((opts.preferred ?? []).flatMap(p => tokens(p)).filter(t => !STOP_WORDS.has(t)))]
    .filter(t => !reqTokens.includes(t))
  const reqSet = new Set([...reqTokens, ...preferredTokens])
  const titleText = stripBanner(title, opts.banner)
  const titleTokens = new Set(tokens(titleText))
  const titleFlat = titleText.replace(/-/g, ' ')
  const reqFlat = clean(requestName).replace(/-/g, ' ')

  const missing: string[] = []
  const conflicts: string[] = []

  for (const t of reqTokens) {
    if (isRatio(t)) {
      const [lean, fat] = t.split('/')
      const has =
        new RegExp(`(^|[^0-9])${lean}\\s*/\\s*${fat}([^0-9]|$)`).test(titleText) ||
        new RegExp(`(^|[^0-9])${lean}\\s*%\\s*lean`).test(titleText)
      if (!has) missing.push(t)
      continue
    }
    if (!titleTokens.has(t)) missing.push(t)
  }

  // A different lean/fat ratio than the one asked for.
  const reqRatio = reqTokens.find(isRatio)
  if (reqRatio) {
    const lean = reqRatio.split('/')[0]
    for (const m of titleText.matchAll(/(\d{2})\s*%\s*lean/g)) {
      if (m[1] !== lean) conflicts.push(`${m[1]}% lean`)
    }
    for (const m of titleText.matchAll(/(?:^|[^0-9])(\d{2})\s*\/\s*(\d{1,2})(?![0-9])/g)) {
      if (m[1] !== lean) conflicts.push(`${m[1]}/${m[2]}`)
    }
  }

  // A different size grade (extra large / jumbo for "large").
  const reqGrade = SIZE_GRADES.find(g => reqSet.has(g))
  if (reqGrade) {
    if (reqGrade === 'large' && !reqSet.has('extra') && /extra[\s-]*large/.test(titleText)) conflicts.push('extra large')
    for (const g of SIZE_GRADES) {
      if (g !== reqGrade && titleTokens.has(g) && !(g === 'large' && conflicts.includes('extra large'))) conflicts.push(g)
    }
  }

  // Whole milk vs other fat levels.
  if (reqSet.has('whole') && reqSet.has('milk')) {
    const m = MILK_FAT_OTHER.exec(titleText)
    if (m) conflicts.push(m[0].trim())
  }

  // A different kind of product.
  const otherWords = new Set(OTHER_PRODUCT_WORDS)
  for (const head of Object.keys(OTHER_PRODUCT_BY_HEAD)) {
    if (reqSet.has(head)) for (const w of OTHER_PRODUCT_BY_HEAD[head]) otherWords.add(w)
  }
  if (![...reqSet].some(t => SLICED_IS_NORMAL_FOR.has(t))) otherWords.add('sliced')
  for (const w of otherWords) {
    if (titleTokens.has(w) && !reqSet.has(w)) conflicts.push(w)
  }
  for (const head of Object.keys(OTHER_PRODUCT_PHRASES_BY_HEAD)) {
    if (!reqSet.has(head)) continue
    for (const re of OTHER_PRODUCT_PHRASES_BY_HEAD[head]) {
      const m = re.exec(titleFlat)
      if (m && !reqFlat.includes(m[0])) conflicts.push(m[0])
    }
  }

  const variants = VARIANT_PHRASES.filter(v => {
    const re = new RegExp(`(^|[^a-z0-9])${v}([^a-z0-9]|$)`)
    return re.test(titleFlat) && !re.test(reqFlat)
  })

  const preferredHits = preferredTokens.filter(t => titleTokens.has(t)).length
  const matches = missing.length === 0 && conflicts.length === 0
  let reason: string
  if (matches) {
    reason = `Matches "${requestName}": the product name has ${reqTokens.join(', ')}.`
    if (preferredTokens.length) {
      const hit = preferredTokens.filter(t => titleTokens.has(t))
      reason += hit.length
        ? ` From your answer it also has ${hit.join(', ')}.`
        : ` It does not mention your answer (${(opts.preferred ?? []).join('; ')}).`
    }
    if (variants.length) reason += ` Variant you did not ask for: ${variants.join(', ')}.`
  } else {
    const parts: string[] = []
    if (missing.length) parts.push(`the name does not say ${missing.map(m => `"${m}"`).join(', ')}`)
    if (conflicts.length) parts.push(`it is a different product or attribute (${conflicts.map(c => `"${c}"`).join(', ')})`)
    reason = `Not "${requestName}": ${parts.join('; ')}.`
  }
  return { matches, missing, conflicts, variants, preferredHits, reason }
}

// ─── costForRequest ───────────────────────────────────────────────────────────

export interface ItemRequest {
  name: string
  quantity: number
  /** Free text as the shopper wrote it: "lb", "dozen", "loaf". */
  unit: string
  /** The shopper's clarification answers, if any (see MatchOptions.preferred). */
  preferred?: string[]
}

export interface RequestCost {
  /** Price of one package × packages needed to cover the requested amount. */
  lineTotal: number
  packages: number
  /** False when the package size is unknown or cannot be compared with the request. */
  comparable: boolean
  /** True when the smallest way to buy this is noticeably more than was asked for. */
  overbuy: boolean
  /** True when the package count rests on a typical weight (bananas sold each for a per-lb request). */
  approximate: boolean
  /** Plain-words explanation, when there is something the shopper should know. */
  note?: string
}

type Size = { quantity: number; unit: CanonicalUnit }

const round2 = (n: number) => Math.round(n * 100) / 100
const fmtNum = (n: number) => String(Math.round(n * 100) / 100)
const fmtUnit = (u: string) => (u === 'fl_oz' ? 'fl oz' : u)
const fmtSize = (s: { quantity: number; unit: string }) => `${fmtNum(s.quantity)} ${fmtUnit(s.unit)}`

/** ceil() that forgives unit-conversion float dust (1 gal = 128.0000001 fl oz). */
function packagesFor(ratio: number): number {
  return Math.max(1, Math.ceil(ratio - 1e-6 * Math.max(1, ratio)))
}

function findCountable(name: string) {
  const req = new Set(tokens(name))
  let best: (typeof COUNTABLES)[number] | null = null
  let bestLen = 0
  for (const e of COUNTABLES) {
    const names = [e.canonicalName, ...e.synonyms]
    for (const n of names) {
      const nt = tokens(n)
      if (nt.length > bestLen && nt.every(t => req.has(t))) {
        best = e
        bestLen = nt.length
      }
    }
  }
  return best
}

export function costForRequest(unitPrice: number, request: ItemRequest, pricedSize: Size | null): RequestCost {
  const one = round2(unitPrice)
  const asked = `${fmtNum(request.quantity)} ${request.unit}`
  if (!pricedSize || !(pricedSize.quantity > 0)) {
    return {
      lineTotal: one, packages: 1, comparable: false, overbuy: false, approximate: false,
      note: 'Package size not stated; priced as one package.',
    }
  }

  const reqUnit = canonicalUnit(request.unit)
  // "loaf", "bag", "can": not a measure. The shopper wants that many packages.
  if (!reqUnit) {
    const packages = Math.max(1, Math.ceil(request.quantity - 1e-9))
    return { lineTotal: round2(unitPrice * packages), packages, comparable: true, overbuy: false, approximate: false }
  }

  const reqBase = toBase(request.quantity, reqUnit)
  const pkgBase = toBase(pricedSize.quantity, pricedSize.unit)

  if (reqBase.base === pkgBase.base) {
    const inPkgUnits = convert(request.quantity, reqUnit, pricedSize.unit) as number
    const packages = packagesFor(inPkgUnits / pricedSize.quantity)
    const bought = packages * pkgBase.qty
    const overbuy = bought > reqBase.qty * 1.02
    let note: string | undefined
    if (packages > 1) note = `${packages} × ${fmtSize(pricedSize)} to cover ${asked}.`
    else if (overbuy) note = `Pack is ${fmtSize(pricedSize)}; you asked for ${asked}.`
    return { lineTotal: round2(unitPrice * packages), packages, comparable: true, overbuy, approximate: false, ...(note ? { note } : {}) }
  }

  // Weight ↔ count, bridged by a typical weight per piece (bananas, eggs…).
  const countable =
    (reqBase.base === 'g' && pkgBase.base === 'count') || (reqBase.base === 'count' && pkgBase.base === 'g')
      ? findCountable(request.name)
      : null
  if (countable) {
    const each = countable.typicalEachWeightG
    if (reqBase.base === 'g') {
      const piecesNeeded = Math.max(1, Math.ceil(reqBase.qty / each - 1e-6))
      const packages = packagesFor(piecesNeeded / pkgBase.qty)
      const overbuy = packages * pkgBase.qty * each > reqBase.qty * 1.5
      return {
        lineTotal: round2(unitPrice * packages), packages, comparable: true, overbuy, approximate: true,
        note: `Sold by count (${fmtSize(pricedSize)}): about ${piecesNeeded} cover ${asked} (typical ${countable.canonicalName} ≈ ${each} g). The count is an estimate.`,
      }
    }
    const gramsNeeded = reqBase.qty * each
    const packages = packagesFor(gramsNeeded / pkgBase.qty)
    const pieces = Math.round(pkgBase.qty / each)
    return {
      lineTotal: round2(unitPrice * packages), packages, comparable: true,
      overbuy: packages * pkgBase.qty > gramsNeeded * 1.5, approximate: true,
      note: `Sold by weight (${fmtSize(pricedSize)}, about ${pieces} at ≈ ${each} g each) for ${asked}. The count is an estimate.`,
    }
  }

  return {
    lineTotal: one, packages: 1, comparable: false, overbuy: false, approximate: false,
    note: `Listed size ${fmtSize(pricedSize)} can't be compared with ${asked}; priced as one package.`,
  }
}

// ─── chooseBest ───────────────────────────────────────────────────────────────

export interface MatchCandidate<T> {
  title: string
  /** Price of one package (or per unit of sizeText for by-weight items). */
  price: number
  /** The store's own size text, when it has one ("12 ct / 24 oz"). */
  sizeText?: string
  /** The store says it is out of stock / not available. */
  unavailable?: boolean
  ref: T
}

export interface Evaluated<T> {
  candidate: MatchCandidate<T>
  match: MatchResult
  pricedSize: Size | null
  cost: RequestCost
}

export interface Choice<T> {
  /** Best matching product, or null when nothing matched ("not found at this store"). */
  chosen: Evaluated<T> | null
  /** Every product that matched, best first. */
  matched: Evaluated<T>[]
  /** When nothing matched: the nearest product seen, with why it is not a match. */
  closest: Evaluated<T> | null
  /** How many products were looked at. */
  considered: number
}

export function chooseBest<T>(
  request: ItemRequest,
  candidates: MatchCandidate<T>[],
  opts: { banner?: string } = {},
): Choice<T> {
  const matchOpts: MatchOptions = { banner: opts.banner, preferred: request.preferred }
  const evaluated: Evaluated<T>[] = candidates.map(candidate => {
    const pricedSize = pickPackageSize(candidate.sizeText ?? '', candidate.title, request.unit)
    return {
      candidate,
      match: matchProduct(request.name, candidate.title, matchOpts),
      pricedSize,
      cost: costForRequest(candidate.price, request, pricedSize),
    }
  })

  const rank = (e: Evaluated<T>): number[] => [
    e.candidate.unavailable ? 1 : 0,
    e.match.variants.length ? 1 : 0,
    -e.match.preferredHits,
    e.cost.comparable ? 0 : 1,
    e.cost.lineTotal,
    e.cost.overbuy ? 1 : 0,
  ]
  const cmp = (a: Evaluated<T>, b: Evaluated<T>): number => {
    const ra = rank(a)
    const rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]
    return 0 // stable sort keeps the store's own relevance order
  }

  const matched = evaluated.filter(e => e.match.matches).sort(cmp)
  let closest: Evaluated<T> | null = null
  if (matched.length === 0 && evaluated.length > 0) {
    closest = [...evaluated].sort(
      (a, b) =>
        a.match.missing.length + a.match.conflicts.length - (b.match.missing.length + b.match.conflicts.length),
    )[0]
  }
  return { chosen: matched[0] ?? null, matched, closest, considered: candidates.length }
}

/** Is the size still the same dimension as the request (used by callers to label size notes)? */
export function sameDimension(requestUnit: string, size: Size | null): boolean {
  const u = canonicalUnit(requestUnit)
  return !!u && !!size && BASE_DIMENSION[u] === BASE_DIMENSION[size.unit]
}
