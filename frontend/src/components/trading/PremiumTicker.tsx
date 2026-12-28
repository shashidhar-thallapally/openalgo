import { useEffect, useMemo, useRef, useState } from 'react'
import { oiTrackerApi } from '@/api/oi-tracker'
import { useLiveTicks } from '@/hooks/useLiveTicks'
import { makePremiumPair, type PremiumIndex, premiumExchange } from '@/lib/trading/premiumWorkspace'
import type { OptionChainResponse } from '@/types/option-chain'

const STEP: Record<PremiumIndex, number> = { NIFTY: 50, SENSEX: 100 }
// Strikes kept subscribed on each side of the anchor. The window is wide and moves only when ATM
// is well off its centre, because every move unsubscribes and resubscribes the option prices.
const SPAN = 6
const RECENTRE_STEPS = 3
// Longest a changed price waits before it is painted.
const DISPLAY_MS = 250
// A price older than this is no longer shown as live. Index and option ticks normally arrive every
// second or two, so ten seconds of silence means the feed has stopped, not that the price is steady.
const STALE_MS = 10_000
// Max pain is the Max Pain page's own answer, asked for once and then rarely: open interest moves
// slowly and the server does the work, so the browser does no calculation of its own.
const MAX_PAIN_REFRESH_MS = 5 * 60_000
const round2 = (n: number) => Math.round(n * 100) / 100

interface Tick {
  ltp: number
  at: number
}

interface Quote {
  spot: number | null
  atm: number | null
  call: number | null
  put: number | null
}

type Direction = 'up' | 'down' | null

interface Props {
  index: PremiumIndex
  expiry: string
  chain: OptionChainResponse | null
}

const fmt = (value: number | null) => (value === null ? '--' : value.toFixed(2))

function Figure({
  label,
  value,
  tone,
  stale,
}: {
  label: string
  value: string
  tone?: string
  stale?: boolean
}) {
  return (
    <div className="flex flex-col items-center px-3 leading-tight">
      <span className="text-[0.65rem] font-medium tracking-wider text-muted-foreground uppercase">
        {label}
      </span>
      <span
        data-figure={label}
        className={`font-semibold tabular-nums text-[clamp(1rem,2vw,1.6rem)] ${
          stale ? 'text-muted-foreground line-through opacity-60' : (tone ?? 'text-foreground')
        }`}
      >
        {value}
      </span>
    </div>
  )
}

/**
 * Live Spot, Synthetic Future, ATM Strike and Straddle Price for the chosen index and expiry, with
 * the Max Pain strike read every few minutes.
 * It owns its own subscription so a tick re-renders only this strip, not the chart workspace.
 */
