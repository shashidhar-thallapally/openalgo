"""Read-only NIFTY and SENSEX five-second options archive.

Combine samples before resampling. The data folder comes from HISTORICAL_DATA_DIR
(holding NIFTY_Historical and SENSEX_Historical); PREMIUM_OPTIONS_ARCHIVE still
overrides the NIFTY options folder for older setups.
"""
import csv
import gzip
import math
import os
import re
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_BASE = r"D:\Trading\Historical Data"
INDEXES = ("NIFTY", "SENSEX")
SPOT_PREFIX = {"NIFTY": "NIFTY50-INDEX", "SENSEX": "SENSEX-INDEX"}
MARKET_OPEN = 9 * 3600 + 15 * 60
FILE_RANGE = r"_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})_5S\.csv\.gz"


class ArchiveMissing(FileNotFoundError):
    """No archive data for the request; carries the nearest strikes that exist."""

    def __init__(self, message, nearest=None):
        super().__init__(message)
        self.nearest = nearest or {}


def data_root():
    return Path(os.environ.get("HISTORICAL_DATA_DIR") or DEFAULT_BASE)


def check_index(index):
    if index not in INDEXES:
        raise ValueError("The local archive supports NIFTY and SENSEX only")
    return index


def archive_root(index="NIFTY"):
    check_index(index)
    legacy = os.environ.get("PREMIUM_OPTIONS_ARCHIVE")
    if legacy and index == "NIFTY":
        return Path(legacy).resolve()
    return (data_root() / f"{index}_Historical" / "Options").resolve()


def parse_contract(symbol):
    match = re.fullmatch(r"(NIFTY|SENSEX)(\d{2}[A-Z]{3}\d{2})(\d+)(CE|PE)", symbol)
    if not match:
        raise ValueError("The local archive supports NIFTY and SENSEX option contracts only")
    return match[1], datetime.strptime(match[2], "%d%b%y").date(), match[3], match[4]


def contract(symbol):
    _, expiry, strike, kind = parse_contract(symbol)
    return expiry, strike, kind


def expiry_prefixes(expiry):
    """File symbols use monthly YYMMM or weekly YY{1..9,O,N,D}DD."""
    return (expiry.strftime("%y%b").upper(),
            expiry.strftime("%y") + "123456789OND"[expiry.month - 1] + expiry.strftime("%d"))


def _expiry_folder(index, expiry):
    root = archive_root(index)
    folder = (root / expiry.isoformat()).resolve()
    if not folder.is_relative_to(root):
        raise ValueError("Invalid archive directory")
    return folder


def files_for(symbol):
    index, expiry, strike, kind = parse_contract(symbol)
    root = archive_root(index)
    folder = (root / expiry.isoformat()).resolve()
    if not folder.is_relative_to(root):
        raise ValueError("Invalid archive directory")
    # Files use either monthly YYMMM or weekly YY{1..9,O,N,D}DD symbols.
    prefixes = expiry_prefixes(expiry)
    return sorted(p for p in folder.glob("*_5S.csv.gz")
                  if p.resolve().is_relative_to(root)
                  and any(p.name.startswith(f"{index}{prefix}{strike}{kind}_") for prefix in prefixes))


def search_contracts(query, expiry=None, limit=50, index="NIFTY"):
    root = archive_root(index)
    if not root.is_dir():
        return []
    if expiry:
        dates = [datetime.strptime(expiry, "%Y-%m-%d").date()]
    else:
        match = re.search(r"\d{2}[A-Z]{3}\d{2}", query.upper())
        if match:
            dates = [datetime.strptime(match[0], "%d%b%y").date()]
        else:
            dates = sorted((datetime.strptime(p.name, "%Y-%m-%d").date()
                            for p in root.iterdir() if p.is_dir()
                            and re.fullmatch(r"\d{4}-\d{2}-\d{2}", p.name)), reverse=True)[:8]
    rows = {}
    words = query.upper().split()
    for day in dates:
        folder = (root / day.isoformat()).resolve()
        if not folder.is_relative_to(root):
            continue
        prefixes = expiry_prefixes(day)
        for path in sorted(folder.glob("*_5S.csv.gz")):
            for prefix in prefixes:
                match = re.match(rf"{index}{prefix}(\d+)(CE|PE)_", path.name)
                if not match:
                    continue
                symbol = f"{index}{day.strftime('%d%b%y').upper()}{match[1]}{match[2]}"
                if all(word in symbol for word in words):
                    rows[symbol] = {"symbol": symbol, "exchange": "NFO" if index == "NIFTY" else "BFO",
                                    "name": symbol + " (5s archive)"}
                break
        if len(rows) >= limit:
            break
    return list(rows.values())[:limit]


