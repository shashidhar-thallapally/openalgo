import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OptionChainResponse } from '@/types/option-chain'
import { PremiumTicker } from './PremiumTicker'

const getMaxPain = vi.hoisted(() => vi.fn())
vi.mock('@/api/oi-tracker', () => ({ oiTrackerApi: { getMaxPain } }))

const feed = vi.hoisted(() => ({
  ticks: new Map<string, number>(),
  requested: [] as string[],
  source: 'websocket' as 'websocket' | 'rest',
  at: undefined as number | undefined,
}))
vi.mock('@/hooks/useLiveTicks', () => ({
  useLiveTicks: (symbols: Array<{ symbol: string; exchange: string }>) => {
    feed.requested = symbols.map((s) => `${s.exchange}:${s.symbol}`)
    const data = new Map<string, unknown>()
    for (const [key, ltp] of feed.ticks)
      data.set(key, {
        data: { ltp },
        updateSource: feed.source,
        lastUpdate: feed.at ?? Date.now(),
      })
    return data
  },
}))

const chain = {
  status: 'success',
  underlying: 'NIFTY',
  underlying_symbol: 'NIFTY',
  underlying_exchange: 'NSE_INDEX',
  underlying_ltp: 25681.7,
  atm_strike: 25700,
  chain: [],
} as unknown as OptionChainResponse

const tick = (spot: number, ce: number, pe: number) => {
  feed.ticks = new Map([
    ['NSE_INDEX:NIFTY', spot],
    ['NFO:NIFTY15DEC2625700CE', ce],
    ['NFO:NIFTY15DEC2625700PE', pe],
  ])
}
const figure = (label: string) => document.querySelector(`[data-figure="${label}"]`) as HTMLElement
const ui = () => <PremiumTicker index="NIFTY" expiry="15DEC26" chain={chain} />

