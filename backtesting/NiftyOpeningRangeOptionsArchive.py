"""Replay the opening-range options strategy against the contract-level NIFTY archive."""

import argparse
import webbrowser
from bisect import bisect_left
from collections import defaultdict
from datetime import date
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
from openalgo.backtest import costs, metrics, reference, report
from openalgo.backtest.calendar import Calendar

from NiftyOpeningRangeOptions import CAPITAL, ONE_MINUTE, TZ, simulate_day

ARCHIVE = Path(r"D:\Trading\Historical Data\NIFTY_Historical")
OUTPUT = Path(__file__).resolve().with_name("NiftyOpeningRangeOptions_2020_2026")
OHLC = ["open", "high", "low", "close"]


def index_files(directory):
    files = defaultdict(list)
    for path in sorted(directory.glob("*.csv.gz")):
        symbol, first, last, interval = path.name.removesuffix(".csv.gz").split("_")
        files[symbol].append((date.fromisoformat(first), date.fromisoformat(last), interval, path))
    return files


@lru_cache(maxsize=32)
def read_bars(path):
    bars = pd.read_csv(path, usecols=["timestamp", *OHLC]).drop_duplicates()
    bars.index = pd.to_datetime(bars.pop("timestamp"), unit="s", utc=True).dt.tz_convert(TZ)
    return bars.sort_index()


def load_minutes(files, first, last):
    lower = pd.Timestamp(first, tz=TZ)
    upper = pd.Timestamp(last, tz=TZ) + pd.DateOffset(days=1)
    frames = defaultdict(list)
    for begin, end, interval, path in files:
        if begin <= last and end >= first and interval in ("5S", "1"):
            frame = read_bars(path)
            frames[interval].append(frame.loc[(frame.index >= lower) & (frame.index < upper)])
    result = {}
    for interval, parts in frames.items():
        frame = pd.concat(parts).reset_index().drop_duplicates().set_index("timestamp").sort_index()
        invalid = (
            frame.index.duplicated(keep=False)
            | ~frame[OHLC].apply(lambda column: column.between(0, float("inf"), inclusive="neither")).all(axis=1)
            | (frame.high < frame[["open", "low", "close"]].max(axis=1))
            | (frame.low > frame[["open", "high", "close"]].min(axis=1))
        )
        if interval == "5S":
            grouped = frame.groupby(frame.index.floor("min"))
            minutes = grouped.agg(dict(open="first", high="max", low="min", close="last"))
            complete = grouped.size().eq(12)
            invalid_minutes = frame.index[invalid | (frame.index.second % 5 != 0)].floor("min")
            result[interval] = minutes.loc[complete & ~minutes.index.isin(invalid_minutes)]
        else:
            result[interval] = frame.loc[~invalid & (frame.index.second == 0)]
    empty = pd.DataFrame(columns=OHLC, index=pd.DatetimeIndex([], tz=TZ))
    if len(result) == 2:
        return result["5S"].combine_first(result["1"]).sort_index()
    return next(iter(result.values()), empty)


def by_day(frame):
    return dict(tuple(frame.groupby(frame.index.date)))


def dated_folders(directory):
    return {date.fromisoformat(path.name): index_files(path)
            for path in directory.iterdir() if path.is_dir()}


