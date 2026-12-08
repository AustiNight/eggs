// Typed error used by the strict (throwing) integration methods and the
// CatalogRPC service-binding entrypoint.
//
// Contract for RPC callers: the message always starts with
//   [EGGS_CATALOG:<CODE>] <provider>: <detail>
// so the code survives RPC error reconstruction even without the
// `enhanced_error_serialization` compatibility flag (which is what preserves
// the own properties `code`, `provider` and `status`).

export type CatalogErrorCode =
  /** Caller sent bad arguments (empty query, non-http URL, bad limit…). */
  | 'INVALID_INPUT'
  /** The provider's secret is not set on this Worker. */
  | 'NOT_CONFIGURED'
  /** fetch() to the provider threw (DNS, TLS, connection reset…). */
  | 'UPSTREAM_NETWORK'
  /** Provider answered with a non-2xx HTTP status. `status` is set. */
  | 'UPSTREAM_HTTP'
  /** Provider answered 2xx but the body was not what we expect. */
  | 'UPSTREAM_BAD_RESPONSE'
  /** Firecrawl reached the page, but the page itself answered non-2xx. `status` is set. */
  | 'TARGET_HTTP_STATUS'
  /** Anything else (bug, crypto key import failure…). */
  | 'INTERNAL'

export type CatalogProvider = 'walmart' | 'tavily' | 'firecrawl' | 'catalog'

export class CatalogRpcError extends Error {
  readonly code: CatalogErrorCode
  readonly provider: CatalogProvider
  readonly status?: number

  constructor(code: CatalogErrorCode, provider: CatalogProvider, detail: string, status?: number) {
    super(`[EGGS_CATALOG:${code}] ${provider}: ${detail}`)
    this.name = 'CatalogRpcError'
    this.code = code
    this.provider = provider
    if (status !== undefined) this.status = status
  }
}

export function isCatalogRpcError(err: unknown): err is CatalogRpcError {
  return err instanceof CatalogRpcError
}

/** Reads a failed response body for an error message. Full body: it carries signal. */
export async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text()
    return text || '<empty body>'
  } catch {
    return '<unreadable body>'
  }
}
