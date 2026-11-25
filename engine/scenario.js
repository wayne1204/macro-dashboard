// Scenario runner: rule tree -> episodes -> per-target metrics -> aggregates.

import {
  fromRows, sliceSeries, alignSeries, ruleSeries, primaryRule,
  indexOnOrAfter, indexOnOrBefore, lowerBound,
} from './series.js';
import { evaluateRule, pointRule } from './triggers.js';
import { describe, maxDrawdown, median } from './stats.js';
import { describeScenario } from './describe.js';

/**
 * @typedef {import('./series.js').Series} Series
 * @typedef {import('./series.js').Rows} Rows
 * @typedef {import('./series.js').SeriesMeta} SeriesMeta
 *
 * @typedef {object} Scenario
 * @property {string} [id]
 * @property {string} [name_zh]
 * @property {string} [description_zh]
 * @property {string|null} [since]   YYYY-MM-DD, or a rolling lookback like "10y" (years before the latest data date)
 * @property {string|null} [until]
 * @property {object} trigger
 * @property {[string, string][]} [include_windows]
 * @property {[string, string][]} [exclude_windows]
 * @property {string[]} [targets]
 * @property {number[]} [horizons]
 * @property {'start'|'end'} [anchor]
 * @property {number} [cooldown]
 * @property {Record<string, string>} [labels]
 */

export const DEFAULTS = { targets: ['SPX'], horizons: [5, 21, 63, 126], anchor: 'end', cooldown: 0 };
const MAX_START_GAP_DAYS = 10; // target must have data within 10 calendar days of the event

/** @param {Scenario} sc */
export function normalizeScenario(sc) {
  return {
    ...sc,
    since: sc.since ?? null,
    until: sc.until ?? null,
    include_windows: sc.include_windows ?? [],
    exclude_windows: sc.exclude_windows ?? [],
    targets: sc.targets?.length ? sc.targets : DEFAULTS.targets,
    horizons: (sc.horizons?.length ? sc.horizons : DEFAULTS.horizons).map(Number),
    anchor: sc.anchor ?? DEFAULTS.anchor,
    cooldown: sc.cooldown ?? DEFAULTS.cooldown,
    labels: sc.labels ?? {},
  };
}

/** @param {Rows|Series} x @returns {Series} */
function asSeries(x) {
  if (!x) return x;
  return Array.isArray(x) ? fromRows(x) : x;
}

/**
 * Resolve a rolling lookback ("10y") against the latest date; dates pass through.
 * @param {string|null} since @param {string} lastDate
 * @returns {string|null}
 */
export function resolveSince(since, lastDate) {
  if (since === null || since === undefined || since === '') return null;
  const m = /^(\d+)y$/.exec(String(since).trim());
  if (!m) return String(since);
  const y = Number(lastDate.slice(0, 4)) - Number(m[1]);
  let d = `${y}${lastDate.slice(4)}`;
  if (d.endsWith('-02-29')) d = `${y}-02-28`;
  return d;
}

const dayDiff = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;

/** Map a date to the first target trading day on or after it (null if no data near). */
function targetIndex(T, date) {
  const i = indexOnOrAfter(T.dates, date);
  if (i < 0 || dayDiff(date, T.dates[i]) > MAX_START_GAP_DAYS) return -1;
  return i;
}

/**
 * Metrics of one target over one episode.
 * @param {Series} T @param {{start: string, end: string, shape: string}} ep
 * @param {number[]} horizons @param {'start'|'end'} anchor
 */
export function targetMetrics(T, ep, horizons, anchor) {
  const si = targetIndex(T, ep.start);
  if (si < 0) return null;
  const ei = ep.shape === 'interval' ? Math.max(si, targetIndex(T, ep.end)) : si;
  const v = T.values, last = v.length - 1;
  const out = { start: T.dates[si], end: T.dates[ei] };
  if (ep.shape === 'interval') {
    out.ret_during = (v[ei] / v[si] - 1) * 100;
    const dd = maxDrawdown(v, si, ei);
    out.maxdd_during = dd.dd;
    out.maxdd_date = T.dates[dd.troughIndex];
  }
  const a = ep.shape === 'interval' && anchor === 'end' ? ei : si;
  out.anchor = T.dates[a];
  for (const h of horizons) {
    if (a + h <= last) {
      out[`ret_after_${h}`] = (v[a + h] / v[a] - 1) * 100;
      out[`maxdd_after_${h}`] = maxDrawdown(v, a, a + h).dd;
    } else {
      out[`ret_after_${h}`] = null;
      out[`maxdd_after_${h}`] = null;
    }
  }
  out.to_now = (v[last] / v[a] - 1) * 100;
  return out;
}

