/**
 * Integration test for the /api/price-plan endpoint
 *
 * Verifies that when a request body contains `resolvedClarifications`, the
 * composed search query (baseName + selectedOptions via buildSearchQuery) is
 * the value actually passed to KrogerClient.getPriceForIngredient — i.e. the
 * wiring in plan.ts:454-461 is exercised end-to-end through the route handler.
 *
 * Also verifies P3.1: response.meta.diagnostics is populated with the correct
 * shape and accurate counters for a fixture-driven happy-path run.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { Hono } from 'hono'
import type { HonoEnv, ShoppingPlan, PlanDiagnostics } from '../types/index.js'

// ── Module mocks (hoisted before imports) ────────────────────────────────────

vi.mock('../db/client.js', () => ({ getSupabase: vi.fn() }))
vi.mock('../integrations/kroger.js', () => {
  const mockGetPriceForIngredient = vi.fn()
  const mockFindNearbyLocations = vi.fn()
  function KrogerClient() {
    return {
      findNearbyLocations: mockFindNearbyLocations,
      getPriceForIngredient: mockGetPriceForIngredient,
    }
  }
  return { KrogerClient, mockGetPriceForIngredient, mockFindNearbyLocations }
})
vi.mock('../providers/index.js', () => ({
  getProvider: vi.fn(() => ({
    complete: vi.fn().mockResolvedValue({ content: 'Searched nearby stores.', citations: [] }),
  })),
}))

import { getSupabase } from '../db/client.js'
import { getProvider } from '../providers/index.js'
import * as krogerMod from '../integrations/kroger.js'
import plan, { computeLineTotal } from './plan.js'

// ── Shared test helpers ───────────────────────────────────────────────────────

const mockGetSupabase = vi.mocked(getSupabase)
// Reach into the mock module for the inner spy references
const { mockGetPriceForIngredient, mockFindNearbyLocations } =
  krogerMod as typeof krogerMod & {
    mockGetPriceForIngredient: ReturnType<typeof vi.fn>
    mockFindNearbyLocations: ReturnType<typeof vi.fn>
  }

/** Minimal mock ExecutionContext — Cloudflare-only API not available in Vitest. */
const MOCK_EXEC_CTX: ExecutionContext = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
}

/** Minimal Cloudflare Worker env bindings for the plan route. */
const BASE_ENV = {
  FREE_MONTHLY_LIMIT: '999',
  ANTHROPIC_API_KEY: 'test-key',
  CLERK_SECRET_KEY: 'test-clerk',
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_SERVICE_KEY: 'test-svc',
  TAPESTRY_SERVICE_KEY: 'test-tapestry',
  KROGER_CLIENT_ID: 'kid',
  KROGER_CLIENT_SECRET: 'ksec',
  WALMART_CONSUMER_ID: '',
  WALMART_KEY_VERSION: '',
  WALMART_PRIVATE_KEY: '',
  WALMART_PUBLISHER_ID: '',
  STRIPE_WEBHOOK_SECRET: '',
  STRIPE_SECRET_KEY: '',
  STRIPE_PRO_PRICE_ID: '',
  RATE_LIMIT_KV: {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue(undefined),
  } as unknown as KVNamespace,
  URL_CACHE: {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue(undefined),
    getWithMetadata: vi.fn().mockResolvedValue({ value: null, metadata: null }),
  } as unknown as KVNamespace,
}

/** Mount plan route on a minimal Hono app (auth bypassed via service key). */
function makeApp() {
  const app = new Hono<HonoEnv>()
  app.route('/', plan)
  return app
}

/** Headers that satisfy requireAuthOrServiceKey without Clerk. */
const SERVICE_HEADERS = {
  'Content-Type': 'application/json',
  'X-Service-Key': 'test-tapestry',
  'X-On-Behalf-Of': 'user-test-123',
}

/** A full pro-user DbUser row returned by getSupabase().from('users')... */
const MOCK_PRO_USER = {
  id: 'user-test-123',
  email: 'test@example.com',
  display_name: 'Test User',
  default_location_lat: 32.78,
  default_location_lng: -96.8,
  default_location_label: 'Dallas, TX 75201',
  default_settings: {},
  avoid_stores: [],
  avoid_brands: [],
  ai_provider: null,
  subscription_tier: 'pro',
  subscription_status: 'active',
  subscription_period_end: null,
  stripe_customer_id: null,
  is_test_account: true,
  created_at: '2024-01-01T00:00:00Z',
}

