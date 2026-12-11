/**
 * PerStorePanels — collapsible per-store card grouping, shown below BestBasketList.
 *
 * Migrated from the legacy PlanResult per-store section. Each store card is
 * independently collapsible. The section as a whole is toggleable.
 */
import React, { useState } from 'react'
import { ShoppingCart, Car, ExternalLink, FileText, AlertCircle, Tag, ChevronDown, ChevronRight } from 'lucide-react'
import type { StorePlan, StoreItem } from '../types'
import { ConfidenceBadge } from './ConfidenceBadge'
import MatchDetails, { NotFoundDetails } from './MatchDetails'

interface PerStorePanelsProps {
  stores: StorePlan[]
}

/** WS1: human-readable age of a verification timestamp. */
function formatAge(epochMs: number): string {
  const diffMs = Date.now() - epochMs
  const hours = diffMs / 3_600_000
  if (hours < 1) return 'just now'
  if (hours < 24) return `${Math.floor(hours)}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function ItemRow({ item }: { item: StoreItem }) {
  if (item.notAvailable) {
    return (
      <tr className="opacity-70">
        <td className="py-2.5 text-slate-400 italic">
          <div className="flex items-center gap-1.5">
            <AlertCircle className="w-3 h-3 text-slate-600 shrink-0" />
            <span>{item.name}</span>
          </div>
          <div className="not-italic mt-1"><NotFoundDetails item={item} /></div>
        </td>
        <td className="py-2.5 text-center text-slate-600 text-xs">—</td>
        <td className="py-2.5 text-right text-slate-500 text-xs">Not found</td>
        <td className="py-2.5 text-center text-slate-600 text-xs">—</td>
        <td className="py-2.5 text-right text-slate-600 text-xs">—</td>
        <td className="py-2.5 text-right text-slate-600 text-xs">—</td>
      </tr>
    )
  }

  return (
    <tr className="group">
      <td className="py-3 text-slate-300 group-hover:text-white transition-colors">
        <div className="flex flex-col gap-1">
          <span className="font-medium">{item.name}</span>
          {item.isLoyaltyPrice && (
            <span className="inline-flex w-fit items-center gap-1 text-[10px] text-amber-500 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/30">
              <Tag className="w-3 h-3" /> Member Price
              {item.nonMemberPrice && item.nonMemberPrice > item.unitPrice && (
                <span className="line-through text-slate-600 ml-1">${item.nonMemberPrice.toFixed(2)}</span>
              )}
            </span>
          )}
          {item.provenance === 'page_verified_unbound' && (
            <span className="text-[10px] text-slate-500 italic">price read from the store's website — not confirmed for this store</span>
          )}
          {item.provenance === 'shopping_index' && (
            <span className="text-[10px] text-amber-300/80 italic">Google Shopping listing price — no product page to open</span>
          )}
          {item.provenance === 'model_estimate' && (
            <span className="text-[10px] text-amber-300/80 italic">AI estimate — not a price from the store</span>
          )}
          {item.verifiedAt && (
            <span className="text-[10px] text-slate-600">checked {formatAge(item.verifiedAt)}</span>
          )}
          <MatchDetails item={item} />
        </div>
      </td>
      <td className="py-3 text-center text-slate-400">
        {item.quantity} <span className="text-slate-600 text-xs">{item.unit}</span>
      </td>
      <td className={`py-3 text-right font-mono font-bold ${item.provenance === 'model_estimate' || item.provenance === 'shopping_index' ? 'text-slate-500' : 'text-amber-400/90'}`}>
        ${item.lineTotal.toFixed(2)}
        {(item.packages ?? 1) > 1 && (
          <div className="text-[10px] font-normal text-slate-500">{item.packages} × ${item.unitPrice.toFixed(2)}</div>
        )}
      </td>
      <td className="py-3 text-center">
        <ConfidenceBadge confidence={item.confidence} provenance={item.provenance} />
      </td>
      <td className="py-3 text-right">
        {(() => {
          const href = item.shopUrl ?? item.productUrl
          return href
            ? <a href={href} target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 hover:underline">
                <ExternalLink className="w-3 h-3" />
              </a>
            : <span className="text-xs text-slate-700">—</span>
        })()}
      </td>
      <td className="py-3 text-right">
        {item.proofUrl
          ? <a href={item.proofUrl} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1 px-2 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded text-xs text-slate-300 transition-colors">
              <FileText className="w-3 h-3" />
            </a>
          : <span className="text-xs text-slate-700">—</span>}
      </td>
    </tr>
  )
}

function StoreCard({ store, idx }: { store: StorePlan; idx: number }) {
  const [expanded, setExpanded] = useState(false)

  const handleShopAll = () => {
    store.items.forEach(item => {
      if (item.notAvailable) return
      const href = item.shopUrl ?? item.productUrl
      if (href) window.open(href, '_blank')
    })
  }

  return (
    <div className="bg-slate-800 rounded-xl overflow-hidden border border-slate-700 shadow-md hover:border-slate-600 transition-colors">
      <button
        onClick={() => setExpanded(p => !p)}
        className="w-full p-4 bg-slate-800/80 border-b border-slate-700 flex justify-between items-center text-left"
      >
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-full bg-slate-700 flex items-center justify-center font-bold text-amber-400 text-base shrink-0">
            {idx + 1}
          </div>
          <div>
            <h4 className="font-bold text-white text-sm">{store.storeName}</h4>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              {store.storeType === 'physical' ? <Car className="w-3 h-3" /> : <ShoppingCart className="w-3 h-3" />}
              <span>{store.storeType}</span>
              {store.distanceMiles != null && <span>· {store.distanceMiles.toFixed(1)} mi</span>}
              <span className={store.priceSource === 'ai_estimated' ? 'text-amber-400' : 'text-emerald-400'}>
                · {store.priceSource === 'kroger_api' ? 'Live API'
                  : store.priceSource === 'walmart_api' ? 'Live API'
                  : 'Web research + price check'}
              </span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-right">
            <span className="block font-bold text-white text-base">${store.grandTotal.toFixed(2)}</span>
            <span className="text-xs text-slate-500">Includes assumed tax</span>
          </div>
          {expanded
            ? <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
            : <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
          }
        </div>
      </button>

      {expanded && (
        <>
          <div className="p-4 bg-slate-900/50">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-800 text-xs uppercase tracking-wide">
                  <th className="pb-2 font-medium">Item</th>
                  <th className="pb-2 font-medium text-center w-16">Qty</th>
                  <th className="pb-2 font-medium text-right w-24">Cost</th>
                  <th className="pb-2 font-medium text-center w-20">Source</th>
                  <th className="pb-2 font-medium text-right w-20">Shop</th>
                  <th className="pb-2 font-medium text-right w-20">Proof</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {store.items.map((item, i) => (
                  <ItemRow key={i} item={item} />
                ))}
              </tbody>
              <tfoot className="border-t border-slate-700/50">
                <tr>
                  <td colSpan={5} className="pt-3 text-right text-xs text-slate-500">Subtotal</td>
                  <td className="pt-3 text-right text-xs text-slate-500 font-mono">${store.subtotal.toFixed(2)}</td>
                </tr>
                <tr>
                  <td colSpan={5} className="pt-1 text-right text-xs text-slate-500">Tax, assumed flat 8.25%</td>
                  <td className="pt-1 text-right text-xs text-slate-500 font-mono">${store.estimatedTax.toFixed(2)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <div className="p-4 bg-slate-800 flex flex-col items-end gap-2 border-t border-slate-700">
            <button
              onClick={handleShopAll}
              className="flex items-center gap-2 text-sm font-bold bg-amber-400 hover:bg-amber-300 text-slate-900 px-4 py-2 rounded-lg transition-all hover:scale-105 active:scale-95"
            >
              <ExternalLink className="w-4 h-4" /> Shop All Items at Retailer
            </button>
            <span className="text-[10px] text-slate-500 max-w-xs text-right italic">
              Opens each item in tabs so you can add to cart and checkout.
            </span>
          </div>
        </>
      )}
    </div>
  )
}

const PerStorePanels: React.FC<PerStorePanelsProps> = ({ stores }) => {
  const [sectionOpen, setSectionOpen] = useState(false)

  return (
    <div className="mt-6">
      <button
        onClick={() => setSectionOpen(p => !p)}
        className="flex items-center gap-2 w-full py-3 px-4 bg-slate-800/60 hover:bg-slate-800 border border-slate-700 rounded-xl text-sm font-semibold text-slate-300 transition-colors"
      >
        {sectionOpen
          ? <ChevronDown className="w-4 h-4 text-slate-400" />
          : <ChevronRight className="w-4 h-4 text-slate-400" />
        }
        <ShoppingCart className="w-4 h-4 text-amber-400" />
        All Stores ({stores.length})
        <span className="ml-auto text-xs text-slate-500 font-normal">
          {sectionOpen ? 'Hide' : 'Show full per-store breakdown'}
        </span>
      </button>

      {sectionOpen && (
        <div className="mt-4 space-y-4">
          {stores.map((store, idx) => (
            <StoreCard key={store.storeName} store={store} idx={idx} />
          ))}
        </div>
      )}
    </div>
  )
}

export default PerStorePanels
