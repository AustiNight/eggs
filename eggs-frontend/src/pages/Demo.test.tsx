/**
 * The public /demo page: it must render the sample plan with no network, no
 * Clerk, no saved data, and nothing that reads as a real retailer's price.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'

// Any use of Clerk on the demo page is a failure: every export throws.
const clerkUsed = vi.fn()
vi.mock('@clerk/clerk-react', () => {
  const boom = (name: string) => (..._args: unknown[]) => {
    clerkUsed(name)
    throw new Error(`@clerk/clerk-react ${name} was used on the demo page`)
  }
  return {
    ClerkProvider: boom('ClerkProvider'),
    useAuth: boom('useAuth'),
    useUser: boom('useUser'),
    useClerk: boom('useClerk'),
    SignIn: boom('SignIn'),
    SignUp: boom('SignUp'),
    UserButton: boom('UserButton'),
  }
})

// The API client and the saved-history service must not be touched either.
const apiUsed = vi.fn()
vi.mock('../lib/api', () => new Proxy({}, {
  get: (_t, prop) => {
    if (prop === '__esModule' || prop === 'then') return undefined
    return (..._a: unknown[]) => { apiUsed(String(prop)); throw new Error(`api.${String(prop)} was called on the demo page`) }
  },
  has: () => true,
}))

import Root, { isDemoPath } from '../Root'
import { SAMPLE_PLAN, SAMPLE_LIST } from '../demo/samplePlan'
import { TAX_RATE } from '../lib/planTotalsView'

const fetchSpy = vi.fn(() => { throw new Error('fetch was called on the demo page') })
const xhrSpy = vi.fn()
const storageSpy = vi.fn()

beforeEach(() => {
  clerkUsed.mockClear(); apiUsed.mockClear(); fetchSpy.mockClear(); xhrSpy.mockClear(); storageSpy.mockClear()
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubGlobal('XMLHttpRequest', class { constructor() { xhrSpy(); throw new Error('XMLHttpRequest was used on the demo page') } })
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation((k: string) => { storageSpy('get', k); return null })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation((k: string) => { storageSpy('set', k) })
  window.history.pushState({}, '', '/demo')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const show = () => render(<Root pathname="/demo" publishableKey="" />)

describe('/demo — public sample page', () => {
  it('renders the sample plan with no network call, no Clerk, no API client and no saved data', () => {
    const { container } = show()
    expect(container.querySelector('[data-demo-view]')).not.toBeNull()
    expect(screen.getByText('Best Basket')).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSpy).not.toHaveBeenCalled()
    expect(clerkUsed).not.toHaveBeenCalled()
    expect(apiUsed).not.toHaveBeenCalled()
    expect(storageSpy).not.toHaveBeenCalled()
  })

  it('says plainly that it is a sample with made-up prices', () => {
    show()
    const notice = screen.getByTestId('demo-notice')
    expect(notice).toHaveTextContent('Sample.')
    expect(notice).toHaveTextContent('The stores are invented and the prices are made up.')
    expect(notice).toHaveTextContent('ran no search and needs no account')
  })

  it('has a "Sign in to compare real prices" button that leads to sign-in by a full page load', () => {
    show()
    const link = screen.getByRole('link', { name: 'Sign in to compare real prices' })
    expect(link.getAttribute('href')).toBe('/sign-in')
  })

  it('shows every list line with a store, a price and the real price labels', () => {
    show()
    for (const ask of SAMPLE_LIST) {
      expect(screen.getAllByText(ask.name).length).toBeGreaterThan(0)
    }
    // Three stores were compared.
    expect(screen.getByText(/Queried/)).toHaveTextContent('Queried 3 stores')
    // The real labels, exactly as the signed-in results screen prints them.
    expect(screen.getAllByText('Verified').length).toBe(3)
    expect(screen.getAllByText('Website price').length).toBe(1)
    expect(screen.getAllByText('AI estimate').length).toBe(1)
    expect(screen.getByTestId('hero-estimate-flag')).toHaveTextContent('1 of 5 items in it is priced from an estimate or unchecked listing.')
    const basis = screen.getByTestId('total-basis')
    expect(basis).toHaveTextContent('$6.25 is AI estimates, not prices from a store (1 item)')
    expect(basis).toHaveTextContent('$3.49 is read from store product pages (1 item)')
    expect(basis).toHaveTextContent('$6.96 is from store price feeds (3 items)')
    expect(screen.getByTestId('stores-not-shown')).toHaveTextContent('Sample Co-op D')
    expect(screen.getByTestId('plan-limits')).toHaveTextContent('Limits on this search (free account)')
    expect(screen.getByTestId('tax-assumption')).toHaveTextContent('Tax is an assumption')
  })

  it('shows a total that is the sum of the winning prices plus the assumed tax', () => {
    show()
    const sub = SAMPLE_PLAN.winners!.reduce((s, w) => s + (w.winner?.item.lineTotal ?? 0), 0)
    expect(Math.round(sub * 100) / 100).toBe(16.7)
    expect(SAMPLE_PLAN.summary.subtotal).toBe(16.7)
    expect(screen.getByText('$18.08')).toBeInTheDocument()
    expect(Math.round(16.7 * (1 + TAX_RATE) * 100) / 100).toBe(18.08)
    // Each store's own totals add up from its rows.
    for (const s of SAMPLE_PLAN.stores) {
      const rows = Math.round(s.items.reduce((t, i) => t + i.lineTotal, 0) * 100) / 100
      expect(s.subtotal).toBe(rows)
      expect(s.grandTotal).toBe(Math.round((s.subtotal + s.estimatedTax) * 100) / 100)
    }
  })

  it('the per-store breakdown opens and shows the "not confirmed" and "Not found" wording', () => {
    show()
    fireEvent.click(screen.getByText(/All Stores \(3\)/))
    fireEvent.click(screen.getByRole('heading', { name: 'Sample Grocer B' }))
    expect(screen.getAllByText(/price read from the store's website — not confirmed for this store/).length).toBe(5)
    fireEvent.click(screen.getByRole('heading', { name: 'Sample Foods C' }))
    expect(screen.getByText('Not found')).toBeInTheDocument()
    expect(screen.getByText('Whole Wheat Tortillas')).toBeInTheDocument()
    expect(screen.getByText(/AI estimate — not a price from the store/)).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('swapping an item works on the page alone and changes the total', () => {
    show()
    const swaps = screen.getAllByTitle('3 alternatives')
    fireEvent.click(swaps[0]) // large eggs
    const chooser = screen.getByText(/Choose a different source/).closest('div')!.parentElement!
    fireEvent.click(within(chooser).getByText('Sample Foods C'))
    // eggs 2.49 → 2.99: subtotal 17.20, total 18.62
    expect(screen.getByText('$18.62')).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(apiUsed).not.toHaveBeenCalled()
  })

  it('/demo#items opens at the item list (used for the carousel screenshot) without any request', () => {
    window.history.pushState({}, '', '/demo#items')
    const scrollTo = vi.fn()
    vi.stubGlobal('scrollTo', scrollTo)
    show()
    expect(scrollTo).toHaveBeenCalled()
    expect(screen.getByText('Item-by-item winners')).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('names only invented stores and has no link to any outside site', () => {
    const { container } = show()
    const names = [
      ...SAMPLE_PLAN.stores.map(s => s.storeName),
      ...SAMPLE_PLAN.meta.storesQueried.map(s => s.name),
      ...(SAMPLE_PLAN.summary.storesNotShown ?? []).map(s => s.storeName),
    ]
    for (const n of names) expect(n).toMatch(/^Sample /)
    const text = container.textContent ?? ''
    for (const real of ['Kroger', 'Walmart', 'Whole Foods', 'Tom Thumb', 'Aldi', 'Target', 'Costco', 'H-E-B', 'Central Market', 'Safeway', 'Albertsons', 'Instacart']) {
      expect(text).not.toContain(real)
    }
    const hrefs = Array.from(container.querySelectorAll('a')).map(a => a.getAttribute('href'))
    expect(hrefs).toEqual(['/sign-in'])
    for (const i of SAMPLE_PLAN.stores.flatMap(s => s.items)) {
      expect(i.shopUrl).toBeUndefined()
      expect(i.proofUrl).toBeUndefined()
      expect(i.productUrl).toBeUndefined()
    }
  })

  it('has no wording the carousel shot checker reads as an empty, loading or sign-in screen', () => {
    const { container } = show()
    const text = (container.textContent ?? '').replace(/\s+/g, ' ').trim()
    // Same rules as carousel-shotworker src/quality.ts (flagsFor / PROBE_SCRIPT).
    expect(text).not.toMatch(/\b(no [a-z]+( [a-z]+)? yet|create your first|nothing (here|to show))\b/i)
    expect(text.length).toBeGreaterThanOrEqual(200)
    expect(container.querySelectorAll('input[type=password]').length).toBe(0)
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let n: Node | null
    while ((n = walker.nextNode())) {
      expect((n.nodeValue ?? '').trim()).not.toMatch(/^(loading|please wait|one moment)\b/i)
    }
  })
})

describe('isDemoPath — only /demo is public', () => {
  it('matches /demo and /demo/ and nothing else', () => {
    expect(isDemoPath('/demo')).toBe(true)
    expect(isDemoPath('/demo/')).toBe(true)
    for (const p of ['/', '/dashboard', '/plan', '/settings', '/demo/dashboard', '/demo/../plan', '/demox', '/Demo', '/events/demo', '/sign-in']) {
      expect(isDemoPath(p)).toBe(false)
    }
  })
})
