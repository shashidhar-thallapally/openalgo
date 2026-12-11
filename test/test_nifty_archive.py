"""Archive integrity and Standard quota regression tests; never contact FYERS."""

from datetime import date, datetime

import duckdb
import httpx
import pandas as pd
import pytest

from backtesting.nifty_archive import archive as a


@pytest.fixture
def manifest(tmp_path):
    state = a.Manifest(tmp_path / "archive", "2025-11-20", "2026-11-19")
    yield state
    state.close()


def candle_response(job, oi=True):
    ts = int(datetime.fromisoformat(job["start"] + "T09:15:00").replace(tzinfo=a.IST).timestamp())
    return {
        "s": "ok",
        "columns": a.CORE + (["open_interest"] if oi else []),
        "candles": [[ts, 100, 110, 90, 105, 200] + ([None] if oi else [])],
    }


class FakeAPI:
    def __init__(self, reply=None):
        self.calls = []
        self.reply = reply

    def fetch(self, operation, params, before_send=None):
        self.calls.append((operation, params))
        if before_send:
            before_send()
        if self.reply:
            return self.reply
        return candle_response({"start": params["range_from"]})


@pytest.mark.parametrize(
    "symbol,expiry,expected",
    [
        ("NSE:NIFTY25NOVFUT", "2025-11-25", "NIFTY25NOV25FUT"),
        ("NSE:NIFTY25NOV25000CE", "2025-11-25", "NIFTY25NOV2525000CE"),
        ("NSE:NIFTY25N1825000PE", "2025-11-18", "NIFTY18NOV2525000PE"),
        ("NSE:NIFTY2610625000CE", "2026-01-06", "NIFTY06JAN2625000CE"),
    ],
)
def test_contract_mapping(symbol, expiry, expected):
    assert a.contract(symbol, expiry)["symbol"] == expected


def test_symbol_mismatch_rejected():
    with pytest.raises(a.ArchiveError):
        a.contract("NSE:NIFTY25N1825000PE", "2025-11-19")


def test_chunks_cover_exact_window():
    chunks = list(a.windows("2025-11-20", "2026-11-19"))
    assert len(chunks) == 4
    days = []
    for start, end in chunks:
        span = pd.date_range(start, end)
        assert len(span) <= 100
        days.extend(span)
    assert len(days) == len(set(days)) == 365


def test_discovery_includes_post_window_expiries_and_resumes(manifest):
    class DiscoveryAPI(FakeAPI):
        def fetch(self, operation, params, before_send=None):
            self.calls.append((operation, params))
            if operation == "expiries":
                return {
                    "s": "ok",
                    "data": {"expiry_dates": {"futures": ["2026-11-24"], "options": []}},
                }
            return {
                "s": "ok",
                "data": {"contracts": {"futures": ["NSE:NIFTY26NOVFUT"], "options": []}},
            }

    api = DiscoveryAPI()

    def active():
        return [a.contract("NSE:NIFTY26DECFUT", "2026-12-29")]

    a.discover(manifest, api, active, date(2026, 11, 25))
    a.discover(manifest, api, active, date(2026, 11, 25))
    assert len(api.calls) == 2
    assert len(manifest.jobs()) == 8
    assert all(j["end"] <= "2026-11-19" for j in manifest.jobs())


def test_normalization_nullable_oi_ist_and_duplicates():
    job = {"start": "2026-01-01", "end": "2026-01-01"}
    response = candle_response(job)
    response["candles"] *= 2
    df = a.normalize(response, job)
    assert len(df) == 1 and df.oi.isna().all()
    assert pd.to_datetime(df.timestamp.iloc[0], unit="s", utc=True).hour == 3


@pytest.mark.parametrize("field,value", [(1, 111), (2, 89), (5, -1), (0, 1)])
def test_invalid_candles_rejected(field, value):
    job = {"start": "2026-01-01", "end": "2026-01-01"}
    response = candle_response(job)
    response["candles"][0][field] = value
    with pytest.raises(a.ArchiveError):
        a.normalize(response, job)


def test_conflicting_duplicates_rejected():
    job = {"start": "2026-01-01", "end": "2026-01-01"}
    response = candle_response(job)
    row = response["candles"][0].copy()
    row[4] = 106
    response["candles"].append(row)
    with pytest.raises(a.ArchiveError):
        a.normalize(response, job)


def test_optional_columns_read_by_name():
    job = {"start": "2026-01-01", "end": "2026-01-01"}
    response = candle_response(job, oi=False)
    response["columns"] += ["delta", "open_interest"]
    response["candles"][0] += [0.5, 123]
    assert a.normalize(response, job).oi.iloc[0] == 123


