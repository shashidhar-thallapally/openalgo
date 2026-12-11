"""Buy weekly ATM options on monthly Nifty futures opening-range signals.

Reads local CSVs without importing or modifying Historify. CSV expiry identity is
inferred from the user's confirmed nearest-expiry convention and SDK calendars.
Signals use completed five-minute bars; fills use the following minute's open.
Underlying intraminute stop/target touches also fill at the next option open.
"""

from __future__ import annotations

import argparse
import math
import webbrowser
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
from openalgo.backtest import costs, metrics, reference, report
from openalgo.backtest.calendar import Calendar

ROOT = Path(__file__).resolve().parent
OPTIONS_DIR = Path(r"D:\Trading\Historical Data\Nifty_option_historical\Week_1min")
FUTURES_DIR = ROOT / "nifty_archive/futures_data/exports"
REPORT_PATH = Path(__file__).with_suffix(".html")
OUTPUT_DIR = ROOT / "NiftyOpeningRangeOptions_results"
CAPITAL = 500_000
TZ = "Asia/Kolkata"
ONE_MINUTE = pd.Timedelta(minutes=1)


def option_files(directory):
    files = {}
    for path in directory.rglob("NIFTY_*_1m.csv"):
        day = pd.Timestamp(path.name.removeprefix("NIFTY_").removesuffix("_1m.csv")).date()
        if day in files:
            raise ValueError(f"Duplicate option day: {files[day]} and {path}")
        files[day] = path
    if not files:
        raise ValueError(f"No daily option CSVs in {directory}")
    return files


def load_futures(start, end):
    parts = []
    coverage = pd.read_csv(FUTURES_DIR / "futures_coverage.csv")
    for row in coverage.itertuples():
        first = max(start, pd.Timestamp(row.requested_start).date())
        last = min(end, pd.Timestamp(row.requested_end).date())
        if first > last:
            continue
        frame = pd.read_csv(FUTURES_DIR / f"{row.symbol}_1m.csv")
        frame.index = pd.to_datetime(frame.timestamp, unit="s", utc=True).dt.tz_convert(TZ)
        frame = frame.loc[(frame.index.date >= first) & (frame.index.date <= last)].copy()
        frame["symbol"] = row.symbol
        parts.append(frame)
    if not parts:
        raise ValueError("No futures coverage for the requested period")
    frame = pd.concat(parts).sort_index()
    if frame.index.has_duplicates:
        raise ValueError("Overlapping futures contract windows")
    return frame


def load_options(path):
    # Some vendor days repeat identical rows; discard copies, reject conflicts below.
    frame = pd.read_csv(path).drop_duplicates()
    frame["time"] = pd.to_datetime(frame.datetime).dt.tz_localize(TZ)
    numeric = ["open", "high", "low", "close", "strike_price", "spot"]
    if frame[numeric].isna().any().any() or not frame[numeric].map(math.isfinite).all().all():
        raise ValueError(f"Missing or nonfinite option prices: {path}")
    if (frame[["open", "high", "low", "close"]] < 0).any().any():
        raise ValueError(f"Negative option prices: {path}")
    if (
        (frame.high < frame[["open", "close", "low"]].max(axis=1))
        | (frame.low > frame[["open", "close", "high"]].min(axis=1))
    ).any():
        raise ValueError(f"Invalid option OHLC: {path}")
    if frame.duplicated(["time", "strike_price", "option_type"]).any():
        raise ValueError(f"Duplicate contract/minute rows: {path}")
    return frame


def find_signal(futures, entry_until):
    """Opening 09:15-09:30 range; first later five-minute close outside it."""
    bars = futures.resample("5min", origin="start_day").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last"}
    )
    counts = futures.close.resample("5min", origin="start_day").count()
    bars = bars.loc[counts == 5]
    if len(bars) < 4:
        return None
    high, low = bars.iloc[:3].high.max(), bars.iloc[:3].low.min()
    if high <= low:
        return None
    for stamp, bar in bars.iloc[3:].iterrows():
        fill_time = stamp + pd.Timedelta(minutes=5)
        if fill_time >= entry_until:
            break
        if bar.close > high or bar.close < low:
            return fill_time, (1 if bar.close > high else -1), float(high - low)
    return None