def option_contract(expiry, files, strike, side):
    # FYERS uses YY + month code + DD for weekly symbols and YY + MMM for monthly.
    month_code = "123456789OND"[expiry.month - 1]
    weekly = f"NIFTY{expiry:%y}{month_code}{expiry:%d}{strike}{side}"
    monthly = f"NIFTY{expiry:%y%b}{strike}{side}".upper()
    contracts = [symbol for symbol in (weekly, monthly) if symbol in files]
    if len(contracts) != 1:
        raise ValueError(f"Expected one {strike}{side} contract for {expiry}; found {len(contracts)}")
    return contracts[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, default=ARCHIVE)
    parser.add_argument("--start", type=date.fromisoformat, default=date(2020, 1, 1))
    parser.add_argument("--end", type=date.fromisoformat, default=date(2026, 11, 23))
    parser.add_argument("--output", type=Path, default=OUTPUT)
    parser.add_argument("--no-open", action="store_true", help="Save the HTML report without opening a browser")
    args = parser.parse_args()
    if args.start > args.end:
        parser.error("start must be on or before end")

    spot_files = index_files(args.archive / "Spot")["NIFTY50-INDEX"]
    spot = by_day(load_minutes(spot_files, args.start, args.end))
    daily_files = index_files(args.archive / "Spot" / "Daily")["NIFTY50-INDEX"]
    daily = pd.concat([read_bars(path)["close"] for first, last, _, path in daily_files
                       if first <= args.end and last >= args.start]).sort_index()
    daily = daily.loc[(daily.index.date >= args.start) & (daily.index.date <= args.end)]
    daily = daily.groupby(daily.index.date).agg(lambda prices: prices.iloc[0] if prices.nunique() == 1 else float("nan"))
    future_files = dated_folders(args.archive / "Futures")
    option_files = dated_folders(args.archive / "Options")
    # Catalog includes listed weekly expiries even when the corresponding price folder is absent.
    option_expiries = sorted(set(option_files) | set(future_files) | {
        date.fromisoformat(path.stem) for path in (args.archive / "Contract_Catalog").glob("20??-??-??.json")
    })
    future_expiries = sorted(future_files)
    calendar = Calendar()
    tables = reference.default_tables()
    cost_model = costs.CostModel(brokerage="zerodha", backfill=True)
    balance = float(CAPITAL)
    curves, trades, sessions, bench = [], [], [], {}
    loaded_expiry = None
    session_days = sorted(set(daily.index) | set(spot))

    def select(day, strike, side):
        position = bisect_left(option_expiries, day)
        if position == len(option_expiries):
            raise ValueError("Missing nearest option expiry")
        expiry = option_expiries[position]
        files = option_files.get(expiry, {})
        symbol = option_contract(expiry, files, strike, side)
        return expiry, symbol, load_minutes(files[symbol], day, day)

    for number, day in enumerate(session_days, 1):
        timing = calendar.intraday_times("NFO", day)
        status, detail, future_symbol, trade = "data gap", "", "", None
        if timing is None:
            detail = "No OpenAlgo NFO session for archive spot date"
        else:
            first, close = (
                pd.Timestamp(stamp, unit="ns", tz="UTC").tz_convert(TZ)
                for stamp in (timing.session_open, timing.session_close)
            )
            if pd.notna(daily.get(day)):
                bench[close] = daily.loc[day]
            try:
                position = bisect_left(future_expiries, day)
                if position == len(future_expiries):
                    raise ValueError("No front-month futures expiry")
                expiry = future_expiries[position]
                if expiry != loaded_expiry:
                    futures_by_day = {}
                    for symbol, files in future_files[expiry].items():
                        if symbol.endswith("FUT"):
                            futures_by_day.update(by_day(load_minutes(files, day, min(expiry, args.end)).assign(symbol=symbol)))
                    loaded_expiry = expiry
                if day not in futures_by_day:
                    raise ValueError(f"No front-month futures minutes for expiry {expiry}")
                bars = futures_by_day[day]
                future_symbol = bars.symbol.iloc[0]
                session_bars = bars.loc[first:]
                curve, trade, status = simulate_day(
                    session_bars, spot.get(day, pd.DataFrame(columns=OHLC)),
                    balance, tables, calendar, 0.0, select_contract=select, cost_model=cost_model,
                )
            except KeyError as error:
                detail = f"Missing signal-time spot candle {error}"
            except ValueError as error:
                detail = str(error)
            if status == "data gap":
                curve = pd.Series(balance, index=pd.date_range(first + ONE_MINUTE, close, freq="1min"))
            balance = float(curve.iloc[-1])
            curves.append(curve)
        if trade:
            trade["trade_id"] = len(trades) + 1
            trades.append(trade)
        sessions.append(dict(date=day, futures_symbol=future_symbol, status=status,
                             detail=detail, net_pnl=trade["net_pnl"] if trade else 0.0,
                             closing_capital=balance))
        if number % 100 == 0 or number == len(session_days):
            print(f"{number}/{len(session_days)} {day}: {len(trades)} trades, Rs {balance:,.2f}", flush=True)

    args.output.mkdir(parents=True, exist_ok=True)
    equity = pd.concat(curves).rename("equity")
    trade_frame = pd.DataFrame(trades)
    session_frame = pd.DataFrame(sessions)
    gaps = session_frame.status.eq("data gap").sum()
    equity.to_csv(args.output / "equity.csv")
    trade_frame.to_csv(args.output / "trades.csv", index=False)
    session_frame.to_csv(args.output / "sessions.csv", index=False)
    performance = metrics.analyse(
        equity, exchanges="NFO", trades=trade_frame if trades else None,
        benchmark=pd.Series(bench, name="NIFTY 50"),
        opening_wealth=CAPITAL, opening_time=equity.index[0] - ONE_MINUTE,
    )
    report.metrics_table(performance).to_csv(args.output / "metrics.csv")
    comparison = performance.benchmark_comparison(period="month")
    comparison.to_csv(args.output / "benchmark_comparison.csv")
    notes = [
        f"Requested {args.start} through {args.end}, inclusive. Session roster is the union of archived daily and intraday spot dates.",
        "Front-month futures roll after expiry day. Nearest listed option expiry includes expiry day and comes from archive folders and the contract catalog.",
        "First 15 minutes define the futures range. First later completed five-minute breakout selects one dated lot of ATM calls or puts, using the prior minute spot close.",
        "Next-minute option open fills. Stops and targets are one and two opening ranges from the futures entry open. The stop takes priority if both levels touch in the same minute.",
        "A minute requires 12 valid, unique five-second bars or a valid native one-minute fallback. Entry and exit require their exact minute. A single isolated missing held minute can use the prior close for equity valuation.",
        f"{gaps} of {len(session_frame)} archive sessions had data or calendar gaps. These carry cash with no simulated trade. See sessions.csv for details.",
        "OpenAlgo calendar, dated NFO option fees and statutory charges with Zerodha brokerage, and zero premium slippage. No bid/ask or market-impact model. Before July 2020, costs are estimated using the first OpenAlgo fee schedule.",
        "Benchmark uses the archive's daily NIFTY spot close. OpenAlgo benchmark comparison aligns common reporting periods.",
    ]
    report_path = (args.output / "report.html").resolve()
    report.tearsheet(
        SimpleNamespace(performance=performance, assumptions=notes, benchmark_name="NIFTY 50"),
        report_path, title="Nifty Opening Range - Weekly ATM Option Buying",
    )
    print(session_frame.status.value_counts().to_string())
    print(comparison.to_string())
    print(f"Capital Rs {CAPITAL:,} -> Rs {balance:,.2f}. Drawdown {performance.metrics['max_drawdown']:.2%}.")

    print(f"Report: {report_path}")
    if not args.no_open and not webbrowser.open(report_path.as_uri()):
        print(f"Could not launch the default browser. Open {report_path} in your browser.")


if __name__ == "__main__":
    main()