describe('PremiumTicker', () => {
  beforeEach(() => {
    feed.ticks = new Map()
    feed.source = 'websocket'
    feed.at = undefined
    getMaxPain.mockReset().mockResolvedValue({
      status: 'success',
      max_pain_strike: 25650,
      pain_data: [{ strike: 25650, total_pain: 1200 }],
    })
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())
  it('shows the max pain strike the Max Pain page reports', async () => {
    vi.useRealTimers()
    render(ui())
    expect(await screen.findByText('25650')).toBeInTheDocument()
  })
  it('shows no max pain when the broker sent no open interest', async () => {
    getMaxPain.mockResolvedValue({
      status: 'success',
      max_pain_strike: 24000,
      pain_data: [{ strike: 24000, total_pain: 0 }],
    })
    render(ui())
    await act(async () => {})
    expect(getMaxPain).toHaveBeenCalledTimes(1)
    expect(figure('Max Pain').textContent).toBe('--')
  })
  it('shows no max pain when the read fails', async () => {
    render(ui())
    await act(async () => {})
    expect(figure('Max Pain').textContent).toBe('25650')
    getMaxPain.mockRejectedValue(new Error('refused'))
    await act(async () => vi.advanceTimersByTime(5 * 60_000))
    expect(figure('Max Pain').textContent).toBe('--')
  })
  const flush = () => act(() => vi.advanceTimersByTime(300))
  it('shows spot, synthetic future, ATM strike and straddle from live ticks', () => {
    tick(25681.7, 144.85, 142.7)
    render(ui())
    expect(screen.getByText('25681.70')).toBeInTheDocument()
    expect(screen.getByText('25702.15')).toBeInTheDocument()
    expect(screen.getByText('25700')).toBeInTheDocument()
    expect(screen.getByText('287.55')).toBeInTheDocument()
    expect(feed.requested).toContain('NFO:NIFTY15DEC2625700CE')
  })
  it('turns the straddle green when it rises and red when it falls, until the next change', () => {
    tick(25681.7, 144.85, 142.7)
    const { rerender, container } = render(ui())
    const dir = () => container.querySelector('[data-direction]')?.getAttribute('data-direction')
    expect(dir()).toBe('none')
    tick(25682, 146, 142.7)
    rerender(ui())
    flush()
    expect(dir()).toBe('up')
    rerender(ui())
    flush()
    expect(dir()).toBe('up')
    tick(25681, 143, 142.7)
    rerender(ui())
    flush()
    expect(dir()).toBe('down')
    expect(screen.getByText('285.70').className).toContain('text-red-500')
  })
  it('moves ATM and its subscriptions with the spot', () => {
    tick(25781, 90, 90)
    render(ui())
    expect(screen.getByText('25800')).toBeInTheDocument()
  })
  it('paints bursts of ticks once with the latest value, not every tick', () => {
    tick(25681.7, 144.85, 142.7)
    const { rerender } = render(ui())
    for (const ce of [145, 146, 147, 148]) {
      tick(25681.7, ce, 142.7)
      rerender(ui())
    }
    expect(screen.getByText('287.55')).toBeInTheDocument()
    flush()
    expect(screen.getByText('290.70')).toBeInTheDocument()
  })
  it('takes ATM from the synthetic future, not the spot, when they sit on different strikes', () => {
    feed.ticks = new Map([
      ['NSE_INDEX:NIFTY', 25706.2],
      ['NFO:NIFTY15DEC2625700CE', 164],
      ['NFO:NIFTY15DEC2625700PE', 126],
      ['NFO:NIFTY15DEC2625750CE', 138],
      ['NFO:NIFTY15DEC2625750PE', 152],
    ])
    render(ui())
    expect(screen.getByText('25750')).toBeInTheDocument()
    expect(screen.getByText('290.00')).toBeInTheDocument()
    expect(screen.getByText('25736.00')).toBeInTheDocument()
  })
  it('never shows a price that came from a snapshot instead of the live feed', () => {
    feed.source = 'rest'
    tick(25681.7, 144.85, 142.7)
    render(ui())
    expect(screen.queryByText('287.55')).not.toBeInTheDocument()
    expect(screen.getByText('WAITING FOR LIVE PRICES')).toBeInTheDocument()
  })
  it('marks the figures not live when ticks stop arriving', () => {
    tick(25681.7, 144.85, 142.7)
    feed.at = Date.now()
    render(ui())
    expect(screen.getByText('LIVE')).toBeInTheDocument()
    flush()
    flush()
    act(() => vi.advanceTimersByTime(12_000))
    expect(screen.getByText(/NOT LIVE/)).toBeInTheDocument()
    expect(screen.getByText('287.55').className).toContain('line-through')
  })
  it('keeps the spot subscription and the last live price while the option window moves', () => {
    tick(25780.85, 160, 150)
    const { rerender } = render(ui())
    flush()
    feed.ticks = new Map([
      ['NSE_INDEX:NIFTY', 25880.3],
      ['NFO:NIFTY15DEC2625900CE', 150],
      ['NFO:NIFTY15DEC2625900PE', 145],
    ])
    rerender(ui())
    flush()
    rerender(ui())
    flush()
    expect(feed.requested).toContain('NFO:NIFTY15DEC2626200CE')
    expect(screen.getByText('25880.30')).toBeInTheDocument()
    expect(screen.getByText('25900')).toBeInTheDocument()
    expect(screen.queryByText('25681.70')).not.toBeInTheDocument()
  })

  describe.each([
    { index: 'NIFTY', exchange: 'NFO', spotKey: 'NSE_INDEX:NIFTY', start: 25700, step: 50 },
    { index: 'SENSEX', exchange: 'BFO', spotKey: 'BSE_INDEX:SENSEX', start: 85000, step: 100 },
  ] as const)('$index through a fast rally and a crash', ({
    index,
    exchange,
    spotKey,
    start,
    step,
  }) => {
    const sensexChain = {
      ...chain,
      underlying: index,
      underlying_symbol: index,
      underlying_exchange: spotKey.split(':')[0],
      underlying_ltp: start,
      atm_strike: start,
    } as unknown as OptionChainResponse
    // Calls and puts priced off a forward 30 points over spot, so the forward ATM and the spot ATM differ.
    const price = (spot: number) => {
      const forward = spot + 30
      const premium = (strike: number) => ({
        ce: Math.max(forward - strike, 0) + 120,
        pe: Math.max(strike - forward, 0) + 120,
      })
      const centre = Math.round(spot / step) * step
      const entries = new Map<string, number>([[spotKey, spot]])
      for (let k = -9; k <= 9; k++) {
        const strike = centre + k * step
        const p = premium(strike)
        entries.set(`${exchange}:${index}15DEC26${strike}CE`, p.ce)
        entries.set(`${exchange}:${index}15DEC26${strike}PE`, p.pe)
      }
      return { entries, premium }
    }
    it('shows one consistent strike, straddle and synthetic future at every step', () => {
      const path = [0, 20, 90, 180, 330, 520, 700, 650, 420, 150, -100, -400, -120, 0]
      const view = () => <PremiumTicker index={index} expiry="15DEC26" chain={sensexChain} />
      feed.ticks = price(start).entries
      const { rerender } = render(view())
      for (const move of path) {
        const spot = start + move + 0.35
        const { entries, premium } = price(spot)
        feed.ticks = entries
        rerender(view())
        flush()
        const forwardOf = (strike: number) => strike + premium(strike).ce - premium(strike).pe
        const centre = Math.round(spot / step) * step
        const atm = Math.round(forwardOf(centre) / step) * step
        const { ce, pe } = premium(atm)
        const shownAtm = Number(figure('ATM Strike').textContent)
        expect(shownAtm).toBe(atm)
        expect(figure('Straddle Price').textContent).toBe((ce + pe).toFixed(2))
        expect(figure('Synthetic Future').textContent).toBe((atm + ce - pe).toFixed(2))
        expect(figure('Spot').textContent).toBe(spot.toFixed(2))
        expect(feed.requested).toContain(`${exchange}:${index}15DEC26${atm}CE`)
        expect(feed.requested).toContain(`${exchange}:${index}15DEC26${atm}PE`)
        expect(feed.requested).toContain(spotKey.replace(/^(\w+):/, (_, e) => `${e}:`))
      }
    })
  })
})
