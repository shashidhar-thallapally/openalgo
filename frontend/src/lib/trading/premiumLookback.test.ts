import { describe, expect, it } from 'vitest'
import { previousTradingDayStart } from './terminal'

const ist = (iso: string) => Date.parse(`${iso}+05:30`) / 1000

describe('previousTradingDayStart', () => {
  it('starts at the previous weekday on a weekday', () => {
    expect(previousTradingDayStart(ist('2026-12-11T13:00:00'))).toBe(ist('2026-12-10T00:00:00'))
  })
  it('reaches back to Friday on a Monday', () => {
    expect(previousTradingDayStart(ist('2026-12-14T09:20:00'))).toBe(ist('2026-12-11T00:00:00'))
  })
  it('treats just after IST midnight as the new day', () => {
    expect(previousTradingDayStart(ist('2026-12-15T00:05:00'))).toBe(ist('2026-12-14T00:00:00'))
  })
})
