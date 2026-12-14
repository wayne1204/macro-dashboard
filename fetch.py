#!/usr/bin/env python3
"""市場五大儀表板 — data fetcher.

Downloads and normalizes every series in series.yaml and the five dashboard
indicators' YTD data, then writes:

  data/raw/*.json          raw download cache (incremental refresh)
  data/series/{key}.json   [[date, value], ...] full daily history
  data/series/index.json   the registry + coverage, for the front end
  data/cards.json          last-1-year daily closes of the five indicators
  data/summary.json        1-year min/max/position summary + headline sentence

Idempotent: re-running merges new rows into the cache (the last ~2 weeks are
always re-downloaded, so intraday last rows get replaced by final closes) and
rewrites the outputs deterministically.

Usage:
  python fetch.py                 # incremental refresh of everything
  python fetch.py --full          # ignore the raw cache, download full history
  python fetch.py --only VIX,SPX  # only these history series
  python fetch.py --offline       # rebuild outputs from data/raw only
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
RAW = DATA / "raw"
SERIES_DIR = DATA / "series"

# FRED's CDN rejects browser-like UAs that lack browser headers; use a plain one there.
FRED_UA = "macro-dashboard/1.0 (+https://github.com/; data fetcher)"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
YAHOO_CHART = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv"
TAIPEI = dt.timezone(dt.timedelta(hours=8))
REFETCH_DAYS = 14  # incremental overlap window


class FetchError(RuntimeError):
    pass


# --------------------------------------------------------------------------
# registry
# --------------------------------------------------------------------------

def load_registry(path: Path = ROOT / "series.yaml") -> dict:
    try:
        import yaml  # type: ignore
    except ImportError:  # pragma: no cover
        sys.exit("PyYAML is required: pip install pyyaml")
    with open(path, encoding="utf-8") as f:
        reg = yaml.safe_load(f)
    keys = [s["key"] for s in reg["series"]]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate keys in series.yaml")
    for s in reg["series"]:
        for field in ("key", "name_zh", "source", "symbol", "unit", "format", "kind"):
            if field not in s:
                raise ValueError(f"series {s.get('key')} missing {field}")
        if s["source"] not in ("yahoo", "fred"):
            raise ValueError(f"series {s['key']}: unknown source {s['source']}")
        if s["kind"] not in ("level", "price"):
            raise ValueError(f"series {s['key']}: unknown kind {s['kind']}")
        s.setdefault("roles", ["indicator", "target"])
        s.setdefault("calendar", "us")
    return reg


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

def http_get(url: str, retries: int = 5, ua: str = UA) -> bytes:
    last: Exception | None = None
    for attempt in range(retries):
        req = urllib.request.Request(url, headers={"User-Agent": ua, "Accept": "*/*"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (400, 404):  # not retryable
                break
        except Exception as e:  # network errors, timeouts
            last = e
        wait = 2 ** attempt
        print(f"  retry {attempt + 1}/{retries} in {wait}s ({last})", file=sys.stderr)
        time.sleep(wait)
    raise FetchError(f"GET {url} failed: {last}")


# --------------------------------------------------------------------------
# Yahoo
# --------------------------------------------------------------------------

def parse_yahoo(payload: dict, field: str = "close") -> tuple[list[list], dict]:
    """Return ([[date, value], ...], meta) from a v8 chart payload.

    Dates are exchange-local (timestamp + meta.gmtoffset). Null closes are
    dropped; duplicate dates keep the last row.
    """
    chart = payload.get("chart") or {}
    if chart.get("error"):
        raise FetchError(f"yahoo error: {chart['error']}")
    result = (chart.get("result") or [None])[0]
    if not result:
        raise FetchError("yahoo: empty result")
    meta = result.get("meta", {})
    ts = result.get("timestamp") or []
    ind = result.get("indicators", {})
    if field == "adjclose" and ind.get("adjclose"):
        closes = ind["adjclose"][0].get("adjclose") or []
    else:
        closes = (ind.get("quote") or [{}])[0].get("close") or []
    off = int(meta.get("gmtoffset") or 0)
    by_date: dict[str, float] = {}
    for t, c in zip(ts, closes):
        if c is None or (isinstance(c, float) and math.isnan(c)):
            continue
        d = dt.datetime.fromtimestamp(t + off, dt.timezone.utc).date().isoformat()
        by_date[d] = float(c)
    rows = [[d, by_date[d]] for d in sorted(by_date)]
    keep = {k: meta.get(k) for k in (
        "symbol", "currency", "exchangeTimezoneName", "gmtoffset",
        "regularMarketTime", "regularMarketPrice", "longName", "shortName")}
    return rows, keep


def yahoo_chart(symbol: str, **params) -> dict:
    url = YAHOO_CHART.format(symbol=urllib.parse.quote(symbol, safe="")) + "?" + urllib.parse.urlencode(params)
    return json.loads(http_get(url))


# --------------------------------------------------------------------------
# FRED
# --------------------------------------------------------------------------

def parse_fred_csv(text: str) -> list[list]:
    rows = []
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if not header or len(header) < 2:
        raise FetchError("fred: unexpected CSV header")
    for rec in reader:
        if len(rec) < 2:
            continue
        d, v = rec[0].strip(), rec[1].strip()
        if v in ("", "."):
            continue
        try:
            rows.append([d, float(v)])
        except ValueError:
            continue
    return rows


def fred_csv(series_id: str, cosd: str | None = None) -> list[list]:
    params = {"id": series_id}
    if cosd:
        params["cosd"] = cosd
    raw = http_get(FRED_CSV + "?" + urllib.parse.urlencode(params), ua=FRED_UA)
    if raw[:2] == b"PK":
        raise FetchError("fred returned a ZIP; fetch one series per request")
    return parse_fred_csv(raw.decode("utf-8"))


# --------------------------------------------------------------------------
# cache + history
# --------------------------------------------------------------------------

def raw_path(entry: dict) -> Path:
    safe = "".join(ch if ch.isalnum() else "_" for ch in entry["symbol"])
    suffix = "_adj" if entry.get("field") == "adjclose" else ""
    return RAW / f"{entry['source']}_{safe}{suffix}.json"


def read_json(p: Path, default=None):
    if not p.exists():
        return default
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def write_json(p: Path, obj, compact: bool = False) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        else:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, p)


def merge_rows(old: list[list], new: list[list]) -> list[list]:
    m = {d: v for d, v in old}
    m.update({d: v for d, v in new})
    return [[d, m[d]] for d in sorted(m)]


def fetch_history(entry: dict, full: bool = False, offline: bool = False) -> dict:
    p = raw_path(entry)
    cache = read_json(p, {"rows": [], "meta": {}})
    if offline:
        if not cache["rows"]:
            raise FetchError(f"{entry['key']}: no cached data for offline mode")
        return cache
    rows_old = [] if full else cache["rows"]
    since = None
    if rows_old:
        last = dt.date.fromisoformat(rows_old[-1][0])
        since = last - dt.timedelta(days=REFETCH_DAYS)
    if entry["source"] == "yahoo":
        now = int(time.time())
        p1 = 0 if since is None else int(dt.datetime(since.year, since.month, since.day, tzinfo=dt.timezone.utc).timestamp())
        rows, meta = parse_yahoo(
            yahoo_chart(entry["symbol"], period1=p1, period2=now, interval="1d", events="div,splits"),
            entry.get("field", "close"))
    else:
        rows = fred_csv(entry["symbol"], since.isoformat() if since else None)
        meta = {"symbol": entry["symbol"], "source": "FRED"}
    if not rows and not rows_old:
        raise FetchError(f"{entry['key']} ({entry['symbol']}): empty series")
    if entry.get("field") == "adjclose" and rows_old:
        # adjusted closes are rebased on every dividend; a partial refresh
        # cannot be merged safely, so refetch everything in that case.
        if abs(rows_old[-1][1] - dict(rows).get(rows_old[-1][0], rows_old[-1][1])) > 1e-6:
            return fetch_history(entry, full=True)
    merged = merge_rows(rows_old, rows)
    out = {"meta": meta, "rows": merged, "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")}
    write_json(p, out, compact=True)
    return out


# --------------------------------------------------------------------------
# YTD summary (pure functions; tested in tests/test_summary.py)
# --------------------------------------------------------------------------

INTERPRETATIONS = {
    "VIX": {"high": "市場緊張，避險需求升溫", "mid": "情緒處於中間", "low": "情緒平穩，資金願意承擔風險"},
    "DXY": {"high": "美元偏強，全球資金偏緊，新興市場和原物料受壓", "mid": "美元強弱居中",
            "low": "美元偏弱，資金較願意流向美國以外的市場"},
    "OIL": {"high": "油價偏高，留意成本和通膨壓力", "mid": "油價在近一年區間中段", "low": "油價偏低，留意需求轉弱的疑慮"},
    "GOLD": {"high": "金價偏高，避險買盤積極", "mid": "金價在近一年區間中段",
             "low": "金價接近一年低點，避險需求退潮或資金被迫賣出"},
    "TNX": {"high": "資金成本偏高，股市估值承壓", "mid": "殖利率在近一年區間中段", "low": "資金成本下降，對股市偏有利"},
}
ZONE_ZH = {"high": "接近一年高點", "low": "接近一年低點", "mid": "一年區間中段"}
HEADLINE_ZH = {"high": "接近一年高點", "low": "接近一年低點", "mid": "在一年區間中段"}


def round_half_up(x: float, nd: int = 0) -> float:
    q = 10 ** nd
    y = round(abs(x) * q, 6)  # snap float noise (4.5499999 -> 4.55) before rounding half up
    return math.copysign(math.floor(y + 0.5) / q, x)


def zone_of(pos: int) -> str:
    if pos >= 80:
        return "high"
    if pos <= 20:
        return "low"
    return "mid"


def summarize_rows(rows: list[list]) -> dict:
    """rows: [[date, close], ...] (any order). Returns the YTD stats."""
    rows = sorted((r for r in rows if r[1] is not None), key=lambda r: r[0])
    if not rows:
        raise ValueError("no rows")
    first_d, first = rows[0]
    last_d, last = rows[-1]
    # ties resolve to the earliest date (rows are date-sorted; min/max are stable)
    min_d, mn = min(rows, key=lambda r: r[1])
    max_d, mx = max(rows, key=lambda r: r[1])
    pos = 50 if mx == mn else int(round_half_up((last - mn) / (mx - mn) * 100))
    z = zone_of(pos)
    return {
        "first": first, "firstDate": first_d,
        "last": last, "lastDate": last_d,
        "min": mn, "minDate": min_d,
        "max": mx, "maxDate": max_d,
        "chg": round_half_up((last / first - 1) * 100, 1),  # % change over the window
        "pos": pos, "zone": z, "zone_zh": ZONE_ZH[z],
    }


def headline(items: list[dict]) -> str:
    """items: [{'short_zh':..., 'zone':...}, ...] in card order."""
    parts = []
    for z in ("high", "low", "mid"):
        names = [i["short_zh"] for i in items if i["zone"] == z]
        if names:
            parts.append(f"{'、'.join(names)} {HEADLINE_ZH[z]}")
    return "目前 " + "；".join(parts) + "。" if parts else ""


def taipei_time(ts: int | None) -> str | None:
    if not ts:
        return None
    return dt.datetime.fromtimestamp(ts, TAIPEI).strftime("%Y/%m/%d %H:%M")


def build_summary(cards_data: dict, dashboard: list[dict]) -> dict:
    cards = []
    for d in dashboard:
        y = cards_data[d["key"]]
        s = summarize_rows(y["rows"])
        s.update({
            "key": d["key"], "name_zh": d["name_zh"], "short_zh": d["short_zh"],
            "look_zh": d["look_zh"], "unit": d["unit"], "decimals": d["decimals"],
            "interpretation_zh": INTERPRETATIONS[d["key"]][s["zone"]],
            "marketTime": y["meta"].get("regularMarketTime"),
            "marketTime_tw": taipei_time(y["meta"].get("regularMarketTime")),
        })
        cards.append(s)
    latest = max((c["marketTime"] or 0) for c in cards) or None
    return {
        "window": "1y",
        "updated": latest,
        "updated_tw": taipei_time(latest),
        "headline_zh": headline(cards),
        "indicators": cards,
    }


def fetch_cards(dashboard: list[dict], offline: bool = False) -> dict:
    """Last 1 year of daily closes for the five cards (Yahoo range=1y)."""
    p = DATA / "cards.json"
    if offline:
        data = read_json(p)
        if not data:
            raise FetchError("no data/cards.json for offline mode")
        return data
    out = {}
    for d in dashboard:
        print(f"1y   {d['key']:6s} {d['symbol']}")
        rows, meta = parse_yahoo(yahoo_chart(d["symbol"], range="1y", interval="1d"))
        if rows:
            cutoff = (dt.date.fromisoformat(rows[-1][0]) - dt.timedelta(days=365)).isoformat()
            rows = [r for r in rows if r[0] > cutoff]
        if not rows:
            raise FetchError(f"1y {d['key']} ({d['symbol']}): empty series")
        out[d["key"]] = {"symbol": d["symbol"], "meta": meta, "rows": rows}
    write_json(p, out)
    return out


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--full", action="store_true", help="ignore raw cache, download full history")
    ap.add_argument("--only", help="comma-separated history keys to refresh")
    ap.add_argument("--offline", action="store_true", help="rebuild outputs from cache only")
    ap.add_argument("--skip-history", action="store_true")
    ap.add_argument("--skip-cards", action="store_true")
    args = ap.parse_args(argv)

    reg = load_registry()
    only = set(args.only.split(",")) if args.only else None
    failures = []
    index = []
    for entry in reg["series"]:
        key = entry["key"]
        out_p = SERIES_DIR / f"{key}.json"
        if not args.skip_history and (only is None or key in only):
            print(f"hist {key:6s} {entry['source']}:{entry['symbol']}")
            try:
                h = fetch_history(entry, full=args.full, offline=args.offline)
                write_json(out_p, h["rows"], compact=True)
            except FetchError as e:
                print(f"  !! {e}", file=sys.stderr)
                failures.append(key)
        rows = read_json(out_p, [])
        info = {k: entry.get(k) for k in ("key", "name_zh", "short_zh", "source", "symbol", "unit", "format", "kind", "roles", "calendar")}
        info.update({"first": rows[0][0] if rows else None, "last": rows[-1][0] if rows else None, "n": len(rows)})
        index.append(info)
    write_json(SERIES_DIR / "index.json", {"series": index})

    if not args.skip_cards:
        cards = fetch_cards(reg["dashboard"], offline=args.offline)
        summary = build_summary(cards, reg["dashboard"])
        write_json(DATA / "summary.json", summary)
        print(summary["headline_zh"])
        for c in summary["indicators"]:
            print(f"  {c['key']:5s} last {c['last']:.2f} min {c['min']:.2f} ({c['minDate']}) "
                  f"max {c['max']:.2f} ({c['maxDate']}) pos {c['pos']} {c['zone']}")
    if failures:
        print(f"FAILED: {', '.join(failures)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
