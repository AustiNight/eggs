// Shared domain types — must stay in sync with eggs-api/src/types/index.ts

export type EventStatus = 'planning' | 'shopping' | 'reconcile_needed' | 'complete'
export type PriceSource = 'kroger_api' | 'walmart_api' | 'ai_estimated'
export type Confidence = 'real' | 'estimated_with_source' | 'estimated'
/** Mirror of eggs-api Provenance — item-level price provenance (WS1). */
export type Provenance = 'api' | 'store_page_verified' | 'page_verified_unbound' | 'shopping_index' | 'model_estimate'

// ─── M9: Best-basket winner types (frontend mirror of bestValue.ts) ───────────
// Uses `string` for units to keep UI decoupled from backend's CanonicalUnit.

/** Mirror of AlignmentGrade from eggs-api/src/types/index.ts (P2.8). */
export interface AlignmentGrade {
  score: number
  category: 'exact' | 'substitute' | 'wrong'
  reason: string
}

/** Mirror of PlanDiagnostics from eggs-api/src/types/index.ts (P3.1). */
export interface PlanDiagnostics {
  ai: {
    pass1Failed: boolean
    pass2Failed: boolean
    /** Real cause when the extended-store research failed (absent on older plans). */
    failureReason?: string
    /** Set when research was not attempted because the store count was already filled. */
    skippedReason?: string
    /** What the web research call actually did (absent on older plans). */
    research?: {
      stopReason?: string
      textChars: number
      webSearches: number
      webFetches: number
      sources: number
      toolErrors: string[]
    }
    candidateCount: number
    proofUrlsValidated: number
    proofUrlsContentVerified: number
    proofUrlsContentRejected: number
  }
  sizeResolver: {
    resolved: number
    bySource: Record<'parseSize' | 'fdc' | 'off' | 'web_fetch' | 'web_search', number>
    failed: number
  }
  grader: {
    specsGraded: number
    totalCandidates: number
    cacheHits: number
    rejectedAsWrong: number
  }
  ontology: {
    broaderTermsAttempted: number
    broaderTermsSucceeded: number
  }
  discovery?: {
    serperQueries: number
    tavilyQueries: number
    firecrawlScrapes: number
    storeBound: number
    unbound: number
    indexOnly: number
    fallbackLlm: number
  }
  /** Every source that failed on this plan, with the upstream reason (absent on older plans). */
  sourceErrors?: Array<{ source: 'kroger' | 'walmart' | 'web_research' | 'serper' | 'tavily' | 'firecrawl'; message: string }>
}

export interface Candidate {
  storeName: string
  storeBanner: string
  distanceMiles: number | undefined
  item: StoreItem
  parsedSize: { quantity: number; unit: string } | null
  pricePerBase: number | null
  excludeReason?: 'unit_mismatch' | 'size_unparseable' | 'not_available' | 'avoid_brand' | 'brand_mismatch' | 'wrong_product'
  /** LLM alignment grade — populated by P2.7 grader, consumed by P2.8 ranker. */
  alignmentGrade?: AlignmentGrade
}

/**
 * Minimal frontend mirror of ShoppableItemSpec — only the fields the UI needs.
 * The full spec lives server-side in plan.meta.specs.
 */
export interface ShoppableItemSpecMirror {
  id: string
  sourceText: string
  displayName: string
  brand: string | null
  brandLocked: boolean
  quantity: number
  unit: string
}

export interface WinnerResult {
  spec: ShoppableItemSpecMirror
  winner: Candidate | null
  eligibleCandidates: Candidate[]
  allCandidates: Candidate[]
  warning?: 'avoid_brand_lock_conflict' | 'all_avoided_fallback'
  /** What the shopper asked for, in their own words and units (2026-12+ plans). */
  requested?: { name: string; quantity: number; unit: string }
}

