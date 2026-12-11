import { Hono } from 'hono'
import type {
  HonoEnv,
  PricePlanRequest,
  ShoppingPlan,
  StorePlan,
  StoreItem,
  IngredientLine,
  KrogerLocation,
  CanonicalUnit,
  UserProfile,
  ClarifiedAttributes,
  PlanDiagnostics,
  StoreIdentity
} from '../types/index.js'
import { CANONICAL_UNITS, validateSpecInput } from '../types/spec.js'
import type { ShoppableItemSpec } from '../types/spec.js'
import { computeBestBasketTotal, extractSpecs } from '../lib/planTotals.js'
import { parseSize, convertQuantity } from '../lib/units.js'
import { selectWinner } from '../lib/bestValue.js'
import { buildSearchQuery } from '../lib/query-builder.js'
import type { WinnerResult } from '../lib/bestValue.js'
import { getSupabase } from '../db/client.js'
import { requireAuthOrServiceKey } from '../middleware/auth.js'
import { enforceFreeLimit } from '../middleware/limits.js'
import { rateLimit } from '../middleware/ratelimit.js'
import { getProvider, type AnthropicTool } from '../providers/index.js'
import { KrogerClient } from '../integrations/kroger.js'
import { WalmartClient } from '../integrations/walmart.js'
import { IdpClient } from '../integrations/instacart-idp.js'
import { UsdaFdcClient } from '../integrations/usda-fdc.js'
import { OpenFoodFactsClient } from '../integrations/openfoodfacts.js'
import { OffTaxonomyClient } from '../integrations/off-taxonomy.js'
import { resolveProductSize } from '../lib/size-resolver.js'
import { gradeCandidates } from '../lib/candidate-grader.js'
import type { GradeRequest } from '../lib/candidate-grader.js'
import { getShopUrl, normalizeBanner } from '../integrations/store-urls.js'
import { validateUrls } from '../lib/url-validator.js'
import { verifyProductContent } from '../lib/content-verifier.js'
import type { StoreSearchResult } from '../integrations/StoreAdapter.js'
import { buildNarrativePrompt, fallbackNarrative, ungroundedAmounts } from './plan-narrative.js'
import type { NarrativeFacts } from './plan-narrative.js'
import { discoverPrice, type DiscoveredPrice, type DiscoveryDeps } from '../lib/price-discovery.js'
import { SerperClient } from '../integrations/serper.js'
import { TavilyClient } from '../integrations/tavily.js'
import { FirecrawlClient } from '../integrations/firecrawl.js'

const plan = new Hono<HonoEnv>()

// ── Line-total helper (Option A: user-quantity-driven) ───────────────────────
//
// Returns the amount the user actually pays to obtain their requested quantity.
//
//   packagesNeeded = ceil(ingredientQtyInPkgUnits / pricedSize.quantity)
//   lineTotal      = unitPrice × packagesNeeded
//
// Falls back to unitPrice × 1 when:
//   - pricedSize is null (no size parsed from the product string)
//   - units are in different dimensions (e.g. "each" spec vs mass package)
//
// The ingredient unit comes as free text from the frontend and is resolved via
// UNIT_ALIASES inside convertQuantity.  The pricedSize unit comes from parseSize
// which already returns a CanonicalUnit.
export function computeLineTotal(
  unitPrice: number,
  ingredient: { quantity: number; unit: string },
  pricedSize: { quantity: number; unit: string } | null,
): number {
  if (!pricedSize) return Math.round(unitPrice * 100) / 100

  const qtyInPkgUnits = convertQuantity(
    ingredient.quantity,
    ingredient.unit,
    pricedSize.unit,
  )

  // Dimension mismatch (e.g. count spec vs mass package) — buy 1 package
  if (qtyInPkgUnits === null) return Math.round(unitPrice * 100) / 100

  // Unit conversion leaves float dust (1 gal → 128.0000001 fl oz). Without the
  // tolerance an exact fit rounds up to an extra package and doubles the price.
  const ratio = qtyInPkgUnits / pricedSize.quantity
  const packagesNeeded = Math.max(1, Math.ceil(ratio - 1e-6 * Math.max(1, ratio)))
  return Math.round(unitPrice * packagesNeeded * 100) / 100
}

// Bounded-concurrency runner — caps simultaneous in-flight tasks so a large
// fan-out (e.g. discovery's 3-subrequest items) stays under Cloudflare's
// connection/subrequest ceilings. Order-preserving, never rejects (callers
// handle their own errors).
export async function runPooled<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  let next = 0
  async function worker() {
    while (next < tasks.length) {
      const idx = next++
      results[idx] = await tasks[idx]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker))
  return results
}

// ── Cache helpers ────────────────────────────────────────────────────────────
// Cache key shape: item:v1:{banner-slug}:{sha256(ingredient)}
// Cache value: { storeItem, cachedAt }. Entries expire after 24h.

interface CachedStoreItem {
  item: StoreItem
  storeName: string
  storeBanner: string
  storeAddress?: string
  storeId?: string
  priceSource: 'ai_estimated'
  cachedAt: number
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  const bytes = new Uint8Array(buf)
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

async function cacheKey(bannerNormalized: string, ingredientName: string, storeId?: string): Promise<string> {
  const normalized = ingredientName.trim().toLowerCase().replace(/\s+/g, ' ')
  const hash = await sha256Hex(normalized)
  // v2: store-scoped. v1 entries (no provenance) are never read again — they
  // expire via their own 24h TTL. storeId is 'unbound' until locator adapters
  // resolve retailerStoreId (Task 7 follow-up); read + write must agree on it.
  return `item:v2:${bannerNormalized.replace(/\s+/g, '-')}:${storeId ?? 'unbound'}:${hash.slice(0, 24)}`
}

// ── Kroger: search all ingredients across nearby locations ──────────────────
// Primary location anchors the store card; per-ingredient fallback cascades
// through secondary locations when primary has no priced match (common with
// Kroger's sparser "Fresh Fare" inventory). Each ingredient disambiguates
// independently.
async function searchKroger(
  ingredients: IngredientLine[],
  locations: KrogerLocation[],
  client: KrogerClient,
  offTaxonomyClient: OffTaxonomyClient
): Promise<{
  storeName: string
  storeAddress: string
  items: Record<string, StoreSearchResult>
  ontologyFallbackUsed: number
  ontologyFallbackSucceeded: number
} | null> {
  if (locations.length === 0) return null
  const primary = locations[0]
  const locationIds = locations.map(l => l.locationId)

  const items: Record<string, StoreSearchResult> = {}
  let ontologyFallbackUsed = 0
  let ontologyFallbackSucceeded = 0

  await Promise.allSettled(
    ingredients.map(async (ingredient) => {
      let result = await client.getPriceForIngredient(ingredient.name, locationIds)
      if (!result) {
        const broader = await offTaxonomyClient.broaderTerm(ingredient.name)
        if (broader && broader.toLowerCase() !== ingredient.name.toLowerCase()) {
          ontologyFallbackUsed++
          console.log(`[kroger] "${ingredient.name}" → broader "${broader}"`)
          result = await client.getPriceForIngredient(broader, locationIds)
          if (result) ontologyFallbackSucceeded++
        }
      }
      if (result) items[ingredient.id] = result
    })
  )

  return {
    storeName: primary.name,
    storeAddress: [
      primary.address.addressLine1,
      primary.address.city,
      primary.address.state
    ].join(', '),
    items,
    ontologyFallbackUsed,
    ontologyFallbackSucceeded,
  }
}

// ── Walmart: search all ingredients (national-ish pricing, optional zip) ─────
async function searchWalmart(
  ingredients: IngredientLine[],
  client: WalmartClient,
  offTaxonomyClient: OffTaxonomyClient,
  zipCode?: string
): Promise<{
  items: Record<string, {
    sku: string; name: string; brand: string
    regularPrice: number; promoPrice: number | null
    productUrl: string; size: string
  }>
  ontologyFallbackUsed: number
  ontologyFallbackSucceeded: number
}> {
  const items: Record<string, {
    sku: string; name: string; brand: string
    regularPrice: number; promoPrice: number | null
    productUrl: string; size: string
  }> = {}
  let ontologyFallbackUsed = 0
  let ontologyFallbackSucceeded = 0

  await Promise.allSettled(
    ingredients.map(async (ingredient) => {
      let result = await client.getPriceForIngredient(ingredient.name, zipCode)
      if (!result) {
        const broader = await offTaxonomyClient.broaderTerm(ingredient.name)
        if (broader && broader.toLowerCase() !== ingredient.name.toLowerCase()) {
          ontologyFallbackUsed++
          console.log(`[walmart] "${ingredient.name}" → broader "${broader}"`)
          result = await client.getPriceForIngredient(broader, zipCode)
          if (result) ontologyFallbackSucceeded++
        }
      }
      if (result) items[ingredient.id] = result
    })
  )

  return { items, ontologyFallbackUsed, ontologyFallbackSucceeded }
}

// ── Pure helper: validate + normalize AI-returned items (M5) ────────────────
// Extracted so it can be unit-tested without invoking the Anthropic SDK.
// Applies two post-processing passes:
//   1. pricedSize.unit validation — unknown units cause pricedSize to be nulled.
//   2. Confidence downgrade — 'real' or 'estimated_with_source' items with a
//      null pricedSize (after pass 1) are downgraded to 'estimated'.
export function validateAndNormalizeAiItems(rawItems: unknown[]): StoreItem[] {
  const validUnits = new Set<string>(CANONICAL_UNITS)

  return rawItems.map((raw) => {
    if (raw === null || typeof raw !== 'object') {
      console.warn('[ai-adapter] skipping non-object item in AI response')
      return null
    }

    const item = raw as StoreItem & { pricedSize?: { quantity: number; unit: string } | null }

    // Validate pricedSize.unit against CANONICAL_UNITS; null out on invalid unit.
    let pricedSize: { quantity: number; unit: CanonicalUnit } | null = null
    if (item.pricedSize != null) {
      if (validUnits.has(item.pricedSize.unit)) {
        pricedSize = { quantity: item.pricedSize.quantity, unit: item.pricedSize.unit as CanonicalUnit }
      } else {
        console.warn(`[ai-adapter] unknown pricedSize.unit "${item.pricedSize.unit}" for ${item.name} — nulling pricedSize`)
        pricedSize = null
      }
    }

    // Confidence downgrade when pricedSize is missing on non-estimated items.
    let confidence = item.confidence
    if ((confidence === 'real' || confidence === 'estimated_with_source') && pricedSize === null) {
      console.warn(`[ai-adapter] downgrading ${item.name} from ${confidence} to 'estimated' — pricedSize missing`)
      confidence = 'estimated'
    }

    return { ...item, pricedSize, confidence } as StoreItem
  }).filter((item): item is StoreItem => item !== null)
}

// Package size stated in a product title ("… Chicken Breast 10 oz", "Milk, 1 gal").
// Returns the last "<number> <unit>" in the title that parses as a real unit;
// null when the title states no size (unknown — never guessed).
export function sizeFromTitle(title: string): { quantity: number; unit: CanonicalUnit } | null {
  const matches = [...title.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*-?\s*(fl\.?\s*oz|[a-z]+)\b/g)]
  for (let i = matches.length - 1; i >= 0; i--) {
    const unitText = matches[i][2].replace(/\./g, '').replace(/\s+/g, ' ')
    const parsed = parseSize(`${matches[i][1]} ${unitText}`)
    if (parsed) return parsed
  }
  return null
}

