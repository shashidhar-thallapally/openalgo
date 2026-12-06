/**
 * Historical mode for Combined Premium.
 *
 * Reads a past trading day from the local five-second options archive and draws
 * the combined CE + PE premium on the shared read-only chart. Choosing a day
 * picks that week's expiry (it can be overridden); Replay then walks the
 * session candle by candle from the open. Nothing here touches the broker, so
 * it cannot place an order.
 */

import type { Bar, BarsRequest, DataFeed } from 'openalgo-charts'
import { registeredIndicators } from 'openalgo-charts'
import type { Widget } from 'openalgo-charts/widget'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ArchiveExpiry,
  type ArchiveIndex,
  ArchiveMissingError,
  type ArchiveStrikes,
  premiumArchiveApi,
} from '@/api/premium-archive'
import { ChartReplayBar } from '@/components/chart/ChartReplayBar'
import { OpenAlgoChart } from '@/components/chart/OpenAlgoChart'
import { useChartReplay } from '@/components/chart/useChartReplay'
import {
  type CatalogEntry,
  IndicatorPickerDialog,
} from '@/components/trading/IndicatorPickerDialog'
import { Button } from '@/components/ui/button'
import { loadCustomIndicators } from '@/lib/trading/customIndicators'
import { loadOpenScriptStudies } from '@/lib/trading/openscriptStudies'

const INTERVALS = ['5s', '15s', '30s', '1m', '3m', '5m', '15m'] as const
const IST_OFFSET_SECONDS = 19800