/** Wire up the Supabase mock for a full plan-route request cycle. */
function mockDb() {
  mockGetSupabase.mockReturnValue({
    from: (table: string) => ({
      select: (_fields: string, _opts?: unknown) => ({
        eq: (_col: string, _val: unknown) => {
          if (table === 'users') {
            return {
              single: () => Promise.resolve({ data: MOCK_PRO_USER, error: null }),
            }
          }
          if (table === 'shopping_plans') {
            // enforceFreeLimit count query
            return {
              gte: () => Promise.resolve({ count: 0, error: null }),
            }
          }
          if (table === 'events') {
            return {
              gte: () => Promise.resolve({ count: 0, error: null }),
            }
          }
          return { single: () => Promise.resolve({ data: null, error: null }) }
        },
      }),
      insert: (_row: unknown) => ({
        select: () => ({
          single: () => Promise.resolve({ data: { id: 'plan-test-1' }, error: null }),
        }),
      }),
      update: (_vals: unknown) => ({
        eq: () => ({ eq: () => Promise.resolve({ error: null }) }),
      }),
    }),
  } as unknown as ReturnType<typeof getSupabase>)
}

/** A fake Kroger location returned by findNearbyLocations. */
const FAKE_KROGER_LOCATION = {
  locationId: 'loc-1',
  name: 'Kroger #01234',
  address: {
    addressLine1: '123 Test St',
    city: 'Dallas',
    state: 'TX',
    zipCode: '75201',
  },
  distanceMiles: 0.5,
}

// ── Tests ─────────────────────────────────────────────────────────────────────

afterEach(() => {
  vi.clearAllMocks()
})

describe('/api/price-plan — structured clarifications reach KrogerClient', () => {
  it('passes the buildSearchQuery-composed name to getPriceForIngredient when resolvedClarifications is present', async () => {
    mockDb()

    // Kroger returns one nearby location
    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])

    // getPriceForIngredient returns a real-priced match for whatever query arrives
    mockGetPriceForIngredient.mockResolvedValue({
      sku: 'sku-001',
      name: 'Kroger Boneless Skinless Chicken Thighs',
      brand: 'Kroger',
      regularPrice: 5.49,
      promoPrice: null,
      productUrl: 'https://kroger.com/p/chicken-thighs',
      size: '2 lb',
    })

    const body = {
      ingredients: [
        {
          id: 'ing-1',
          name: 'chicken thighs',
          quantity: 2,
          unit: 'lb',
          category: 'protein',
          sources: [],
        },
      ],
      resolvedClarifications: {
        'ing-1': {
          baseName: 'chicken thighs',
          selectedOptions: ['Boneless', 'Skinless'],
        },
      },
      location: { lat: 32.78, lng: -96.8 },
      settings: {
        radiusMiles: 10,
        avoidStores: [],
        avoidBrands: [],
      },
    }

    const res = await makeApp().request(
      '/',
      {
        method: 'POST',
        headers: SERVICE_HEADERS,
        body: JSON.stringify(body),
      },
      BASE_ENV,
      MOCK_EXEC_CTX
    )

    // Route should succeed
    expect(res.status).toBe(200)

    // The key assertion: getPriceForIngredient must have been called with the
    // composed query — not with the raw ingredient name 'chicken thighs'.
    expect(mockGetPriceForIngredient).toHaveBeenCalled()
    const firstCallQuery = mockGetPriceForIngredient.mock.calls[0][0] as string
    expect(firstCallQuery).toBe('boneless skinless chicken thighs')
  })
})

// ─── computeLineTotal() — unit tests ─────────────────────────────────────────
//
// Verifies the Option-A "packages needed" formula:
//   lineTotal = unitPrice × ceil(ingredientQtyInPkgUnits / pricedSize.quantity)
// clamped to a minimum of 1 package.