/**
 * Unconditional forward returns for every target day in [from, to].
 * @param {Series} T @param {string} from @param {string} to @param {number} h
 */
export function baselineReturns(T, from, to, h) {
  const a = lowerBound(T.dates, from), b = indexOnOrBefore(T.dates, to);
  const out = [];
  for (let i = a; i <= b && i + h < T.values.length; i++) out.push((T.values[i + h] / T.values[i] - 1) * 100);
  return out;
}

/**
 * The series a target is measured on. A target on the same trading calendar as
 * the trigger series is aligned on the intersection of their (full-history)
 * dates, so "h trading days later" means the same thing for both; a target on
 * another calendar (e.g. TAIEX) keeps its own trading days.
 * @param {Record<string, Series>} full @param {string[]} keys trigger series
 * @param {string} k target @param {Record<string, SeriesMeta>} meta
 * @returns {Series}
 */
export function targetCalendar(full, keys, k, meta) {
  const cal = (key) => meta[key]?.calendar ?? 'us';
  const same = keys.filter((key) => key !== k && cal(key) === cal(k));
  if (!same.length) return full[k];
  const al = alignSeries(Object.fromEntries([[k, full[k]], ...same.map((key) => [key, full[key]])]));
  return { dates: al.dates, values: al.values[k] };
}

/**
 * Run a scenario.
 * @param {Scenario} scenario
 * @param {Record<string, Rows|Series>} store  series by key (full history)
 * @param {Record<string, SeriesMeta>} [meta]  registry info by key (kind/unit/name)
 */