@lru_cache(maxsize=8)
def _read_files(signatures):
    rows = {}
    for filename, _mtime, _size in signatures:
        with gzip.open(filename, "rt", newline="") as stream:
            for row in csv.DictReader(stream):
                stamp = int(row["timestamp"])
                values = tuple(float(row[key]) for key in ("open", "high", "low", "close", "volume"))
                if stamp % 5 or not all(math.isfinite(x) for x in values):
                    raise ValueError("Invalid five-second archive row")
                if stamp in rows and rows[stamp] != values:
                    raise ValueError("Conflicting overlapping archive rows")
                rows[stamp] = values
    return rows


def read_contract(symbol):
    files = files_for(symbol)
    if not files:
        raise FileNotFoundError(f"No five-second archive files for {symbol}")
    return _read_files(tuple((str(p), p.stat().st_mtime_ns, p.stat().st_size) for p in files))


def combined_history(ce, pe, interval, start, end):
    ce_index, ce_expiry, _, ce_kind = parse_contract(ce)
    pe_index, pe_expiry, _, pe_kind = parse_contract(pe)
    if ce_kind != "CE" or pe_kind != "PE" or ce_expiry != pe_expiry or ce_index != pe_index:
        raise ValueError("Choose CE and PE contracts with the same expiry")
    if not math.isfinite(start) or not math.isfinite(end) or end <= start or end - start > 366 * 86400:
        raise ValueError("Request a valid history window of at most one year")
    match = re.fullmatch(r"([1-9]\d*)(s|m|h)", interval)
    seconds = int(match[1]) * {"s": 1, "m": 60, "h": 3600}[match[2]] if match else None
    if seconds is not None and (seconds < 5 or seconds % 5 or seconds > 86400):
        raise ValueError("Archive intervals must be multiples of five seconds, up to one day")
    if seconds is None and interval not in ("D", "1d", "1D", "W", "1w", "M", "1M"):
        raise ValueError("Unsupported archive interval")
    calls, puts = read_contract(ce), read_contract(pe)
    output = {}
    paired = 0
    # Keep every aligned 5s opening and closing sample. Independent CE/PE
    # extrema cannot identify the actual combined extrema inside those 5s.
    for stamp in sorted(calls.keys() & puts.keys()):
        when = datetime.fromtimestamp(stamp, IST)
        midnight = when.replace(hour=0, minute=0, second=0, microsecond=0)
        if seconds is not None:
            anchor = int(midnight.timestamp()) + 9 * 3600 + 15 * 60
            bucket = anchor + (stamp - anchor) // seconds * seconds
        elif interval in ("W", "1w"):
            bucket = int((midnight - timedelta(days=midnight.weekday())).timestamp())
        elif interval in ("M", "1M"):
            bucket = int(midnight.replace(day=1).timestamp())
        else:
            bucket = int(midnight.timestamp())
        if not start <= bucket < end:
            continue
        a, b = calls[stamp], puts[stamp]
        opening, closing = a[0] + b[0], a[3] + b[3]
        high, low = max(opening, closing), min(opening, closing)
        bar = output.get(bucket)
        if bar is None:
            output[bucket] = {"time": bucket, "open": opening, "high": high,
                              "low": low, "close": closing, "volume": a[4] + b[4]}
        else:
            bar.update(high=max(bar["high"], high), low=min(bar["low"], low),
                       close=closing, volume=bar["volume"] + a[4] + b[4])
        paired += 1
    return {"bars": [{k: round(v, 6) if k != "time" else v for k, v in bar.items()}
                     for bar in output.values()], "source": "local-5s-archive", "sample_seconds": 5,
            "paired_samples": paired, "extrema": "paired-open-close-samples"}