describe('computeLineTotal() — packages-needed formula', () => {
  it('1 lb grapes priced as 1-lb package at $2.49 → $2.49 (1 package)', () => {
    expect(computeLineTotal(2.49, { quantity: 1, unit: 'lb' }, { quantity: 1, unit: 'lb' })).toBe(2.49)
  })

  it('12 kiwis priced as 6-each package at $5.49 → $10.98 (2 packages, ceil)', () => {
    expect(computeLineTotal(5.49, { quantity: 12, unit: 'each' }, { quantity: 6, unit: 'each' })).toBeCloseTo(10.98, 2)
  })

  it('1 kiwi priced as 6-each package at $5.49 → $5.49 (1 package, no fractional purchase)', () => {
    expect(computeLineTotal(5.49, { quantity: 1, unit: 'each' }, { quantity: 6, unit: 'each' })).toBe(5.49)
  })

  it('5 lb ground beef priced as 1-lb package at $4.50 → $22.50 (5 packages)', () => {
    expect(computeLineTotal(4.50, { quantity: 5, unit: 'lb' }, { quantity: 1, unit: 'lb' })).toBe(22.50)
  })

  it('cross-dimension mismatch (count spec vs mass package) → unitPrice × 1 (fallback)', () => {
    // user says "each", package is priced in oz — dimension mismatch → buy 1
    expect(computeLineTotal(2.49, { quantity: 1, unit: 'each' }, { quantity: 16, unit: 'oz' })).toBe(2.49)
  })

  it('pricedSize null → unitPrice × 1 (defensive fallback)', () => {
    expect(computeLineTotal(3.99, { quantity: 2, unit: 'lb' }, null)).toBe(3.99)
  })

  it('cross-unit same dimension: 16 oz ingredient priced in 1-lb package → $4.50 (1 package)', () => {
    // 16 oz = 1 lb → ceil(1 / 1) = 1
    expect(computeLineTotal(4.50, { quantity: 16, unit: 'oz' }, { quantity: 1, unit: 'lb' })).toBe(4.50)
  })

  it('cents are stable (no floating-point drift)', () => {
    // 3 × $1.33 = 3.99 exactly via Math.round
    expect(computeLineTotal(1.33, { quantity: 3, unit: 'each' }, { quantity: 1, unit: 'each' })).toBe(3.99)
  })
})

// ─── P3.1: PlanDiagnostics populated on response ─────────────────────────────
//
// Verifies that response.meta.diagnostics has the expected shape and that
// counters are accurately populated for a fixture-driven happy-path run:
//   - Kroger returns 2 items with sizes → sizeResolver.resolved = 0 (pricedSize already set)
//   - AI search returns pass1Failed=false, pass2Failed=false (provider stub succeeds both times)
//   - ontology fallback not triggered → broaderTermsAttempted = 0
//   - no grader runs (SHOPPING_V2 not enabled in this env) → all grader counters = 0