def test_quota_persists_and_expires(tmp_path):
    clock = [100000.0]

    def sleep(seconds):
        clock[0] += seconds

    path = tmp_path / "quota.db"
    quota = a.Quota(path, "account", lambda: clock[0], sleep)
    for _ in range(10):
        quota.reserve(expired=True)
    quota.close()
    quota = a.Quota(path, "account", lambda: clock[0], sleep)
    try:
        with pytest.raises(a.Paused):
            quota.reserve(expired=True)
        quota.reserve(expired=False)
        clock[0] += 86401
        quota.reserve(expired=True)
    finally:
        quota.close()


def test_prime_quota_does_not_apply_standard_expired_cap(tmp_path):
    clock = [100000.0]

    def sleep(seconds):
        clock[0] += seconds

    quota = a.Quota(tmp_path / "quota.db", "account", lambda: clock[0], sleep, plan="prime")
    try:
        for _ in range(11):
            quota.reserve(expired=True)
        assert quota.db.execute("SELECT count(*) FROM requests").fetchone()[0] == 11
    finally:
        quota.close()


def test_expired_used_respects_calendar_day(tmp_path):
    now = [datetime(2026, 11, 22, 10, tzinfo=a.IST).timestamp()]
    quota = a.Quota(
        tmp_path / "quota.db",
        "account",
        lambda: now[0],
        lambda seconds: now.__setitem__(0, now[0] + seconds),
        day_mode="ist-calendar",
        plan="prime",
    )
    try:
        quota.reserve(expired=True)
        assert quota.expired_used() == 1
        now[0] += 86400
        assert quota.expired_used() == 0
    finally:
        quota.close()


@pytest.mark.parametrize("status", [401, 403, 429, 500])
def test_http_failure_counts_once_without_retry(tmp_path, status):
    quota = a.Quota(tmp_path / "quota.db", "account")
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(status, json={"secret": "do-not-log"})

    client = a.Fyers("id", "secret", quota, httpx.MockTransport(handler))
    try:
        with pytest.raises(a.ArchiveError) as exc:
            client.fetch("expired", {})
        assert "do-not-log" not in str(exc.value)
        assert len(calls) == 1
        assert quota.db.execute("SELECT sum(expired) FROM requests").fetchone()[0] == 1
    finally:
        client.close()
        quota.close()


def test_raw_recovery_avoids_repeat_request(manifest):
    manifest.add(a.contract("NSE:NIFTY25NOVFUT", "2025-11-25"))
    manifest.set("discovery_complete", True)
    job = manifest.jobs()[0]
    raw, _ = manifest.paths(job)
    a.atomic_json(raw, {"operation": "expired", "response": candle_response(job)})
    api = FakeAPI()
    a.download(manifest, api)
    assert not api.calls
    assert manifest.jobs()[0]["status"] == "done"
    a.download(manifest, api)
    assert not api.calls


def test_futures_first_active_route_and_empty_tracking(manifest):
    manifest.add(a.contract("NSE:NIFTY25NOV25000CE", "2025-11-25"))
    manifest.add(a.contract("NSE:NIFTY26NOVFUT", "2026-11-24"))
    manifest.set("discovery_complete", True)
    api = FakeAPI({"s": "no_data", "candles": []})
    a.download(manifest, api, 1, date(2026, 11, 20))
    assert api.calls[0][0] == "active"
    assert api.calls[0][1]["symbol"].endswith("FUT")
    assert api.calls[0][1]["cont_flag"] == 0
    assert manifest.jobs()[0]["status"] == "empty"


def test_corrupt_data_is_reported(manifest):
    manifest.add(a.contract("NSE:NIFTY25NOVFUT", "2025-11-25"))
    manifest.set("discovery_complete", True)
    a.download(manifest, FakeAPI())
    job = manifest.jobs()[0]
    _, parquet = manifest.paths(job)
    frame = pd.read_parquet(parquet)
    frame["high"] = -1
    frame.to_parquet(parquet)
    assert a.report(manifest, verify=True)["validation_failures"] == 1


def test_real_historify_import_is_idempotent_and_backed_up(manifest, tmp_path):
    for symbol in ("NSE:NIFTY25NOVFUT", "NSE:NIFTY25NOV25000CE", "NSE:NIFTY25NOV25000PE"):
        manifest.add(a.contract(symbol, "2025-11-25"))
    manifest.set("discovery_complete", True)
    a.download(manifest, FakeAPI())
    target = tmp_path / "historify.duckdb"
    assert a.import_data(manifest, target) == 3
    assert a.import_data(manifest, target) == 3
    with duckdb.connect(str(target), read_only=True) as db:
        assert db.execute("SELECT count(*) FROM market_data").fetchone()[0] == 3
        assert db.execute("SELECT count(*) FROM symbol_metadata").fetchone()[0] == 3
        assert db.execute("SELECT sum(record_count) FROM data_catalog").fetchone()[0] == 3
        assert db.execute("SELECT sum(oi) FROM market_data").fetchone()[0] == 0
    backups = list(tmp_path.glob("historify.duckdb.*.bak"))
    assert len(backups) == 1
    with duckdb.connect(str(backups[0]), read_only=True) as db:
        assert db.execute("SELECT count(*) FROM market_data").fetchone()[0] == 3
        assert db.execute("SELECT count(*) FROM symbol_metadata").fetchone()[0] == 3
    _, parquet = manifest.paths(manifest.jobs()[0])
    assert pd.read_parquet(parquet).oi.isna().all()


