// Correlation analysis of daily changes: static matrices and rolling windows.
// Prices use log returns; `level` series (yields, in %) use changes in bp.

import { alignSeries, fromRows } from './series.js';

/**
 * Daily changes of one series.
 * @param {import('./series.js').Series} s @param {'level'|'price'} kind
 * @returns {import('./series.js').Series} dates = the later day of each pair
 */
export function dailyChanges(s, kind = 'price') {
  const dates = [], values = [];
  for (let i = 1; i < s.values.length; i++) {
    const a = s.values[i - 1], b = s.values[i];
    const c = kind === 'level' ? (b - a) * 100 : a > 0 && b > 0 ? Math.log(b / a) : NaN;
    if (Number.isFinite(c)) { dates.push(s.dates[i]); values.push(c); }
  }
  return { dates, values };
}

/**
 * Pearson correlation of two equal-length arrays.
 * @param {number[]} x @param {number[]} y
 */
export function pearson(x, y) {
  const n = x.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; }
  mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx, dy = y[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/**
 * Rolling Pearson correlation over `window` observations (running sums, O(n)).
 * out[i] is the correlation of x[i-window+1..i], y[...]; null before the first full window.
 * @param {number[]} x @param {number[]} y @param {number} window
 * @returns {(number|null)[]}
 */
export function rollingCorrelation(x, y, window) {
  const n = x.length, out = new Array(n).fill(null);
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += x[i]; sy += y[i]; sxx += x[i] * x[i]; syy += y[i] * y[i]; sxy += x[i] * y[i];
    if (i >= window) {
      const a = x[i - window], b = y[i - window];
      sx -= a; sy -= b; sxx -= a * a; syy -= b * b; sxy -= a * b;
    }
    if (i >= window - 1) {
      const cov = sxy - (sx * sy) / window;
      const vx = sxx - (sx * sx) / window, vy = syy - (sy * sy) / window;
      out[i] = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
    }
  }
  return out;
}

/**
 * Aligned daily changes of several series (intersection of trading dates;
 * changes are taken between consecutive common dates).
 * @param {Record<string, import('./series.js').Rows|import('./series.js').Series>} store
 * @param {string[]} keys @param {Record<string, {kind?: string}>} meta
 */
export function alignedChanges(store, keys, meta = {}) {
  const al = alignSeries(Object.fromEntries(keys.map((k) => [k, Array.isArray(store[k]) ? fromRows(store[k]) : store[k]])));
  const ch = Object.fromEntries(keys.map((k) => [k, dailyChanges({ dates: al.dates, values: al.values[k] }, meta[k]?.kind ?? 'price')]));
  // drop days where any series has no valid change (e.g. a non-positive price)
  const common = alignSeries(ch);
  return common;
}

/**
 * Full correlation analysis for a set of series.
 * @param {Record<string, any>} store series by key
 * @param {string[]} keys
 * @param {Record<string, {kind?: string}>} meta
 * @param {{window?: number, years?: number[], historyYears?: number, sampleEvery?: number}} [opt]
 */
export function correlationAnalysis(store, keys, meta = {}, opt = {}) {
  const window = opt.window ?? 252;
  const years = opt.years ?? [1, 5, 20];
  const historyYears = opt.historyYears ?? 20;
  const every = opt.sampleEvery ?? 5;
  const ch = alignedChanges(store, keys, meta);
  const last = ch.dates[ch.dates.length - 1];
  const yearsBack = (y) => `${Number(last.slice(0, 4)) - y}${last.slice(4)}`;

  const pairs = [];
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) pairs.push([keys[i], keys[j]]);

  // static matrices
  const matrices = {};
  for (const y of years) {
    const from = yearsBack(y);
    const a = ch.dates.findIndex((d) => d > from);
    const m = keys.map((ki) => keys.map((kj) => (ki === kj ? 1 : pearson(ch.values[ki].slice(a), ch.values[kj].slice(a)))));
    matrices[`${y}y`] = { from: ch.dates[a], to: last, n: ch.dates.length - a, matrix: m };
  }

  // rolling correlations over the history window
  const hFrom = yearsBack(historyYears);
  const start = ch.dates.findIndex((d) => d > hFrom);
  const dates = ch.dates.slice(start);
  const rolling = {};
  const stats = {};
  for (const [a, b] of pairs) {
    const id = `${a}/${b}`;
    const r = rollingCorrelation(ch.values[a], ch.values[b], window).slice(start);
    const valid = r.filter((v) => v !== null);
    const now = r[r.length - 1];
    const back = (n) => r[Math.max(0, r.length - 1 - n)];
    let mn = Infinity, mx = -Infinity, mnI = -1, mxI = -1;
    r.forEach((v, i) => { if (v === null) return; if (v < mn) { mn = v; mnI = i; } if (v > mx) { mx = v; mxI = i; } });
    stats[id] = {
      a, b, now, m3: back(63), y1: back(252),
      mean: valid.reduce((s, v) => s + v, 0) / valid.length,
      percentile: (valid.filter((v) => v < now).length / valid.length) * 100,
      min: mn, min_date: dates[mnI], max: mx, max_date: dates[mxI],
    };
    // thin the series for charting, always keeping the last point
    rolling[id] = r.filter((_, i) => i % every === 0 || i === r.length - 1);
  }
  const rdates = dates.filter((_, i) => i % every === 0 || i === dates.length - 1);
  return { keys, window, last_date: last, matrices, stats, rolling: { dates: rdates, series: rolling } };
}