/** The most recent weekday before today, as YYYY-MM-DD. */
function defaultDay(): string {
  const date = new Date()
  do {
    date.setDate(date.getDate() - 1)
  } while (date.getDay() === 0 || date.getDay() === 6)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, '0')}`
}

/** Start and end of an IST calendar day, in UTC seconds. */
function dayWindow(day: string): [number, number] {
  const [y, m, d] = day.split('-').map(Number)
  const start = Date.UTC(y, m - 1, d) / 1000 - IST_OFFSET_SECONDS
  return [start, start + 86400]
}

function nearestTo(values: number[], target: number | null): number | undefined {
  if (!values.length) return undefined
  if (target === null) return values[Math.floor(values.length / 2)]
  return values.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a))
}

interface Params {
  index: ArchiveIndex
  day: string
  expiry: string
  ceStrike: number
  peStrike: number
}

export function HistoricalPremium({ index, scope }: { index: ArchiveIndex; scope: string }) {
  const storeKey = `${scope}-historical`
  const [day, setDay] = useState(() => {
    try {
      return localStorage.getItem(`${storeKey}-day`) || defaultDay()
    } catch {
      return defaultDay()
    }
  })
  const [expiries, setExpiries] = useState<ArchiveExpiry[]>([])
  const [expiry, setExpiry] = useState('')
  const [strikes, setStrikes] = useState<ArchiveStrikes | null>(null)
  const [ceStrike, setCeStrike] = useState<number | null>(null)
  const [peStrike, setPeStrike] = useState<number | null>(null)
  const [straddle, setStraddle] = useState(true)
  const [interval, setIntervalValue] = useState<string>('1m')
  const [notice, setNotice] = useState('')
  const [nearest, setNearest] = useState<Record<string, number[]>>({})
  const [widget, setWidget] = useState<Widget | null>(null)
  const [barCount, setBarCount] = useState(0)
  const replay = useChartReplay(widget)
  const [indicatorsOpen, setIndicatorsOpen] = useState(false)
  const [activeIndicators, setActiveIndicators] = useState<{ id: string; name: string }[]>([])

  // Read the list from the chart itself so removals made elsewhere stay in step.
  useEffect(() => {
    if (!widget) {
      setActiveIndicators([])
      return
    }
    const sync = () =>
      setActiveIndicators(widget.chart.indicators().map((i) => ({ id: i.id, name: i.name })))
    sync()
    return widget.objects.subscribe(sync)
  }, [widget])

  // The trader's own studies (OpenScript and JavaScript) are registered before
  // the chart is built, so a saved layout that holds one restores, and again
  // when the picker opens, so a script saved a moment ago is offered.
  const [studiesLoaded, setStudiesLoaded] = useState(false)
  const loadStudies = useCallback(async () => {
    try {
      await import('openalgo-charts/indicators')
      const custom = await loadCustomIndicators()
      const studies = await loadOpenScriptStudies()
      const problems = [...custom.errors, ...studies.errors]
      if (problems.length) setNotice(problems.map((p) => `${p.file}: ${p.message}`).join(' | '))
    } catch {
      // A study that will not load must not cost the chart.
    }
  }, [])
  useEffect(() => {
    void loadStudies().finally(() => setStudiesLoaded(true))
  }, [loadStudies])
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  useEffect(() => {
    if (!indicatorsOpen) return
    let cancelled = false
    void loadStudies().then(() => {
      if (cancelled) return
      setCatalog(
        registeredIndicators().map((d) => ({
          id: d.id,
          name: d.name,
          category: d.category ?? 'Other',
        }))
      )
    })
    return () => {
      cancelled = true
    }
  }, [indicatorsOpen, loadStudies])

  function openIndicatorSettings(instanceId: string) {
    if (!widget) return
    const object = widget.objects
      .list()
      .find((o) => o.kind === 'indicator' && o.sourceId === instanceId)
    widget.objects.openSettings(object?.id ?? instanceId)
  }

  useEffect(() => {
    try {
      localStorage.setItem(`${storeKey}-day`, day)
    } catch {
      /* retain for this visit */
    }
  }, [day, storeKey])

  // A new day or index picks that week's expiry again.
  useEffect(() => {
    const controller = new AbortController()
    setExpiries([])
    setExpiry('')
    setStrikes(null)
    setNotice('')
    if (!day) return
    premiumArchiveApi
      .expiries(index, day, controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return
        setExpiries(rows)
        const auto = rows.find((row) => row.has_data) ?? rows[0]
        if (!auto) setNotice(`No ${index} expiry found on or after ${day} in the data folder.`)
        else setExpiry(auto.expiry)
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setNotice(e instanceof Error ? e.message : 'Unable to read the archive.')
      })
    return () => controller.abort()
  }, [index, day])

  // Strikes follow the day and expiry; the default is the strike nearest the open.
  useEffect(() => {
    if (!expiry) return
    const controller = new AbortController()
    setStrikes(null)
    premiumArchiveApi
      .strikes(index, expiry, day, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setStrikes(data)
        setNotice(
          data.both.length ? '' : `No ${index} option data for ${day} under expiry ${expiry}.`
        )
        const atm = nearestTo(data.both, data.spot)
        setCeStrike((old) => (old !== null && data.ce.includes(old) ? old : (atm ?? null)))
        setPeStrike((old) => (old !== null && data.pe.includes(old) ? old : (atm ?? null)))
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setNotice(e instanceof Error ? e.message : 'Unable to read the archive.')
      })
    return () => controller.abort()
  }, [index, expiry, day])

  const params: Params | null =
    expiry && ceStrike !== null && peStrike !== null
      ? { index, day, expiry, ceStrike, peStrike }
      : null
  const latest = useRef({ params })
  latest.current = { params }

  // One feed for the page: parameters are read at request time, so a change of
  // strike or day reloads the same chart and keeps its drawings and indicators.
  const feed = useMemo<DataFeed>(
    () => ({
      async getBars(req: BarsRequest): Promise<Bar[]> {
        const p = latest.current.params
        if (!p) return []
        const [start, end] = dayWindow(p.day)
        // Older pages are asked for as the reader scrolls left; a day has none.
        if (req.to !== undefined && req.to <= start) return []
        if (req.from !== undefined && req.from >= end) return []
        try {
          const data = await premiumArchiveApi.day(
            {
              index: p.index,
              day: p.day,
              expiry: p.expiry,
              ce_strike: p.ceStrike,
              pe_strike: p.peStrike,
              interval: req.interval,
            },
            req.signal
          )
          setNearest({})
          return data.bars
        } catch (e) {
          if (e instanceof ArchiveMissingError) {
            setNotice(e.message)
            setNearest(e.nearest)
            return []
          }
          throw e
        }
      },
    }),
    []
  )

  const dataEndsAt = params ? dayWindow(params.day)[1] : undefined
  const symbol = params
    ? `${params.index} ${params.ceStrike}CE+${params.peStrike}PE ${params.expiry} ${params.day}`
    : 'Historical premium'
  const exchange = index === 'NIFTY' ? 'NFO' : 'BFO'
  const strikeList = (side: 'ce' | 'pe') => strikes?.[side] ?? []

  function chooseStrike(side: 'ce' | 'pe', value: number) {
    if (side === 'ce') setCeStrike(value)
    else setPeStrike(value)
    if (straddle) {
      if (side === 'ce' && strikes?.pe.includes(value)) setPeStrike(value)
      if (side === 'pe' && strikes?.ce.includes(value)) setCeStrike(value)
    }
  }

  function startReplay() {
    if (barCount < 2) return
    replay.startAt(1)
    replay.play()
  }

  return (
    <div className="flex h-full min-h-0 flex-col rounded border bg-card">
      <fieldset
        className="flex min-w-0 flex-wrap items-center gap-2 border-b p-2 text-xs"
        aria-label="Historical session"
      >
        <label className="flex items-center gap-1">
          Day
          <input
            type="date"
            aria-label="Trading day"
            value={day}
            max={defaultDay()}
            onChange={(e) => e.target.value && setDay(e.target.value)}
            className="rounded border bg-background p-1"
          />
        </label>
        <label className="flex items-center gap-1">
          Expiry
          <select
            aria-label="Historical expiry"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            className="rounded border bg-background p-1"
          >
            {expiries.map((row) => (
              <option key={row.expiry} value={row.expiry}>
                {row.expiry}
                {row.has_data ? '' : ' (no data)'}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          CE strike
          <select
            aria-label="CE strike"
            value={ceStrike ?? ''}
            onChange={(e) => chooseStrike('ce', Number(e.target.value))}
            className="rounded border bg-background p-1"
          >
            {strikeList('ce').map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          PE strike
          <select
            aria-label="PE strike"
            value={peStrike ?? ''}
            onChange={(e) => chooseStrike('pe', Number(e.target.value))}
            className="rounded border bg-background p-1"
          >
            {strikeList('pe').map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={straddle}
            onChange={(e) => setStraddle(e.target.checked)}
          />
          Same strike for both
        </label>
        <label className="flex items-center gap-1">
          Timeframe
          <select
            aria-label="Historical timeframe"
            value={interval}
            onChange={(e) => {
              replay.exit()
              setIntervalValue(e.target.value)
            }}
            className="rounded border bg-background p-1"
          >
            {INTERVALS.map((iv) => (
              <option key={iv}>{iv}</option>
            ))}
          </select>
        </label>
        {strikes?.spot != null && (
          <span className="text-muted-foreground">
            {index} open {strikes.spot.toFixed(2)}
          </span>
        )}
        <Button
          size="sm"
          variant="outline"
          className="h-7"
          disabled={!widget}
          onClick={() => setIndicatorsOpen(true)}
        >
          Indicators{activeIndicators.length > 0 ? ` (${activeIndicators.length})` : ''}
        </Button>
        <Button
          size="sm"
          className="h-7"
          disabled={!widget || barCount < 2}
          variant={replay.mode === 'off' ? 'default' : 'outline'}
          onClick={() => (replay.mode === 'off' ? startReplay() : replay.exit())}
        >
          {replay.mode === 'off' ? 'Replay' : 'Stop replay'}
        </Button>
      </fieldset>
      {notice && (
        <div role="alert" className="border-b px-2 py-1 text-xs text-destructive">
          <p>{notice}</p>
          {Object.entries(nearest).map(([kind, list]) => (
            <p key={kind} className="text-foreground">
              Nearest {kind} strikes on disk:{' '}
              {list.map((s) => (
                <button
                  type="button"
                  key={s}
                  className="mr-2 underline"
                  onClick={() => chooseStrike(kind.toLowerCase() as 'ce' | 'pe', s)}
                >
                  {s}
                </button>
              ))}
            </p>
          ))}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {params && studiesLoaded ? (
          <OpenAlgoChart
            feed={feed}
            dataEndsAt={dataEndsAt}
            symbol={symbol}
            exchange={exchange}
            interval={interval}
            persistKey={`${scope}-historical-chart`}
            onReady={setWidget}
            onIntervalChange={(next) => next !== interval && setIntervalValue(next)}
            onData={(event) => setBarCount(event.bars)}
            onIntervalRejected={(rejected) =>
              setNotice(`The chart cannot draw ${rejected} candles. Pick another timeframe.`)
            }
          />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">
            {notice || 'Choose a trading day to load the combined premium.'}
          </p>
        )}
        <ChartReplayBar replay={replay} />
      </div>
      <IndicatorPickerDialog
        open={indicatorsOpen}
        catalog={catalog}
        active={activeIndicators}
        onAdd={(indicatorId) => widget?.chart.addIndicator(indicatorId)}
        onRemove={(instanceId) => widget?.chart.removeIndicator(instanceId)}
        onSettings={openIndicatorSettings}
        onClose={() => setIndicatorsOpen(false)}
      />
    </div>
  )
}
