import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const socket = vi.hoisted(() => {
  const handlers = new Map<string, (event?: unknown) => void>()
  return {
    handlers,
    on: (name: string, handler: (event?: unknown) => void) => handlers.set(name, handler),
    off: (name: string) => handlers.delete(name),
  }
})
const context = vi.hoisted(() => ({ playAlertSound: () => {}, socket: null as unknown }))
vi.mock('@/components/socket/SocketProvider', () => ({ useSocketContext: () => context }))

import { useSymbolListReady } from './useSymbolListReady'

let downloadedAt: string | null
const fetchStatus = vi.fn(async () => ({
  ok: true,
  json: async () => ({ status: 'success', last_download_time: downloadedAt }),
}))
const emit = (name: string, event?: unknown) => act(async () => socket.handlers.get(name)!(event))

async function mount() {
  const ready = vi.fn()
  const hook = renderHook(() => useSymbolListReady(ready))
  await waitFor(() => expect(fetchStatus).toHaveBeenCalledTimes(1))
  await act(async () => {})
  return { ready, ...hook }
}

describe('useSymbolListReady', () => {
  beforeEach(() => {
    context.socket = socket
    downloadedAt = '2026-12-28T09:00:00'
    fetchStatus.mockClear()
    vi.stubGlobal('fetch', fetchStatus)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reports the symbol list once it is loaded', async () => {
    const { ready } = await mount()
    expect(ready).not.toHaveBeenCalled()
    await emit('cache_loaded', { status: 'success' })
    expect(ready).toHaveBeenCalledTimes(1)
  })
  it('stays quiet when the list could not be loaded', async () => {
    const { ready } = await mount()
    await emit('cache_loaded', { status: 'error' })
    expect(ready).not.toHaveBeenCalled()
  })
  it('reports a download that finished while the browser was disconnected', async () => {
    const { ready } = await mount()
    downloadedAt = '2026-12-28T22:04:30'
    await emit('connect')
    expect(ready).toHaveBeenCalledTimes(1)
  })
  it('stays quiet on a reconnect with no new download', async () => {
    const { ready } = await mount()
    await emit('connect')
    expect(fetchStatus).toHaveBeenCalledTimes(2)
    expect(ready).not.toHaveBeenCalled()
  })
  it('does not report the same download again on the next reconnect', async () => {
    const { ready } = await mount()
    downloadedAt = '2026-12-28T22:04:30'
    await emit('cache_loaded', { status: 'success' })
    await emit('connect')
    expect(ready).toHaveBeenCalledTimes(1)
  })
  it('stops listening when the page closes', async () => {
    const { unmount } = await mount()
    unmount()
    expect(socket.handlers.size).toBe(0)
  })
})