def _parse_day(value):
    try:
        return datetime.strptime(str(value), "%Y-%m-%d").date()
    except ValueError as error:
        raise ValueError("Choose a valid trading day (YYYY-MM-DD)") from error


def _strikes_for_day(index, expiry, day):
    """Strikes with a five-second file covering the day, as {"CE": set, "PE": set}."""
    found = {"CE": set(), "PE": set()}
    folder = _expiry_folder(index, expiry)
    if not folder.is_dir():
        return found
    pattern = re.compile(rf"{index}(?:{'|'.join(expiry_prefixes(expiry))})(\d+)(CE|PE){FILE_RANGE}")
    for name in os.listdir(folder):
        match = pattern.fullmatch(name)
        if match and match[3] <= day.isoformat() <= match[4]:
            found[match[2]].add(int(match[1]))
    return found


def list_expiries(index, day, limit=6):
    """Expiry folders on or after the day, nearest first, flagged when they hold that day."""
    day = _parse_day(day)
    root = archive_root(index)
    if not root.is_dir():
        return []
    dates = sorted(d for d in (_folder_date(p) for p in root.iterdir() if p.is_dir())
                   if d and d >= day)
    rows = []
    for expiry in dates:
        strikes = _strikes_for_day(index, expiry, day)
        rows.append({"expiry": expiry.isoformat(), "has_data": bool(strikes["CE"] & strikes["PE"])})
        if len(rows) >= limit:
            break
    return rows


def _folder_date(path):
    try:
        return datetime.strptime(path.name, "%Y-%m-%d").date()
    except ValueError:
        return None


def list_strikes(index, expiry, day):
    day, expiry = _parse_day(day), _parse_day(expiry)
    found = _strikes_for_day(index, expiry, day)
    return {"ce": sorted(found["CE"]), "pe": sorted(found["PE"]),
            "both": sorted(found["CE"] & found["PE"]), "spot": spot_open(index, day)}


def spot_open(index, day):
    """Index price at the 09:15 open, or None when no spot file covers the day."""
    try:
        folder = (data_root() / f"{index}_Historical" / "Spot").resolve()
        prefix = SPOT_PREFIX[index]
        iso = day.isoformat()
        start = int(datetime(day.year, day.month, day.day, tzinfo=IST).timestamp()) + MARKET_OPEN
        for path in sorted(folder.glob(f"{prefix}_*")):
            match = re.fullmatch(rf"{prefix}_(\d{{4}}-\d{{2}}-\d{{2}})_(\d{{4}}-\d{{2}}-\d{{2}})_(5S|1)\.csv\.gz", path.name)
            if not match or not match[1] <= iso <= match[2]:
                continue
            with gzip.open(path, "rt", newline="") as stream:
                for row in csv.DictReader(stream):
                    if int(row["timestamp"]) >= start:
                        return float(row["open"]) if int(row["timestamp"]) < start + 3600 else None
    except (OSError, ValueError, KeyError):
        return None
    return None


def day_history(index, day, expiry, ce_strike, pe_strike, interval):
    """Combined CE + PE premium for one trading day, from the five-second archive."""
    check_index(index)
    day, expiry = _parse_day(day), _parse_day(expiry)
    if expiry < day:
        raise ValueError("The expiry cannot be before the trading day")
    ce_strike, pe_strike = int(ce_strike), int(pe_strike)
    found = _strikes_for_day(index, expiry, day)
    missing = [kind for kind, strike in (("CE", ce_strike), ("PE", pe_strike)) if strike not in found[kind]]
    if missing:
        nearest = {kind: sorted(found[kind], key=lambda s, t=strike: abs(s - t))[:5]
                   for kind, strike in (("CE", ce_strike), ("PE", pe_strike)) if kind in missing}
        raise ArchiveMissing(f"No {index} data for {' and '.join(missing)} on {day.isoformat()} "
                             f"(expiry {expiry.isoformat()}) at the chosen strike.", nearest)
    code = expiry.strftime("%d%b%y").upper()
    start = datetime(day.year, day.month, day.day, tzinfo=IST).timestamp()
    result = combined_history(f"{index}{code}{ce_strike}CE", f"{index}{code}{pe_strike}PE",
                              interval, start, start + 86400)
    result.update(index=index, day=day.isoformat(), expiry=expiry.isoformat())
    return result
