/**
 * PlanNotices — things about this search the shopper should not have to guess:
 * stores that were found but left out (and why), limits that were applied,
 * and the limits the account tier sets (free vs Pro).
 */
import React from 'react'
import type { ShoppingPlan } from '../types'

const PlanNotices: React.FC<{ plan: ShoppingPlan }> = ({ plan }) => {
  const notShown = plan.summary.storesNotShown ?? []
  const notices = plan.summary.notices ?? []
  const limits = plan.meta.limits
  if (notShown.length === 0 && notices.length === 0 && !limits) return null
  return (
    <div className="space-y-3">
      {notShown.length > 0 && (
        <div data-testid="stores-not-shown" className="px-4 py-2 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-100">
          <div className="font-semibold mb-1">
            {notShown.length === 1 ? '1 store was found but is not compared here:' : `${notShown.length} stores were found but are not compared here:`}
          </div>
          <ul className="space-y-1">
            {notShown.map((s, i) => <li key={i}><span className="font-medium">{s.storeName}:</span> {s.reason}</li>)}
          </ul>
        </div>
      )}
      {notices.length > 0 && (
        <div data-testid="plan-notices" className="px-4 py-2 rounded-lg border border-slate-600 bg-slate-800/60 text-xs text-slate-300">
          <ul className="space-y-1">{notices.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </div>
      )}
      {limits && (
        <div data-testid="plan-limits" className="px-4 py-3 rounded-lg border border-slate-700 bg-slate-800/60 text-xs text-slate-300">
          <div className="font-semibold text-slate-200 mb-2">
            Limits on this search ({limits.tier === 'pro' ? 'Pro account' : 'free account'})
          </div>
          <table className="w-full">
            <thead>
              <tr className="text-left text-slate-500">
                <th className="font-medium pb-1">Limit</th>
                <th className="font-medium pb-1 text-right">Free</th>
                <th className="font-medium pb-1 text-right">Pro</th>
                <th className="font-medium pb-1 text-right">This search</th>
              </tr>
            </thead>
            <tbody>
              {limits.items.map(l => (
                <tr key={l.label} className="border-t border-slate-700/60">
                  <td className="py-1 pr-2">{l.label}</td>
                  <td className="py-1 text-right font-mono">{l.free}</td>
                  <td className="py-1 text-right font-mono">{l.pro}</td>
                  <td className="py-1 text-right font-mono text-white">{l.yours}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export default PlanNotices
