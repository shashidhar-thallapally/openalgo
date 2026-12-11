"""Run the opening-range strategy over the saved year of monthly Nifty futures.

Each contract trades only its rollover window. The next contract receives the
previous contract's closing cash balance; the account is never reset to Rs 500,000.
Futures prices come from Historify, with index reference prices from the broker.
"""

from __future__ import annotations

import json
import math
import os
import webbrowser
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import openalgo.backtest as bt
import pandas as pd
from dotenv import load_dotenv
from openalgo import api
from openalgo.backtest import metrics, report
from openalgo.backtest.errors import BacktestError

if __package__:
    from .NiftyOpeningRange import HistorifyWithIndexReference, NiftyOpeningRange
else:
    from NiftyOpeningRange import HistorifyWithIndexReference, NiftyOpeningRange

SCRIPT_PATH = Path(__file__).resolve()
PROJECT_ROOT = SCRIPT_PATH.parent.parent
REPORT_PATH = SCRIPT_PATH.with_suffix(".html")
OUTPUT_DIR = SCRIPT_PATH.parent / "NiftyOpeningRangeYear_results"
COVERAGE_PATH = SCRIPT_PATH.parent / "nifty_archive/futures_data/exports/futures_coverage.csv"

# Fixed to the complete downloaded year, rather than silently sliding into missing data.
START_DATE = "2025-11-20"
END_DATE = "2026-11-19"
INITIAL_CAPITAL = 500_000
BASE_INTERVAL = "1m"
STRATEGY_INTERVAL = "5m"


@dataclass(frozen=True)
class ContractWindow:
    symbol: str
    start: date
    end: date


def load_windows(path=COVERAGE_PATH, start=START_DATE, end=END_DATE):
    """Read the archive's actual expiry dates; never assume a weekday or month end."""
    start, end = date.fromisoformat(start), date.fromisoformat(end)
    if start > end:
        raise ValueError("START_DATE must not be after END_DATE.")
    table = pd.read_csv(path).sort_values("requested_start")
    windows = []
    for row in table.itertuples(index=False):
        first = max(start, date.fromisoformat(row.requested_start))
        last = min(end, date.fromisoformat(row.requested_end))
        if first <= last:
            if not row.symbol.startswith("NIFTY") or not row.symbol.endswith("FUT"):
                raise ValueError(f"Unexpected contract in futures coverage: {row.symbol}")
            windows.append(ContractWindow(row.symbol, first, last))
    cursor = start
    seen = set()
    for window in windows:
        if window.start != cursor or window.symbol in seen:
            raise ValueError(
                f"Overlapping, missing or duplicate contract window at {window.symbol}."
            )
        seen.add(window.symbol)
        cursor = window.end + timedelta(days=1)
    if cursor != end + timedelta(days=1):
        raise ValueError("The saved contract schedule does not cover the requested dates.")
    return windows


def combine_equity(parts):
    """Join successive account marks; do not add balances or average monthly returns."""
    equity = pd.concat(parts).rename("equity")
    if equity.empty or equity.index.has_duplicates or not equity.index.is_monotonic_increasing:
        raise ValueError("Contract equity histories overlap, are empty, or are out of order.")
    if not all(math.isfinite(float(value)) for value in equity):
        raise ValueError("Nonfinite account balance in contract results.")
    return equity


def run_contracts(windows, client, source, capital=INITIAL_CAPITAL, runner=bt.backtest):
    equity_parts, trade_parts, readable_parts, summaries, audit = [], [], [], [], []
    balance = float(capital)
    for number, window in enumerate(windows, 1):
        if balance <= 0:
            raise ValueError(f"Account balance exhausted before {window.symbol}; stopping the run.")
        print(
            f"[{number}/{len(windows)}] {window.symbol}: {window.start} to {window.end}; "
            f"opening balance Rs {balance:,.2f}",
            flush=True,
        )
        # Reuse the original entry/exit logic without changing the saved single-contract script.
        strategy = type(
            "NiftyOpeningRangeYear",
            (NiftyOpeningRange,),
            {
                "symbol": window.symbol,
                "exchange": "NFO",
                "interval": STRATEGY_INTERVAL,
                "opening_range_bars": 3,
                "trade_lots": 1,
                "reward_to_risk": 2,
            },
        )
        result = runner(
            strategy,
            client,
            start=str(window.start),
            end=str(window.end),
            capital=balance,
            source=source,
            base=BASE_INTERVAL,
            product="MIS",
        )
        if (result.final_positions["quantity_units"] != 0).any():
            raise ValueError(
                f"{window.symbol} ended with an open position; cannot carry cash safely."
            )
        equity = result.equity["equity_rupees"]
        if equity.empty:
            raise ValueError(f"No equity history for {window.symbol}.")
        closing = float(equity.iloc[-1])
        trades = result.performance.trades.copy()
        net_pnl = float(trades["net_pnl"].sum()) if not trades.empty else 0.0
        if not math.isclose(closing - balance, net_pnl, abs_tol=0.05, rel_tol=1e-9):
            raise ValueError(f"Cash and closed-trade P&L do not reconcile for {window.symbol}.")
        equity_parts.append(equity)
        if not trades.empty:
            trade_parts.append(trades)
            readable_parts.append(result.trade_list())
        summaries.append(
            {
                "symbol": window.symbol,
                "start": str(window.start),
                "end": str(window.end),
                "opening_capital": balance,
                "closing_capital": closing,
                "net_pnl": closing - balance,
                "return_pct": (closing / balance - 1) * 100,
                "trades": len(trades),
                "max_drawdown_pct": result.metrics["max_drawdown"] * 100,
            }
        )
        audit.append(
            {
                "symbol": window.symbol,
                "assumptions": result.assumptions,
                "warnings": result.warnings,
                "manifest": result.manifest,
            }
        )
        balance = closing
    combined = combine_equity(equity_parts)
    trades = pd.concat(trade_parts, ignore_index=True) if trade_parts else pd.DataFrame()
    if not trades.empty:
        trades["trade_id"] = range(1, len(trades) + 1)
    readable = pd.concat(readable_parts, ignore_index=True) if readable_parts else pd.DataFrame()
    if not readable.empty:
        readable.index = pd.RangeIndex(1, len(readable) + 1, name="trade")
    return combined, trades, readable, pd.DataFrame(summaries), audit


