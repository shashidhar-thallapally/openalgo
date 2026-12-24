import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  adoptPremiumChartPreferences,
  carryPremiumChartPreferences,
  choosePremiumExpiry,
  contractParts,
  expiryClose,
  forwardAtmStrike,
  makePremiumPair,
  migratePremiumWorkspace,
  premiumWorkspaceBase,
  shiftPremiumPair,
} from './premiumWorkspace'

describe('premium workspace contracts', () => {
  it('carries studies, styling and timeframe without copying contracts, drawings or recordings', () => {
    localStorage.clear()
    const from = 'oa-trading-base-SENSEX-0-',
      to = 'oa-trading-base-NIFTY-0-'
    const indicators = JSON.stringify({
      version: 2,
      indicators: [{ indicatorId: 'openscript:custom', settings: { length: 21 } }],
    })
    for (const [key, value] of Object.entries({
      indicators,
      chartsettings: '{"background":"black"}',
      interval: '3m',
      grid: '00',
      vol: '0',
    })) {
      localStorage.setItem(from + key, value)
    }
    localStorage.setItem(`${from}symbol`, 'SENSEX')
    localStorage.setItem(`${from}drawings:SENSEX`, 'levels')
    localStorage.setItem(`${from}observed-bars`, 'prices')
    localStorage.setItem(`${to}symbol`, 'NIFTY')
    localStorage.setItem(`${to}drawings:NIFTY`, 'nifty levels')
    carryPremiumChartPreferences(localStorage, 'base', 'SENSEX', 'NIFTY')
    expect(localStorage.getItem(`${to}indicators`)).toBe(indicators)
    expect(localStorage.getItem(`${to}interval`)).toBe('3m')
    expect(localStorage.getItem(`${to}grid`)).toBe('00')
    expect(localStorage.getItem(`${to}symbol`)).toBe('NIFTY')
    expect(localStorage.getItem(`${to}drawings:NIFTY`)).toBe('nifty levels')
    expect(localStorage.getItem(`${to}drawings:SENSEX`)).toBeNull()
    expect(localStorage.getItem(`${to}observed-bars`)).toBeNull()
    localStorage.setItem(`${to}indicators`, '{"version":2,"indicators":[]}')
    carryPremiumChartPreferences(localStorage, 'base', 'NIFTY', 'SENSEX')
    expect(localStorage.getItem(`${from}indicators`)).toBe('{"version":2,"indicators":[]}')
  })
  it('recovers existing customized Sensex settings when the old default Nifty view is open', () => {
    localStorage.clear()
    localStorage.setItem(
      'oa-trading-base-SENSEX-0-indicators',
      '{"version":2,"indicators":[{"indicatorId":"vwap"}]}'
    )
    localStorage.setItem('oa-trading-base-SENSEX-0-grid', '00')
    localStorage.setItem('oa-trading-base-NIFTY-0-indicators', '{"version":2,"indicators":[]}')
    localStorage.setItem('oa-trading-base-NIFTY-0-grid', '11')
    adoptPremiumChartPreferences(localStorage, 'base', 'NIFTY')
    expect(localStorage.getItem('oa-trading-base-NIFTY-0-grid')).toBe('00')
    expect(localStorage.getItem('oa-trading-base-NIFTY-0-indicators')).toContain('vwap')
    localStorage.setItem('oa-trading-base-NIFTY-0-indicators', '{"version":2,"indicators":[]}')
    adoptPremiumChartPreferences(localStorage, 'base', 'NIFTY')
    expect(localStorage.getItem('oa-trading-base-NIFTY-0-indicators')).not.toContain('vwap')
  })
  it('shifts uneven strike groups and preserves strangle widths', () => {
    const shifted = [82800, 83000, 83200, 83500, 83700].map((n) =>
      shiftPremiumPair(makePremiumPair('SENSEX', '03DEC26', n), 200)
    )
    expect(shifted.map((p) => contractParts(p.ce).strike)).toEqual([
      83000, 83200, 83400, 83700, 83900,
    ])
    const strangle = shiftPremiumPair(makePremiumPair('NIFTY', '08DEC26', 26000, 25800), -100)
    expect(contractParts(strangle.ce).strike - contractParts(strangle.pe).strike).toBe(200)
  })
  it('keeps expiry through its session and rolls to the next actual listed date after close', () => {
    const close = expiryClose('03DEC26')
    const listed = ['10-DEC-26', '03-DEC-26', '17-DEC-26']
    expect(choosePremiumExpiry('03DEC26', listed, close - 1)).toBe('03DEC26')
    expect(choosePremiumExpiry('03DEC26', listed, close)).toBe('10DEC26')
    expect(choosePremiumExpiry('03DEC26', ['09-DEC-26', '17-DEC-26'], close)).toBe('09DEC26')
    expect(() => choosePremiumExpiry('10DEC26', ['17-DEC-26'], close)).toThrow('absent')
  })
  it('adopts legacy settings only into their index and preserves originals', () => {
    localStorage.clear()
    localStorage.setItem('base-0-pair', JSON.stringify(makePremiumPair('SENSEX', '03DEC26', 83000)))
    localStorage.setItem('oa-trading-base-0-interval', '3m')
    migratePremiumWorkspace(localStorage, 'base', 'NIFTY')
    expect(localStorage.getItem('base-NIFTY-0-pair')).toBeNull()
    migratePremiumWorkspace(localStorage, 'base', 'SENSEX')
    expect(localStorage.getItem('oa-trading-base-SENSEX-0-interval')).toBe('3m')
    expect(localStorage.getItem('base-0-pair')).not.toBeNull()
  })
})