// ── WS1 honesty contract: map a discovery result onto a StoreItem ────────────
export function applyDiscoveryResult(
  item: StoreItem,
  d: DiscoveredPrice,
  store: StoreIdentity,
  ingredient: { quantity: number; unit: string } | undefined,
): StoreItem {
  const verified = d.provenance === 'store_page_verified'
  // The price belongs to the product discovery found, which is not necessarily
  // the product the LLM described. Name and package size must come from that
  // same product — never pair a discovered price with the LLM's name/size.
  // When the title carries no parseable size, pricedSize is null (unknown) and
  // the size resolver gets a chance at it later; it is not guessed.
  const name = d.productTitle.trim() || item.name
  const pricedSize = d.productTitle.trim() ? sizeFromTitle(d.productTitle) : item.pricedSize
  const lineTotal = ingredient
    ? computeLineTotal(d.unitPrice, ingredient, pricedSize)
    : Math.round(d.unitPrice * 100) / 100
  return {
    ...item,
    name,
    pricedSize,
    unitPrice: d.unitPrice,
    lineTotal,
    confidence: verified ? 'real' : 'estimated_with_source',
    provenance: d.provenance,
    verifiedAt: d.verifiedAt,
    verifiedStoreId: verified ? d.verifiedStoreId : undefined,
    proofUrl: d.productUrl ?? undefined,
    productUrl: d.productUrl ?? undefined,
    shopUrl: d.productUrl ?? getShopUrl(store.banner, item.name),
  }
}

// Spec: "search-landing URLs never accompany a confidently-styled price."
// Replaces the old confidence='estimated_with_source' downgrade.
export function downgradeUnverified(item: StoreItem, banner: string, ingredientName: string): StoreItem {
  return {
    ...item,
    confidence: 'estimated',
    provenance: 'model_estimate',
    proofUrl: undefined,
    productUrl: undefined,
    verifiedStoreId: undefined,
    shopUrl: getShopUrl(banner, ingredientName),
  }
}

// Deterministically drop any AI-researched store that's already covered by a
// direct-API integration (Kroger, Walmart). The pass-1 prompt asks the model to
// skip these, but LLMs don't reliably obey "do not include X" — so we filter on
// the way out. Matches a banner family by normalized prefix: an AI "Kroger" or
// "Kroger Marketplace" is dropped when "Kroger" is API-covered.
export function dropApiCoveredAiStores<T extends { storeBanner: string; storeBannerNormalized?: string }>(
  aiStores: T[],
  apiCoveredStores: string[],
): T[] {
  const covered = apiCoveredStores.map(s => normalizeBanner(s)).filter(Boolean)
  return aiStores.filter(store => {
    const nb = store.storeBannerNormalized ?? normalizeBanner(store.storeBanner)
    const collides = covered.some(cb => nb === cb || nb.startsWith(cb + ' '))
    if (collides) console.log('[plan] dropping AI store already covered by API:', store.storeBanner)
    return !collides
  })
}

// Build the injected discovery deps from env; null when SERPER_API_KEY absent
// (whole discovery pre-pass is then skipped and the LLM path stands).
export function buildDiscoveryDeps(
  env: HonoEnv['Bindings'],
  counters: PlanDiagnostics['discovery'],
  onProviderError?: (source: 'serper' | 'tavily' | 'firecrawl', message: string) => void,
): DiscoveryDeps | null {
  if (!env.SERPER_API_KEY) return null
  const serper = new SerperClient(env.SERPER_API_KEY)
  const tavily = env.TAVILY_API_KEY ? new TavilyClient(env.TAVILY_API_KEY) : undefined
  const firecrawl = env.FIRECRAWL_API_KEY ? new FirecrawlClient(env.FIRECRAWL_API_KEY) : undefined
  if (onProviderError) {
    serper.onError = m => onProviderError('serper', m)
    if (tavily) tavily.onError = m => onProviderError('tavily', m)
    if (firecrawl) firecrawl.onError = m => onProviderError('firecrawl', m)
  }
  return {
    serper,
    tavily,
    firecrawl,
    directFetch: async (url, headers) => {
      try {
        const controller = new AbortController()
        const t = setTimeout(() => controller.abort(), 6000)
        const res = await fetch(url, {
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; EggsBot/1.0)', ...headers },
          signal: controller.signal,
        })
        clearTimeout(t)
        if (!res.ok) return null
        return await res.text()
      } catch { return null }
    },
    counters,
  }
}

// ── AI: search all non-API stores for ALL ingredients (cache-first) ──────────
// failureReason carries the real cause (upstream error text / stop reason) so a
// failed extended-store search is never just a silent boolean — it is persisted
// on the plan and shown to the user.
export type AiResearchStats = NonNullable<PlanDiagnostics['ai']['research']>
export type AiSearchResult = {
  stores: StorePlan[]; pass1Failed: boolean; pass2Failed: boolean; failureReason?: string; research?: AiResearchStats
  /** Set when research was not attempted because the user's store count was already filled. */
  skippedReason?: string
}

/**
 * The record_shopping_plan tool input should carry `stores` as an array. Claude
 * sometimes sends the whole array as one JSON-encoded string instead (seen live
 * 2026-12-11: a 7,344-character string, which crashed `.map`). Accept both; for
 * anything else say exactly what arrived so the failure is explainable.
 */
