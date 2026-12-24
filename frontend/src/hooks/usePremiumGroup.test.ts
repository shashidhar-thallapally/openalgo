import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { optionChainApi } from '@/api/option-chain'
import { contractParts, makePremiumPair, type PremiumPair } from '@/lib/trading/premiumWorkspace'
import type { OptionChainResponse } from '@/types/option-chain'
import { type PremiumPaneHandle, usePremiumGroup } from './usePremiumGroup'

vi.mock('@/api/option-chain', () => ({
  optionChainApi: {
    getExpiries: vi.fn(async () => ({ status: 'success', data: ['10DEC99'] })),
    getOptionChain: vi.fn(async () => ({ status: 'success', atm_strike: 83200, chain: [] })),
  },
}))
beforeEach(() => vi.clearAllMocks())
async function setup() {
  const pairs = [82800, 83000, 83200, 83500, 83700].map((n) =>
    makePremiumPair('SENSEX', '10DEC99', n)
  )
  const handles: PremiumPaneHandle[] = pairs.map((_pair, slot) => ({
    pair: () => pairs[slot],
    pinned: () => false,
    validate: vi.fn(async () => {}),
    apply: vi.fn(async (p: PremiumPair) => {
      pairs[slot] = p
      return true
    }),
    supports: () => true,
    interval: vi.fn(() => true),
    clear: vi.fn(),
  }))
  const hook = renderHook(() => usePremiumGroup('SENSEX', 5, 'test'))
  act(() => handles.forEach((h, i) => hook.result.current.register(i, h)))
  await waitFor(() => expect(hook.result.current.expiry).toBe('10DEC99'))
  await waitFor(() => expect(hook.result.current.busy).toBe(false))
  handles.forEach((h) => vi.mocked(h.apply).mockClear())
  return { ...hook, handles, pairs }
}
describe('group changes', () => {
  it('moves the group, respects pins, and undoes the exact previous strikes', async () => {
    const { result, handles, pairs } = await setup()
    handles[2].pinned = () => true
    await act(() => result.current.shift(200))
    expect(pairs.map((p) => contractParts(p.ce).strike)).toEqual([
      83000, 83200, 83200, 83700, 83900,
    ])
    await act(() => result.current.undo!())
    expect(pairs.map((p) => contractParts(p.ce).strike)).toEqual([
      82800, 83000, 83200, 83500, 83700,
    ])
  })
  it('validates every contract before changing any chart', async () => {
    const { result, handles } = await setup()
    handles[3].validate = vi.fn(async () => {
      throw new Error('Missing target')
    })
    await act(() => result.current.shift(100))
    expect(handles.every((h) => vi.mocked(h.apply).mock.calls.length === 0)).toBe(true)
    expect(result.current.message).toContain('Missing target')
  })
  it('restores previous contracts if one history load fails', async () => {
    const { result, handles, pairs } = await setup()
    vi.mocked(handles[2].apply).mockResolvedValueOnce(false)
    await act(() => result.current.shift(200))
    expect(pairs.map((p) => contractParts(p.ce).strike)).toEqual([
      82800, 83000, 83200, 83500, 83700,
    ])
    expect(result.current.message).toContain('restored')
  })
  it('applies the top timeframe to all panels, including pinned panels', async () => {
    const { result, handles } = await setup()
    handles[1].pinned = () => true
    await act(() => result.current.timeframe('3m'))
    handles.forEach((h) => expect(h.interval).toHaveBeenCalledWith('3m'))
    handles[3].supports = () => false
    await act(() => result.current.timeframe('1h'))
    handles.forEach((h) => expect(h.interval).toHaveBeenCalledTimes(1))
  })
})

describe('opening a workspace', () => {
  async function open(saved: Array<PremiumPair | null>, pinned: number[] = []) {
    const pairs = [...saved]
    const handles: PremiumPaneHandle[] = pairs.map((_pair, slot) => ({
      pair: () => pairs[slot],
      pinned: () => pinned.includes(slot),
      validate: vi.fn(async () => {}),
      apply: vi.fn(async (p: PremiumPair) => {
        pairs[slot] = p
        return true
      }),
      supports: () => true,
      interval: vi.fn(() => true),
      clear: vi.fn(),
    }))
    const hook = renderHook(() => usePremiumGroup('SENSEX', pairs.length, 'test'))
    act(() => handles.forEach((h, i) => hook.result.current.register(i, h)))
    await waitFor(() => expect(hook.result.current.expiry).toBe('10DEC99'))
    await waitFor(() => expect(hook.result.current.busy).toBe(false))
    return {
      strikes: pairs.map((p) => p && contractParts(p.ce).strike),
      message: hook.result.current.message,
    }
  }

  it('fills an empty workspace around ATM instead of opening blank', async () => {
    expect((await open([null, null, null])).strikes).toEqual([83100, 83200, 83300])
  })
  it('leaves a pinned empty chart alone', async () => {
    expect((await open([null, null], [0])).strikes).toEqual([null, 83200])
  })
  it('leaves an empty chart empty when the trader has chosen others', async () => {
    const chosen = makePremiumPair('SENSEX', '10DEC99', 82800)
    expect((await open([chosen, null])).strikes).toEqual([82800, null])
  })
  it('says so and loads nothing when there is no ATM price', async () => {
    vi.mocked(optionChainApi.getOptionChain).mockResolvedValueOnce({
      status: 'success',
      atm_strike: 0,
      chain: [],
    } as unknown as OptionChainResponse)
    const { strikes, message } = await open([null, null])
    expect(strikes).toEqual([null, null])
    expect(message).toContain('ATM')
  })
})
