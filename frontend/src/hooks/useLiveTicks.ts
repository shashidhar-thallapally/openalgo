import { useEffect, useRef, useState } from 'react'
import { useMarketDataContextOptional } from '@/contexts/MarketDataContext'
import { MarketDataManager, type SymbolData } from '@/lib/MarketDataManager'

interface Wanted {
  symbol: string
  exchange: string
}

const keyOf = ({ symbol, exchange }: Wanted) => `${exchange.toUpperCase()}:${symbol.toUpperCase()}`

/**
 * Live ticks for a list of symbols that can change while the screen is open.
 *
 * `useMarketData` drops every subscription and re-adds the whole list when the list changes. The
 * feed forgets a symbol's price the moment its last subscriber leaves, so a symbol present both
 * before and after the change went silent for a moment. A price that matters to a trade cannot do
 * that. Here a symbol that stays in the list is never released: new symbols are subscribed first,
 * and only then are the ones that left the list released.
 */
export function useLiveTicks(symbols: readonly Wanted[]): ReadonlyMap<string, SymbolData> {
  const context = useMarketDataContextOptional()
  const manager = useRef<MarketDataManager>(context?.manager ?? MarketDataManager.getInstance())
  const held = useRef(new Map<string, () => void>())
  const [data, setData] = useState<ReadonlyMap<string, SymbolData>>(new Map())
  const wantedKey = symbols.map(keyOf).sort().join(',')

  // biome-ignore lint/correctness/useExhaustiveDependencies: the list is read through wantedKey, which changes exactly when its members do
  useEffect(() => {
    const feed = manager.current
    const wanted = new Map(symbols.map((s) => [keyOf(s), s]))
    const state = feed.getState()
    if (wanted.size > 0 && !state.isConnected && !state.isPaused) void feed.connect()

    for (const [key, { symbol, exchange }] of wanted) {
      if (held.current.has(key)) continue
      held.current.set(
        key,
        feed.subscribe(symbol, exchange, 'LTP', (tick: SymbolData) =>
          setData((prev) => new Map(prev).set(key, tick))
        )
      )
      const cached = feed.getCachedData(symbol, exchange)
      if (cached) setData((prev) => (prev.has(key) ? prev : new Map(prev).set(key, cached)))
    }
    for (const [key, release] of [...held.current]) {
      if (wanted.has(key)) continue
      release()
      held.current.delete(key)
      setData((prev) => {
        const next = new Map(prev)
        next.delete(key)
        return next
      })
    }
  }, [wantedKey])

  useEffect(() => {
    const open = held.current
    return () => {
      for (const release of open.values()) release()
      open.clear()
    }
  }, [])

  return data
}