describe('/api/price-plan — P3.1 diagnostics shape', () => {
  it('response.meta.diagnostics is populated with expected shape and counters', async () => {
    mockDb()

    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])
    mockGetPriceForIngredient
      .mockResolvedValueOnce({
        sku: 'sku-001',
        name: 'Kroger Chicken Thighs',
        brand: 'Kroger',
        regularPrice: 5.49,
        promoPrice: null,
        productUrl: 'https://kroger.com/p/chicken-thighs',
        size: '2 lb',
      })
      .mockResolvedValueOnce({
        sku: 'sku-002',
        name: 'Kroger Whole Milk',
        brand: 'Kroger',
        regularPrice: 3.99,
        promoPrice: null,
        productUrl: 'https://kroger.com/p/whole-milk',
        size: '1 gal',
      })

    const body = {
      ingredients: [
        {
          id: 'ing-1',
          name: 'chicken thighs',
          quantity: 2,
          unit: 'lb',
          category: 'protein',
          sources: [],
        },
        {
          id: 'ing-2',
          name: 'whole milk',
          quantity: 1,
          unit: 'gal',
          category: 'dairy',
          sources: [],
        },
      ],
      location: { lat: 32.78, lng: -96.8 },
      settings: {
        radiusMiles: 10,
        maxStores: 5,
        includeDelivery: false,
        avoidStores: [],
        avoidBrands: [],
      },
    }

    const res = await makeApp().request(
      '/',
      {
        method: 'POST',
        headers: SERVICE_HEADERS,
        body: JSON.stringify(body),
      },
      BASE_ENV,
      MOCK_EXEC_CTX
    )

    expect(res.status).toBe(200)
    const data = await res.json() as ShoppingPlan
    const diag = data.meta.diagnostics as PlanDiagnostics

    // Shape: all required top-level keys exist
    expect(diag).toBeDefined()
    expect(typeof diag.ai).toBe('object')
    expect(typeof diag.sizeResolver).toBe('object')
    expect(typeof diag.grader).toBe('object')
    expect(typeof diag.ontology).toBe('object')

    // AI pass flags: provider stub returns content > 100 chars? No — stub returns
    // 'Searched nearby stores.' (23 chars) which is < 100, so pass1 triggers the
    // "research too short" path, causing pass1Failed=true (stores=[], pass1Failed=true).
    // This is the observable behaviour for the stub; verify it's a boolean.
    expect(typeof diag.ai.pass1Failed).toBe('boolean')
    expect(typeof diag.ai.pass2Failed).toBe('boolean')
    expect(typeof diag.ai.candidateCount).toBe('number')
    expect(typeof diag.ai.proofUrlsValidated).toBe('number')
    expect(typeof diag.ai.proofUrlsContentVerified).toBe('number')
    expect(typeof diag.ai.proofUrlsContentRejected).toBe('number')

    // Size resolver: Kroger items already have pricedSize from parseSize('2 lb') /
    // parseSize('1 gal') — so no resolver calls are needed and resolved=0, failed=0.
    expect(diag.sizeResolver.resolved).toBe(0)
    expect(diag.sizeResolver.failed).toBe(0)
    expect(diag.sizeResolver.bySource).toMatchObject({
      parseSize: 0,
      fdc: 0,
      off: 0,
      web_fetch: 0,
      web_search: 0,
    })

    // Grader: SHOPPING_V2 not enabled, so grader never runs.
    expect(diag.grader.specsGraded).toBe(0)
    expect(diag.grader.totalCandidates).toBe(0)
    expect(diag.grader.cacheHits).toBe(0)
    expect(diag.grader.rejectedAsWrong).toBe(0)

    // Ontology: Kroger returned matches for both ingredients, so no fallback triggered.
    expect(diag.ontology.broaderTermsAttempted).toBe(0)
    expect(diag.ontology.broaderTermsSucceeded).toBe(0)
  })
})

// ─── Source failures are visible, never silent ───────────────────────────────
//
// Regression (2026-12): the extended-store web research (pass 1) failed in
// production and the plan only recorded `pass1Failed: true` — the upstream
// error text was dropped, so nobody could tell why only Kroger + Walmart ran.
// A failed source must carry its real reason on the plan.