export interface UserProfile {
  id: string
  email: string
  display_name: string | null
  default_location_lat: number | null
  default_location_lng: number | null
  default_location_label: string | null
  default_settings: Partial<PlanSettings>
  avoid_stores: string[]
  avoid_brands: string[]
  ai_provider: string | null
  subscription_tier: 'free' | 'pro'
  subscription_status: string
  subscription_period_end?: string | null
  stripe_customer_id?: string | null
}

export interface EggsEvent {
  id: string
  user_id: string
  name: string
  client_name: string | null
  event_date: string | null
  headcount: number
  budget_mode: 'calculate' | 'ceiling'
  budget_ceiling: number | null
  status: EventStatus
  created_at: string
  updated_at: string
}

export interface Dish {
  id: string
  event_id: string
  user_id: string
  name: string
  servings: number | null
  notes: string | null
  sort_order: number
  created_at: string
}

export interface IngredientLine {
  id: string
  name: string
  clarifiedName?: string
  quantity: number
  unit: string
  category: string
  sources: {
    dishId: string
    dishName: string
    quantity: number
    unit: string
    proportion: number
  }[]
}

export interface ClarificationRequest {
  itemId: string
  originalName: string
  question: string
  options: string[]
}

export interface ClarifiedAttributes {
  /** Base ingredient name before refinement, e.g. "chicken thighs" */
  baseName: string
  /** Structured options the user selected, e.g. ["Boneless", "Skinless"] */
  selectedOptions: string[]
}

export interface PlanSettings {
  radiusMiles: number
  maxStores: number
  includeDelivery: boolean
  curbsideMaxMiles?: number
  avoidStores?: string[]
  avoidBrands?: string[]
}

export interface StoreItem {
  ingredientId: string
  name: string
  sku?: string
  quantity: number
  unit: string
  unitPrice: number
  lineTotal: number
  confidence: Confidence
  /** REQUIRED for new plans — guaranteed valid clickable URL. Older stored plans may be missing this. */
  shopUrl?: string
  proofUrl?: string
  /** @deprecated mirrored from proofUrl when present; older plans used this as the shop link. */
  productUrl?: string
  isLoyaltyPrice: boolean
  nonMemberPrice?: number
  notAvailable?: boolean
  /**
   * The actual package size the AI priced. Non-null for confidence 'real' and
   * 'estimated_with_source'; may be null for 'estimated'. Added in M5.
   * UI surfaces (M9) will use this for price-per-unit display.
   */
  pricedSize?: { quantity: number; unit: string } | null
  /** WS1 honesty contract. Absent on legacy plans — UI falls back to `confidence`. */
  provenance?: Provenance
  /** Epoch ms when the price was last verified/fetched (also set from cache writes). */
  verifiedAt?: number
  /** retailerStoreId the binding assertion confirmed, when provenance==='store_page_verified'. */
  verifiedStoreId?: string

  // ── 2026-12: what was matched, and how the cost was worked out (absent on older plans) ──
  /** The store's own size text for the product ("12 ct / 24 oz"). */
  sizeText?: string
  /** Why this product counts as the requested item. */
  matchNote?: string
  /** Variants the shopper did not ask for (organic, lactose free…). */
  variants?: string[]
  /** Packages needed to cover the requested amount. */
  packages?: number
  amountComparable?: boolean
  amountApproximate?: boolean
  /** How the amount was worked out (bigger pack, estimate). */
  quantityNote?: string
  /** Things to know about where this price came from. */
  priceNotes?: string[]
  outOfStock?: boolean
  /** For notAvailable items: why. */
  notFoundReason?: string
  /** For notAvailable items: the nearest product seen and why it is not a match. */
  closestSeen?: { name: string; price: number; sizeText: string; reason: string; productUrl?: string }
}

/** Where a price comes from, as shown to the shopper. */
export type PriceBasis = 'store_api' | 'product_page' | 'shopping_listing' | 'ai_estimate'

export interface TotalBasis {
  store_api: { amount: number; count: number }
  product_page: { amount: number; count: number }
  shopping_listing: { amount: number; count: number }
  ai_estimate: { amount: number; count: number }
  notFound: string[]
}

