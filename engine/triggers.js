// Trigger registry. Every trigger is a pure function
//   (aligned: AlignedSeries, params: object) => Episode[]
// Adding a trigger type = one function + one entry in TRIGGERS (+ PARAMS for the UI).

import { EPS } from './stats.js';

/**
 * @typedef {import('./series.js').AlignedSeries} AlignedSeries
 * @typedef {object} Episode
 * @property {'interval'|'point'} shape
 * @property {number} si        start index into aligned.dates
 * @property {number} ei        end index (== si for point events)
 * @property {number} ui        last index of the condition run (mask extent)
 * @property {boolean} open     condition / leg still in progress on the last date
 * @property {boolean} [manual] from include_windows
 */

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** @param {AlignedSeries} al @param {string} key */
function vals(al, key) {
  const v = al.values[key];
  if (!v) throw new Error(`series ${key} not loaded`);
  return v;
}

/** Contiguous true runs of a mask. @param {ArrayLike<boolean>} mask */
export function runs(mask) {
  const out = [];
  let a = -1;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) { if (a < 0) a = i; }
    else if (a >= 0) { out.push([a, i - 1]); a = -1; }
  }
  if (a >= 0) out.push([a, mask.length - 1]);
  return out;
}

/**
 * Turn a daily condition mask into episodes.
 * @param {number} n  length of the aligned calendar
 * @param {ArrayLike<boolean>} mask
 * @param {{as_point?: boolean, min_days?: number}} [opt]
 * @returns {Episode[]}
 */
export function maskEpisodes(n, mask, opt = {}) {
  const minDays = opt.min_days ?? 1;
  const out = [];
  for (const [a, b] of runs(mask)) {
    if (b - a + 1 < minDays) continue;
    const open = b === n - 1;
    if (opt.as_point) out.push({ shape: 'point', si: a, ei: a, ui: b, open });
    else out.push({ shape: 'interval', si: a, ei: b, ui: b, open });
  }
  return out;
}

/** Mask covered by episodes. @param {number} n @param {Episode[]} eps */
export function episodesMask(n, eps) {
  const m = new Uint8Array(n);
  for (const e of eps) for (let i = e.si; i <= Math.max(e.ei, e.ui); i++) m[i] = 1;
  return m;
}

/** Change of v over `window` days, in abs units or %. */
function change(v, i, w, units) {
  const a = v[i - w], b = v[i];
  if (units === 'pct') return a > 0 ? (b / a - 1) * 100 : NaN;
  return b - a;
}

function moveUp(from, to, units) { return units === 'pct' ? (from > 0 ? (to / from - 1) * 100 : NaN) : to - from; }
function moveDown(from, to, units) { return units === 'pct' ? (from > 0 ? (1 - to / from) * 100 : NaN) : from - to; }

// ---------------------------------------------------------------------------
// zigzag
// ---------------------------------------------------------------------------

/**
 * Zigzag pivots with a reversal threshold.
 * @param {number[]} v @param {number} reversal @param {'abs'|'pct'} units
 * @returns {{pivots: {i: number, type: 'low'|'high'}[], dir: number, ext: number}}
 *   dir/ext describe the unconfirmed last leg (dir +1 rising toward ext, -1 falling).
 */
export function zigzag(v, reversal, units = 'abs') {
  const pivots = [];
  if (!v.length) return { pivots, dir: 0, ext: -1 };
  let dir = 0, hi = 0, lo = 0;
  for (let i = 1; i < v.length; i++) {
    const x = v[i];
    if (dir === 0) {
      if (x > v[hi]) hi = i;
      if (x < v[lo]) lo = i;
      if (moveUp(v[lo], x, units) >= reversal - EPS && lo < i) { pivots.push({ i: lo, type: 'low' }); dir = 1; hi = i; }
      else if (moveDown(v[hi], x, units) >= reversal - EPS && hi < i) { pivots.push({ i: hi, type: 'high' }); dir = -1; lo = i; }
    } else if (dir === 1) {
      if (x > v[hi]) hi = i;
      else if (moveDown(v[hi], x, units) >= reversal - EPS) { pivots.push({ i: hi, type: 'high' }); dir = -1; lo = i; }
    } else {
      if (x < v[lo]) lo = i;
      else if (moveUp(v[lo], x, units) >= reversal - EPS) { pivots.push({ i: lo, type: 'low' }); dir = 1; hi = i; }
    }
  }
  return { pivots, dir, ext: dir === 1 ? hi : dir === -1 ? lo : -1 };
}

