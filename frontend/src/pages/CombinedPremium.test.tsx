import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CombinedPremium from './CombinedPremium'

const harness = vi.hoisted(() => ({
  load: vi.fn(async () => true),
  wrongExpiry: false,
  intervals: vi.fn(),
}))
const symbolList = vi.hoisted(() => ({ ready: () => {} }))
vi.mock('@/hooks/useSymbolListReady', () => ({
  useSymbolListReady: (onReady: () => void) => {
    symbolList.ready = onReady
  },
}))
const strip = vi.hoisted(() => ({ opened: vi.fn() }))
vi.mock('@/components/trading/PremiumTicker', () => ({
  PremiumTicker: () => {
    useEffect(() => {
      strip.opened()
    }, [])
    return null
  },
}))
vi.mock('@/api/option-chain', () => ({
  optionChainApi: {
    getExpiries: vi.fn(async () => ({ status: 'success', data: ['10DEC99'] })),
    getOptionChain: vi.fn(async () => ({ status: 'success', atm_strike: 25800, chain: [] })),
  },
}))
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { username: 'tester', broker: 'testbroker' } }),
}))
vi.mock('@/components/layout/Navbar', () => ({ Navbar: () => <nav>OpenAlgo</nav> }))
vi.mock('@/components/trading/ChartPane', () => ({
  ChartPane: (props: {
    paneId: string
    focused?: boolean
    onTerminalChange: (id: string, owner: unknown) => void
    onInitialized: (id: string, owner: unknown) => void
  }) => {
    // biome-ignore lint/correctness/useExhaustiveDependencies: Model one terminal lifetime, like ChartPane's callback refs.
    useEffect(() => {
      const owner = {
        loadSymbol: harness.load,
        search: async (symbol: string, exchange: string) => [{ symbol, exchange }],
        supportsInterval: () => true,
        chooseInterval: (iv: string) => {
          harness.intervals(props.paneId, iv)
          return iv
        },
        premiumStatus: () => ({ observed: 0, approximate: 0, dayLow: null }),
      }
      props.onTerminalChange(props.paneId, owner)
      props.onInitialized(props.paneId, owner)
      return () => props.onTerminalChange(props.paneId, null)
    }, [])
    return (
      <div data-testid="premium-chart" data-focused={props.focused}>
        Chart
      </div>
    )
  },
}))
vi.mock('@/components/trading/SymbolSearchDialog', () => ({
  SymbolSearchDialog: ({
    open,
    onPick,
  }: {
    open: boolean
    onPick: (row: { symbol: string; exchange: string }) => void
  }) =>
    open ? (
      <div>
        <button
          type="button"
          onClick={() => onPick({ symbol: 'NIFTY23NOV2625800CE', exchange: 'NFO' })}
        >
          Call contract
        </button>
        <button
          type="button"
          onClick={() =>
            onPick({
              symbol: harness.wrongExpiry ? 'NIFTY30NOV2625800PE' : 'NIFTY23NOV2625800PE',
              exchange: 'NFO',
            })
          }
        >
          Put contract
        </button>
      </div>
    ) : null,
}))

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('oa-premium-tester-shared-count', '3')
  harness.load.mockClear()
  harness.intervals.mockClear()
  harness.wrongExpiry = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith('apikey')
          ? { status: 'success', api_key: 'test-key' }
          : { websocket_url: 'ws://localhost:8765' },
    }))
  )
})
afterEach(() => vi.unstubAllGlobals())
const mount = () =>
  render(
    <MemoryRouter>
      <CombinedPremium />
    </MemoryRouter>
  )
/** Waits for a workspace with no strikes to fill itself around ATM, then forgets those loads. */
async function filled(charts = 3) {
  await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(charts), { timeout: 5000 })
  await waitFor(() => expect(screen.getByLabelText('Strike spacing')).toBeEnabled(), {
    timeout: 5000,
  })
  harness.load.mockClear()
}