/** The limits a search ran under; every value that differs by tier is listed. */
export interface PlanLimits {
  tier: 'free' | 'pro'
  items: Array<{ label: string; yours: string; free: string; pro: string }>
}

export interface ShoppingPlanRecord {
  id: string
  generated_at: string
  plan_data: ShoppingPlan
  best_basket_total?: number | null
}

export interface StorePlan {
  storeName: string
  storeBanner: string
  storeBannerNormalized?: string
  storeAddress?: string
  distanceMiles?: number
  storeType: 'physical' | 'delivery' | 'curbside'
  priceSource: PriceSource
  items: StoreItem[]
  subtotal: number
  estimatedTax: number
  grandTotal: number
}

export interface ShoppingPlan {
  id: string
  generatedAt: string
  meta: {
    eventId?: string
    eventName?: string
    headcount?: number
    location: { lat: number; lng: number; label?: string }
    storesQueried: { name: string; source: PriceSource }[]
    modelUsed: string
    budgetMode: 'ceiling' | 'calculate'
    budgetCeiling?: number
    budgetExceeded?: boolean
    /** Resolved specs — present on M8+ SHOPPING_V2 plans. */
    specs?: ShoppableItemSpecMirror[]
    /** Plan-run diagnostics — present on P3.1+ plans. */
    diagnostics?: PlanDiagnostics
    /** The limits this search ran under (2026-12+ plans). */
    limits?: PlanLimits
  }
  ingredients: IngredientLine[]
  stores: StorePlan[]
  summary: {
    subtotal: number
    estimatedTax: number
    total: number
    estimatedSavings?: number
    realPriceCount: number
    estimatedPriceCount: number
    narrative?: string
    /** P4.1: present when fewer stores were delivered than the user requested. */
    storeShortfall?: {
      requested: number
      delivered: number
      reason: 'no_additional_banners' | 'ai_pass1_failed' | 'ai_pass2_failed'
      /** Real cause of an AI failure (absent on older plans). */
      detail?: string
    }
    /** How much of the best-basket subtotal rests on each kind of price (2026-12+). */
    totalBasis?: TotalBasis
    /** The tax figure is an assumption, not a lookup. */
    taxAssumption?: { rate: number; note: string }
    /** Stores that were found but are not in this plan, and why. */
    storesNotShown?: Array<{ storeName: string; reason: string }>
    /** Plain-words notices about this plan (limits applied, price caveats). */
    notices?: string[]
  }
  /** Per-item best-value winners — present on M9+ SHOPPING_V2 plans. */
  winners?: WinnerResult[]
  /**
   * Instacart Recipe Page URL — present on M11+ plans when the IDP call
   * succeeded. Renders the "Shop this list on Instacart" button when truthy.
   */
  instacartUrl?: string
}

export interface ShoppingItem {
  id: string
  name: string
  quantity: number
  unit?: string
  rawInput?: string
  clarifiedName?: string
  lastPurchased?: string
}


export interface ReconcileRecord {
  id: string
  event_id: string
  shopping_plan_id: string | null
  mode: 'receipt' | 'detailed'
  receipt_totals: { storeName: string; receiptTotal: number }[]
  actual_items: { storeItemId: string; actualPrice: number; actualQuantity: number; note?: string }[]
  summary: {
    estimatedTotal: number
    actualTotal: number
    variance: number
    variancePct: number
    perDishActual: { dish: string; actualCost: number; estimatedCost: number }[]
  } | null
  completed_at: string
}

export interface EventDetail {
  event: EggsEvent
  dishes: Dish[]
  ingredients: IngredientLine[]
  latestPlan: { id: string; generated_at: string; model_used: string | null; plan_data: ShoppingPlan } | null
}

// App flow state (for EventShop page)
export type ShopStatus =
  | 'idle'
  | 'scaling'
  | 'clarifying'
  | 'searching'
  | 'optimizing'
  | 'results'
  | 'error'
