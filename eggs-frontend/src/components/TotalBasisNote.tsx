/**
 * TotalBasisNote — states, under the total, how much of it rests on each kind
 * of price. Estimates are counted in the total; this line makes sure the total
 * never reads as if every price in it were checked.
 */
import React from 'react'
import type { TotalBasis } from '../types'
import { basisLines } from '../lib/priceBasis'

const COLORS: Record<string, string> = {
  ai_estimate: 'text-amber-300',
  shopping_listing: 'text-amber-200/80',
  product_page: 'text-slate-300',
  store_api: 'text-emerald-400',
}

const TotalBasisNote: React.FC<{ basis: TotalBasis }> = ({ basis }) => {
  const lines = basisLines(basis)
  if (lines.length === 0 && basis.notFound.length === 0) return null
  const estimated = basis.ai_estimate.count + basis.shopping_listing.count > 0
  return (
    <div
      data-testid="total-basis"
      className={`mt-3 text-xs rounded-lg px-3 py-2 border ${estimated ? 'border-amber-500/40 bg-amber-500/10' : 'border-slate-700 bg-slate-800/60'}`}
    >
      <div className="font-semibold text-slate-200 mb-1">
        {estimated ? 'This total includes prices that are not confirmed. Before tax:' : 'Where the prices in this total come from (before tax):'}
      </div>
      <ul className="space-y-0.5">
        {lines.map(l => <li key={l.basis} className={COLORS[l.basis]}>{l.text}</li>)}
        {basis.notFound.length > 0 && (
          <li className="text-red-300">Not found at any store, so not in the total: {basis.notFound.join(', ')}</li>
        )}
      </ul>
    </div>
  )
}

export default TotalBasisNote
