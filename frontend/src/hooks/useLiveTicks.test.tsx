import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const feed = vi.hoisted(() => {
  const log: string[] = []
  const callbacks = new Map<string, (tick: unknown) => void>()
  return {
    log,
    callbacks,
    manager: {
      getState: () => ({ isConnected: true, isPaused: false }),
      connect: vi.fn(),
      getCachedData: () => undefined,
      subscribe: (symbol: string, exchange: string, _mode: string, cb: (tick: unknown) => void) => {
        const key = `${exchange}:${symbol}`
        log.push(`subscribe ${key}`)
        callbacks.set(key, cb)
        return () => {
          log.push(`release ${key}`)
          callbacks.delete(key)
        }
      },
    },
  }
})
vi.mock('@/lib/MarketDataManager', () => ({
  MarketDataManager: { getInstance: () => feed.manager },
}))

import { useLiveTicks } from './useLiveTicks'

const sym = (symbol: string) => ({ symbol, exchange: 'NFO' })

describe('useLiveTicks', () => {
  beforeEach(() => {
    feed.log.length = 0
    feed.callbacks.clear()
  })
  it('never releases a symbol that stays in the list, and subscribes new ones before releasing old ones', () => {
    const { rerender } = renderHook(({ list }) => useLiveTicks(list), {
      initialProps: { list: [sym('A'), sym('B'), sym('C')] },
    })
    feed.log.length = 0
    rerender({ list: [sym('B'), sym('C'), sym('D')] })
    expect(feed.log).toEqual(['subscribe NFO:D', 'release NFO:A'])
  })
  it('keeps the last price of a symbol across a list change and drops the price of one that left', () => {
    const { result, rerender } = renderHook(({ list }) => useLiveTicks(list), {
      initialProps: { list: [sym('A'), sym('B')] },
    })
    act(() => {
      feed.callbacks.get('NFO:A')?.({ data: { ltp: 10 } })
      feed.callbacks.get('NFO:B')?.({ data: { ltp: 20 } })
    })
    rerender({ list: [sym('B'), sym('C')] })
    expect(result.current.get('NFO:B')).toEqual({ data: { ltp: 20 } })
    expect(result.current.has('NFO:A')).toBe(false)
  })
  it('releases everything when the screen closes', () => {
    const { unmount } = renderHook(() => useLiveTicks([sym('A'), sym('B')]))
    feed.log.length = 0
    unmount()
    expect(feed.log.sort()).toEqual(['release NFO:A', 'release NFO:B'])
  })
})