export function coerceToolStores(input: unknown): { stores: unknown[]; problem?: string } {
  const raw = (input as { stores?: unknown } | null)?.stores
  if (Array.isArray(raw)) return { stores: raw }
  if (raw === undefined || raw === null) return { stores: [], problem: 'the structured plan had no "stores" field' }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) return { stores: parsed }
      const nested = (parsed as { stores?: unknown } | null)?.stores
      if (Array.isArray(nested)) return { stores: nested }
      return { stores: [], problem: `"stores" was a JSON string that did not hold a list (${raw.length} chars): ${raw}` }
    } catch (e) {
      return { stores: [], problem: `"stores" was a string that is not valid JSON (${raw.length} chars, ${errText(e)}): ${raw}` }
    }
  }
  return { stores: [], problem: `"stores" was a ${typeof raw}, not a list: ${JSON.stringify(raw)}` }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function searchNonApiStores(
  ingredients: IngredientLine[],
  body: PricePlanRequest,
  user: { avoid_stores?: string[]; avoid_brands?: string[]; default_location_label?: string | null; subscription_tier?: string } | null,
  provider: ReturnType<typeof getProvider>,
  excludeStores: string[],
  /**
   * How many distinct stores the direct APIs cover. NOT excludeStores.length:
   * that list holds aliases (a Kroger store name AND "Kroger"), and counting
   * aliases told the model "Additional stores you must find via research: 0"
   * on every default 3-store search with Kroger + Walmart (live 2026-12-11),
   * so it never searched.
   */
  apiStoreCount: number = new Set(excludeStores.map(s => normalizeBanner(s)).filter(Boolean)).size
): Promise<AiSearchResult> {
  const additionalStores = Math.max(0, body.settings.maxStores - apiStoreCount)
  if (additionalStores === 0) {
    // The user's own store count is already filled by the direct-API stores.
    // Nothing to research; say so instead of making a call that finds nothing.
    console.log('[searchNonApiStores] skipped: maxStores', body.settings.maxStores, '<= direct-API stores', apiStoreCount)
    return { stores: [], pass1Failed: false, pass2Failed: false, skippedReason: `Your store count (${body.settings.maxStores}) is already filled by the ${apiStoreCount} directly connected ${apiStoreCount === 1 ? 'store' : 'stores'}, so no other stores were researched. Raise "max stores" to compare more.` }
  }
  const avoidStores = [...(body.settings.avoidStores ?? []), ...(user?.avoid_stores ?? [])]
  const avoidBrands = [...(body.settings.avoidBrands ?? []), ...(user?.avoid_brands ?? [])]
  const addressLine = user?.default_location_label
    ? `Chef location: ${user.default_location_label}`
    : `GPS coordinates: ${body.location.lat}, ${body.location.lng}`

  const itemLines = ingredients.map(i => `- ${i.quantity} ${i.unit} ${i.name} (id: ${i.id})`).join('\n')
  const excludeLine = excludeStores.length
    ? `\nDO NOT search these stores — they are covered by direct API integrations: ${excludeStores.join(', ')}`
    : ''

  // Cost caps per Anthropic web_search (billed $10/1k). Free users capped at 25
  // searches per plan (~$0.25 ceiling); Pro gets headroom to 100.
  const isPro = user?.subscription_tier === 'pro'
  const maxSearches = isPro ? 100 : 25
  // Token budgets: paid users get the model's effective max so large shopping
  // lists (20+ ingredients across 5+ stores) never silently truncate the
  // structured tool call. Free users keep generous-but-bounded ceilings to keep
  // worst-case Anthropic costs predictable. Haiku 4.5 supports up to 64K output
  // tokens per call.
  const PASS1_MAX_TOKENS = isPro ? 64000 : 8000
  const PASS2_MAX_TOKENS = isPro ? 64000 : 16000

  // Two-pass architecture:
  //   Pass 1 — RESEARCH. Web tools enabled, NO record tool. Model does free-form
  //            research and emits a plain-text summary. Often ends with
  //            stop_reason=end_turn which is fine here.
  //   Pass 2 — FORMAT. ONLY the record_shopping_plan client tool is offered,
  //            and tool_choice forces it. Model has only one thing it can do:
  //            emit the structured plan. Citations from pass 1 are handed to
  //            pass 2 verbatim so the model can attach real proofUrls.
  //
  // Why two passes: Haiku non-deterministically narrates-instead-of-finishes
  // when tools+client-tool share a single call. Forcing the client tool as the
  // ONLY option in pass 2 eliminates the failure mode.
  const researchTools: AnthropicTool[] = [
    { type: 'web_search_20260209', name: 'web_search', max_uses: maxSearches, allowed_callers: ['direct'] },
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: Math.floor(maxSearches / 2), allowed_callers: ['direct'] }
  ]

  const recordShoppingPlanTool: AnthropicTool = {
    name: 'record_shopping_plan',
    description: 'Emit the final structured shopping plan. For every item, report pricedSize — the package size YOU actually priced, not the user\'s input unit. Example: user asked for "2 lbs chicken breast" but you priced a 2.5 lb family pack from Whole Foods → pricedSize = { quantity: 2.5, unit: "lb" }. If you have no source (confidence=estimated), pricedSize may be null.',
    input_schema: {
      type: 'object',
      required: ['stores'],
      properties: {
        stores: {
          type: 'array',
          description: 'One entry per grocery store found. Include ALL stores — not just the cheapest.',
          items: {
            type: 'object',
            required: ['storeName', 'storeBanner', 'storeType', 'priceSource', 'items', 'subtotal', 'estimatedTax', 'grandTotal'],
            properties: {
              storeName: { type: 'string' },
              storeBanner: { type: 'string', description: 'Retailer brand, e.g. "Tom Thumb", "Target", "H-E-B"' },
              storeBannerNormalized: { type: 'string', description: 'Lowercase key with no geography, e.g. "tom thumb", "target"' },
              storeAddress: { type: 'string' },
              distanceMiles: { type: 'number' },
              storeType: { type: 'string', enum: ['physical', 'delivery', 'curbside'] },
              priceSource: { type: 'string', enum: ['ai_estimated'] },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['ingredientId', 'name', 'quantity', 'unit', 'unitPrice', 'lineTotal', 'confidence', 'isLoyaltyPrice', 'pricedSize'],
                  properties: {
                    ingredientId: { type: 'string' },
                    name: { type: 'string' },
                    sku: { type: ['string', 'null'] },
                    quantity: { type: 'number' },
                    unit: { type: 'string' },
                    unitPrice: { type: 'number' },
                    lineTotal: { type: 'number' },
                    confidence: { type: 'string', enum: ['real', 'estimated_with_source', 'estimated'] },
                    proofUrl: { type: ['string', 'null'], description: 'Must be one of the citation URLs from the research pass. Never fabricate.' },
                    isLoyaltyPrice: { type: 'boolean' },
                    nonMemberPrice: { type: ['number', 'null'] },
                    pricedSize: {
                      type: ['object', 'null'],
                      description: 'The actual package size the model priced. REQUIRED when confidence is "real" or "estimated_with_source". Can be null only when confidence is "estimated" (pure guess with no source).',
                      properties: {
                        quantity: { type: 'number', description: 'e.g. 32 for a 32 oz jug' },
                        unit: {
                          type: 'string',
                          enum: ['g', 'kg', 'ml', 'l', 'oz', 'lb', 'fl_oz', 'cup', 'pt', 'qt', 'gal', 'each', 'dozen', 'bunch', 'head', 'clove', 'pinch'],
                          description: 'Canonical unit used by E.G.G.S.'
                        }
                      },
                      required: ['quantity', 'unit']
                    }
                  }
                }
              },
              subtotal: { type: 'number' },
              estimatedTax: { type: 'number' },
              grandTotal: { type: 'number' }
            }
          }
        }
      }
    }
  }

  // ── Pass 1 — Research ──────────────────────────────────────────────────────
  let researchResult
  try {
    researchResult = await provider.complete({
      system: `You are a professional grocery price research assistant for event chefs.

TASK: research current prices for the listed ingredients across grocery stores near the given location.

HARD REQUIREMENTS — these are non-negotiable:
1. For EVERY product you plan to report, you MUST call web_fetch on the candidate product URL and visually confirm BOTH the product name AND the price appear on the fetched page BEFORE recording it.
2. If web_fetch fails, returns a non-product page, or the product name / price does not appear, you MUST NOT include that URL as the proof. Either find a different URL and web_fetch that, or omit the URL and mark the item confidence:"estimated".
3. Never fabricate a URL. Every URL must come from a web_search citation OR a web_fetch you performed. If you did not web_fetch it, prefix that line with "NO-FETCH:".
4. Do NOT use web_search results alone as proof — web_search snippets are unreliable for price.

${excludeLine}

REPORT FORMAT (plain text, one store per section):
Store: <banner name>
Address/Distance: <if known>
- <ingredient id> | <product name> | $<unit price> | <URL> | FETCHED:<yes|no>
  (confidence rule: "real" ONLY if FETCHED:yes and you confirmed name+price on the page; "estimated_with_source" if FETCHED:no but URL came from a credible web_search result; "estimated" if no URL at all.)

Include ALL stores you find. If an item isn't carried at a store, still list it with price 0 and a "NOT CARRIED" note.
Assume loyalty/member pricing. Tax rate 8.25%.
Do NOT emit JSON. Just plain-text per-store findings.`,
      messages: [
        {
          role: 'user',
          content: `${addressLine}
Search radius: ${body.settings.radiusMiles} miles
Stores covered by direct API search (already complete, do NOT research): ${excludeStores.length === 0 ? 'none' : excludeStores.join(', ')}.
The user wants ${body.settings.maxStores} total stores compared.
Additional stores you must find via research: ${additionalStores}.
If fewer than that many distinct grocery banners exist within the chef's radius, return ONLY the real ones — never invent banners. Quality > quantity.
Include delivery options: ${body.settings.includeDelivery}
${avoidStores.length ? `DO NOT include these stores: ${avoidStores.join(', ')}` : ''}
${avoidBrands.length ? `DO NOT include these brands: ${avoidBrands.join(', ')}` : ''}
${body.eventName ? `Event: ${body.eventName} (${body.headcount ?? '?'} guests)` : ''}

Ingredients:
${itemLines}`
        }
      ],
      maxTokens: PASS1_MAX_TOKENS,
      jsonMode: false,
      tools: researchTools
    })
  } catch (err) {
    console.error('[searchNonApiStores pass1] provider.complete threw:', err instanceof Error ? err.message : err)
    return { stores: [], pass1Failed: true, pass2Failed: false, failureReason: `Web research call failed: ${errText(err)}` }
  }

  if (!researchResult) {
    console.error('[searchNonApiStores pass1] provider returned no result')
    return { stores: [], pass1Failed: true, pass2Failed: false, failureReason: 'Web research call returned no result' }
  }

  const research: AiResearchStats = {
    stopReason: researchResult.stopReason,
    textChars: researchResult.content.length,
    webSearches: researchResult.serverTools?.webSearches ?? 0,
    webFetches: researchResult.serverTools?.webFetches ?? 0,
    sources: researchResult.citations?.length ?? 0,
    toolErrors: researchResult.serverTools?.errors ?? [],
  }
  console.log('[searchNonApiStores pass1] stopReason:', researchResult.stopReason,
    '| text chars:', researchResult.content.length,
    '| citations:', researchResult.citations?.length ?? 0,
    '| web searches:', research.webSearches, '| web fetches:', research.webFetches,
    '| tool errors:', JSON.stringify(research.toolErrors),
    '| usage:', JSON.stringify(researchResult.usage))
  console.log('[searchNonApiStores pass1] research text:', researchResult.content)

  if (researchResult.content.length < 100) {
    console.error('[searchNonApiStores pass1] research too short to format — aborting. stopReason:',
      researchResult.stopReason, 'text:', researchResult.content)
    return {
      stores: [], pass1Failed: true, pass2Failed: false, research,
      failureReason: `Web research returned almost no findings (stop_reason=${researchResult.stopReason ?? 'unknown'}, ` +
        `${researchResult.content.length} chars, ${researchResult.citations?.length ?? 0} sources): "${researchResult.content}"`,
    }
  }

  // ── Pass 2 — Format via forced tool call ───────────────────────────────────
  const citationList = (researchResult.citations ?? [])
    .map((c, i) => `${i + 1}. ${c.url}${c.title ? ` — ${c.title}` : ''}`)
    .join('\n')

  let formatResult
  try {
    formatResult = await provider.complete({
      system: `You format grocery price research into a structured shopping plan.

The ONLY action available to you is calling the record_shopping_plan tool. Call it exactly once with the full structured data derived from the research below.

proofUrl MUST be set to null UNLESS the research pass line for that item contains "FETCHED:yes". If FETCHED:no or "NO-FETCH:" appears on the line, you MUST set proofUrl to null and confidence to "estimated_with_source" at most.
confidence MUST be "real" ONLY when FETCHED:yes AND the research text explicitly confirms both product name and price appeared on the fetched page. Otherwise downgrade to "estimated_with_source" or "estimated".`,
      messages: [
        {
          role: 'user',
          content: `## Research findings
${researchResult.content}

## Citation URLs (pool for proofUrl)
${citationList || '(no citations captured)'}

## Ingredient input list (use these exact ingredientId values)
${itemLines}

Emit the shopping plan now via record_shopping_plan.`
        }
      ],
      // Tier-aware: paid users get the model's full output budget; free users
      // keep a generous-but-bounded ceiling. See PASS2_MAX_TOKENS definition above.
      maxTokens: PASS2_MAX_TOKENS,
      jsonMode: false,
      tools: [recordShoppingPlanTool],
      toolChoice: { type: 'tool', name: 'record_shopping_plan' }
    })
  } catch (err) {
    console.error('[searchNonApiStores pass2] provider.complete threw:', err instanceof Error ? err.message : err)
    return { stores: [], pass1Failed: false, pass2Failed: true, research, failureReason: `Formatting call failed: ${errText(err)}` }
  }

  if (!formatResult) {
    console.error('[searchNonApiStores pass2] provider returned no result')
    return { stores: [], pass1Failed: false, pass2Failed: true, research, failureReason: 'Formatting call returned no result' }
  }

  console.log('[searchNonApiStores pass2] stopReason:', formatResult.stopReason,
    '| toolCalls:', formatResult.toolCalls?.length ?? 0)

  const recordCall = formatResult.toolCalls?.find(tc => tc.name === 'record_shopping_plan')
  if (!recordCall) {
    console.error('[searchNonApiStores pass2] model did not call record_shopping_plan despite forced tool_choice. Text preview:',
      formatResult.content)
    return {
      stores: [], pass1Failed: false, pass2Failed: true, research,
      failureReason: `Formatting call did not return a structured plan (stop_reason=${formatResult.stopReason ?? 'unknown'})`,
    }
  }

  const coerced = coerceToolStores(recordCall.input)
  if (coerced.problem) {
    console.error('[searchNonApiStores pass2] unusable record_shopping_plan input:', coerced.problem)
    return {
      stores: [], pass1Failed: false, pass2Failed: true, research,
      failureReason: `Formatting call returned a plan the app could not read: ${coerced.problem}`,
    }
  }
  const rawStores = coerced.stores
  console.log('[searchNonApiStores pass2] record_shopping_plan returned', rawStores.length, 'stores',
    typeof (recordCall.input as { stores?: unknown } | null)?.stores === 'string' ? '(sent as a JSON string; parsed)' : '')

  // Apply per-item validation + pricedSize normalization (M5) then cast to StorePlan[].
  const stores = rawStores.map((rawStore) => {
    const s = rawStore as StorePlan & { items: unknown[] }
    return { ...s, items: validateAndNormalizeAiItems(Array.isArray(s.items) ? s.items : []) }
  }) as StorePlan[]

  // Cross-reference: any proofUrl the model put on items must appear in pass-1
  // citations. URLs not in citations are treated as fabricated and dropped.
  const citedUrls = new Set((researchResult.citations ?? []).map(c => c.url))
  for (const store of stores) {
    for (const item of store.items) {
      if (item.proofUrl && !citedUrls.has(item.proofUrl)) {
        item.proofUrl = undefined
        if (item.confidence === 'real') item.confidence = 'estimated'
      }
    }
  }

  return { stores, pass1Failed: false, pass2Failed: false, research }
}

