import { SessionCalendar } from 'openalgo-charts'
import { describe, expect, it } from 'vitest'
import { calendarSpec } from './sessionHours'
import { previousTradingDayStart } from './terminal'

const ist = (iso: string) => Date.parse(`${iso}+05:30`) / 1000
const HOUR = 3_600_000
const nfo = new SessionCalendar(
  calendarSpec(
    'NFO',
    [{ exchange: 'NFO', start_offset: 9.25 * HOUR, end_offset: 15.5 * HOUR }],
    [
      {
        date: '2026-12-25',
        holiday_type: 'TRADING_HOLIDAY',
        closed_exchanges: ['NFO'],
        open_exchanges: [],
      },
      {
        date: '2026-11-08',
        holiday_type: 'SPECIAL_SESSION',
        closed_exchanges: [],
        open_exchanges: [
          {
            exchange: 'NFO',
            start_time: ist('2026-11-08T18:00:00') * 1000,
            end_time: ist('2026-11-08T19:00:00') * 1000,
          },
        ],
      },
    ]
  )
)

describe('previousTradingDayStart', () => {
  it.each([
    ['the previous weekday on a weekday', '2026-12-11T13:00:00', '2026-12-10'],
    ['Friday on a Monday', '2026-12-14T09:20:00', '2026-12-11'],
    ['the new day just after IST midnight', '2026-12-15T00:05:00', '2026-12-14'],
    ['the day before a Friday holiday on the Saturday', '2026-12-26T11:44:00', '2026-12-24'],
    ['the day before a Friday holiday on the Monday', '2026-12-28T09:05:00', '2026-12-24'],
    ['a Sunday special session on the Monday', '2026-11-09T09:20:00', '2026-11-08'],
  ])('starts at %s', (_name, now, start) => {
    expect(previousTradingDayStart(ist(now), nfo)).toBe(ist(`${start}T00:00:00`))
  })
  it('reaches back a week when the market calendar is unavailable', () => {
    expect(previousTradingDayStart(ist('2026-12-26T11:44:00'), null)).toBe(
      ist('2026-12-19T00:00:00')
    )
  })
})
