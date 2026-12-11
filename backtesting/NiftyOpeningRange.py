"""Backtest a Nifty opening-range breakout and open its HTML tearsheet."""

import os
import webbrowser
from pathlib import Path

import openalgo.backtest as bt
from dotenv import load_dotenv
from openalgo import api
from openalgo.backtest.data import OpenAlgoProvider

SCRIPT_PATH = Path(__file__).resolve()
PROJECT_ROOT = SCRIPT_PATH.parent.parent
REPORT_PATH = SCRIPT_PATH.with_suffix(".html")

START_DATE = "2026-08-26"
END_DATE = "2026-09-29"
INITIAL_CAPITAL = 500_000
BASE_INTERVAL = "1m"  # Stored bars; the engine builds the strategy's five-minute bars.

TRADE_COLUMNS = [
    "entry_time",
    "exit_time",
    "quantity",
    "entry_price",
    "exit_price",
    "net_pnl",
]


class HistorifyWithIndexReference:
    """Read contracts from Historify and index reference closes from the broker.

    Monthly tick-size rules need index closes preceding the trading window.
    These reference requests never ask the broker for expired futures history.
    """

    name = "historify_with_index_reference"
    capabilities = {"bars", "oi"}
    timestamp_convention = "utc_open/ist_date"

    def __init__(self, client):
        self.historify = OpenAlgoProvider(client, source="db")
        self.index_reference = OpenAlgoProvider(client, source="api")

    def bars(self, symbol, exchange, interval, start, end):
        provider = (
            self.index_reference if exchange in ("NSE_INDEX", "BSE_INDEX") else self.historify
        )
        return provider.bars(symbol, exchange, interval, start, end)


class NiftyOpeningRange(bt.Strategy):
    """Take at most one breakout entry per day after the first three bars."""

    symbol = "NIFTY29SEP26FUT"
    exchange = "NFO"
    interval = "5m"

    opening_range_bars = 3
    trade_lots = 1
    reward_to_risk = 2

    def init(self):
        self.day = None

    def on_bar(self, bar):
        if bar.time.date() != self.day:
            self.day = bar.time.date()
            self.bars_today = 0
            self.traded = False

        self.bars_today += 1

        if self.bars_today == self.opening_range_bars:
            self.range_high = max(self.high[-self.opening_range_bars :])
            self.range_low = min(self.low[-self.opening_range_bars :])

        if self.bars_today <= self.opening_range_bars or self.traded or not self.position.is_flat:
            return

        width = self.range_high - self.range_low
        if bar.close > self.range_high:
            self.buy(
                lots=self.trade_lots,
                stop=bt.points(width),
                target=bt.points(self.reward_to_risk * width),
            )
            self.traded = True
        elif bar.close < self.range_low:
            self.sell(
                lots=self.trade_lots,
                stop=bt.points(width),
                target=bt.points(self.reward_to_risk * width),
            )
            self.traded = True


def main():
    load_dotenv(PROJECT_ROOT / ".env", override=False)
    api_key = os.getenv("OPENALGO_API_KEY")
    if not api_key:
        raise SystemExit("Set OPENALGO_API_KEY in the project's .env file before running.")

    client = api(
        api_key=api_key,
        host=os.getenv("OPENALGO_HOST", "http://127.0.0.1:5000"),
    )
    print("Futures data: Historify; index closes for tick-size reference: broker history.")
    result = bt.backtest(
        NiftyOpeningRange,
        client,
        start=START_DATE,
        end=END_DATE,
        capital=INITIAL_CAPITAL,
        source=HistorifyWithIndexReference(client),
        base=BASE_INTERVAL,
    )
    print(result.summary())

    result.tearsheet(str(REPORT_PATH))
    print(f"Tearsheet saved to: {REPORT_PATH}")
    webbrowser.open(REPORT_PATH.as_uri())

    trades = result.trade_list()
    if trades.empty:
        print("No closed trades in this period.")
    else:
        print(trades[TRADE_COLUMNS].to_string(float_format="%.2f"))


if __name__ == "__main__":
    main()