// ── KV cache: bulk read + bulk write ─────────────────────────────────────────

async function readCache(
  env: HonoEnv['Bindings'],
  pairs: Array<{ banner: string; ingredient: IngredientLine; storeId?: string }>
): Promise<Map<string, CachedStoreItem>> {
  const hits = new Map<string, CachedStoreItem>()
  await Promise.all(
    pairs.map(async ({ banner, ingredient, storeId }) => {
      const key = await cacheKey(banner, ingredient.name, storeId)
      try {
        const raw = await env.URL_CACHE.get(key)
        if (!raw) return
        const value = JSON.parse(raw) as CachedStoreItem
        hits.set(`${banner}::${ingredient.id}`, value)
      } catch {
        /* cache miss / parse error → treat as absent */
      }
    })
  )
  return hits
}

async function writeCache(
  env: HonoEnv['Bindings'],
  entries: Array<{ banner: string; ingredient: IngredientLine; storeId?: string; value: CachedStoreItem }>
): Promise<void> {
  await Promise.all(
    entries.map(async ({ banner, ingredient, storeId, value }) => {
      const key = await cacheKey(banner, ingredient.name, storeId)
      try {
        await env.URL_CACHE.put(key, JSON.stringify(value), { expirationTtl: 86400 })
      } catch {
        /* cache write failure is non-fatal */
      }
    })
  )
}

