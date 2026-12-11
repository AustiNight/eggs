/**
 * Demo — the public sample page at /demo.
 *
 * Shows the real results screen (PlanResult and everything under it) filled
 * with the fixed, invented plan from ../demo/samplePlan. It needs no account:
 * it uses no Clerk hook, calls no API, runs no search and reads or writes no
 * saved data. Root.tsx renders it outside ClerkProvider, so Clerk is not even
 * loaded on this page.
 *
 * Keep this file free of imports from @clerk/clerk-react, ../lib/api (other
 * than through PlanResult, which only calls it from the event flow) and
 * ../services/storageService. Demo.test.tsx fails if any of them is used.
 */
import React, { useEffect } from 'react'
import PlanResult from '../components/PlanResult'
import { SAMPLE_PLAN, SAMPLE_LIST } from '../demo/samplePlan'

export const SIGN_IN_PATH = '/sign-in'

/** A full page load, so the signed-in app (with Clerk) takes over from the demo. */
function goToSignIn() {
  window.location.assign(SIGN_IN_PATH)
}

/**
 * /demo#items opens the page at the item list instead of the top (the app
 * carousel's screenshot uses it, so the picture shows items and prices).
 * The page's styles are applied a moment after first paint, so the position is
 * set again whenever the layout changes, for the first three seconds or until
 * the visitor scrolls, clicks or types.
 */
function useOpenAtItems() {
  useEffect(() => {
    if (window.location.hash !== '#items') return
    const place = () => {
      const heading = document.querySelector('[data-demo-view] main h3')
      if (!heading) return
      window.scrollTo(0, Math.max(0, heading.getBoundingClientRect().top + window.scrollY - 84))
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(document.body)
    const stop = () => {
      observer.disconnect()
      clearTimeout(timer)
      for (const ev of USER_MOVES) window.removeEventListener(ev, stop)
    }
    const timer = setTimeout(stop, 3000)
    for (const ev of USER_MOVES) window.addEventListener(ev, stop, { passive: true })
    return stop
  }, [])
}

const USER_MOVES = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const

export default function Demo() {
  useOpenAtItems()
  return (
    <div className="min-h-screen bg-slate-900 text-slate-100" data-demo-view>

      <header className="fixed top-0 left-0 right-0 z-40 bg-slate-900/80 backdrop-blur-md border-b border-slate-800">
        <div className="max-w-4xl mx-auto px-4 h-16 flex items-center gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xl font-bold text-white hidden sm:inline">The Price of</span>
            <span className="text-xl font-bold">
              <span className="text-amber-400">E</span>
              <span className="text-white">.</span>
              <span className="text-amber-400">G</span>
              <span className="text-white">.</span>
              <span className="text-amber-400">G</span>
              <span className="text-white">.</span>
              <span className="text-amber-400">S</span>
              <span className="text-white">.</span>
            </span>
          </div>
          <span
            data-testid="demo-chip"
            className="hidden sm:inline-block shrink-0 text-xs font-semibold uppercase tracking-wide px-2 py-1 rounded border border-amber-400/40 bg-amber-400/10 text-amber-300"
          >
            Sample · made-up prices
          </span>
          <a
            href={SIGN_IN_PATH}
            className="ml-auto shrink-0 px-3 sm:px-4 py-2 rounded-lg text-sm font-bold bg-amber-400 hover:bg-amber-300 text-slate-900 transition-colors"
          >
            Sign in to compare real prices
          </a>
        </div>
      </header>

      <main className="pt-20 px-4 pb-12 max-w-4xl mx-auto">
        <p
          data-testid="demo-notice"
          className="mb-4 px-4 py-2 rounded-lg border border-slate-600 bg-slate-800/60 text-xs text-slate-300"
        >
          <strong className="text-white">Sample.</strong>{' '}
          The stores are invented and the prices are made up. This page ran no search and needs no account,
          and it has no store links because the stores do not exist.
          The list: {SAMPLE_LIST.map(i => `${i.name} (${i.quantity} ${i.unit})`).join(', ')}.
        </p>

        <PlanResult plan={SAMPLE_PLAN} onReset={goToSignIn} />
      </main>

      <footer className="border-t border-slate-800 py-8 text-center text-slate-600 text-sm">
        <p>&copy; {new Date().getFullYear()} The Price of E.G.G.S.</p>
      </footer>
    </div>
  )
}