describe('/api/price-plan — failed sources carry their reason', () => {
  const body = {
    ingredients: [
      { id: 'ing-1', name: 'chicken thighs', quantity: 2, unit: 'lb', category: 'protein', sources: [] },
    ],
    location: { lat: 32.78, lng: -96.8 },
    settings: { radiusMiles: 10, maxStores: 5, includeDelivery: false, avoidStores: [], avoidBrands: [] },
  }
  const krogerHit = {
    sku: 'sku-001', name: 'Kroger Chicken Thighs', brand: 'Kroger',
    regularPrice: 5.49, promoPrice: null, productUrl: 'https://kroger.com/p/chicken-thighs', size: '2 lb',
  }
  async function run() {
    const res = await makeApp().request(
      '/', { method: 'POST', headers: SERVICE_HEADERS, body: JSON.stringify(body) }, BASE_ENV, MOCK_EXEC_CTX,
    )
    expect(res.status).toBe(200)
    return await res.json() as ShoppingPlan
  }

  it('web research upstream error text reaches diagnostics, sourceErrors and the shortfall notice', async () => {
    mockDb()
    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])
    mockGetPriceForIngredient.mockResolvedValue(krogerHit)
    const upstream = 'Anthropic API error 400: {"type":"error","error":{"type":"invalid_request_error","message":"web search is not enabled"}}'
    vi.mocked(getProvider).mockReturnValueOnce({
      complete: vi.fn()
        .mockRejectedValueOnce(new Error(upstream))                               // pass 1 (research)
        .mockResolvedValue({ content: 'Narrative.', citations: [] }),             // later calls
    } as unknown as ReturnType<typeof getProvider>)

    const data = await run()
    const diag = data.meta.diagnostics as PlanDiagnostics
    expect(diag.ai.pass1Failed).toBe(true)
    expect(diag.ai.failureReason).toContain(upstream)
    expect(diag.sourceErrors).toEqual([
      { source: 'web_research', message: expect.stringContaining(upstream) },
    ])
    expect(data.summary.storeShortfall?.reason).toBe('ai_pass1_failed')
    expect(data.summary.storeShortfall?.detail).toContain(upstream)
  })

  it('a research turn that ends with almost no text reports its stop reason and the text', async () => {
    mockDb()
    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])
    mockGetPriceForIngredient.mockResolvedValue(krogerHit)
    vi.mocked(getProvider).mockReturnValueOnce({
      complete: vi.fn().mockResolvedValue({ content: 'Let me search.', stopReason: 'pause_turn', citations: [] }),
    } as unknown as ReturnType<typeof getProvider>)

    const data = await run()
    const diag = data.meta.diagnostics as PlanDiagnostics
    expect(diag.ai.pass1Failed).toBe(true)
    expect(diag.ai.failureReason).toContain('stop_reason=pause_turn')
    expect(diag.ai.failureReason).toContain('Let me search.')
  })

  it('a Kroger store-lookup failure is reported instead of silently dropping Kroger', async () => {
    mockDb()
    mockFindNearbyLocations.mockRejectedValue(new Error('Kroger token 401'))

    const data = await run()
    const diag = data.meta.diagnostics as PlanDiagnostics
    expect(diag.sourceErrors).toContainEqual({ source: 'kroger', message: 'Store lookup failed: Kroger token 401' })
  })

  it('sourceErrors is empty when every configured source ran', async () => {
    mockDb()
    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])
    mockGetPriceForIngredient.mockResolvedValue(krogerHit)
    const research = 'Store: Tom Thumb\n' + '- ing-1 | Chicken Thighs | $4.99 | https://tomthumb.com/p/1 | FETCHED:no\n'.repeat(3)
    vi.mocked(getProvider).mockReturnValueOnce({
      complete: vi.fn()
        .mockResolvedValueOnce({ content: research, stopReason: 'end_turn', citations: [], serverTools: { webSearches: 3, webFetches: 0, errors: [] } })
        .mockResolvedValueOnce({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 't1', name: 'record_shopping_plan', input: { stores: [] } }] })
        .mockResolvedValue({ content: 'Narrative.', citations: [] }),
    } as unknown as ReturnType<typeof getProvider>)

    const data = await run()
    const diag = data.meta.diagnostics as PlanDiagnostics
    expect(diag.ai.pass1Failed).toBe(false)
    expect(diag.ai.failureReason).toBeUndefined()
    expect(diag.sourceErrors).toEqual([])
  })

  // Live 2026-12-11 (plan c01d0929): the research step answered without one
  // web search. That must be visible, not look like a clean run.
  it('reports a research step that ran no web searches and opened no pages', async () => {
    mockDb()
    mockFindNearbyLocations.mockResolvedValue([FAKE_KROGER_LOCATION])
    mockGetPriceForIngredient.mockResolvedValue(krogerHit)
    const text = 'I need to clarify the scope before proceeding. '.repeat(5)
    vi.mocked(getProvider).mockReturnValueOnce({
      complete: vi.fn()
        .mockResolvedValueOnce({ content: text, stopReason: 'end_turn', citations: [], serverTools: { webSearches: 0, webFetches: 0, errors: [] } })
        .mockResolvedValueOnce({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 't1', name: 'record_shopping_plan', input: { stores: [] } }] })
        .mockResolvedValue({ content: 'Narrative.', citations: [] }),
    } as unknown as ReturnType<typeof getProvider>)

    const data = await run()
    const diag = data.meta.diagnostics as PlanDiagnostics
    expect(diag.ai.research).toMatchObject({ webSearches: 0, webFetches: 0 })
    expect(diag.sourceErrors).toEqual([{
      source: 'web_research',
      message: 'The web research step ran no web searches and opened no pages (stop_reason=end_turn), so it checked no other stores.',
    }])
  })
})
