from datetime import date
from types import SimpleNamespace

import pandas as pd
import pytest

from backtesting.NiftyOpeningRangeYear import ContractWindow, combine_equity, load_windows, run_contracts


def test_archive_windows_cover_year_and_expiry_boundaries():
    windows = load_windows()
    assert len(windows) == 13
    assert windows[0].start == date(2025, 11, 20)
    assert windows[-1].end == date(2026, 11, 19)
    jan = next(w for w in windows if w.symbol == "NIFTY27JAN26FUT")
    feb = next(w for w in windows if w.symbol == "NIFTY24FEB26FUT")
    assert jan.end == date(2026, 1, 27)
    assert feb.start == date(2026, 1, 28)


def test_missing_window_is_rejected(tmp_path):
    path = tmp_path / "coverage.csv"
    pd.DataFrame([dict(symbol="NIFTY27JAN26FUT", requested_start="2026-01-02",
                       requested_end="2026-01-27")]).to_csv(path, index=False)
    with pytest.raises(ValueError, match="missing"):
        load_windows(path, "2026-01-01", "2026-01-27")


def test_overlapping_equity_rejected():
    marks = pd.Series([500_000.0], index=pd.to_datetime(["2026-01-02"], utc=True))
    with pytest.raises(ValueError, match="overlap"):
        combine_equity([marks, marks])


def test_capital_carries_and_positions_must_be_flat():
    windows = [ContractWindow("NIFTY27JAN26FUT", date(2026, 1, 27), date(2026, 1, 27)),
               ContractWindow("NIFTY24FEB26FUT", date(2026, 1, 28), date(2026, 1, 28))]
    calls = []

    def runner(strategy, client, **kwargs):
        calls.append((strategy.symbol, kwargs))
        pnl = 1000 if len(calls) == 1 else -500
        return SimpleNamespace(
            final_positions=pd.DataFrame({"quantity_units": [0]}),
            equity=pd.DataFrame({"equity_rupees": [kwargs["capital"] + pnl]},
                                index=pd.to_datetime([kwargs["start"]], utc=True)),
            performance=SimpleNamespace(trades=pd.DataFrame({"net_pnl": [pnl]})),
            trade_list=lambda: pd.DataFrame({"net_pnl": [pnl]}),
            metrics={"max_drawdown": 0}, assumptions=[], warnings=[], manifest={})

    equity, trades, _, contracts, _ = run_contracts(windows, None, None, runner=runner)
    assert [call[1]["capital"] for call in calls] == [500_000, 501_000]
    assert [call[0] for call in calls] == [w.symbol for w in windows]
    assert all(call[1]["product"] == "MIS" for call in calls)
    assert equity.iloc[-1] == 500_500
    assert trades.net_pnl.sum() == contracts.net_pnl.sum() == 500

    def open_runner(*args, **kwargs):
        result = runner(*args, **kwargs)
        result.final_positions.loc[0, "quantity_units"] = 65
        return result

    with pytest.raises(ValueError, match="open position"):
        run_contracts(windows, None, None, runner=open_runner)
