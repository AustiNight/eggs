/**
 * StoreAdapter — shared interface for all store product-search integrations.
 *
 * Each adapter (Kroger, Walmart, …) implements `StoreAdapter` and maps
 * the store's native API response shape to `StoreSearchResult`.
 *
 * Types only — no implementation in this file.
 */

import type { CanonicalUnit } from '../types/index.js'
import type { RequestCost } from '../lib/product-match.js'

export interface StoreSearchInput {
  /** Ingredient name (free-text, may include unit/packaging noise). */
  name: string
  /** Optional brand lock — if present, only brand-matching results are returned. */
  brand?: string
  /** Optional unit preference — results whose size parses to the same base dimension are preferred. */
  unit?: CanonicalUnit
  /** Kroger: one or more store location IDs to search; results cascade through list. */
  locationIds?: string[]
  /** Walmart: regional pricing hint (best-effort). */
  zipCode?: string
}

export interface StoreSearchResult {
  sku: string
  name: string
  brand: string
  regularPrice: number
  promoPrice: number | null
  productUrl: string
  /** Raw size string as returned by the store API. */
  size: string
  /** Kroger only: the location ID where this product was actually found. */
  matchedLocationId?: string
}

export interface StoreAdapter {
  search(input: StoreSearchInput): Promise<StoreSearchResult | null>
}

/** A store product chosen for a specific request (name + amount). */
export interface StoreFound extends StoreSearchResult {
  /** Package size compared against the request; null when the store states none. */
  pricedSize: { quantity: number; unit: CanonicalUnit } | null
  /** Packages needed and line total for the requested amount. */
  cost: RequestCost
  /** Why this product counts as the requested item, in plain words. */
  matchReason: string
  /** Variants the shopper did not ask for (organic, lactose free…). */
  variants: string[]
  /** The store reports it out of stock / not available. */
  unavailable?: boolean
}

/** Outcome of looking for one requested item at one store. */
export interface StoreFindResult {
  /** Best matching product, or null: not found at this store (or the lookup failed — see errors). */
  found: StoreFound | null
  /** Products looked at. */
  considered: number
  /** Products that matched the request. */
  matchedCount: number
  /** How many results the store reports for the search in total, when it says. */
  totalAvailable?: number
  /** When nothing matched: the nearest product seen and why it is not a match. */
  closest?: { name: string; price: number; sizeText: string; reason: string; productUrl?: string }
  /** Upstream failures (HTTP status + body). Empty when the store answered. */
  errors: string[]
}