export function PremiumTicker({ index, expiry, chain }: Props) {
  const step = STEP[index]
  const optionExchange = premiumExchange(index)
  const spotSymbol = chain?.underlying_symbol || index
  const spotExchange = chain?.underlying_exchange || (index === 'NIFTY' ? 'NSE_INDEX' : 'BSE_INDEX')
  const [anchor, setAnchor] = useState<number | null>(chain?.atm_strike || null)
  const watched = useMemo(() => {
    const list = [{ symbol: spotSymbol, exchange: spotExchange }]
    if (anchor)
      for (let k = -SPAN; k <= SPAN; k++) {
        const pair = makePremiumPair(index, expiry, anchor + k * step)
        list.push(
          { symbol: pair.ce.symbol, exchange: optionExchange },
          { symbol: pair.pe.symbol, exchange: optionExchange }
        )
      }
    return list
  }, [anchor, expiry, index, optionExchange, spotExchange, spotSymbol, step])
  // One list: a symbol that stays in it is never released, so spot and the ATM options keep their
  // price while the window around them moves.
  const feed = useLiveTicks(watched)
  // Only a tick that arrived over the live feed counts. A price read from the option-chain request
  // is a snapshot from whenever the page last asked, and mixing it with live ticks produced a
  // straddle that matched nothing on the charts.
  const tick = (symbol: string, exchange: string): Tick | null => {
    const entry = feed.get(`${exchange.toUpperCase()}:${symbol.toUpperCase()}`)
    const ltp = entry?.data.ltp
    if (!entry || entry.updateSource !== 'websocket' || !ltp || ltp <= 0) return null
    return { ltp, at: entry.lastUpdate ?? 0 }
  }
  const spotTick = tick(spotSymbol, spotExchange)
  const spot = spotTick?.ltp ?? null
  const spotStrike = spot ? Math.round(spot / step) * step : null

  // The window starts on the chain's strike and afterwards follows only live spot, and only when
  // spot has moved well off its centre. A missing price never moves it.
  useEffect(() => {
    if (spotStrike === null) return
    if (!anchor || Math.abs(spotStrike - anchor) >= RECENTRE_STEPS * step) setAnchor(spotStrike)
  }, [spotStrike, anchor, step])

  const quote = (strike: number) => {
    const pair = makePremiumPair(index, expiry, strike)
    return {
      call: tick(pair.ce.symbol, optionExchange),
      put: tick(pair.pe.symbol, optionExchange),
    }
  }
  // ATM is the strike nearest the synthetic future (strike + call - put), not nearest the spot:
  // with a futures premium of 30 points the two can be a whole strike apart.
  let atm = spotStrike
  let { call, put } = spotStrike ? quote(spotStrike) : { call: null, put: null }
  if (spotStrike && call && put) {
    const forwardStrike = Math.round((spotStrike + call.ltp - put.ltp) / step) * step
    if (forwardStrike !== spotStrike) {
      const forward = quote(forwardStrike)
      if (forward.call && forward.put) {
        atm = forwardStrike
        call = forward.call
        put = forward.put
      }
    }
  }
  const [maxPain, setMaxPain] = useState<number | null>(null)
  useEffect(() => {
    let cancelled = false
    setMaxPain(null)
    const load = async () => {
      try {
        const reply = await oiTrackerApi.getMaxPain({
          underlying: index,
          exchange: optionExchange,
          expiry_date: expiry,
        })
        // With no open interest every strike costs writers nothing, and the reply names the lowest
        // strike listed. That is not a max pain.
        const known =
          reply.status === 'success' && reply.pain_data?.some((row) => row.total_pain > 0)
        if (!cancelled) setMaxPain(known ? (reply.max_pain_strike ?? null) : null)
      } catch {
        // A failed read shows no value rather than a stale or zero one; the next refresh retries.
        if (!cancelled) setMaxPain(null)
      }
    }
    void load()
    const timer = setInterval(() => void load(), MAX_PAIN_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [index, expiry, optionExchange])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const age = (t: Tick | null) => (t ? Math.max(0, now - t.at) : Number.POSITIVE_INFINITY)
  const spotStale = age(spotTick) > STALE_MS
  const optionsStale = age(call) > STALE_MS || age(put) > STALE_MS
  const waiting = spotTick === null && call === null && put === null
  // Every tick is received, but the screen repaints at most every DISPLAY_MS with the latest
  // values, the way charting platforms do: a figure that rewrites itself dozens of times a second
  // cannot be read.
  const latestQuote: Quote = { spot, atm, call: call?.ltp ?? null, put: put?.ltp ?? null }
  const latest = useRef<Quote>(latestQuote)
  latest.current = latestQuote
  const [shown, setShown] = useState<Quote>(latest.current)
  useEffect(() => {
    const timer = setInterval(() => {
      setShown((prev) => {
        const next = latest.current
        return prev.spot === next.spot &&
          prev.atm === next.atm &&
          prev.call === next.call &&
          prev.put === next.put
          ? prev
          : next
      })
    }, DISPLAY_MS)
    return () => clearInterval(timer)
  }, [])
  const straddle = shown.call !== null && shown.put !== null ? round2(shown.call + shown.put) : null
  const synthetic =
    shown.atm && shown.call !== null && shown.put !== null
      ? round2(shown.atm + shown.call - shown.put)
      : null

  // The colour follows the last move and stays until the straddle changes again.
  const last = useRef<number | null>(null)
  const [direction, setDirection] = useState<Direction>(null)
  useEffect(() => {
    if (straddle === null || optionsStale) return
    if (last.current !== null && straddle !== last.current)
      setDirection(straddle > last.current ? 'up' : 'down')
    last.current = straddle
  }, [straddle, optionsStale])

  const tone =
    direction === 'up' ? 'text-green-500' : direction === 'down' ? 'text-red-500' : undefined
  const lagging = [spotStale && !waiting ? 'spot' : '', optionsStale && !waiting ? 'options' : '']
    .filter(Boolean)
    .join(' and ')
  const status = waiting
    ? { text: 'WAITING FOR LIVE PRICES', tone: 'text-amber-500' }
    : lagging
      ? { text: `NOT LIVE: ${lagging} stopped updating`, tone: 'text-red-500' }
      : { text: 'LIVE', tone: 'text-green-500' }
  return (
    <section
      aria-label={`${index} live premium summary`}
      className="flex shrink-0 flex-wrap items-center justify-center gap-y-1 divide-x border-b bg-card px-2 py-1"
    >
      <Figure label="Spot" value={fmt(shown.spot)} stale={spotStale} />
      <Figure label="Synthetic Future" value={fmt(synthetic)} stale={optionsStale} />
      <Figure
        label="ATM Strike"
        value={shown.atm ? String(shown.atm) : '--'}
        stale={spotStale || optionsStale}
      />
      <Figure label="Max Pain" value={maxPain === null ? '--' : String(maxPain)} />
      <div data-direction={direction ?? 'none'}>
        <Figure label="Straddle Price" value={fmt(straddle)} tone={tone} stale={optionsStale} />
      </div>
      <output className={`px-3 text-[0.65rem] font-semibold tracking-wider ${status.tone}`}>
        {status.text}
      </output>
    </section>
  )
}
