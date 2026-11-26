# 市場五大儀表板 · Five-Indicator Market Dashboard + Scenario Backtester

> Oil 看成本、DXY 看資金、VIX 看情緒、Gold 看避險、Yield 看利率。

A static site with two parts:

1. **五大指標卡片**: VIX, DXY, WTI, gold and the US 10Y yield, each placed inside
   its year-to-date (YTD) min–max range. A headline sentence is generated from the data.
2. **情境回測**: a general scenario backtester. A scenario is something an
   indicator does ("10Y yield rises fast", "VIX crosses 30", "dollar up + VIX up + yields down").
   The engine finds every past episode and measures the target assets during and after each one.
   Built-in scenarios are precomputed. Custom scenarios run **in the browser** with the same
   engine module, so no backend is needed.

## Run locally

```bash
pip install pyyaml
```

```bash
python fetch.py && node scripts/precompute.mjs && python -m http.server
```

Then open <http://localhost:8000>. Requirements: Python 3.9+, Node 22+. There are no npm dependencies.

```bash
npm test                       # engine tests (node:test) + YTD summary tests (unittest)
```

```bash
node scripts/backtest.mjs --scenario scenarios/vix-spike-30.yaml
```

```bash
node scripts/backtest.mjs --trigger rolling_change --series OIL --window 21 --threshold 25 --units pct --as_point true --targets SPX,TAIEX
```

The CLI also accepts `--since --until --horizons --anchor --cooldown`, `--target KEY` (which target the
table shows), `--json` (full result) and `--yaml` (print the scenario).

`fetch.py` options: `--full` (ignore the cache), `--only VIX,SPX`, `--offline` (rebuild the outputs
from `data/raw/` only), `--skip-history`, `--skip-ytd`.

## Layout

```
series.yaml            series registry + the five dashboard cards
fetch.py               download → data/raw (cache) → data/series, data/ytd.json, data/summary.json
engine/                backtest engine: dependency-free ES modules (Node + browser)
  series.js            rows→series, slicing, calendar alignment, date lookup
  triggers.js          trigger registry (pure functions) + UI parameter schema
  scenario.js          runScenario: episodes → per-target metrics → aggregates/baselines
  correlation.js       daily-change correlations: matrices, rolling windows, percentiles
  stats.js describe.js yaml.js
scenarios/*.yaml       the ten built-in scenarios
scripts/precompute.mjs run every scenario → data/backtests/{id}.json + index.json
scripts/backtest.mjs   ad-hoc CLI
scripts/build.sh       assemble dist/ for Cloudflare Pages
index.html app.js style.css vendor/echarts.min.js (ECharts 5.5.1, vendored)
tests/                 node:test suites, Python snapshot test, frozen fixtures
```

`data/` is generated and git-ignored. CI rebuilds it daily.

## Data

| What | Source |
|---|---|
| YTD cards | Yahoo `v8/finance/chart/{symbol}?range=ytd&interval=1d` (`^VIX`, `DX-Y.NYB`, `CL=F`, `GC=F`, `^TNX`) |
| Yahoo history | `…?period1=0&period2={now}&interval=1d` |
| FRED | `fredgraph.csv?id={ID}[&cosd=…]`, one series per request (several at once returns a ZIP) |

- Dates are exchange-local (`timestamp + meta.gmtoffset`). Null closes and FRED blanks (`.` or empty) are dropped.
- "更新時間" is the latest `meta.regularMarketTime`, shown in Asia/Taipei time. The last row can be intraday.
- Requests retry with exponential backoff, and an empty series fails loudly (non-zero exit, no deploy).
  Yahoo gets a browser-like User-Agent. FRED's CDN *rejects* that User-Agent, so FRED gets a plain client one.
- Incremental: `data/raw/*.json` holds the cache. Each run re-downloads the last 14 days and merges by date,
  so re-running is idempotent and intraday rows are replaced by final closes. `TLT` uses adjusted closes;
  when a dividend rebases the history, it is refetched in full.

### Series registry (`series.yaml`)

Adding a series takes one entry and no code changes:

```yaml
  - key: SOX
    name_zh: 費城半導體指數
    source: yahoo          # yahoo | fred
    symbol: ^SOX
    unit: 點
    format: "#,##0"        # "0.00" = 2 decimals
    kind: price            # level (yields/spreads in %, moves shown in bp) | price (moves in %)
    roles: [target, indicator]
    calendar: us           # optional, default us (TAIEX: tw), see "Calendars" below
```

Seeded with VIX, DXY, OIL, GOLD, TNX (FRED `DGS10`), US2Y (`DGS2`), T10Y2Y, SPX (`^GSPC`), NDX, TAIEX, SOX and TLT.

## YTD summary