describe('Combined Premium workspace', () => {
  it('selects the clicked panel and applies the top timeframe to every pane', async () => {
    mount()
    const panes = await screen.findAllByTestId('premium-chart')
    fireEvent.pointerDown(panes[2])
    expect(panes[0]).toHaveAttribute('data-focused', 'false')
    expect(panes[2]).toHaveAttribute('data-focused', 'true')
    await waitFor(() => expect(screen.getByLabelText('All chart timeframes')).toBeEnabled(), {
      timeout: 5000,
    })
    fireEvent.change(screen.getByLabelText('All chart timeframes'), { target: { value: '3m' } })
    await waitFor(() => expect(harness.intervals).toHaveBeenCalledTimes(3))
    expect(new Set(harness.intervals.mock.calls.map(([id]) => id)).size).toBe(3)
    expect(harness.intervals.mock.calls.every(([, iv]) => iv === '3m')).toBe(true)
  })
  it('loads the charts and the live strip again when a new symbol list is ready', async () => {
    mount()
    await filled()
    strip.opened.mockClear()
    act(() => symbolList.ready())
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(3))
    expect(strip.opened).toHaveBeenCalledTimes(1)
  })
  it('opens the charts saved on another broker', async () => {
    localStorage.setItem(
      'oa-premium-tester-otherbroker-NIFTY-0-pair',
      JSON.stringify({
        ce: { symbol: 'NIFTY10DEC9925400CE', exchange: 'NFO' },
        pe: { symbol: 'NIFTY10DEC9925400PE', exchange: 'NFO' },
      })
    )
    mount()
    await waitFor(() =>
      expect(harness.load).toHaveBeenCalledWith(
        expect.objectContaining({ symbol: expect.stringContaining('NIFTY10DEC9925400CE') })
      )
    )
  })
  it('restores distinct saved Nifty and Sensex pairs when switching workspaces', async () => {
    const base = 'oa-premium-tester-shared'
    localStorage.setItem(
      `${base}-NIFTY-0-pair`,
      JSON.stringify({
        ce: { symbol: 'NIFTY10DEC9925800CE', exchange: 'NFO' },
        pe: { symbol: 'NIFTY10DEC9925800PE', exchange: 'NFO' },
      })
    )
    localStorage.setItem(
      `${base}-SENSEX-0-pair`,
      JSON.stringify({
        ce: { symbol: 'SENSEX10DEC9983000CE', exchange: 'BFO' },
        pe: { symbol: 'SENSEX10DEC9983000PE', exchange: 'BFO' },
      })
    )
    mount()
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByLabelText('Index workspace')).toBeEnabled(), {
      timeout: 5000,
    })
    fireEvent.change(screen.getByLabelText('Index workspace'), { target: { value: 'SENSEX' } })
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(2))
    expect(harness.load.mock.calls.at(-1)?.[0]).toMatchObject({
      symbol: "'BFO:SENSEX10DEC9983000CE'+'BFO:SENSEX10DEC9983000PE'",
    })
    await waitFor(() => expect(screen.getByLabelText('Index workspace')).toBeEnabled(), {
      timeout: 5000,
    })
    fireEvent.change(screen.getByLabelText('Index workspace'), { target: { value: 'NIFTY' } })
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(3))
    expect(harness.load.mock.calls.at(-1)?.[0]).toMatchObject({
      symbol: "'NFO:NIFTY10DEC9925800CE'+'NFO:NIFTY10DEC9925800PE'",
    })
  })
  it('opens three isolated panes, saves five-column layout, and links to a separate Trading tab', async () => {
    const view = mount()
    expect(await screen.findAllByTestId('premium-chart')).toHaveLength(3)
    fireEvent.change(screen.getByLabelText('Number of charts'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Chart layout'), { target: { value: 'columns' } })
    expect(screen.getAllByTestId('premium-chart')).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: 'Show navigation' }))
    expect(screen.getByRole('link', { name: 'Open Trading alongside' })).toHaveAttribute(
      'target',
      '_blank'
    )
    expect(screen.queryByText('Data quality')).not.toBeInTheDocument()
    view.unmount()
    mount()
    expect(await screen.findAllByTestId('premium-chart')).toHaveLength(5)
    expect(screen.getByLabelText('Chart layout')).toHaveValue('columns')
  })
  it('loads and restores a fixed pair without changing the other panes', async () => {
    // A pinned empty chart is left for the trader, so its strike selector stays open.
    localStorage.setItem('oa-premium-tester-shared-NIFTY-0-pinned', '1')
    const view = mount()
    await screen.findAllByTestId('premium-chart')
    await filled(2)
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Select CE' })[0]).toBeEnabled()
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Select CE' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Call contract' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Select PE' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Put contract' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply pair' })[0])
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(1))
    expect(harness.load).toHaveBeenCalledWith({
      symbol: "'NFO:NIFTY23NOV2625800CE'+'NFO:NIFTY23NOV2625800PE'",
      exchange: '',
      expression: true,
    })
    await waitFor(() =>
      expect(localStorage.getItem('oa-premium-tester-shared-NIFTY-0-pair')).toContain('25800CE')
    )
    expect(screen.queryByRole('button', { name: 'NIFTY23NOV2625800CE' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Strikes' })[0]).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Strikes' })[0])
    expect(screen.getByRole('button', { name: 'NIFTY23NOV2625800CE' })).toBeInTheDocument()
    expect(harness.load).toHaveBeenCalledTimes(1)
    view.unmount()
    mount()
    // The chosen pair and the two charts filled around ATM all come back.
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(4))
  })
  it('rejects mismatched expiries before sending anything to the chart', async () => {
    // A pinned empty chart is left for the trader, so its strike selector stays open.
    localStorage.setItem('oa-premium-tester-shared-NIFTY-0-pinned', '1')
    harness.wrongExpiry = true
    mount()
    await screen.findAllByTestId('premium-chart')
    await filled(2)
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Select CE' })[0]).toBeEnabled()
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Select CE' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Call contract' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Select PE' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Put contract' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply pair' })[0])
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'same exchange, underlying and expiry'
    )
    expect(harness.load).not.toHaveBeenCalled()
  })

  it('uses document fullscreen so portals remain visible, and tracks Escape without reloading charts', async () => {
    const request = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        value: document.documentElement,
      })
      document.dispatchEvent(new Event('fullscreenchange'))
    })
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: request,
    })
    mount()
    await screen.findAllByTestId('premium-chart')
    await filled()
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }))
    expect(await screen.findByRole('button', { name: 'Exit full screen' })).toBeInTheDocument()
    expect(request).toHaveBeenCalledOnce()
    fireEvent(document, new Event('fullscreenchange'))
    expect(harness.load).not.toHaveBeenCalled()
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
    fireEvent(document, new Event('fullscreenchange'))
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()
  })

  it('keeps a fullscreen button on every narrow pane and restores the grid without reloading', async () => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
    const request = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        value: document.documentElement,
      })
      document.dispatchEvent(new Event('fullscreenchange'))
    })
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: request,
    })
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: vi.fn(async () => {
        Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
        document.dispatchEvent(new Event('fullscreenchange'))
      }),
    })
    mount()
    await screen.findAllByTestId('premium-chart')
    await filled()
    const buttons = screen.getAllByRole('button', { name: 'Full screen chart' })
    expect(buttons).toHaveLength(3)
    expect(buttons[1]).toHaveClass('shrink-0')
    fireEvent.click(buttons[1])
    const restore = await screen.findByRole('button', { name: 'Restore chart' })
    expect(restore.closest('section')).toHaveAttribute('data-chart-expanded', 'true')
    expect(screen.getAllByTestId('premium-chart')).toHaveLength(3)
    fireEvent.click(restore)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Restore chart' })).not.toBeInTheDocument()
    )
    expect(harness.load).not.toHaveBeenCalled()
  })
})