// POST /api/price-plan [free limit applies]
plan.post('/', requireAuthOrServiceKey, rateLimit, enforceFreeLimit, async (c) => {
  const userId = c.get('userId')
  const supabase = getSupabase(c.env.SUPABASE_URL, c.env.SUPABASE_SERVICE_KEY)
  const { data: user } = await supabase.from('users').select('*').eq('id', userId).single()
  const provider = getProvider(c, user ?? undefined)

  const body = await c.req.json<PricePlanRequest>()

  const ingredients = body.ingredients.map(i => ({
    ...i,
    name: (() => {
      const clar = body.resolvedClarifications?.[i.id] as unknown
      // Legacy SPA bundles sent a flattened string here; tolerate that shape so
      // a stale browser tab doesn't crash the worker after the structured rollout.
      if (typeof clar === 'string' && clar.length > 0) return clar
      if (clar && typeof clar === 'object') {
        const c = clar as { baseName?: string; selectedOptions?: string[] }
        return buildSearchQuery(c.baseName || i.name, c.selectedOptions)
      }
      return i.clarifiedName ?? i.name
    })()
  }))

  // Every source that fails on this plan is recorded here and returned in
  // meta.diagnostics.sourceErrors — no source is dropped without saying so.
  const sourceErrors: PlanDiagnostics['sourceErrors'] = []

  // ── Step 1: Direct API store discovery ───────────────────────────────────
  let krogerClient: KrogerClient | null = null
  let krogerLocations: KrogerLocation[] = []
  if (c.env.KROGER_CLIENT_ID && c.env.KROGER_CLIENT_SECRET) {
    krogerClient = new KrogerClient(
      c.env.KROGER_CLIENT_ID,
      c.env.KROGER_CLIENT_SECRET,
      undefined,
      c.env.URL_CACHE
    )
    krogerLocations = await krogerClient
      .findNearbyLocations(body.location.lat, body.location.lng, body.settings.radiusMiles)
      .catch((err) => {
        console.error('[plan] Kroger location lookup failed:', errText(err))
        sourceErrors.push({ source: 'kroger', message: `Store lookup failed: ${errText(err)}` })
        return []
      })
  }
  const krogerPrimaryLocation = krogerLocations[0] ?? null

  let walmartClient: WalmartClient | null = null
  if (
    c.env.WALMART_CONSUMER_ID &&
    c.env.WALMART_KEY_VERSION &&
    c.env.WALMART_PRIVATE_KEY &&
    c.env.WALMART_PUBLISHER_ID
  ) {
    walmartClient = new WalmartClient(
      c.env.WALMART_CONSUMER_ID,
      c.env.WALMART_KEY_VERSION,
      c.env.WALMART_PRIVATE_KEY,
      c.env.WALMART_PUBLISHER_ID,
      c.env.WALMART_BASE_URL
    )
  }

  // Walmart zip — rough extraction from user's default_location_label (e.g. "Dallas, TX 75201")
  const walmartZip = extractZip(user?.default_location_label)

  // Direct-API banners excluded from AI search to avoid duplication
  const apiCoveredStores = [
    ...(krogerPrimaryLocation ? [krogerPrimaryLocation.name, 'Kroger'] : []),
    ...(walmartClient ? ['Walmart'] : [])
  ]

  // ── OFF taxonomy client for ontology-aware search fallback (P2.6) ────────
  // Constructed once here and shared between searchKroger and searchWalmart.
  // Uses ONTOLOGY_CACHE KV namespace (7-day positive / 1-hour negative TTL).
  const offTaxonomyClient = new OffTaxonomyClient({ cacheNs: c.env.ONTOLOGY_CACHE })

  // ── Step 2: Parallel price search ───────────────────────────────────────
  const [krogerSearchOutcome, walmartSearchOutcome, aiSearchOutcome] = await Promise.allSettled([
    krogerClient && krogerLocations.length > 0
      ? searchKroger(ingredients, krogerLocations, krogerClient, offTaxonomyClient)
      : Promise.resolve(null),
    walmartClient
      ? searchWalmart(ingredients, walmartClient, offTaxonomyClient, walmartZip)
      : Promise.resolve(null),
    searchNonApiStores(ingredients, body, user, provider, apiCoveredStores,
      (krogerPrimaryLocation ? 1 : 0) + (walmartClient ? 1 : 0))
  ])

  if (krogerSearchOutcome.status === 'rejected') {
    console.error('[plan] Kroger search rejected:', krogerSearchOutcome.reason)
    sourceErrors.push({ source: 'kroger', message: `Price search failed: ${errText(krogerSearchOutcome.reason)}` })
  }
  if (walmartSearchOutcome.status === 'rejected') {
    console.error('[plan] Walmart search rejected:', walmartSearchOutcome.reason)
    sourceErrors.push({ source: 'walmart', message: `Price search failed: ${errText(walmartSearchOutcome.reason)}` })
  }
  if (aiSearchOutcome.status === 'rejected') {
    console.error('[plan] AI search rejected:', aiSearchOutcome.reason)
  }

  const krogerResult = krogerSearchOutcome.status === 'fulfilled' ? krogerSearchOutcome.value : null
  const walmartSearchResult = walmartSearchOutcome.status === 'fulfilled' ? walmartSearchOutcome.value : null
  // Unwrap Walmart items (search function now returns { items, ontologyFallback* })
  const walmartResult = walmartSearchResult ? walmartSearchResult.items : null
  const aiSearchResult = aiSearchOutcome.status === 'fulfilled' ? aiSearchOutcome.value : null
  // Drop AI stores that duplicate a direct-API store (e.g. the model returns
  // "Kroger" despite being told to skip it) — keeps each banner on one card.
  const aiStorePlans = dropApiCoveredAiStores(
    aiSearchResult ? aiSearchResult.stores : [],
    apiCoveredStores,
  )
  const aiPass1Failed = aiSearchResult ? aiSearchResult.pass1Failed : aiSearchOutcome.status === 'rejected'
  const aiPass2Failed = aiSearchResult ? aiSearchResult.pass2Failed : false
  const aiFailureReason = aiSearchResult
    ? aiSearchResult.failureReason
    : `Web research crashed: ${errText((aiSearchOutcome as PromiseRejectedResult).reason)}`
  if (aiPass1Failed || aiPass2Failed) {
    sourceErrors.push({ source: 'web_research', message: aiFailureReason ?? 'Extended-store web research failed (no reason captured)' })
  }
  // Research that ran no web search and fetched no page is not research: any
  // other-store prices it produced are the model's own figures. Say so.
  if (aiSearchResult?.research && aiSearchResult.research.webSearches === 0 && aiSearchResult.research.webFetches === 0
      && !aiPass1Failed && !aiPass2Failed) {
    sourceErrors.push({
      source: 'web_research',
      message: `The web research step ran no web searches and opened no pages (stop_reason=${aiSearchResult.research.stopReason ?? 'unknown'}), so it checked no other stores.`,
    })
  }
  // Web tool errors come back inside a successful response; show each one.
  if (aiSearchResult?.research?.toolErrors.length) {
    sourceErrors.push({
      source: 'web_research',
      message: `Web tools reported errors during research: ${aiSearchResult.research.toolErrors.join('; ')}`,
    })
  }

  // ── Ontology fallback diagnostics ────────────────────────────────────────
  const krogerFallbackUsed = krogerResult?.ontologyFallbackUsed ?? 0
  const krogerFallbackSucceeded = krogerResult?.ontologyFallbackSucceeded ?? 0
  const walmartFallbackUsed = walmartSearchResult?.ontologyFallbackUsed ?? 0
  const walmartFallbackSucceeded = walmartSearchResult?.ontologyFallbackSucceeded ?? 0
  const totalFallbackUsed = krogerFallbackUsed + walmartFallbackUsed
  const totalFallbackSucceeded = krogerFallbackSucceeded + walmartFallbackSucceeded
  if (totalFallbackUsed > 0) {
    console.log('[ontology-fallback] used:', totalFallbackUsed, ', succeeded:', totalFallbackSucceeded)
  }

  // ── P3.1: Diagnostics accumulator — collect all counters for the response ─
  const diagnostics: PlanDiagnostics = {
    ai: {
      pass1Failed: aiPass1Failed,
      pass2Failed: aiPass2Failed,
      ...(aiFailureReason ? { failureReason: aiFailureReason } : {}),
      ...(aiSearchResult?.research ? { research: aiSearchResult.research } : {}),
      ...(aiSearchResult?.skippedReason ? { skippedReason: aiSearchResult.skippedReason } : {}),
      candidateCount: aiStorePlans.flatMap(s => s.items).length,
      proofUrlsValidated: 0,       // populated after validateUrls runs
      proofUrlsContentVerified: 0, // populated after verifyProductContent runs
      proofUrlsContentRejected: 0, // populated after verifyProductContent runs
    },
    sizeResolver: {
      resolved: 0,                 // populated after resolveProductSize runs
      bySource: { parseSize: 0, fdc: 0, off: 0, web_fetch: 0, web_search: 0 },
      failed: 0,                   // populated after resolveProductSize runs
    },
    grader: {
      specsGraded: 0,              // populated after gradeCandidates runs
      totalCandidates: 0,          // populated after grading setup
      cacheHits: 0,                // conservative — kept as 0
      rejectedAsWrong: 0,          // populated after grades are attached to items
    },
    ontology: {
      broaderTermsAttempted: totalFallbackUsed,
      broaderTermsSucceeded: totalFallbackSucceeded,
    },
    discovery: { serperQueries: 0, tavilyQueries: 0, firecrawlScrapes: 0, storeBound: 0, unbound: 0, indexOnly: 0, fallbackLlm: 0 },
    sourceErrors,
  }

  console.log('[plan] results → kroger items:', krogerResult ? Object.keys(krogerResult.items).length : 'null',
    'walmart items:', walmartResult ? Object.keys(walmartResult).length : 'null',
    'ai stores:', aiStorePlans.length)

  // ── Step 3: Assemble store plans ─────────────────────────────────────────
  const allStores: StorePlan[] = []

  // Kroger store plan
  if (krogerResult && Object.keys(krogerResult.items).length > 0) {
    const krogerItems: StoreItem[] = []

    for (const ingredient of ingredients) {
      const kr = krogerResult.items[ingredient.id]
      if (kr) {
        const effectivePrice = kr.promoPrice ?? kr.regularPrice
        const krPricedSize = parseSize(kr.size) ?? null
        krogerItems.push({
          ingredientId: ingredient.id,
          name: kr.name,
          sku: kr.sku,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          unitPrice: effectivePrice,
          lineTotal: computeLineTotal(effectivePrice, ingredient, krPricedSize),
          confidence: 'real',
          shopUrl: kr.productUrl,
          productUrl: kr.productUrl,
          proofUrl: kr.productUrl,
          isLoyaltyPrice: kr.promoPrice !== null && kr.promoPrice < kr.regularPrice,
          nonMemberPrice: kr.promoPrice !== null ? kr.regularPrice : undefined,
          provenance: 'api',
          verifiedAt: Date.now(),
          pricedSize: krPricedSize
        })
      } else {
        krogerItems.push({
          ingredientId: ingredient.id,
          name: ingredient.name,
          sku: undefined,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          unitPrice: 0,
          lineTotal: 0,
          confidence: 'estimated',
          shopUrl: getShopUrl('Kroger', ingredient.name),
          productUrl: undefined,
          proofUrl: undefined,
          isLoyaltyPrice: false,
          nonMemberPrice: undefined,
          notAvailable: true,
          pricedSize: null
        })
      }
    }

    const availableItems = krogerItems.filter(i => !i.notAvailable)
    if (availableItems.length > 0) {
      const subtotal = availableItems.reduce((s, i) => s + i.lineTotal, 0)
      const tax = Math.round(subtotal * 0.0825 * 100) / 100
      allStores.push({
        storeName: krogerResult.storeName,
        storeBanner: 'Kroger',
        storeBannerNormalized: 'kroger',
        storeAddress: krogerResult.storeAddress,
        distanceMiles: 0,
        storeType: 'physical',
        priceSource: 'kroger_api',
        items: krogerItems,
        subtotal: Math.round(subtotal * 100) / 100,
        estimatedTax: tax,
        grandTotal: Math.round((subtotal + tax) * 100) / 100
      })
    }
  }

  // Walmart store plan
  if (walmartResult && Object.keys(walmartResult).length > 0) {
    const walmartItems: StoreItem[] = []

    for (const ingredient of ingredients) {
      const wm = walmartResult[ingredient.id]
      if (wm) {
        const effectivePrice = wm.promoPrice ?? wm.regularPrice
        const wmPricedSize = parseSize(wm.size) ?? null
        walmartItems.push({
          ingredientId: ingredient.id,
          name: wm.name,
          sku: wm.sku,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          unitPrice: effectivePrice,
          lineTotal: computeLineTotal(effectivePrice, ingredient, wmPricedSize),
          confidence: 'real',
          shopUrl: wm.productUrl,
          productUrl: wm.productUrl,
          proofUrl: wm.productUrl,
          isLoyaltyPrice: wm.promoPrice !== null && wm.promoPrice < wm.regularPrice,
          nonMemberPrice: wm.promoPrice !== null ? wm.regularPrice : undefined,
          provenance: 'api',
          verifiedAt: Date.now(),
          pricedSize: wmPricedSize
        })
      } else {
        walmartItems.push({
          ingredientId: ingredient.id,
          name: ingredient.name,
          sku: undefined,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          unitPrice: 0,
          lineTotal: 0,
          confidence: 'estimated',
          shopUrl: getShopUrl('Walmart', ingredient.name),
          productUrl: undefined,
          proofUrl: undefined,
          isLoyaltyPrice: false,
          nonMemberPrice: undefined,
          notAvailable: true,
          pricedSize: null
        })
      }
    }

    const availableItems = walmartItems.filter(i => !i.notAvailable)
    if (availableItems.length > 0) {
      const subtotal = availableItems.reduce((s, i) => s + i.lineTotal, 0)
      const tax = Math.round(subtotal * 0.0825 * 100) / 100
      allStores.push({
        storeName: 'Walmart',
        storeBanner: 'Walmart',
        storeBannerNormalized: 'walmart',
        storeAddress: undefined,
        distanceMiles: undefined,
        storeType: 'delivery',
        priceSource: 'walmart_api',
        items: walmartItems,
        subtotal: Math.round(subtotal * 100) / 100,
        estimatedTax: tax,
        grandTotal: Math.round((subtotal + tax) * 100) / 100
      })
    }
  }

  // AI-sourced stores — pad, validate URLs, guarantee shopUrl on every item
  // ── Pre-pass: bring in any cached items we already resolved within 24h ──
  // Build StoreIdentity once per AI store — reused for cache keys, the discovery
  // pre-pass, and the reconcile loop (single source of truth so storeId stays
  // consistent between cache read and write when locator adapters land).
  const storeIdentityByBanner = new Map<string, StoreIdentity>()
  for (const aiStore of aiStorePlans) {
    const bannerKey = aiStore.storeBannerNormalized ?? normalizeBanner(aiStore.storeBanner)
    if (!storeIdentityByBanner.has(bannerKey)) {
      storeIdentityByBanner.set(bannerKey, {
        banner: aiStore.storeBanner,
        bannerNormalized: bannerKey,
        storeName: aiStore.storeName,
        storeAddress: aiStore.storeAddress,
        distanceMiles: aiStore.distanceMiles,
      })
    }
  }

  const cacheLookupPairs: Array<{ banner: string; ingredient: IngredientLine; storeId?: string }> = []
  for (const aiStore of aiStorePlans) {
    const bannerKey = aiStore.storeBannerNormalized ?? normalizeBanner(aiStore.storeBanner)
    const storeId = storeIdentityByBanner.get(bannerKey)?.retailerStoreId
    for (const ingredient of ingredients) {
      cacheLookupPairs.push({ banner: bannerKey, ingredient, storeId })
    }
  }
  const cacheHits = await readCache(c.env, cacheLookupPairs)

  // Collect candidate proofUrls from the AI response for validation
  const candidateUrls: string[] = []
  for (const store of aiStorePlans) {
    for (const item of store.items) {
      if (item.proofUrl) candidateUrls.push(item.proofUrl)
    }
  }
  const verifiedUrls = await validateUrls(candidateUrls)
  diagnostics.ai.proofUrlsValidated = verifiedUrls.size

  // Content-verify each HEAD-ok proofUrl: parse the page HTML and confirm
  // the product name + price actually appear. Failures downgrade to estimated.
  const verifiedContentByUrl = new Map<string, boolean>()
  await Promise.all(
    aiStorePlans.flatMap(store =>
      store.items
        .filter(it => it.proofUrl && verifiedUrls.has(it.proofUrl!))
        .map(async it => {
          const result = await verifyProductContent(it.proofUrl!, it.name, it.unitPrice)
          verifiedContentByUrl.set(it.proofUrl!, result.verified)
          if (!result.verified) {
            console.warn('[ai-verify] rejected', { url: it.proofUrl, name: it.name, price: it.unitPrice, reason: result.reason })
          }
        })
    )
  )

  const totalChecked = verifiedContentByUrl.size
  const rejected = Array.from(verifiedContentByUrl.values()).filter(v => !v).length
  console.log('[ai-verify] summary', { totalChecked, rejected, rejectionRate: totalChecked ? rejected / totalChecked : 0 })
  diagnostics.ai.proofUrlsContentVerified = totalChecked - rejected
  diagnostics.ai.proofUrlsContentRejected = rejected

  // ── WS1: store-bound price discovery pre-pass ──────────────────────────────
  // Rate-limit safety is the bounded-concurrency POOL, not an item cap: at most
  // DISCOVERY_CONCURRENCY items are in flight at once, and each provider leg
  // (Serper/Tavily 8s, directFetch 6s, Firecrawl 9s) is independently
  // timeout-bounded, so no item can stall the pool. Provider 429s degrade
  // gracefully (clients return []/null → shopping_index / LLM fallback; never a
  // wrong price). Pro lists are NOT item-capped — every line gets the verified-
  // price upgrade (matches the "pro = unlimited" tier philosophy). The free cap
  // is cost protection only: overflow items still appear, just via the cheaper
  // LLM path. Skipped entirely when SERPER_API_KEY is absent.
  // Provider failures (401 bad key, 402/429 out of credits, timeouts) are
  // reported once per distinct message with a count — never swallowed.
  const providerErrorCounts = new Map<string, { source: 'serper' | 'tavily' | 'firecrawl'; message: string; count: number }>()
  const discoveryDeps = buildDiscoveryDeps(c.env, diagnostics.discovery, (source, message) => {
    const k = `${source}::${message}`
    const e = providerErrorCounts.get(k)
    if (e) e.count++
    else providerErrorCounts.set(k, { source, message, count: 1 })
  })
  if (!discoveryDeps && aiStorePlans.length > 0) {
    sourceErrors.push({ source: 'serper', message: 'Price verification did not run: SERPER_API_KEY is not configured, so other-store prices are unverified AI estimates.' })
  }
  const discoveredByKey = new Map<string, DiscoveredPrice>()
  if (discoveryDeps) {
    const isProDiscovery = user?.subscription_tier === 'pro'
    // Concurrency tuned to stay under the tightest provider rate limit in the
    // common path (Tavily dev key ~100 req/min); Firecrawl only fires on
    // bot-wall fallback and self-limits via its own 429 handling.
    const DISCOVERY_CONCURRENCY = 5
    // Free-tier cost ceiling (not a list-length limit). Pro is uncapped.
    const FREE_DISCOVERY_LIMIT = 50
    const locationLabel = user?.default_location_label ?? undefined

    const discoveryCandidates: Array<{ key: string; storeIdentity: StoreIdentity; ingredientName: string }> = []
    for (const aiStore of aiStorePlans) {
      const bannerKey = aiStore.storeBannerNormalized ?? normalizeBanner(aiStore.storeBanner)
      const storeIdentity = storeIdentityByBanner.get(bannerKey)!
      for (const item of aiStore.items) {
        if (item.notAvailable) continue
        const key = `${bannerKey}::${item.ingredientId}`
        if (cacheHits.has(key)) continue
        const ingredient = ingredients.find(i => i.id === item.ingredientId)
        discoveryCandidates.push({ key, storeIdentity, ingredientName: ingredient?.name ?? item.name })
      }
    }
    const toRun = isProDiscovery
      ? discoveryCandidates
      : discoveryCandidates.slice(0, FREE_DISCOVERY_LIMIT)
    if (toRun.length < discoveryCandidates.length) {
      console.log('[discovery] free-tier cost cap:', toRun.length, 'of', discoveryCandidates.length,
        'items upgraded; overflow uses LLM fallback')
    }
    await runPooled(
      toRun.map(({ key, storeIdentity, ingredientName }) => async () => {
        const result = await discoverPrice(ingredientName, storeIdentity, locationLabel, discoveryDeps)
        if (result) discoveredByKey.set(key, result)
      }),
      DISCOVERY_CONCURRENCY,
    )
  }

  for (const e of providerErrorCounts.values()) {
    sourceErrors.push({ source: e.source, message: e.count > 1 ? `${e.message} (${e.count} calls)` : e.message })
  }

  const cacheWrites: Array<{ banner: string; ingredient: IngredientLine; storeId?: string; value: CachedStoreItem }> = []

  for (const aiStore of aiStorePlans) {
    const bannerKey = aiStore.storeBannerNormalized ?? normalizeBanner(aiStore.storeBanner)
    const foundIds = new Set(aiStore.items.map(i => i.ingredientId))
    const storeIdentity = storeIdentityByBanner.get(bannerKey)!

    for (const item of aiStore.items) {
      const ingredient = ingredients.find(i => i.id === item.ingredientId)
      const ingredientName = ingredient?.name ?? item.name
      const key = `${bannerKey}::${item.ingredientId}`

      // Cache wins (24h fresh, store-scoped). Carries provenance + verifiedAt.
      const cacheHit = cacheHits.get(key)
      if (cacheHit) {
        Object.assign(item, cacheHit.item, {
          ingredientId: item.ingredientId,
          pricedSize: cacheHit.item.pricedSize ?? null,
        })
        if (!item.provenance) Object.assign(item, downgradeUnverified(item, aiStore.storeBanner, ingredientName))
        continue
      }

      // WS1 discovery upgrade.
      const discovered = discoveredByKey.get(key)
      if (discovered) {
        Object.assign(item, applyDiscoveryResult(item, discovered, storeIdentity, ingredient))
      } else {
        // Fall back to the LLM's own claim — keep confident ONLY if its proofUrl
        // passed HEAD + content checks. LLM fetches are never store-bound → cap
        // at page_verified_unbound; otherwise downgrade to an honest estimate.
        const urlOk = item.proofUrl && verifiedUrls.has(item.proofUrl)
        const contentOk = item.proofUrl ? verifiedContentByUrl.get(item.proofUrl) === true : false
        if (urlOk && contentOk) {
          item.productUrl = item.proofUrl
          item.shopUrl = item.proofUrl as string
          item.provenance = 'page_verified_unbound'
          item.verifiedAt = Date.now()
          if (item.confidence === 'real') item.confidence = 'estimated_with_source'
        } else {
          diagnostics.discovery.fallbackLlm++
          Object.assign(item, downgradeUnverified(item, aiStore.storeBanner, ingredientName))
        }
      }

      // Persist resolved item to cache for 24h (store-scoped).
      if (ingredient && !item.notAvailable && item.unitPrice > 0) {
        cacheWrites.push({
          banner: bannerKey,
          storeId: storeIdentity.retailerStoreId,
          ingredient,
          value: {
            item: { ...item },
            storeName: aiStore.storeName,
            storeBanner: aiStore.storeBanner,
            storeAddress: aiStore.storeAddress,
            storeId: storeIdentity.retailerStoreId,
            priceSource: 'ai_estimated',
            cachedAt: Date.now(),
          },
        })
      }
    }

    // Pad items the AI didn't return — still guarantee a shopUrl (UNCHANGED block)
    for (const ingredient of ingredients) {
      if (!foundIds.has(ingredient.id)) {
        aiStore.items.push({
          ingredientId: ingredient.id,
          name: ingredient.name,
          sku: undefined,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          unitPrice: 0,
          lineTotal: 0,
          confidence: 'estimated',
          shopUrl: getShopUrl(aiStore.storeBanner, ingredient.name),
          productUrl: undefined,
          proofUrl: undefined,
          isLoyaltyPrice: false,
          nonMemberPrice: undefined,
          notAvailable: true,
          pricedSize: null
        })
      }
    }

    aiStore.storeBannerNormalized = bannerKey
    allStores.push(aiStore)
  }

  // Fire-and-forget cache writes (don't block response)
  c.executionCtx.waitUntil(writeCache(c.env, cacheWrites))

  // ── P2.5: Universal size resolver — fill in null pricedSize in parallel ────
  // Construct FDC + OFF clients here (not constructed elsewhere in this route).
  // FDC requires an API key; if absent, the resolver's tier-2 will catch the
  // error and skip gracefully (no-op for now).
  const fdcClient = new UsdaFdcClient({
    apiKey: c.env.FDC_API_KEY ?? '',
    cacheNs: c.env.FDC_CACHE,
    sleepMs: 0, // no retry delay in Workers (avoid blocking for 1s)
  })
  const offClient = new OpenFoodFactsClient()

  // Run resolution for all items that still lack a pricedSize — parallel per-item.
  // Side-map tracks resolution source for future diagnostics surfacing (Phase 3).
  const sizeResolutionSources = new Map<string, string>()
  // Count items eligible for resolution (pricedSize null and not notAvailable) before running
  const sizeResolutionEligible = allStores.flatMap(store =>
    store.items.filter(i => !i.notAvailable && i.pricedSize === null)
  ).length
  // Hard per-item ceiling so a slow upstream tier (e.g. FDC 500 hanging on a 30s
  // internal fetch timeout) can't push total wall time past Cloudflare's edge
  // response timeout. Items that exceed this fall through with pricedSize: null;
  // formatPricePerBase + PackageDetails handle that gracefully on the UI side.
  const SIZE_RESOLVE_PER_ITEM_TIMEOUT_MS = 12000
  await Promise.all(
    allStores.flatMap(store =>
      store.items
        .filter(i => !i.notAvailable && i.pricedSize === null)
        .map(async i => {
          try {
            const resolved = await Promise.race([
              resolveProductSize(
                {
                  name: i.name,
                  brand: (i as StoreItem & { brand?: string }).brand,
                  size: (i as StoreItem & { size?: string }).size,
                  productUrl: i.productUrl,
                },
                c.env,
                provider,
                fdcClient,
                offClient,
              ),
              new Promise<null>(resolve =>
                setTimeout(() => resolve(null), SIZE_RESOLVE_PER_ITEM_TIMEOUT_MS),
              ),
            ])
            if (resolved) {
              i.pricedSize = { quantity: resolved.quantity, unit: resolved.unit }
              // Track source for diagnostics (P3.1)
              sizeResolutionSources.set(
                `${store.storeBannerNormalized}::${i.ingredientId}`,
                resolved.source,
              )
            }
          } catch (err) {
            // Non-fatal — item remains with pricedSize: null
            console.warn('[plan] size-resolver threw for item', { name: i.name, err: String(err) })
          }
        })
    )
  )

  const resolvedCount = sizeResolutionSources.size
  const sizeBySource = Object.fromEntries(
    ['parseSize', 'fdc', 'off', 'web_fetch', 'web_search'].map(src => [
      src,
      Array.from(sizeResolutionSources.values()).filter(v => v === src).length,
    ])
  ) as PlanDiagnostics['sizeResolver']['bySource']
  if (resolvedCount > 0) {
    console.log('[plan] size-resolver resolved', resolvedCount, 'items', sizeBySource)
  }
  diagnostics.sizeResolver.resolved = resolvedCount
  diagnostics.sizeResolver.bySource = sizeBySource
  diagnostics.sizeResolver.failed = Math.max(0, sizeResolutionEligible - resolvedCount)

  // WS1: now that pricedSize is resolved, recompute lineTotals (price × packages
  // needed) and store totals. Idempotent for items whose pricedSize was already
  // known (Kroger/Walmart); corrects AI items whose size resolved after the
  // reconcile loop set a single-unit lineTotal.
  for (const store of allStores) {
    for (const item of store.items) {
      if (item.notAvailable) continue
      const ingredient = ingredients.find(i => i.id === item.ingredientId)
      if (ingredient) item.lineTotal = computeLineTotal(item.unitPrice, ingredient, item.pricedSize)
    }
    const avail = store.items.filter(i => !i.notAvailable)
    const sub = Math.round(avail.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100
    const tax = Math.round(sub * 0.0825 * 100) / 100
    store.subtotal = sub
    store.estimatedTax = tax
    store.grandTotal = Math.round((sub + tax) * 100) / 100
  }

  // Enforce maxStores
  const finalStores = allStores.slice(0, body.settings.maxStores)

  const allItems: StoreItem[] = finalStores.flatMap(s => s.items.filter(i => !i.notAvailable))
  const realCount = allItems.filter(i => i.confidence === 'real').length
  const estimatedCount = allItems.filter(i => i.confidence !== 'real').length

  // ── Totals: SHOPPING_V2 uses best-basket selector; legacy sums all stores ──
  let subtotal: number
  let tax: number
  let total: number
  let bestBasketTotal: number | null = null
  let planWinners: WinnerResult[] | undefined
  let resolvedSpecs: ShoppableItemSpec[] | undefined

  // Generate the plan ID up-front so the IDP linkback can deep-link to it
  // and shoppingPlan.id reuses the same value.
  const planId = crypto.randomUUID()

  if (c.env.SHOPPING_V2 === 'true') {
    const userProfile: UserProfile = {
      // Request-first to match the AI-prompt helper's order (line ~165) — the
      // per-request setting logically takes precedence over the account default.
      avoid_brands: [
        ...(body.settings?.avoidBrands ?? []),
        ...(user?.avoid_brands ?? []),
      ],
    }

    // M9: Use body.resolvedSpecs if the caller provided them (from /api/clarify),
    // else fall back to extractSpecs on an interim plan constructed from store results.
    //
    // IMPORTANT: /api/clarify returns `specs` ONLY for items that did NOT need
    // clarification. Clarified items come back via `resolvedClarifications` on
    // the subsequent /api/price-plan call with no corresponding spec. So even
    // when `body.resolvedSpecs` is populated it may be missing some ingredients.
    // We always synthesize a full spec list from the interim plan, then overlay
    // the client-provided specs by id. That way every ingredient is guaranteed
    // to have a spec that `selectWinner` can operate on.
    let clientSpecs: ShoppableItemSpec[] = []
    if (body.resolvedSpecs && body.resolvedSpecs.length > 0) {
      try {
        clientSpecs = body.resolvedSpecs.map(validateSpecInput) as ShoppableItemSpec[]
      } catch (err) {
        console.warn('[plan] resolvedSpecs validation failed, falling back to synthesized specs:', err)
      }
    }

    const interimPlan: ShoppingPlan = {
      id: planId,
      generatedAt: new Date().toISOString(),
      meta: {
        location: body.location,
        storesQueried: finalStores.map(s => ({ name: s.storeName, source: s.priceSource })),
        modelUsed: '__interim__',
        budgetMode: body.budget?.mode ?? 'calculate',
      },
      ingredients,
      stores: finalStores,
      summary: { subtotal: 0, estimatedTax: 0, total: 0, realPriceCount: 0, estimatedPriceCount: 0 },
    }
    const synthesizedSpecs = extractSpecs(interimPlan)
    const clientSpecsById = new Map(clientSpecs.map(s => [s.id, s]))
    resolvedSpecs = synthesizedSpecs.map(s => clientSpecsById.get(s.id) ?? s)

    // ── P2.7: LLM candidate grader — grade each spec's candidates in parallel ──
    // Build per-spec candidate lists from all stores (skip notAvailable items).
    const candidatesBySpec = new Map<string, GradeRequest>()
    for (const spec of resolvedSpecs) {
      const candidates: GradeRequest['candidates'] = []
      for (const store of finalStores) {
        for (const item of store.items) {
          if (item.ingredientId === spec.id && !item.notAvailable) {
            candidates.push({
              sku: item.sku ?? `${store.storeBannerNormalized ?? store.storeName}:${spec.id}`,
              storeName: store.storeName,
              name: item.name,
              brand: (item as StoreItem & { brand?: string }).brand ?? '',
              size: item.pricedSize
                ? `${item.pricedSize.quantity} ${item.pricedSize.unit}`
                : (item as StoreItem & { size?: string }).size ?? 'unknown',
              unitPrice: item.unitPrice,
            })
          }
        }
      }
      if (candidates.length > 0) {
        candidatesBySpec.set(spec.id, {
          spec: {
            id: spec.id,
            displayName: spec.displayName,
            brand: spec.brand,
            brandLocked: spec.brandLocked,
            quantity: spec.quantity,
            unit: spec.unit,
            category: (spec as typeof spec & { category?: string }).category,
          },
          candidates,
        })
      }
    }

    // Grade in parallel — one LLM call per spec.
    const specGradesMap = new Map<string, Map<string, import('../types/index.js').AlignmentGrade>>()
    let graderCalls = 0
    let graderCacheHits = 0
    const totalCandidates = Array.from(candidatesBySpec.values())
      .reduce((sum, r) => sum + r.candidates.length, 0)

    await Promise.all(
      Array.from(candidatesBySpec.entries()).map(async ([specId, gradeReq]) => {
        try {
          const grades = await gradeCandidates(gradeReq, provider, c.env.URL_CACHE)
          specGradesMap.set(specId, grades)
          graderCalls++
          // Count how many were cache hits (grades returned but no LLM call needed
          // for that candidate — approximated as total - uncached).
          graderCacheHits += gradeReq.candidates.length - grades.size +
            gradeReq.candidates.filter(cand => {
              // A cache hit means the grade was already present before LLM was called.
              // We can't know post-facto without refactoring; track conservatively.
              return false
            }).length
        } catch (err) {
          console.warn('[plan] grader failed for spec', specId, String(err))
        }
      })
    )

    if (graderCalls > 0) {
      console.log('[plan] P2.7 candidate grader', {
        specsGraded: graderCalls,
        totalCandidates,
        cacheHits: graderCacheHits,
      })
    }
    diagnostics.grader.specsGraded = graderCalls
    diagnostics.grader.totalCandidates = totalCandidates
    diagnostics.grader.cacheHits = graderCacheHits

    // Attach grades to items so P2.8 selectWinner can consume them.
    for (const store of finalStores) {
      for (const item of store.items) {
        const grades = specGradesMap.get(item.ingredientId)
        if (grades) {
          const sku = item.sku ?? `${store.storeBannerNormalized ?? store.storeName}:${item.ingredientId}`
          const grade = grades.get(sku)
          if (grade) item.alignmentGrade = grade
        }
      }
    }

    // Count items graded as 'wrong' before selectWinner discards them (P3.1)
    diagnostics.grader.rejectedAsWrong = finalStores
      .flatMap(s => s.items)
      .filter(item => item.alignmentGrade?.category === 'wrong')
      .length

    // Compute per-item winners and attach to the plan.
    planWinners = resolvedSpecs.map(spec => selectWinner(spec, finalStores, userProfile))

    // Sum winner lineTotals for the best-basket total (replaces the legacy summing bug).
    const winnerSubtotalRaw = planWinners.reduce((s, w) => s + (w.winner?.item.lineTotal ?? 0), 0)
    subtotal = Math.round(winnerSubtotalRaw * 100) / 100
    tax = Math.round(subtotal * 0.0825 * 100) / 100
    total = Math.round((subtotal + tax) * 100) / 100
    bestBasketTotal = total
  } else {
    // Legacy: sum every store's subtotal (known to 4.5× inflate the total)
    subtotal = finalStores.reduce((s, st) => s + st.subtotal, 0)
    tax = finalStores.reduce((s, st) => s + st.estimatedTax, 0)
    total = Math.round((subtotal + tax) * 100) / 100
  }

  // ── M11: Instacart Recipe Page API — fire-and-forget ────────────────────
  // Attach a shoppable Instacart URL to the plan when INSTACART_IDP_API_KEY is
  // configured.  Fails silently: a failed IDP call never blocks plan delivery.
  // Only runs on the SHOPPING_V2 path (resolvedSpecs required); skip on legacy.
  let instacartUrl: string | undefined
  if (c.env.INSTACART_IDP_API_KEY && resolvedSpecs && resolvedSpecs.length > 0) {
    try {
      const idp = new IdpClient({ apiKey: c.env.INSTACART_IDP_API_KEY })
      const idpTitle = `E.G.G.S. Shopping List — ${new Date().toISOString().slice(0, 10)}`
      const idpLinkback = `https://eggs.app/plan/${planId}`
      const idpResult = await idp.createShoppingListPage(resolvedSpecs, idpTitle, idpLinkback)
      instacartUrl = idpResult.productsLinkUrl
    } catch (err) {
      console.warn('[plan] Instacart IDP call failed, continuing without link:', err)
    }
  }

  // ── Narrative summary ────────────────────────────────────────────────────
  // Compute which ingredients have NO match across ALL stores.
  const trulyUnmatched = ingredients.filter(ing =>
    finalStores.every(s =>
      s.items.some(item => item.ingredientId === ing.id && item.notAvailable)
      || !s.items.some(item => item.ingredientId === ing.id)
    )
  )

  const narrativeFacts: NarrativeFacts = {
    requested: ingredients.length,
    matched: ingredients.length - trulyUnmatched.length,
    unmatchedNames: trulyUnmatched.map(i => i.name),
    stores: finalStores.map(s => ({
      name: s.storeName,
      source: s.priceSource === 'kroger_api' ? 'live Kroger API'
        : s.priceSource === 'walmart_api' ? 'live Walmart API'
        : 'AI web search + URL validation',
      subtotal: s.subtotal,
      itemsPriced: s.items.filter(i => !i.notAvailable).length,
    })),
    total,
    totalKind: bestBasketTotal !== null ? 'best_basket' : 'all_stores',
    realCount,
    estimatedCount,
    ingredientNames: ingredients.map(i => i.name.toLowerCase()),
  }

  let planNarrative = ''
  try {
    const narrativeResult = await provider.complete({
      system: 'You write concise, honest shopping plan summaries for a grocery price optimization tool.',
      messages: [{
        role: 'user',
        content: buildNarrativePrompt(narrativeFacts),
      }],
      maxTokens: 16000,
      jsonMode: false,
    })
    planNarrative = narrativeResult.content.trim()
    // The summary is model-written: any dollar figure in it that is not one of
    // the plan's own numbers is invented. Use the factual summary instead.
    const invented = ungroundedAmounts(planNarrative, narrativeFacts)
    if (invented.length > 0) {
      console.warn('[plan] narrative contained amounts not in the plan facts:', invented, '| narrative:', planNarrative)
      planNarrative = fallbackNarrative(narrativeFacts)
    }
  } catch {
    planNarrative = fallbackNarrative(narrativeFacts)
  }

  const modelUsed = `claude-haiku-4-5 + kroger_api${walmartClient ? ' + walmart_api' : ''} + web_search + web_fetch (parallel, cached)`

  const shoppingPlan: ShoppingPlan = {
    id: planId,
    generatedAt: new Date().toISOString(),
    meta: {
      eventId: body.eventId,
      eventName: body.eventName,
      headcount: body.headcount,
      location: body.location,
      storesQueried: finalStores.map(s => ({ name: s.storeName, source: s.priceSource })),
      modelUsed,
      budgetMode: body.budget?.mode ?? 'calculate',
      budgetCeiling: body.budget?.amount,
      budgetExceeded: body.budget?.mode === 'ceiling' && body.budget.amount
        ? total > body.budget.amount
        : undefined,
      // M9: persist resolved specs for future reads / recompute-at-read
      ...(resolvedSpecs ? { specs: resolvedSpecs } : {}),
      // P3.1: backend diagnostics — size resolver, grader, ontology, AI passes
      diagnostics,
    },
    ingredients,
    stores: finalStores,
    summary: {
      narrative: planNarrative,
      subtotal: Math.round(subtotal * 100) / 100,
      estimatedTax: Math.round(tax * 100) / 100,
      total,
      realPriceCount: realCount,
      estimatedPriceCount: estimatedCount
    },
    // M9: attach winners for the best-basket UI (only on SHOPPING_V2 plans)
    ...(planWinners ? { winners: planWinners } : {}),
    // M11: Instacart Recipe Page URL (absent when IDP key is missing or call failed)
    ...(instacartUrl ? { instacartUrl } : {})
  }

  // P4.1: Honest store-count — populate storeShortfall when fewer stores than requested
  if (finalStores.length < body.settings.maxStores) {
    let shortfallReason: 'no_additional_banners' | 'ai_pass1_failed' | 'ai_pass2_failed'
    if (diagnostics.ai.pass1Failed) shortfallReason = 'ai_pass1_failed'
    else if (diagnostics.ai.pass2Failed) shortfallReason = 'ai_pass2_failed'
    else shortfallReason = 'no_additional_banners'
    shoppingPlan.summary.storeShortfall = {
      requested: body.settings.maxStores,
      delivered: finalStores.length,
      reason: shortfallReason,
      ...(aiFailureReason && shortfallReason !== 'no_additional_banners' ? { detail: aiFailureReason } : {}),
    }
  }

  // Persist plan
  const { error: saveError } = await supabase
    .from('shopping_plans')
    .insert({
      id: shoppingPlan.id,
      event_id: body.eventId ?? null,
      user_id: userId,
      plan_data: shoppingPlan,
      model_used: shoppingPlan.meta.modelUsed,
      best_basket_total: bestBasketTotal  // null for legacy path; numeric for SHOPPING_V2 path
    })
    .select()
    .single()

  if (saveError) {
    return c.json({ error: 'Failed to save plan' }, 500)
  }

  if (body.eventId) {
    await supabase
      .from('events')
      .update({ status: 'shopping' })
      .eq('id', body.eventId)
      .eq('user_id', userId)
  }

  return c.json(shoppingPlan)
})

// Pull a US ZIP code out of a free-text location label, or undefined.
function extractZip(label?: string | null): string | undefined {
  if (!label) return undefined
  const match = label.match(/\b(\d{5})(?:-\d{4})?\b/)
  return match ? match[1] : undefined
}

export default plan