For each card: `first`, `last`, `min/minDate`, `max/maxDate` (ties go to the earliest date),
`ytd = (last/first − 1)·100` (1 decimal, rounded half up), `pos = round((last − min)/(max − min)·100)`
(50 if flat). Zones: `pos ≥ 80` 接近今年高點, `pos ≤ 20` 接近今年低點, otherwise 今年區間中段. The headline groups
the short names by zone in the order high, low, mid, and omits empty groups.

## Indicator correlation (指標相關性)

`engine/correlation.js` computes correlations of **daily changes** among the five indicators: log returns
for prices, bp changes for the 10Y yield, on their common trading dates. `scripts/precompute.mjs` writes
`data/correlation.json` with:

- correlation matrices over the last 1, 5 and 20 years;
- 252-day (12-month) rolling correlations for all 10 pairs over 20 years, thinned to every 5th day for
  the chart, with the latest point always kept;
- per-pair stats from the daily rolling series: the current value, 3 months ago, 1 year ago, the 20-year
  mean, min and max with their dates, and the current value's percentile within the 20 years.

It has its own page tab, 「指標相關性」 (`?tab=corr`), next to 「市場儀表板」 (the cards and the backtester).
The tab shows a heatmap (with a period switch), a table that flags pairs at a 20-year high or low
(or at or past the 90th/10th percentile), and small-multiple rolling charts.

## Scenarios

```yaml
id: tnx-rapid-rise
name_zh: 10 年期殖利率快速上升
since: 2021-12-01            # search window: a date, a rolling lookback like 10y, or null (all history)
until: null
trigger: {type: swing_rise, series: TNX, reversal: 0.40, min_move: 0.60, units: abs}
include_windows: [[2025-04-04, 2025-05-21], [2026-08-04, 2026-10-05]]
exclude_windows: []
targets: [SPX, TAIEX, NDX]
horizons: [5, 21, 63, 126]   # trading days
anchor: end                  # "after" is measured from the episode start or end
cooldown: 0                  # point events: minimum trading days between events
labels: {2021-12-03: 2022H1 Fed 啟動升息}
```

### Backtest window

The full-history built-ins use `since: 20y`, a **rolling 20-year lookback** counted back from the
latest date all trigger series share. It moves forward with each daily refresh. The two 10Y-yield
scenarios keep `since: 2021-12-01`, which is inside that window. The custom builder's 回測期間 selector
offers 近 20 年 (default), 近 10 年, 近 5 年, 全部歷史 and 自訂開始日. The CLI accepts the same values
(`--since 20y`). Baselines use the same window.

### Triggers

Each trigger is `(alignedSeries, params) => Episode[]` in `engine/triggers.js`. Adding one means
writing one function, adding one `TRIGGERS` entry, and (for the UI) one `PARAMS` entry.

| type | shape | params |
|---|---|---|
| `swing_rise` / `swing_fall` | interval | `reversal`, `min_move`, `units` (abs/pct): zigzag legs |
| `rolling_change` | interval (or point with `as_point`) | `window`, `threshold` (sign = direction, or `direction`), `units`, `min_days` |
| `above` / `below` | interval (or point = crossing day) | `value`, `min_days`, `as_point` |
| `percentile` | point | `mode` trailing/ytd, `window`, `side` low/high, `pct` |
| `drawdown` | point | `pct` below the running peak |
| `cross_ma` | point | `window`, `direction` up/down |
| `all` / `any` | interval, or point if any child is a point | `rules` (or `all: [...]`), `within` N days, `as_point` |
| `not` | interval | `rule` |

Combinators work on daily masks. An interval episode covers start→end; a point event covers the
run of days on which its condition holds. The output is emitted at the first day of each run.

### Metrics and aggregates

- Per episode and target: `ret_during` and `maxdd_during` (with the date of the low) for intervals;
  `ret_after_{h}` and `maxdd_after_{h}` (null until matured); and `to_now`. The trigger's start and end
  values and its move are shown in bp for `level` series and in % for prices.
- Per target and horizon: `n`, `hit_rate`, `mean`, `median`, `min`, `max`, quartiles, the
  **baseline** (the same statistics over every target day in the scenario window), and
  `edge = median − baseline median`. The UI shows `n` everywhere and greys out n < 5.
- `current`: whether the trigger condition (before cooldown) holds on the latest date, plus a link to that episode.

### Rules the engine follows

- **Manual windows win.** `include_windows` are added as interval episodes and **replace** any detected
  episode they overlap. `exclude_windows` drop overlapping episodes. (In `tnx-rapid-rise`, the zigzag finds
  a 2025-10-22 → 2026-10-05 leg on its own; the manual 2026-08-04 window replaces it.)
- **Calendars.** Trigger series are aligned on the intersection of their dates. A target on the *same*
  calendar as the trigger (both `us`) is also aligned on the intersection, so "21 trading days later" means
  the same days for both. For example, the bond market (DGS10) is closed on Columbus Day and Veterans Day
  while stocks trade; with this rule the reference numbers reproduce exactly. A target on *another*
  calendar (TAIEX, `calendar: tw`) keeps its own trading days and is entered on the first trading day
  on or after the event date.
