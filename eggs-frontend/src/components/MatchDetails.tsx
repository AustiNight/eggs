/**
 * MatchDetails — shows the shopper what was actually matched for a list line
 * and how its cost was worked out, so a price can be checked at a glance:
 *   the product and its stated size, why it counts as the requested item,
 *   anything different from what was asked (variant, bigger pack, estimate),
 *   and where the price came from.
 * For an item that was not found: the reason and the closest product seen.
 * Renders nothing extra on older plans that lack these fields.
 */
import React from 'react'
import type { StoreItem } from '../types'

export function NotFoundDetails({ item }: { item: Pick<StoreItem, 'notFoundReason' | 'closestSeen'> }) {
  if (!item.notFoundReason && !item.closestSeen) return null
  return (
    <div className="text-[11px] text-slate-500 leading-relaxed" data-testid="not-found-details">
      {item.notFoundReason && <div>{item.notFoundReason}</div>}
      {item.closestSeen && (
        <div>
          Closest seen (not used):{' '}
          {item.closestSeen.productUrl
            ? <a href={item.closestSeen.productUrl} target="_blank" rel="noreferrer" className="text-blue-400 hover:underline">{item.closestSeen.name}</a>
            : <span className="text-slate-400">{item.closestSeen.name}</span>}
          {item.closestSeen.sizeText ? `, ${item.closestSeen.sizeText}` : ''} at ${item.closestSeen.price.toFixed(2)}. {item.closestSeen.reason}
        </div>
      )}
    </div>
  )
}

const MatchDetails: React.FC<{ item: StoreItem }> = ({ item }) => {
  const has = item.matchNote || item.quantityNote || item.sizeText || item.variants?.length || item.priceNotes?.length || item.outOfStock
  if (!has) return null
  return (
    <div className="text-[11px] text-slate-500 leading-relaxed space-y-0.5" data-testid="match-details">
      {item.sizeText && <div>Store's size: <span className="text-slate-400">{item.sizeText}</span></div>}
      {item.variants && item.variants.length > 0 && (
        <div className="text-amber-300/90">Differs from what you asked: {item.variants.join(', ')}.</div>
      )}
      {item.outOfStock && <div className="text-amber-300/90">The store lists this as out of stock.</div>}
      {item.quantityNote && <div className={item.amountApproximate ? 'text-amber-300/90' : undefined}>{item.quantityNote}</div>}
      {item.matchNote && <div>{item.matchNote}</div>}
      {item.priceNotes?.map((n, i) => <div key={i}>{n}</div>)}
    </div>
  )
}

export default MatchDetails
