from pathlib import Path

import pandas as pd

from backtesting.nifty_archive.options import complete_file, option_day


def write_chain(path: Path, start="09:15", end="15:29"):
    day = option_day(path)
    rows = []
    for stamp in pd.date_range(f"{day} {start}", f"{day} {end}", freq="1min"):
        for offset in range(-10, 11):
            for kind in ("CALL", "PUT"):
                rows.append((stamp, f"ATM{offset:+d}" if offset else "ATM", kind))
    pd.DataFrame(rows, columns=["datetime", "strike_label", "option_type"]).to_csv(
        path, index=False
    )


def test_complete_file_requires_every_market_minute_and_42_contracts(tmp_path):
    path = tmp_path / "NIFTY_2026-01-02_1m.csv"
    write_chain(path)
    assert complete_file(path)
    frame = pd.read_csv(path)
    frame.iloc[:-1].to_csv(path, index=False)
    assert not complete_file(path)


def test_incomplete_edges_are_rejected(tmp_path):
    path = tmp_path / "NIFTY_2026-01-02_1m.csv"
    write_chain(path, start="09:19")
    assert not complete_file(path)