function swing(al, p, up) {
  const v = vals(al, p.series);
  const units = p.units ?? 'abs';
  const minMove = p.min_move ?? 0;
  const { pivots, dir, ext } = zigzag(v, p.reversal, units);
  const startType = up ? 'low' : 'high';
  const legs = [];
  for (let k = 0; k + 1 < pivots.length; k++) {
    if (pivots[k].type === startType) legs.push({ si: pivots[k].i, ei: pivots[k + 1].i, open: false });
  }
  const last = pivots[pivots.length - 1];
  if (last && last.type === startType && dir === (up ? 1 : -1)) legs.push({ si: last.i, ei: ext, open: true });
  const out = [];
  for (const l of legs) {
    const m = up ? moveUp(v[l.si], v[l.ei], units) : moveDown(v[l.si], v[l.ei], units);
    if (m >= minMove - EPS) out.push({ shape: 'interval', si: l.si, ei: l.ei, ui: l.ei, open: l.open });
  }
  return out;
}

// ---------------------------------------------------------------------------
// primitive triggers
// ---------------------------------------------------------------------------

/** zigzag legs rising by >= min_move */
export function swing_rise(al, p) { return swing(al, p, true); }
/** zigzag legs falling by >= min_move */
export function swing_fall(al, p) { return swing(al, p, false); }

/** change over `window` days crosses `threshold` (>= if threshold >= 0 or direction up; <= otherwise) */
export function rolling_change(al, p) {
  const v = vals(al, p.series);
  const w = p.window ?? 21, thr = p.threshold, units = p.units ?? 'pct';
  const up = p.direction ? p.direction === 'up' : thr >= 0;
  const mask = new Uint8Array(v.length);
  for (let i = w; i < v.length; i++) {
    const c = change(v, i, w, units);
    if (Number.isNaN(c)) continue;
    mask[i] = up ? c >= thr - EPS : c <= thr + EPS;
  }
  return maskEpisodes(v.length, mask, p);
}

/** level above `value` */
export function above(al, p) {
  const v = vals(al, p.series);
  return maskEpisodes(v.length, v.map((x) => x > p.value), p);
}

/** level below `value` */
export function below(al, p) {
  const v = vals(al, p.series);
  return maskEpisodes(v.length, v.map((x) => x < p.value), p);
}

/**
 * Percentile position. mode "trailing" (default): rank of today's value within
 * the last `window` observations (0 = lowest, 100 = highest). mode "range":
 * position within the last `window` observations' min..max range (what the
 * dashboard cards show for 252 days). mode "ytd": position within the
 * calendar-year-to-date min..max range.
 * side "low": position <= pct; side "high": position >= pct.
 */
export function percentile(al, p) {
  const v = vals(al, p.series);
  const n = v.length, pct = p.pct ?? 5, side = p.side ?? 'low';
  const pos = new Float64Array(n).fill(NaN);
  if (p.mode === 'ytd') {
    let year = '', mn = Infinity, mx = -Infinity;
    for (let i = 0; i < n; i++) {
      const y = al.dates[i].slice(0, 4);
      if (y !== year) { year = y; mn = Infinity; mx = -Infinity; }
      mn = Math.min(mn, v[i]); mx = Math.max(mx, v[i]);
      pos[i] = mx === mn ? 50 : ((v[i] - mn) / (mx - mn)) * 100;
    }
  } else if (p.mode === 'range') {
    const w = p.window ?? 252;
    for (let i = w - 1; i < n; i++) {
      let mn = Infinity, mx = -Infinity;
      for (let j = i - w + 1; j <= i; j++) { if (v[j] < mn) mn = v[j]; if (v[j] > mx) mx = v[j]; }
      pos[i] = mx === mn ? 50 : ((v[i] - mn) / (mx - mn)) * 100;
    }
  } else {
    const w = p.window ?? 252;
    for (let i = w - 1; i < n; i++) {
      let below = 0;
      for (let j = i - w + 1; j <= i; j++) if (v[j] < v[i]) below++;
      pos[i] = (below / (w - 1)) * 100;
    }
  }
  const mask = Array.from(pos, (x) => !Number.isNaN(x) && (side === 'low' ? x <= pct + EPS : x >= pct - EPS));
  return maskEpisodes(n, mask, { ...p, as_point: p.as_point ?? true });
}