def test_existing_archive_dates_cannot_change(manifest):
    with pytest.raises(a.ArchiveError):
        a.Manifest(manifest.directory, "2025-01-01", "2025-12-31")


def test_monthly_futures_plan_and_reuse(tmp_path):
    from backtesting.nifty_archive.futures import export, prepare

    source = a.Manifest(tmp_path / "source", "2025-12-31", "2026-02-24")
    target = a.Manifest(tmp_path / "target", "2025-12-31", "2026-02-24")
    try:
        source.add(a.contract("NSE:NIFTY26JANFUT", "2026-01-27"))
        source.add(a.contract("NSE:NIFTY26FEBFUT", "2026-02-24"))
        source.add(a.contract("NSE:NIFTY26MARFUT", "2026-03-30"))
        source.add(a.contract("NSE:NIFTY26FEB25000CE", "2026-02-24"))
        for job in source.jobs():
            if job["kind"] != "FUT":
                continue
            _, path = source.paths(job)
            response = candle_response(job)
            if "FEB" in job["symbol"]:
                response["candles"] += candle_response({"start": "2026-01-28"})["candles"]
            frame = a.normalize(response, job)
            frame.to_parquet(path, index=False)
            source.update(job["id"], status="done", rows=len(frame))
        before = [dict(j) for j in source.jobs()]
        prepare(source, target)
        assert [dict(j) for j in source.jobs()] == before
        jobs = target.jobs()
        assert len(jobs) == 2
        assert [(j["start"], j["end"]) for j in jobs] == [
            ("2025-12-31", "2026-01-27"),
            ("2026-01-28", "2026-02-24"),
        ]
        assert all(j["rows"] == 1 and j["attempts"] == 0 for j in jobs)
        prepare(source, target)
        export(target)
        merged = pd.read_parquet(target.directory / "exports/nifty_futures_1m.parquet")
        assert len(merged) == 2 and not merged.timestamp.duplicated().any()
    finally:
        source.close()
        target.close()


def test_futures_reuse_requires_full_request_coverage(tmp_path):
    from backtesting.nifty_archive.futures import prepare

    source = a.Manifest(tmp_path / "source", "2025-11-20", "2026-03-30")
    target = a.Manifest(tmp_path / "target", "2025-11-20", "2026-03-30")
    try:
        source.add(a.contract("NSE:NIFTY26MARFUT", "2026-03-30"))
        # One successful 100-day window doesn't cover the full request period.
        job = source.jobs()[0]
        a.atomic_json(
            source.paths(job)[0], {"operation": "expired", "response": candle_response(job)}
        )
        source.set("discovery_complete", True)
        a.download(source, FakeAPI(), limit=1)
        prepare(source, target)
        assert target.jobs()[0]["status"] == "pending"
    finally:
        source.close()
        target.close()


def test_rollover_archive_rejects_broad_discovery(manifest):
    manifest.set("window_policy", "monthly_front_contract_v1")
    api = FakeAPI()
    with pytest.raises(a.ArchiveError):
        a.discover(manifest, api)
    assert api.calls == []


def test_calendar_quota_preserves_ledger_and_caps_new_day(tmp_path):
    now = [datetime(2026, 11, 20, 21, tzinfo=a.IST).timestamp()]

    def sleep(seconds):
        now[0] += seconds

    path = tmp_path / "requests.sqlite3"
    old = a.Quota(path, "account", lambda: now[0], sleep)
    for _ in range(10):
        old.reserve(expired=True)
    now[0] = datetime(2026, 11, 21, 8, tzinfo=a.IST).timestamp()
    with pytest.raises(a.Paused):
        old.reserve(expired=True)
    old.close()
    today = a.Quota(path, "account", lambda: now[0], sleep, day_mode="ist-calendar")
    try:
        for _ in range(10):
            today.reserve(expired=True)
        with pytest.raises(a.Paused):
            today.reserve(expired=True)
        assert today.db.execute("SELECT count(*) FROM requests").fetchone()[0] == 20
    finally:
        today.close()


def test_cli_prefers_prepared_futures_and_honors_explicit_archive(tmp_path, monkeypatch):
    from backtesting.nifty_archive import cli

    monkeypatch.setattr(cli, "HERE", tmp_path)
    assert cli.resolve_archive("import") == tmp_path / "data"
    futures = tmp_path / "futures_data"
    futures.mkdir()
    (futures / "manifest.sqlite3").touch()
    for command in ("import", "download", "validate", "status"):
        assert cli.resolve_archive(command) == futures
        assert cli.resolve_archive(command, tmp_path / "data") == tmp_path / "data"
    assert cli.resolve_archive("discover") == tmp_path / "data"
