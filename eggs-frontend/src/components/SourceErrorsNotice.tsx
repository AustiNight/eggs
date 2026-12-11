/**
 * SourceErrorsNotice — lists every price source that failed on this plan, with
 * the upstream reason. A source that errors is never dropped silently: if the
 * extended-store web research, Kroger or Walmart failed, the user sees which
 * one and why. Renders nothing when all sources ran (or on older plans that
 * predate `diagnostics.sourceErrors`).
 */
import React from 'react'
import type { PlanDiagnostics } from '../types'

const SOURCE_LABELS: Record<string, string> = {
  kroger: 'Kroger API',
  walmart: 'Walmart API',
  web_research: 'Other stores (web research)',
  serper: 'Price check (Serper shopping index)',
  tavily: 'Product page lookup (Tavily)',
  firecrawl: 'Product page fetch (Firecrawl)',
}

interface Props {
  diagnostics?: PlanDiagnostics
}

const SourceErrorsNotice: React.FC<Props> = ({ diagnostics }) => {
  const errors = diagnostics?.sourceErrors ?? []
  if (errors.length === 0) return null
  return (
    <div
      role="alert"
      data-testid="source-errors"
      className="mb-3 px-4 py-2 rounded-lg border border-red-500/30 bg-red-500/10 text-xs text-red-200"
    >
      <div className="font-semibold mb-1">Some price sources failed on this search:</div>
      <ul className="space-y-1">
        {errors.map((e, i) => (
          <li key={i} className="break-words">
            <span className="font-medium">{SOURCE_LABELS[e.source] ?? e.source}:</span> {e.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

export default SourceErrorsNotice