describe('forwardAtmStrike', () => {
  const rows = [25650, 25700, 25750, 25800].map((strike) => ({
    strike,
    ce: { ltp: strike === 25700 ? 164 : 100 },
    pe: { ltp: strike === 25700 ? 126 : 100 },
  }))
  it('moves ATM to the strike nearest the synthetic future', () => {
    expect(forwardAtmStrike(25700, rows)).toBe(25750)
  })
  it('keeps the spot strike when its call or put has no price', () => {
    expect(forwardAtmStrike(25700, [{ strike: 25700, ce: { ltp: 0 }, pe: { ltp: 5 } }])).toBe(25700)
  })
})

describe('premiumWorkspaceBase', () => {
  beforeEach(() => localStorage.clear())
  const pair = JSON.stringify(makePremiumPair('NIFTY', '29DEC26', 25400))

  it('keeps using the workspace saved on another broker', () => {
    localStorage.setItem('oa-premium-sam-fyers-NIFTY-0-pair', pair)
    // The page writes these on every open, so a broker with only these has no workspace yet.
    localStorage.setItem('oa-premium-sam-aliceblue-NIFTY-count', '3')
    localStorage.setItem('oa-premium-sam-aliceblue-NIFTY-chart-view', '1')
    expect(premiumWorkspaceBase(localStorage, 'sam')).toBe('oa-premium-sam-fyers')
    expect(localStorage.getItem('oa-premium-sam-fyers-NIFTY-0-pair')).toBe(pair)
  })
  it('picks the most used workspace once and stays on it', () => {
    localStorage.setItem('oa-premium-sam-aliceblue-NIFTY-0-pair', pair)
    localStorage.setItem('oa-premium-sam-fyers-NIFTY-0-pair', pair)
    localStorage.setItem('oa-trading-oa-premium-sam-fyers-NIFTY-0-indicators', '["vwap"]')
    expect(premiumWorkspaceBase(localStorage, 'sam')).toBe('oa-premium-sam-fyers')
    localStorage.setItem(
      'oa-trading-oa-premium-sam-aliceblue-NIFTY-0-observed-bars',
      'x'.repeat(500)
    )
    expect(premiumWorkspaceBase(localStorage, 'sam')).toBe('oa-premium-sam-fyers')
  })
  it('still opens the saved workspace when browser storage is full', () => {
    localStorage.setItem('oa-premium-sam-fyers-NIFTY-0-pair', pair)
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    try {
      expect(premiumWorkspaceBase(localStorage, 'sam')).toBe('oa-premium-sam-fyers')
    } finally {
      full.mockRestore()
    }
  })
  it('finds a workspace saved before each index had its own', () => {
    localStorage.setItem('oa-premium-sam-kotak-0-pair', pair)
    expect(premiumWorkspaceBase(localStorage, 'sam')).toBe('oa-premium-sam-kotak')
  })
  it('starts a workspace of its own, never one belonging to another trader', () => {
    localStorage.setItem('oa-premium-sam-two-fyers-NIFTY-0-pair', pair)
    const base = premiumWorkspaceBase(localStorage, 'sam')
    expect(base).toBe('oa-premium-sam-shared')
    expect(premiumWorkspaceBase(localStorage, 'sam')).toBe(base)
  })
})
