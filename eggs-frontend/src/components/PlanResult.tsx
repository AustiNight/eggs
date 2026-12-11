/**
 * PlanResult — top-level results component.
 *
 * Routing:
 *   - plan.winners populated (SHOPPING_V2 plan) → new best-basket primary view
 *   - plan.winners absent/empty (legacy plan)   → LegacyPlanView (unchanged)
 *
 * State management for winner overrides lives here, initialised from plan.winners.
 * The displayed total is computed from overrides + plan.winners, not from plan.summary.
 */
import React, { useState, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { Globe, Activity, DollarSign, ArrowRight } from 'lucide-react'
import type { ShoppingPlan, WinnerResult, Candidate } from '../types'
import { updateEvent } from '../lib/api'
import { TAX_RATE, round2, computeDisplayedTotal } from '../lib/planTotalsView'
import LegacyPlanView from './LegacyPlanView'
import BestBasketList from './BestBasketList'
import CostBreakdownChart, { type StoreTotal } from './CostBreakdownChart'
import PerStorePanels from './PerStorePanels'
import DiagnosticsDisclosure from './DiagnosticsDisclosure'
import SourceErrorsNotice from './SourceErrorsNotice'
import TotalBasisNote from './TotalBasisNote'
import PlanNotices from './PlanNotices'
import { basisOfBasket } from '../lib/priceBasis'

interface PlanResultProps {
  plan: ShoppingPlan
  onReset: () => void
  /** Present when rendered from an event flow — enables "Mark Shopping Complete" button. */
  eventId?: string
  getToken?: () => Promise<string | null>
}

// ─── Mark Shopping Complete button ────────────────────────────────────────────

interface MarkShoppingCompleteButtonProps {
  eventId?: string
  getToken?: () => Promise<string | null>
}

function MarkShoppingCompleteButton({ eventId, getToken }: MarkShoppingCompleteButtonProps) {
  const navigate = useNavigate()

  if (!eventId || !getToken) return null

  return (
    <button
      onClick={async () => {
        const token = await getToken()
        if (!token) return
        await updateEvent(token, eventId, { status: 'reconcile_needed' })
        navigate(`/events/${eventId}`)
      }}
      className="w-full py-3 rounded-xl font-semibold text-sm"
      style={{ backgroundColor: '#fbbf24', color: '#0f172a', boxShadow: '0 0 18px rgba(251,191,36,0.45)' }}
    >
      Mark Shopping Complete →
    </button>
  )
}

// ─── Best-basket view ─────────────────────────────────────────────────────────

interface BestBasketViewProps {
  plan: ShoppingPlan
  winners: WinnerResult[]
  onReset: () => void
  eventId?: string
  getToken?: () => Promise<string | null>
}

function BestBasketView({ plan, winners, onReset, eventId, getToken }: BestBasketViewProps) {
  // winnerOverrides: spec.id → user-selected Candidate (overrides the server winner).
  // Key is deleted (not set to null) when the user swaps back to the original winner.
  const [winnerOverrides, setWinnerOverrides] = useState<Record<string, Candidate>>({})

  const handleSwap = (specId: string, candidate: Candidate) => {
    const winnerResult = winners.find(w => w.spec.id === specId)
    const isOriginalWinner = winnerResult?.winner && candidate === winnerResult.winner
    setWinnerOverrides((prev) => {
      const next = { ...prev }
      if (isOriginalWinner) {
        delete next[specId]
      } else {
        next[specId] = candidate
      }
      return next
    })
  }

  // Compute displayed total from current overrides
  const displayedTotal = useMemo(
    () => computeDisplayedTotal(winners, winnerOverrides),
    [winnerOverrides, winners]
  )

  // How much of the displayed total rests on each kind of price (follows swaps).
  const basis = useMemo(() => basisOfBasket(winners, winnerOverrides), [winners, winnerOverrides])
  const estimatedInBasket = basis.ai_estimate.count + basis.shopping_listing.count

  // Compute per-store cost totals for the pie chart
  const storeTotals: StoreTotal[] = useMemo(() => {
    const totals = new Map<string, number>()
    for (const wr of winners) {
      if (!wr.winner) continue
      const storeName = wr.winner.storeName
      const cost = wr.winner.item.lineTotal
      totals.set(storeName, (totals.get(storeName) ?? 0) + cost)
    }
    return Array.from(totals, ([name, value]) => ({ name, value }))
  }, [winners])

  const savings = plan.summary.estimatedSavings ?? 0

  return (
    <div className="space-y-6 pb-20 animate-slideUp">

      {/* Stats bar */}
      <div className="bg-slate-800/50 border border-slate-700 rounded-xl p-4 flex flex-wrap gap-6 items-center justify-center text-sm text-slate-300">
        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-blue-400" />
          <span>Queried <strong className="text-white">{plan.meta.storesQueried.length}</strong> stores</span>
        </div>
        <div className="w-px h-4 bg-slate-700 hidden sm:block" />
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-emerald-400" />
          <span>
            <strong className="text-white">{plan.summary.realPriceCount}</strong> store-confirmed prices
            {plan.summary.estimatedPriceCount > 0 && (
              <> · <strong className="text-amber-400">{plan.summary.estimatedPriceCount}</strong> not confirmed (website, listing or AI estimate)</>
            )}
          </span>
        </div>
      </div>

      {/* Hero total */}
      <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-2xl p-6 border border-slate-700 shadow-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 w-32 h-32 bg-amber-500/10 rounded-full blur-3xl" />
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-6 relative z-10">
          <div className="flex-1">
            <h2 className="text-2xl font-bold text-white mb-1">Best Basket</h2>
            <p className="text-slate-400 text-sm">
              Lowest-cost combination across all searched stores.
              {estimatedInBasket > 0 && (
                <> <span className="text-amber-300" data-testid="hero-estimate-flag">
                  {estimatedInBasket} of {winners.length} item{winners.length !== 1 ? 's' : ''} in it {estimatedInBasket === 1 ? 'is' : 'are'} priced from an estimate or unchecked listing.
                </span></>
              )}
              {Object.keys(winnerOverrides).length > 0 && (
                <> · <span className="text-amber-400">{Object.keys(winnerOverrides).length} item{Object.keys(winnerOverrides).length !== 1 ? 's' : ''} swapped</span></>
              )}
            </p>
            {plan.summary.narrative && (
              <p className="text-slate-400 text-xs mt-2 leading-relaxed max-w-xl">{plan.summary.narrative}</p>
            )}
          </div>
          <div className="flex items-end flex-col min-w-[140px] shrink-0">
            {savings > 0 && (
              <span className="text-sm text-emerald-400 font-mono mb-1">Savings: ${savings.toFixed(2)}</span>
            )}
            <div className="text-4xl font-bold text-white tracking-tighter">${displayedTotal.toFixed(2)}</div>
            <span className="text-xs text-slate-500 uppercase tracking-widest mt-1">
              {estimatedInBasket > 0 ? 'Total w/ assumed tax · part estimated' : 'Total w/ assumed tax'}
            </span>
            <span className="text-[10px] text-slate-600">
              Subtotal: ${round2(displayedTotal / (1 + TAX_RATE)).toFixed(2)}
            </span>
            {plan.meta.budgetExceeded && (
              <span className="mt-2 text-xs font-semibold px-2 py-1 rounded-full text-red-400 bg-red-400/10 border border-red-400/20">
                Over Budget
              </span>
            )}
          </div>
        </div>
        <div className="relative z-10">
          <TotalBasisNote basis={basis} />
          <p className="mt-2 text-[11px] text-slate-500" data-testid="tax-assumption">
            {plan.summary.taxAssumption?.note
              ?? 'Tax is an assumption: a flat 8.25% applied to every item, not looked up for your address or per item.'}
          </p>
        </div>
        {plan.instacartUrl && (
          <div className="mt-4 relative z-10">
            <a
              href={plan.instacartUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 rounded-lg bg-[#43B02A] px-4 py-2 text-sm font-medium text-white hover:bg-[#3a9a24] transition"
            >
              Shop this list on Instacart
            </a>
          </div>
        )}
      </div>

      {/* Stores left out, limits applied, and the account's limits */}
      <PlanNotices plan={plan} />

      {/* P4.1: Store-count shortfall notice */}
      {plan.summary.storeShortfall && (
        <div className="mb-3 px-4 py-2 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-200">
          {(() => {
            const { requested, delivered, reason } = plan.summary.storeShortfall
            if (reason === 'no_additional_banners') {
              return `We searched ${delivered} of the ${requested} stores you requested — only ${Math.max(0, delivered - 2)} additional grocery ${delivered - 2 === 1 ? 'banner was' : 'banners were'} available within your radius beyond the direct-API stores.`
            }
            if (reason === 'ai_pass1_failed') {
              return `We searched ${delivered} stores. Our extended-store research couldn't run on this attempt — try again to compare ${requested} stores.`
            }
            // ai_pass2_failed
            return `We searched ${delivered} stores. Our extended-store research couldn't complete formatting on this run — try again to compare ${requested} stores.`
          })()}
        </div>
      )}

      {/* Failed sources — every source that errored on this plan, with its reason */}
      <SourceErrorsNotice diagnostics={plan.meta.diagnostics} />

      {/* Best basket list */}
      <div>
        <h3 className="text-base font-semibold text-white mb-3 flex items-center gap-2">
          <DollarSign className="w-4 h-4 text-amber-400" />
          Item-by-item winners
          <span className="text-xs text-slate-500 font-normal ml-1">— tap Swap to choose a different source</span>
        </h3>
        {storeTotals.length > 0 && <CostBreakdownChart data={storeTotals} />}
        <BestBasketList
          winners={winners}
          winnerOverrides={winnerOverrides}
          onSwap={handleSwap}
        />
      </div>

      {/* Strategy report */}
      <div className="bg-slate-800 rounded-xl p-5 border border-slate-700">
        <h4 className="text-sm font-semibold text-slate-300 mb-3">E.G.G.S. Strategy Report</h4>
        <ul className="space-y-2.5 text-sm text-slate-400">
          <li className="flex items-start gap-2">
            <ArrowRight className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
            <span>Visited {plan.stores.length} distinct location{plan.stores.length !== 1 ? 's' : ''}.</span>
          </li>
          <li className="flex items-start gap-2">
            <ArrowRight className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
            <span>Best basket picks, per item, the matching product that costs least for the amount you asked for, across all stores, respecting your brand preferences. AI estimates and unchecked listing prices can win a slot; each is labelled and counted in the note under the total.</span>
          </li>
          <li className="flex items-start gap-2">
            <ArrowRight className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
            <span>
              {(() => {
                const apiSources = plan.meta.storesQueried
                  .filter(s => s.source !== 'ai_estimated')
                  .map(s => {
                    if (s.source === 'kroger_api') return 'Kroger'
                    if (s.source === 'walmart_api') return 'Walmart'
                    return s.source.replace('_api', '')
                  })
                const apiList = [...new Set(apiSources)].join(' + ')
                const source = apiList || 'direct APIs'
                return `${plan.summary.realPriceCount} store-confirmed price${plan.summary.realPriceCount !== 1 ? 's' : ''} from ${source}.`
              })()}
              {plan.summary.estimatedPriceCount > 0 && ` ${plan.summary.estimatedPriceCount} not confirmed for the store (website prices, Google listings, AI estimates).`}
            </span>
          </li>
          {plan.meta.budgetMode === 'ceiling' && plan.meta.budgetCeiling && (
            <li className="flex items-start gap-2">
              <ArrowRight className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
              <span>
                Budget ceiling: ${plan.meta.budgetCeiling.toFixed(2)}.{' '}
                {plan.meta.budgetExceeded
                  ? <span className="text-red-400">Plan exceeded budget.</span>
                  : <span className="text-emerald-400">Came in under budget.</span>}
              </span>
            </li>
          )}
        </ul>
      </div>

      {/* Per-store panels (collapsible) */}
      <PerStorePanels stores={plan.stores} />

      {/* Diagnostics disclosure — how matches were picked */}
      {plan.meta.diagnostics && (
        <DiagnosticsDisclosure diagnostics={plan.meta.diagnostics} />
      )}

      <MarkShoppingCompleteButton eventId={eventId} getToken={getToken} />

      <button
        onClick={onReset}
        className="w-full py-3 bg-slate-700 hover:bg-slate-600 text-white rounded-lg font-semibold transition-colors border border-slate-600"
      >
        Start New List
      </button>
    </div>
  )
}

// ─── Top-level conditional ────────────────────────────────────────────────────

const PlanResult: React.FC<PlanResultProps> = ({ plan, onReset, eventId, getToken }) => {
  const winners = plan.winners

  if (winners && winners.length > 0) {
    return <BestBasketView plan={plan} winners={winners} onReset={onReset} eventId={eventId} getToken={getToken} />
  }

  // Legacy path — SHOPPING_V2 off or old plan without winners
  return <LegacyPlanView plan={plan} onReset={onReset} eventId={eventId} getToken={getToken} />
}

export default PlanResult
