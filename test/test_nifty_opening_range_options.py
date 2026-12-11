from datetime import date
from types import SimpleNamespace

import pandas as pd
import pytest

from backtesting.NiftyOpeningRangeOptions import TZ, load_options, simulate_day


def sample(direction=1):
    index = pd.date_range("2026-01-01 09:15", "2026-01-01 15:20", freq="1min", tz=TZ)
    futures = pd.DataFrame(
        {"open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "symbol": "NIFTY27JAN26FUT"}, index=index
    )
    futures.loc[index[15:20], "close"] = 102 if direction == 1 else 98
    futures.loc[index[15:20], "high" if direction == 1 else "low"] = 102 if direction == 1 else 98
    futures.loc[index[20] :, ["open", "high", "low", "close"]] = 102 if direction == 1 else 98
    # Entry 09:35. Underlying target first touched at 09:36, option exit 09:37.
    futures.loc[index[21], "high" if direction == 1 else "low"] = 106 if direction == 1 else 94
    options = pd.DataFrame(
        {
            "time": index,
            "strike_price": 25000,
            "option_type": "CALL" if direction == 1 else "PUT",
            "spot": 25000.0,
            "open": 100.0,
            "high": 120.0,
            "low": 99.0,
            "close": 105.0,
        }
    )
    options.loc[options.time == index[22], "open"] = 110.0
    # Fill-minute spot must not change strike chosen from the completed signal minute.
    options.loc[options.time >= index[20], "spot"] = 25100
    timing = SimpleNamespace(
        session_open=index[0].value, square_off=index[-1].value, entry_until=index[-6].value,
        session_close=(index[-1] + pd.Timedelta(minutes=10)).value,
    )
    calendar = SimpleNamespace(intraday_times=lambda *args: timing)
    tables = SimpleNamespace(
        expiry_schedule=lambda *args, **kwargs: [
            SimpleNamespace(last_trading_day=date(2026, 1, 6), expiry=date(2026, 1, 6))
        ],
        lot_size=lambda *args, **kwargs: 65,
    )
    return futures, options, calendar, tables


@pytest.mark.parametrize("direction,kind", [(1, "CALL"), (-1, "PUT")])
def test_direction_fixed_strike_next_open_and_accounting(direction, kind):
    futures, options, calendar, tables = sample(direction)
    equity, trade, status = simulate_day(futures, options, 500000, tables, calendar, 0)
    assert status == "traded"
    assert trade["option_type"] == kind
    assert trade["strike"] == 25000
    assert trade["side"] == "BUY"
    assert trade["entry_time"] == futures.index[20]
    assert trade["exit_time"] == futures.index[22]
    assert trade["exit_reason"] == "target"
    assert trade["gross_pnl"] == 650
    assert equity.iloc[-1] == pytest.approx(500000 + trade["net_pnl"])


def test_missing_held_strike_is_not_replaced():
    futures, options, calendar, tables = sample()
    options.loc[options.time == futures.index[22], "strike_price"] = 25050
    with pytest.raises(ValueError, match="exact option exit"):
        simulate_day(futures, options, 500000, tables, calendar, 0)


def test_one_missing_valuation_minute_is_flagged_without_changing_fills():
    futures, options, calendar, tables = sample()
    options = options.loc[options.time != futures.index[21]]
    _, trade, _ = simulate_day(futures, options, 500000, tables, calendar, 0)
    assert trade["stale_valuation_minutes"] == 1
    assert trade["gross_pnl"] == 650


def test_insufficient_cash_does_not_trade():
    futures, options, calendar, tables = sample()
    equity, trade, status = simulate_day(futures, options, 100, tables, calendar, 0)
    assert trade is None
    assert status == "insufficient premium capital"
    assert (equity == 100).all()


def test_identical_duplicates_allowed_conflicting_duplicates_rejected(tmp_path):
    _, options, _, _ = sample()
    row = options.iloc[:1].copy()
    row["datetime"] = row.time.dt.tz_localize(None).astype(str)
    path = tmp_path / "options.csv"
    pd.concat([row, row]).drop(columns="time").to_csv(path, index=False)
    assert len(load_options(path)) == 1
    second = row.copy()
    second["open"] = 101
    pd.concat([row, second]).drop(columns="time").to_csv(path, index=False)
    with pytest.raises(ValueError, match="Duplicate"):
        load_options(path)
