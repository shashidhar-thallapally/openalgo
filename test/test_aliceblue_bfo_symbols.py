"""AliceBlue BFO contracts are stored under OpenAlgo's symbol format.

AliceBlue's BFO file writes the contract out in words ("SENSEX 31st DEC 64600
CE", with the year only on later ones), so the symbol is built from the
underlying, expiry and strike columns. Rows are copied from the file of
2026-12-24.
"""

from pathlib import Path

import pytest

from broker.aliceblue.database.master_contract_db import process_aliceblue_bfo_csv

HEADER = (
    "Exch,Exchange Segment,Symbol,Token,Instrument Type,Option Type,Strike Price,"
    "Instrument Name,Trading Symbol,Formatted Ins Name,Expiry Date,Lot Size,Tick Size,pdc"
)
ROWS = [
    "BFO,bse_fo,SENSEX,1163919,IO,CE,64600,SENSEX,SENSEX26DEC64600CE,"
    "SENSEX 31st DEC 64600 CE,2026-12-31,20,0.05,18453.75",
    "BFO,bse_fo,SENSEX,1163920,IO,PE,75800,SENSEX,SENSEX27JAN75800PE,"
    "SENSEX 14th JAN27 75800 PE,2027-01-14,20,0.05,",
    "BFO,bse_fo,CANBK,1160705,SO,CE,112,CANB,CANBK26DEC112CE,"
    "CANBK 31st DEC 112 CE,2026-12-31,6750,0.05,",
    "BFO,bse_fo,CANBK,1145689,SO,CE,112,CANB,CANBK26DEC112.5CE,"
    "CANBK 31st DEC 112.5 CE,2026-12-31,6750,0.05,",
    "BFO,bse_fo,CANBK,1145690,SO,CE,115,CANB,CANBK26DEC115CE,"
    "CANBK 31st DEC CE,2026-12-31,6750,0.05,",
    "BFO,bse_fo,APLAPOLLO,1150671,SF,,0,AATL,APLAPOLLO26DECFUT,"
    "APLAPOLLO 31st DEC FUT,2026-12-31,350,0.05,",
]


@pytest.fixture
def contracts(tmp_path: Path) -> dict[str, dict[str, object]]:
    """The processed rows by broker symbol."""
    (tmp_path / "BFO.csv").write_text("\n".join([HEADER, *ROWS]), encoding="utf-8")
    frame = process_aliceblue_bfo_csv(str(tmp_path))
    return {row["brsymbol"]: row for row in frame.to_dict(orient="records")}


@pytest.mark.parametrize(
    ("brsymbol", "symbol", "expiry", "kind"),
    [
        ("SENSEX26DEC64600CE", "SENSEX31DEC2664600CE", "31-DEC-26", "CE"),
        ("SENSEX27JAN75800PE", "SENSEX14JAN2775800PE", "14-JAN-27", "PE"),
        ("CANBK26DEC112CE", "CANBK31DEC26112CE", "31-DEC-26", "CE"),
        ("APLAPOLLO26DECFUT", "APLAPOLLO31DEC26FUT", "31-DEC-26", "FUT"),
    ],
)
def test_bfo_contract_is_named_in_openalgo_format(
    contracts: dict[str, dict[str, object]], brsymbol: str, symbol: str, expiry: str, kind: str
) -> None:
    """Options and futures carry the full expiry, year included."""
    row = contracts[brsymbol]
    assert row["symbol"] == symbol
    assert row["expiry"] == expiry
    assert row["instrumenttype"] == kind


def test_half_strike_keeps_its_own_symbol_and_strike(
    contracts: dict[str, dict[str, object]],
) -> None:
    """The file's strike column says 112 for both, so 112.5 must not become 112."""
    assert contracts["CANBK26DEC112.5CE"]["symbol"] == "CANBK31DEC26112.5CE"
    assert contracts["CANBK26DEC112.5CE"]["strike"] == 112.5
    assert contracts["CANBK26DEC112CE"]["strike"] == 112


def test_option_without_a_readable_strike_is_left_out(
    contracts: dict[str, dict[str, object]],
) -> None:
    """A guessed strike could send an order to another contract."""
    assert "CANBK26DEC115CE" not in contracts