def load_benchmark(source, start=START_DATE, end=END_DATE):
    first = date.fromisoformat(start) - timedelta(days=10)
    bars = source.index_reference.bars("NIFTY", "NSE_INDEX", "D", first, date.fromisoformat(end))
    return pd.Series(
        bars["close"].to_numpy(),
        index=pd.DatetimeIndex(pd.to_datetime(bars["ts_close"], unit="ns", utc=True)),
        name="NIFTY 50",
    )


def main():
    windows = load_windows()
    load_dotenv(PROJECT_ROOT / ".env", override=False)
    api_key = os.getenv("OPENALGO_API_KEY")
    if not api_key:
        raise SystemExit("Set OPENALGO_API_KEY in the project's .env file before running.")
    client = api(api_key=api_key, host=os.getenv("OPENALGO_HOST", "http://127.0.0.1:5000"))
    source = HistorifyWithIndexReference(client)
    print(
        f"One-year run: {START_DATE} to {END_DATE}; {len(windows)} contracts; "
        "one continuous account, one lot per trade.",
        flush=True,
    )
    equity, trades, readable, contracts, audit = run_contracts(windows, client, source)

    # Keep the completed backtest outputs even if the optional benchmark is unavailable.
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    equity.to_csv(OUTPUT_DIR / "equity.csv")
    readable.to_csv(OUTPUT_DIR / "trades.csv")
    contracts.to_csv(OUTPUT_DIR / "contracts.csv", index=False)
    (OUTPUT_DIR / "run_details.json").write_text(
        json.dumps(audit, indent=2, default=str), encoding="utf-8"
    )
    notes = [
        "Same opening-range logic: first three five-minute bars; one lot; one entry per day; "
        "stop one range width, target two range widths.",
        "One-minute execution bars from Historify; dated lot sizes and market rules from OpenAlgo reference tables.",
        "Each contract is traded only in its saved rollover window, including its expiry day. "
        "MIS daily exits ensure no position is transferred between contracts.",
        "Closing cash becomes the next contract's opening capital; no monthly capital reset or synthetic rollover P&L.",
        "Engine defaults for charges, slippage, margin and MIS trading times match the single-contract run.",
        "Index reference closes and the NIFTY 50 benchmark use broker history; they do not trade.",
    ]
    try:
        benchmark = load_benchmark(source)
    except BacktestError as exc:
        benchmark = None
        notes.append(f"warning: Benchmark unavailable: {exc}")
        print(notes[-1], flush=True)
    for item in audit:
        notes.extend(f"warning: {item['symbol']}: {warning}" for warning in item["warnings"])
    performance = metrics.analyse(
        equity,
        exchanges="NFO",
        trades=trades if not trades.empty else None,
        benchmark=benchmark,
        opening_wealth=INITIAL_CAPITAL,
        opening_time=equity.index[0] - pd.Timedelta(minutes=1),
    )
    view = SimpleNamespace(performance=performance, assumptions=notes, benchmark_name="NIFTY 50")
    report.tearsheet(view, REPORT_PATH, title="Nifty Opening Range — One Year")
    report.metrics_table(performance).to_csv(OUTPUT_DIR / "metrics.csv")
    if benchmark is not None:
        comparison = performance.benchmark_comparison(period="month")
        comparison.to_csv(OUTPUT_DIR / "benchmark_comparison.csv")
        print("\nMonthly comparison against NIFTY 50:")
        print(comparison.to_string())
    values = performance.metrics
    print(f"\nOpening capital: Rs {INITIAL_CAPITAL:,.2f}")
    print(f"Closing capital: Rs {equity.iloc[-1]:,.2f}")
    print(f"Net profit: Rs {values['net_profit']:,.2f}")
    print(f"Return: {values['total_return']:.2%}; maximum drawdown: {values['max_drawdown']:.2%}")
    print(f"Closed trades: {values['trades']}; win rate: {values['win_rate']:.2%}")
    print(f"Tearsheet saved to: {REPORT_PATH}")
    print(f"Contract results, trades and equity: {OUTPUT_DIR}")
    webbrowser.open(REPORT_PATH.as_uri())


if __name__ == "__main__":
    main()
