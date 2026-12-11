/**
 * The signed-in routes still require sign-in. Adding the public /demo page
 * must not open any of them: a signed-out visitor to each one lands on
 * /sign-in and the page behind it is never rendered.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// vi.mock is hoisted above the imports, so what the mocks share is hoisted too.
const { auth, providerRendered, page } = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: false },
  providerRendered: vi.fn(),
  // Each signed-in page is replaced by a marker, so "was it rendered?" is a plain question.
  page: (name: string) => ({ default: () => `protected-page:${name}` }),
}))

vi.mock('@clerk/clerk-react', () => ({
  ClerkProvider: ({ children }: { children: React.ReactNode }) => { providerRendered(); return <>{children}</> },
  useAuth: () => ({ ...auth, getToken: () => Promise.resolve(null) }),
  useUser: () => ({ isLoaded: auth.isLoaded, isSignedIn: auth.isSignedIn, user: null }),
  useClerk: () => ({ signOut: vi.fn() }),
  SignIn: () => <div data-testid="sign-in-form">sign-in form</div>,
  SignUp: () => <div data-testid="sign-up-form">sign-up form</div>,
  UserButton: () => null,
}))

vi.mock('./pages/Dashboard', () => page('Dashboard'))
vi.mock('./pages/Plan', () => page('Plan'))
vi.mock('./pages/Settings', () => page('Settings'))
vi.mock('./pages/Onboarding', () => page('Onboarding'))
vi.mock('./pages/EventNew', () => page('EventNew'))
vi.mock('./pages/EventDetail', () => page('EventDetail'))
vi.mock('./pages/EventShop', () => page('EventShop'))
vi.mock('./pages/EventReconcile', () => page('EventReconcile'))

import Root from './Root'

const PROTECTED = [
  '/', '/dashboard', '/plan', '/settings', '/onboarding',
  '/events/new', '/events/abc', '/events/abc/shop', '/events/abc/reconcile',
  // Paths near the public one are not public.
  '/demo/dashboard', '/demo/plan', '/demox', '/Demo', '/some/unknown/page',
]

const fetchSpy = vi.fn(() => { throw new Error('unexpected fetch') })

beforeEach(() => {
  auth.isLoaded = true
  auth.isSignedIn = false
  providerRendered.mockClear()
  vi.stubGlobal('fetch', fetchSpy)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function open(path: string) {
  window.history.pushState({}, '', path)
  return render(<Root pathname={path} publishableKey="pk_test_x" />)
}

describe('signed-in routes require sign-in', () => {
  it.each(PROTECTED)('signed out at %s → sent to /sign-in, page not rendered', (path) => {
    open(path)
    expect(providerRendered).toHaveBeenCalled()
    expect(window.location.pathname).toBe('/sign-in')
    expect(screen.getByTestId('sign-in-form')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('protected-page:')
    expect(document.querySelector('[data-demo-view]')).toBeNull()
  })

  it.each(['/dashboard', '/plan', '/settings'])('while Clerk is still loading at %s → the loading screen, not the page', (path) => {
    auth.isLoaded = false
    open(path)
    expect(document.body.textContent).not.toContain('protected-page:')
    expect(screen.getByText('Loading…')).toBeInTheDocument()
  })

  it('signed in at /dashboard → the page renders (the guard is what decides)', () => {
    auth.isSignedIn = true
    open('/dashboard')
    expect(document.body.textContent).toContain('protected-page:Dashboard')
  })

  it('/demo renders the sample page without ClerkProvider, signed in or not', () => {
    open('/demo')
    expect(providerRendered).not.toHaveBeenCalled()
    expect(document.querySelector('[data-demo-view]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('protected-page:')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