/** at least `pct`% below the running peak (peak since the start of the window) */
export function drawdown(al, p) {
  const v = vals(al, p.series);
  const thr = Math.abs(p.pct ?? 10);
  let peak = -Infinity;
  const mask = v.map((x) => { peak = Math.max(peak, x); return (x / peak - 1) * 100 <= -thr + EPS; });
  return maskEpisodes(v.length, mask, { ...p, as_point: p.as_point ?? true });
}

/** price crosses its `window`-day simple moving average (direction up|down) */
export function cross_ma(al, p) {
  const v = vals(al, p.series);
  const w = p.window ?? 200, up = (p.direction ?? 'up') === 'up';
  const n = v.length, ma = new Float64Array(n).fill(NaN);
  let s = 0;
  for (let i = 0; i < n; i++) {
    s += v[i];
    if (i >= w) s -= v[i - w];
    if (i >= w - 1) ma[i] = s / w;
  }
  const mask = new Uint8Array(n);
  for (let i = w; i < n; i++) {
    mask[i] = up ? v[i - 1] <= ma[i - 1] && v[i] > ma[i] : v[i - 1] >= ma[i - 1] && v[i] < ma[i];
  }
  return maskEpisodes(n, mask, { ...p, as_point: true });
}

// ---------------------------------------------------------------------------
// combinators
// ---------------------------------------------------------------------------

/** Normalize {all:[...]}, {any:[...]}, {not: r} into {type, rules|rule, ...}. */
export function normalizeRule(r) {
  if (!r || typeof r !== 'object') throw new Error('invalid rule');
  if (Array.isArray(r.all)) { const { all, ...rest } = r; return { ...rest, type: 'all', rules: all }; }
  if (Array.isArray(r.any)) { const { any, ...rest } = r; return { ...rest, type: 'any', rules: any }; }
  if (r.not && typeof r.not === 'object') { const { not, ...rest } = r; return { ...rest, type: 'not', rule: not }; }
  if (!r.type) throw new Error(`rule has no type: ${JSON.stringify(r)}`);
  return r;
}

/** Evaluate any rule (primitive or combinator). @returns {Episode[]} */
export function evaluateRule(al, rule) {
  const r = normalizeRule(rule);
  const fn = TRIGGERS[r.type];
  if (!fn) throw new Error(`unknown trigger type: ${r.type}`);
  return fn(al, r);
}

function dilate(m, within) {
  if (!within) return m;
  const out = new Uint8Array(m.length);
  let last = -Infinity;
  for (let i = 0; i < m.length; i++) {
    if (m[i]) last = i;
    out[i] = i - last <= within ? 1 : 0;
  }
  return out;
}

function combine(al, p, op) {
  const n = al.dates.length;
  const children = p.rules.map((r) => evaluateRule(al, r));
  const masks = children.map((eps) => dilate(episodesMask(n, eps), p.within ?? 0));
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = op === 'all' ? masks.every((m) => m[i]) : masks.some((m) => m[i]);
  const anyPoint = p.rules.some(pointRule);
  return maskEpisodes(n, mask, { as_point: p.as_point ?? anyPoint, min_days: p.min_days });
}

/** all rules true on the same day (or within `within` days of each other) */
export function all(al, p) { return combine(al, p, 'all'); }
/** any rule true */
export function any(al, p) { return combine(al, p, 'any'); }
/** rule false */
export function not(al, p) {
  const n = al.dates.length;
  const m = episodesMask(n, evaluateRule(al, p.rule));
  return maskEpisodes(n, Array.from(m, (x) => !x), { as_point: p.as_point, min_days: p.min_days });
}