describe('Combined Premium strike spacing', () => {
  const strikes = () =>
    harness.load.mock.calls.map((c) => JSON.stringify(c).match(/NIFTY10DEC99(\d+)CE/)?.[1])
  it('offers the four spacings and remembers the choice', async () => {
    mount()
    await screen.findAllByTestId('premium-chart')
    const spacing = screen.getByLabelText('Strike spacing') as HTMLSelectElement
    expect(Array.from(spacing.options).map((o) => o.value)).toEqual(['50', '100', '200', '500'])
    fireEvent.change(spacing, { target: { value: '200' } })
    await waitFor(() =>
      expect(localStorage.getItem('oa-premium-tester-shared-NIFTY-spacing')).toBe('200')
    )
  })
  it('re-lays the charts around ATM when the spacing is changed', async () => {
    mount()
    await screen.findAllByTestId('premium-chart')
    await filled()
    fireEvent.change(screen.getByLabelText('Strike spacing'), { target: { value: '200' } })
    await waitFor(() => expect(strikes()).toEqual(['25600', '26000']))
    await waitFor(() => expect(screen.getByLabelText('Strike spacing')).toBeEnabled(), {
      timeout: 5000,
    })
    harness.load.mockClear()
    fireEvent.change(screen.getByLabelText('Strike spacing'), { target: { value: '50' } })
    await waitFor(() => expect(strikes()).toEqual(['25750', '25850']))
  })
  it('does not reload charts whose strikes are already the requested ones', async () => {
    mount()
    await screen.findAllByTestId('premium-chart')
    await filled()
    fireEvent.change(screen.getByLabelText('Strike spacing'), { target: { value: '200' } })
    await waitFor(() => expect(strikes()).toEqual(['25600', '26000']))
    await waitFor(() => expect(screen.getByLabelText('Strike spacing')).toBeEnabled(), {
      timeout: 5000,
    })
    harness.load.mockClear()
    fireEvent.change(screen.getByLabelText('Strike spacing'), { target: { value: '200' } })
    fireEvent.click(screen.getByRole('button', { name: 'Centre on ATM' }))
    await waitFor(() => expect(screen.getByLabelText('Strike spacing')).toBeEnabled(), {
      timeout: 5000,
    })
    expect(harness.load).not.toHaveBeenCalled()
  })
})