export function runScenario(scenario, store, meta = {}) {
  const sc = normalizeScenario(scenario);
  const keys = [...ruleSeries(sc.trigger)];
  if (!keys.length) throw new Error('trigger references no series');
  const full = {};
  for (const k of [...keys, ...sc.targets]) {
    if (!store[k]) throw new Error(`series ${k} not available`);
    full[k] = asSeries(store[k]);
  }
  // rolling lookback ("10y") counts back from the latest date all trigger series share
  const lastShared = keys.map((k) => full[k].dates[full[k].dates.length - 1]).sort()[0];
  const sinceRel = /^\d+y$/.test(String(sc.since ?? '')) ? String(sc.since) : null;
  sc.since = resolveSince(sc.since, lastShared);
  const al = alignSeries(Object.fromEntries(keys.map((k) => [k, sliceSeries(full[k], sc.since, sc.until)])));
  const n = al.dates.length;
  if (!n) throw new Error('no overlapping data in the scenario window');

  // 1. trigger
  let eps = evaluateRule(al, sc.trigger);
  const isPoint = pointRule(sc.trigger);

  const rawOpen = eps.find((e) => e.open) ?? null; // condition holds on the last date (before cooldown)

  // 2. cooldown (point events)
  if (sc.cooldown > 0) {
    const kept = [];
    for (const e of eps) {
      const prev = kept[kept.length - 1];
      if (e.shape === 'point' && prev && prev.shape === 'point' && e.si - prev.si < sc.cooldown) continue;
      kept.push(e);
    }
    eps = kept;
  }

  // 3. manual windows
  const overlaps = (e, a, b) => !(al.dates[Math.max(e.ei, e.si)] < a || al.dates[e.si] > b);
  for (const [a, b] of sc.exclude_windows) eps = eps.filter((e) => !overlaps(e, String(a), String(b)));
  for (const [a0, b0] of sc.include_windows) {
    const a = String(a0), b = String(b0);
    const si = indexOnOrAfter(al.dates, a), ei = indexOnOrBefore(al.dates, b);
    if (si < 0 || ei < si) continue;
    eps = eps.filter((e) => !overlaps(e, a, b));
    eps.push({ shape: 'interval', si, ei, ui: ei, open: false, manual: true });
  }
  eps.sort((x, y) => x.si - y.si);

  // 4. per-episode metrics
  const prim = primaryRule(sc.trigger);
  const pk = prim?.series ?? keys[0];
  const pv = al.values[pk];
  const level = (meta[pk]?.kind ?? 'price') === 'level';
  const T = Object.fromEntries(sc.targets.map((k) => [k, targetCalendar(full, keys, k, meta)]));
  const episodes = eps.map((e) => {
    const start = al.dates[e.si], end = al.dates[e.ei];
    const vs = pv[e.si], ve = pv[e.ei];
    const ep = {
      start, end, shape: e.shape, days: e.ei - e.si + 1, open: !!e.open,
      manual: !!e.manual, until: al.dates[e.ui] ?? end,
      label: sc.labels[start] ?? null,
      trigger: {
        series: pk, start: vs, end: ve,
        move: e.shape === 'interval' ? (level ? (ve - vs) * 100 : (ve / vs - 1) * 100) : null,
        move_unit: level ? 'bp' : '%',
        // every series the rule uses (combinators: VIX and DXY, ...)
        by_series: Object.fromEntries(keys.map((k) => {
          const lv = (meta[k]?.kind ?? 'price') === 'level';
          const a = al.values[k][e.si], b = al.values[k][e.ei];
          return [k, {
            start: a, end: b,
            move: e.shape === 'interval' ? (lv ? (b - a) * 100 : (b / a - 1) * 100) : null,
            move_unit: lv ? 'bp' : '%',
          }];
        })),
      },
      targets: {},
    };
    for (const k of sc.targets) ep.targets[k] = targetMetrics(T[k], ep, sc.horizons, sc.anchor);
    return ep;
  });

  // 5. aggregates + baselines
  const from = al.dates[0], to = al.dates[n - 1];
  const aggregates = {};
  for (const k of sc.targets) {
    const rows = episodes.map((e) => e.targets[k]).filter(Boolean);
    const agg = { horizons: {} };
    for (const h of sc.horizons) {
      const st = describe(rows.map((r) => r[`ret_after_${h}`]));
      // unconditional: every day of the window, on the target's own calendar
      const base = describe(baselineReturns(full[k], from, to, h));
      const dd = describe(rows.map((r) => r[`maxdd_after_${h}`]));
      agg.horizons[h] = {
        ...st,
        maxdd_median: dd.median,
        baseline: base,
        edge: st.median !== null && base.median !== null ? st.median - base.median : null,
      };
    }
    const iv = rows.filter((r) => r.ret_during !== undefined);
    if (iv.length) {
      const rd = iv.map((r) => r.ret_during);
      agg.during = {
        n: iv.length,
        negative: rd.filter((x) => x < 0).length,
        ...pick(describe(rd), ['mean', 'median', 'hit_rate', 'min', 'max']),
        maxdd_median: median(iv.map((r) => r.maxdd_during)),
        maxdd_worst: Math.min(...iv.map((r) => r.maxdd_during)),
      };
    }
    aggregates[k] = agg;
  }

  // 6. current status
  // Active if the raw condition holds on the last date. Link to that episode, or —
  // when the cooldown swallowed it — to the latest kept episode before it.
  let episode = null;
  if (rawOpen) {
    const rs = al.dates[rawOpen.si];
    episode = episodes.findIndex((e) => e.start === rs && !e.manual);
    if (episode < 0) {
      for (let i = episodes.length - 1; i >= 0; i--) if (episodes[i].start <= rs) { episode = i; break; }
      if (episode < 0) episode = null;
    }
  }
  const current = { date: to, active: !!rawOpen, episode, value: pv[n - 1] };

  return {
    id: sc.id ?? 'custom',
    name_zh: sc.name_zh ?? '自訂情境',
    description_zh: sc.description_zh ?? null,
    summary_zh: describeScenario({ ...sc, since_rel: sinceRel }, meta, episodes.length),
    scenario: scenario,
    shape: isPoint ? 'point' : 'interval',
    trigger_series: pk,
    series_keys: keys,
    window: { start: from, end: to },
    last_date: to,
    episodes,
    aggregates,
    current,
  };
}

function pick(o, ks) { return Object.fromEntries(ks.map((k) => [k, o[k]])); }
