# 市場五大儀表板

> Oil 看成本、DXY 看資金、VIX 看情緒、Gold 看避險、Yield 看利率。

A static site with two tabs:

- **市場儀表板**: VIX, DXY, WTI, gold and the US 10Y yield placed within their last-1-year range, plus a scenario
  backtester. Built-in scenarios are precomputed; custom scenarios run in the browser.
- **指標相關性**: correlations of the five indicators' daily changes (matrix, 12-month rolling, 20-year percentile).
- **台股估值**: TAIEX against the US 10Y yield. Index = EPS ÷ (10Y + risk premium): an ERP × EPS grid of
  implied levels, the implied ERP at today's close, and a yield-sensitivity table. EPS scenarios (index
  points) live in `valuation.yaml`; the page lets you override EPS, the yield and the ERP range.

Live: <https://macro-dashboard-5io.pages.dev>

## Run locally

Requires Python 3.9+ (with PyYAML) and Node 22+. There are no npm dependencies.

```bash
pip install pyyaml
```

```bash
python fetch.py && node scripts/precompute.mjs && python -m http.server
```

Open <http://localhost:8000>.

```bash
npm test
```

```bash
node scripts/backtest.mjs --scenario scenarios/vix-spike-30.yaml
```

## Layout

```
series.yaml             series registry + the five dashboard cards
fetch.py                Yahoo / FRED → data/ (incremental cache in data/raw/)
engine/                 dependency-free ES modules, shared by Node and the browser
  triggers.js           trigger registry
  scenario.js           episodes → metrics → aggregates and baselines
  correlation.js        correlation matrices and rolling windows
  valuation.js          implied level / implied ERP / valuation grids
scenarios/*.yaml        built-in scenarios
valuation.yaml          EPS scenarios + ERP range for the 台股估值 tab (edit by hand)
scripts/precompute.mjs  writes data/backtests/ and data/correlation.json
scripts/backtest.mjs    CLI for ad-hoc runs (--json, --yaml)
index.html app.js style.css vendor/   front end (ECharts 5.5.1)
tests/                  node:test + Python unittest, frozen fixtures
```

`data/` is generated and git-ignored.

## Adding things

**A series** takes one entry in `series.yaml`:

```yaml
- key: SOX
  name_zh: 費城半導體指數
  short_zh: 費半
  source: yahoo            # yahoo | fred
  symbol: ^SOX
  unit: 點
  format: "#,##0"
  kind: price              # price (moves in %) | level (yields; moves in bp)
  roles: [target, indicator]
  calendar: us             # optional; TAIEX uses tw
```

**A scenario** takes one YAML file in `scenarios/`:

```yaml
id: vix-spike-30
name_zh: VIX 突破 30
since: 20y                 # date, rolling lookback (20y), or null
trigger: {type: above, series: VIX, value: 30, as_point: true}
targets: [SPX, TAIEX]
horizons: [5, 21, 63, 126] # trading days
cooldown: 21
```

Optional fields: `until`, `include_windows`, `exclude_windows`, `anchor` (start/end), `labels`.

**A trigger type** takes one function in `engine/triggers.js` (`(aligned, params) => Episode[]`) plus
entries in `TRIGGERS` and `PARAMS`. Built in: `swing_rise`, `swing_fall`, `rolling_change`, `above`,
`below`, `percentile`, `drawdown`, `cross_ma`, plus the combinators `all`, `any` and `not`.

## Engine rules

- Manual `include_windows` replace any detected episode they overlap.
- A target on the trigger's calendar is aligned on their common dates. A target on another calendar
  (TAIEX) enters on the first trading day on or after the event.
- Baselines cover every target day in the scenario window. `edge` = median − baseline median.
  Results with n < 5 are greyed out.

## Validation

`tests/regression.test.mjs` checks `tnx-rapid-rise` against the reference table (data through 2026-11-25):

| start → end | bp | SPX during | max DD | after 21 / 63 / 126 days |
|---|---|---|---|---|
| 2021-12-03 → 2022-06-14 | +214 | −17.7 | −22.1 | +3.4 / +5.6 / +4.3 |
| 2022-08-01 → 2022-10-24 | +165 | −7.8 | −16.9 | +6.1 / +6.9 / +8.9 |
| 2023-01-18 → 2023-03-02 | +71 | +1.3 | −5.5 | +3.2 / +6.0 / +13.2 |
| 2023-04-05 → 2023-10-19 | +168 | +4.6 | −7.8 | +5.5 / +13.4 / +17.1 |
| 2023-12-27 → 2024-04-25 | +91 | +5.6 | −5.5 | +5.1 / +8.1 / +15.0 |
| 2024-09-16 → 2025-01-13 | +116 | +3.6 | −4.3 | +3.7 / −7.4 / +7.3 |
| 2025-04-04 → 2025-05-21 | +57 | +15.2 | −5.5 | +3.1 / +9.0 / +13.0 |
| 2026-08-04 → 2026-10-05 | +68 | +0.5 | −3.2 | −1.1 / — / — |

`tests/test_summary.py` checks the card summary (min/max/position/zone/headline) against the same date.

## CI and deploy

| Workflow | When | What |
|---|---|---|
| `test.yml` | every pull request | `npm test` |
| `refresh.yml` | weekdays 22:37 UTC, push to `main`, manual, `repository_dispatch` | fetch → precompute → test → build → deploy to Cloudflare Pages |

The deploy needs the repository secrets `CLOUDFLARE_API_TOKEN` (Pages edit) and `CLOUDFLARE_ACCOUNT_ID`.
To trigger it from outside (e.g. Zapier), `POST /repos/{owner}/{repo}/dispatches` with `{"event_type": "refresh"}`.