describe('Combined Premium shift buttons', () => {
  const labels = () =>
    within(screen.getByRole('toolbar', { name: 'Shift all unpinned strikes' }))
      .getAllByRole('button')
      .map((b) => b.textContent)
  it('shifts NIFTY by 50 and 100 points', async () => {
    mount()
    await screen.findAllByTestId('premium-chart')
    expect(labels()).toEqual(['-100', '-50', '+50', '+100'])
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Centre on ATM' })).toBeEnabled(),
      { timeout: 5000 }
    )
    fireEvent.click(screen.getByRole('button', { name: 'Centre on ATM' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '+50' })).toBeEnabled(), {
      timeout: 5000,
    })
    harness.load.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '+50' }))
    await waitFor(() => expect(harness.load).toHaveBeenCalledTimes(3))
    expect(
      harness.load.mock.calls.map((c) => JSON.stringify(c).match(/NIFTY10DEC99(\d+)CE/)?.[1])
    ).toEqual(['25800', '25850', '25900'])
  })
  it('keeps SENSEX at 100 and 200 points', async () => {
    mount()
    await screen.findAllByTestId('premium-chart')
    fireEvent.change(screen.getByLabelText('Index workspace'), { target: { value: 'SENSEX' } })
    await waitFor(() => expect(labels()).toEqual(['-200', '-100', '+100', '+200']))
  })
})
