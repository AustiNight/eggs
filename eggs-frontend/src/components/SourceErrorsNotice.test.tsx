import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import SourceErrorsNotice from './SourceErrorsNotice'
import type { PlanDiagnostics } from '../types'

const base: PlanDiagnostics = {
  ai: { pass1Failed: false, pass2Failed: false, candidateCount: 0, proofUrlsValidated: 0, proofUrlsContentVerified: 0, proofUrlsContentRejected: 0 },
  sizeResolver: { resolved: 0, bySource: { parseSize: 0, fdc: 0, off: 0, web_fetch: 0, web_search: 0 }, failed: 0 },
  grader: { specsGraded: 0, totalCandidates: 0, cacheHits: 0, rejectedAsWrong: 0 },
  ontology: { broaderTermsAttempted: 0, broaderTermsSucceeded: 0 },
}

describe('SourceErrorsNotice', () => {
  it('shows each failed source with its full upstream reason', () => {
    const reason = 'Web research call failed: Anthropic API error 400: {"error":{"message":"web search is not enabled"}}'
    render(<SourceErrorsNotice diagnostics={{ ...base, sourceErrors: [
      { source: 'web_research', message: reason },
      { source: 'kroger', message: 'Store lookup failed: Kroger token 401' },
    ] }} />)
    const box = screen.getByTestId('source-errors')
    expect(box).toHaveTextContent('Other stores (web research):')
    expect(box).toHaveTextContent(reason)
    expect(box).toHaveTextContent('Kroger API:')
    expect(box).toHaveTextContent('Store lookup failed: Kroger token 401')
  })

  it('renders nothing when no source failed or the plan predates sourceErrors', () => {
    const { container, rerender } = render(<SourceErrorsNotice diagnostics={{ ...base, sourceErrors: [] }} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<SourceErrorsNotice diagnostics={base} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<SourceErrorsNotice />)
    expect(container).toBeEmptyDOMElement()
  })
})