def simulate_day(
    futures, options, balance, tables, calendar, slippage, *, select_contract=None, cost_model=None
):
    day = futures.index[0].date()
    timing = calendar.intraday_times("NFO", day)
    if timing is None:
        raise ValueError(f"Futures bars on a calendar-closed date: {day}")
    def as_time(ns):
        return pd.Timestamp(ns, unit="ns", tz="UTC").tz_convert(TZ)
    first, square_off = as_time(timing.session_open), as_time(timing.square_off)
    expected = pd.date_range(first, square_off, freq="1min")
    if not expected.isin(futures.index).all():
        raise ValueError(f"Incomplete futures minutes before square-off: {day}")
    futures = futures.loc[expected]
    # Cash remains in the account after MIS square-off, through the session close.
    equity = pd.Series(balance, index=pd.date_range(first + ONE_MINUTE,
                       as_time(timing.session_close), freq="1min"), dtype=float)
    signal = find_signal(futures, as_time(timing.entry_until))
    if signal is None:
        return equity, None, "no signal"
    entry, direction, width = signal
    # Only the last completed minute supplies ATM spot; never the fill minute's spot.
    if select_contract is None:
        snapshot = options.loc[options.time == entry - ONE_MINUTE]
        if snapshot.empty or snapshot.spot.nunique() != 1:
            raise ValueError(f"Missing or inconsistent signal-time spot: {day} {entry}")
        spot = float(snapshot.spot.iloc[0])
    else:
        spot = float(options.loc[entry - ONE_MINUTE, "close"])
    strike = int(math.floor(spot / 50 + 0.5) * 50)
    kind = "CALL" if direction == 1 else "PUT"
    if select_contract is None:
        contract = (
            options.loc[(options.strike_price == strike) & (options.option_type == kind)]
            .set_index("time")
            .sort_index()
        )
        schedules = tables.expiry_schedule(
            "NIFTY", "NFO", day, day + timedelta(days=14), calendar, as_of=day
        )
        expiry = min(schedules, key=lambda item: item.last_trading_day).expiry
        symbol = reference.format_symbol("NIFTY", expiry, strike, "CE" if direction == 1 else "PE")
    else:
        expiry, symbol, contract = select_contract(day, strike, "CE" if direction == 1 else "PE")
    if entry not in contract.index:
        raise ValueError(f"Missing selected {strike} {kind} entry bar on {day}")
    quantity = tables.lot_size("NIFTY", "NFO", day, expiry=expiry)
    buy = float(contract.loc[entry, "open"]) + slippage
    if cost_model is None:
        cost_model = costs.CostModel(brokerage="zerodha")
    buy_cost = cost_model.trade("BUY", buy, quantity, day, "NFO_OPT").total
    if buy <= 0:
        raise ValueError(f"Nonpositive option entry price: {symbol} {day}")
    if buy * quantity + buy_cost > balance:
        return equity, None, "insufficient premium capital"
    anchor = float(futures.loc[entry, "open"])
    stop, target = anchor - direction * width, anchor + direction * 2 * width
    exit_time, reason = square_off, "MIS square-off"
    for stamp, bar in futures.loc[entry : square_off - ONE_MINUTE].iterrows():
        stop_hit = bar.low <= stop if direction == 1 else bar.high >= stop
        target_hit = bar.high >= target if direction == 1 else bar.low <= target
        if stop_hit or target_hit:
            exit_time = stamp + ONE_MINUTE
            reason = (
                "stop (both touched)"
                if stop_hit and target_hit
                else "stop"
                if stop_hit
                else "target"
            )
            break
    held = pd.date_range(entry, exit_time, freq="1min")
    if exit_time not in contract.index:
        raise ValueError(f"Missing exact option exit candle: {day} {symbol} {exit_time}")
    missing = held[~held.isin(contract.index)]
    valuation = contract.close.reindex(held).ffill(limit=1)
    if valuation.isna().any():
        raise ValueError(f"Selected strike disappears for more than one minute: {day} {symbol}")
    if len(missing):
        print(
            f"Valuation warning: {symbol}: previous close used at {list(missing)}; fills use exact candles",
            flush=True,
        )
    sell = max(0.0, float(contract.loc[exit_time, "open"]) - slippage)
    sell_cost = cost_model.trade("SELL", sell, quantity, day, "NFO_OPT").total
    gross = (sell - buy) * quantity
    net = gross - buy_cost - sell_cost
    marks = held[:-1]
    equity.loc[marks + ONE_MINUTE] = (
        balance + (valuation.loc[marks].to_numpy() - buy) * quantity - buy_cost
    )
    equity.loc[equity.index >= exit_time + ONE_MINUTE] = balance + net
    trade = {
        "symbol": symbol,
        "futures_symbol": futures.symbol.iloc[0],
        "expiry": str(expiry),
        "strike": strike,
        "option_type": kind,
        "entry_time": entry,
        "exit_time": exit_time,
        "entry_price": buy,
        "exit_price": sell,
        "quantity": quantity,
        "side": "BUY",
        "gross_pnl": gross,
        "net_pnl": net,
        "costs": buy_cost + sell_cost,
        "futures_entry": anchor,
        "futures_stop": stop,
        "futures_target": target,
        "opening_range": width,
        "signal_spot": spot,
        "exit_reason": reason,
        "stale_valuation_minutes": len(missing),
        "stale_valuation_times": ";".join(map(str, missing)),
    }
    return equity, trade, "traded"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--options-dir", type=Path, default=OPTIONS_DIR)
    parser.add_argument(
        "--start",
        default="2026-01-01",
        help="December 2025 options are incomplete; default starts the continuous 2026 archive",
    )
    parser.add_argument("--end", default="2026-05-20", help="Last complete options day; 21 May CSV stops at 11:55")
    parser.add_argument(
        "--slippage", type=float, default=0.0, help="Adverse option premium points per fill"
    )
    parser.add_argument("--no-open", action="store_true")
    args = parser.parse_args()
    if not math.isfinite(args.slippage) or args.slippage < 0:
        parser.error("slippage must be finite and nonnegative")
    files = option_files(args.options_dir)
    coverage = pd.read_csv(FUTURES_DIR / "futures_coverage.csv")
    start = pd.Timestamp(args.start).date()
    end = pd.Timestamp(args.end).date()
    if (
        start < pd.Timestamp(coverage.requested_start.min()).date()
        or start > end
        or end > pd.Timestamp(coverage.requested_end.max()).date()
    ):
        parser.error("Requested period is outside saved futures coverage")
    futures = load_futures(start, end)
    calendar, tables = Calendar(), reference.default_tables()
    days = list(futures.groupby(futures.index.date))
    missing = [str(day) for day, _ in days if day not in files]
    if missing:
        raise ValueError(f"Missing option files for futures sessions: {', '.join(missing)}")
    print(
        f"Options backtest: {start} to {end}; {len(days)} futures sessions; local CSVs", flush=True
    )
    balance, curves, trades, sessions = float(CAPITAL), [], [], []
    for number, (day, bars) in enumerate(days, 1):
        curve, trade, status = simulate_day(
            bars, load_options(files[day]), balance, tables, calendar, args.slippage
        )
        balance = float(curve.iloc[-1])
        curves.append(curve)
        if trade:
            trades.append(trade)
        sessions.append(
            {
                "date": str(day),
                "futures_symbol": bars.symbol.iloc[0],
                "status": status,
                "closing_capital": balance,
            }
        )
        if number % 20 == 0 or number == len(days):
            print(f"[{number}/{len(days)}] {day}: Rs {balance:,.2f}", flush=True)
    equity = pd.concat(curves).rename("equity")
    trade_frame = pd.DataFrame(trades)
    if trades:
        trade_frame["trade_id"] = range(1, len(trades) + 1)
    # CSV spot gives a local Nifty comparison, avoiding live broker dependencies.
    daily_spot = {}
    for day, _ in days:
        frame = pd.read_csv(files[day], usecols=["datetime", "spot"])
        frame = frame.sort_values("datetime")
        stamp = pd.Timestamp(frame.datetime.iloc[-1], tz=TZ) + ONE_MINUTE
        daily_spot[stamp] = float(frame.spot.iloc[-1])
    benchmark = pd.Series(daily_spot, name="NIFTY 50 (CSV spot)")
    notes = [
        f"Period: {start} to {end}. Local option CSVs; monthly futures selected within archived rollover windows.",
        "First 15-minute futures range; completed five-minute close breakout buys CALL, breakdown buys PUT. One entry per day, one dated lot.",
        "ATM is nearest 50 to the last completed option minute's spot (ties upward). Strike remains fixed until exit.",
        "Nearest expiry INCLUDING expiry day confirmed by user. CSV has no expiry field; identity is inferred using OpenAlgo dated calendar, including monthly expiry week.",
        "Stop one futures range width and target two widths from futures open at option entry. Intraminute touch triggers next-minute option-open exit; both-touch bar labelled stop.",
        "Entry at next minute open; MIS entry cutoff and square-off from SDK calendar. Premium paid in full; closing capital carried daily.",
        f"OpenAlgo dated NFO option charges with Zerodha brokerage preset; slippage {args.slippage:g} premium points per fill. No bid/ask or liquidity simulation.",
        "Benchmark is daily Nifty spot from the option CSVs; first-day benchmark return is unavailable. Never substitute another strike.",
        "A single missing intermediate option minute may use the previous close for valuation only. Longer gaps or missing entry/exit candles fail. Stale marks can affect intraday drawdown; see trades.csv.",
        f"Missing-minute valuation marks in this run: {sum(t['stale_valuation_minutes'] for t in trades)}.",
        "Exact duplicate CSV rows are removed in memory; conflicting contract/minute duplicates are rejected. Original files are unchanged.",
    ]
    performance = metrics.analyse(
        equity,
        exchanges="NFO",
        trades=trade_frame if trades else None,
        benchmark=benchmark,
        opening_wealth=CAPITAL,
        opening_time=equity.index[0] - ONE_MINUTE,
    )
    OUTPUT_DIR.mkdir(exist_ok=True)
    equity.to_csv(OUTPUT_DIR / "equity.csv")
    trade_frame.to_csv(OUTPUT_DIR / "trades.csv", index=False)
    pd.DataFrame(sessions).to_csv(OUTPUT_DIR / "sessions.csv", index=False)
    report.metrics_table(performance).to_csv(OUTPUT_DIR / "metrics.csv")
    comparison = performance.benchmark_comparison(period="month")
    comparison.to_csv(OUTPUT_DIR / "benchmark_comparison.csv")
    report.tearsheet(
        SimpleNamespace(
            performance=performance, assumptions=notes, benchmark_name="NIFTY 50 (CSV spot)"
        ),
        REPORT_PATH,
        title="Nifty Opening Range - Weekly ATM Option Buying",
    )
    print(comparison.to_string())
    print(
        f"Capital: Rs {CAPITAL:,.2f} -> Rs {balance:,.2f}; net P&L Rs {balance - CAPITAL:,.2f}; trades {len(trades)}"
    )
    print(f"Maximum drawdown: {performance.metrics['max_drawdown']:.2%}")
    print(f"Report: {REPORT_PATH}")
    if not args.no_open:
        webbrowser.open(REPORT_PATH.as_uri())


if __name__ == "__main__":
    main()