/** Whether a rule produces point events (static, from its params). */
export function pointRule(rule) {
  const r = normalizeRule(rule);
  if (['percentile', 'drawdown', 'cross_ma'].includes(r.type)) return r.as_point !== false;
  if (r.type === 'all' || r.type === 'any') return !!r.as_point || r.rules.some(pointRule);
  return !!r.as_point;
}

/** @type {Record<string, (al: AlignedSeries, p: any) => Episode[]>} */
export const TRIGGERS = {
  swing_rise, swing_fall, rolling_change, above, below, percentile, drawdown, cross_ma, all, any, not,
};

/**
 * Parameter schema per primitive trigger, for the custom-scenario builder.
 * type: number | select | bool. `def` = sensible default.
 */
export const PARAMS = {
  swing_rise: {
    label_zh: '波段上升（zigzag）', shape: 'interval',
    params: [
      { key: 'reversal', label_zh: '反轉門檻', type: 'number', def: 0.4, step: 0.05 },
      { key: 'min_move', label_zh: '最小漲幅', type: 'number', def: 0.6, step: 0.05 },
      { key: 'units', label_zh: '單位', type: 'select', def: 'abs', options: [['abs', '點／百分點'], ['pct', '%']] },
    ],
  },
  swing_fall: {
    label_zh: '波段下降（zigzag）', shape: 'interval',
    params: [
      { key: 'reversal', label_zh: '反轉門檻', type: 'number', def: 0.4, step: 0.05 },
      { key: 'min_move', label_zh: '最小跌幅', type: 'number', def: 0.6, step: 0.05 },
      { key: 'units', label_zh: '單位', type: 'select', def: 'abs', options: [['abs', '點／百分點'], ['pct', '%']] },
    ],
  },
  rolling_change: {
    label_zh: 'N 日變動超過門檻', shape: 'interval',
    params: [
      { key: 'window', label_zh: '天數', type: 'number', def: 21, step: 1 },
      { key: 'threshold', label_zh: '門檻（負值＝下跌）', type: 'number', def: 3, step: 0.5 },
      { key: 'units', label_zh: '單位', type: 'select', def: 'pct', options: [['pct', '%'], ['abs', '點／百分點']] },
      { key: 'as_point', label_zh: '只取第一天', type: 'bool', def: false },
    ],
  },
  above: {
    label_zh: '高於某水準', shape: 'interval',
    params: [
      { key: 'value', label_zh: '水準', type: 'number', def: 30, step: 0.5 },
      { key: 'min_days', label_zh: '至少連續天數', type: 'number', def: 1, step: 1 },
      { key: 'as_point', label_zh: '只取突破當天', type: 'bool', def: true },
    ],
  },
  below: {
    label_zh: '低於某水準', shape: 'interval',
    params: [
      { key: 'value', label_zh: '水準', type: 'number', def: 15, step: 0.5 },
      { key: 'min_days', label_zh: '至少連續天數', type: 'number', def: 1, step: 1 },
      { key: 'as_point', label_zh: '只取跌破當天', type: 'bool', def: false },
    ],
  },
  percentile: {
    label_zh: '百分位位置', shape: 'point',
    params: [
      { key: 'mode', label_zh: '區間', type: 'select', def: 'trailing', options: [['trailing', '過去 N 日排名'], ['range', '過去 N 日區間位置'], ['ytd', '今年以來']] },
      { key: 'window', label_zh: 'N 日', type: 'number', def: 252, step: 1 },
      { key: 'side', label_zh: '方向', type: 'select', def: 'low', options: [['low', '位置 ≤ 門檻（低檔）'], ['high', '位置 ≥ 門檻（高檔）']] },
      { key: 'pct', label_zh: '門檻（0–100）', type: 'number', def: 5, step: 1 },
    ],
  },
  drawdown: {
    label_zh: '自高點回落', shape: 'point',
    params: [{ key: 'pct', label_zh: '回落幅度 %', type: 'number', def: 10, step: 1 }],
  },
  cross_ma: {
    label_zh: '穿越移動平均', shape: 'point',
    params: [
      { key: 'window', label_zh: '均線天數', type: 'number', def: 200, step: 1 },
      { key: 'direction', label_zh: '方向', type: 'select', def: 'up', options: [['up', '向上突破'], ['down', '向下跌破']] },
    ],
  },
};