- **Baselines** are unconditional, so they use the target's own calendar.

## Validation (section 5 of the brief)

`tests/regression.test.mjs` runs `scenarios/tnx-rapid-rise.yaml` on frozen fixtures
(`tests/fixtures/`, data through 2026-11-25) and asserts the reference table to within ±0.06:

| start → end | bp | SPX during | max DD | after 21 / 63 / 126 |
|---|---|---|---|---|
| 2021-12-03 → 2022-06-14 | +214 | −17.7 | −22.1 | +3.4 / +5.6 / +4.3 |
| 2022-08-01 → 2022-10-24 | +165 | −7.8 | −16.9 | +6.1 / +6.9 / +8.9 |
| 2023-01-18 → 2023-03-02 | +71 | +1.3 | −5.5 | +3.2 / +6.0 / +13.2 |
| 2023-04-05 → 2023-10-19 | +168 | +4.6 | −7.8 | +5.5 / +13.4 / +17.1 |
| 2023-12-27 → 2024-04-25 | +91 | +5.6 | −5.5 | +5.1 / +8.1 / +15.0 |
| 2024-09-16 → 2025-01-13 | +116 | +3.6 | −4.3 | +3.7 / −7.4 / +7.3 |
| 2025-04-04 → 2025-05-21 | +57 | +15.2 | −5.5 | +3.1 / +9.0 / **+13.0** |
| 2026-08-04 → 2026-10-05 | +68 | +0.5 | −3.2 | −1.1 / — / — |

Summary: 2 of 8 negative, median max DD −5.5%, mean after 1M +3.6%, mean after 3M +6.0%;
baseline medians 1M +1.3%, 3M +3.9%.

`tests/test_summary.py` checks the YTD cards against the 2026-11-25 table. Because the fixture's last row
is intraday, `last` and `pos` get a tolerance (VIX was 31.68 at fetch time vs 31.36 in the reference,
which reads pos 81 instead of 79). With the reference last prices substituted, `pos` and `zone` match exactly.

## UI notes

- The five cards sit on one row at 1100px and wider; below that they use a responsive
  `minmax(250px, 1fr)` grid, down to about 400px (the episode table scrolls horizontally). Numbers are tabular.
- Light and dark mode follow `prefers-color-scheme`. The 「黑色版／白色版」 button in the header overrides
  that choice and remembers it in `localStorage`.
- The backtest chart stacks **one panel per trigger series** (up to three, e.g. VIX and 美元) and the target
  at the bottom, all on a shared time axis, with episodes shaded or marked in every panel. Two y-scales in
  one plot (a dual axis) are easy to misread. The episode table likewise has one column per trigger
  series: its value on the event date, or its move for interval scenarios. The engine stores these in
  `episode.trigger.by_series`.
- The page follows the URL hash, so a pasted scenario link or the back/forward buttons switch scenarios.
- Custom scenarios: the trigger type, series and parameters (defaults per type), up to three rules joined
  with AND/OR (plus "within N days" for AND), the date range, targets, horizons, anchor and cooldown.
  The scenario is stored in the URL hash (`#s=` base64url JSON) and can be downloaded with 「另存 YAML」.
  A built-in's manual windows and labels are kept only while the rules keep the same trigger types and series.

## Tests on pull requests

`.github/workflows/test.yml` runs `npm test` (the `node:test` suites and the Python `unittest`) on every pull
request, so the PR shows a ✓ or ✗ before merging. It needs no network data: the tests use
`tests/fixtures/`, `scenarios/` and `series.yaml`. To block merging on red tests, add a branch protection
rule for `main` (Settings → Branches) that requires the **Tests / test** check.

## Deploy (Cloudflare Pages) and daily refresh

`.github/workflows/refresh.yml` runs at 22:37 UTC on weekdays, on manual dispatch, and on pushes to
`main`. It fetches the data (with the raw cache restored), precomputes, tests, builds `dist/`, and runs
`wrangler pages deploy`.

Setup:

1. Create a Cloudflare Pages project (Direct Upload), named `macro-dashboard` by default, or set the
   repository variable `CF_PAGES_PROJECT`.
2. Add the repository secrets `CLOUDFLARE_API_TOKEN` (with Pages edit permission) and `CLOUDFLARE_ACCOUNT_ID`.
   Without the token, the workflow still refreshes and tests but skips the deploy.
3. To trigger from Zapier (or anything else), send a `POST` to `https://api.github.com/repos/{owner}/{repo}/dispatches`
   with `{"event_type": "refresh"}`, plus a token that has `repo` (or fine-grained Actions write) access.

To build the site manually, run `sh scripts/build.sh`, then deploy `dist/`.
