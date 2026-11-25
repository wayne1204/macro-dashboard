// Small numeric helpers.

/** @param {number[]} xs */
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** @param {number[]} xs */
export function mean(xs) {
  if (!xs.length) return null;
  let t = 0;
  for (const x of xs) t += x;
  return t / xs.length;
}

/** Linear-interpolated quantile, q in [0,1]. @param {number[]} xs @param {number} q */
export function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/**
 * Summary statistics of a list of returns (in %).
 * @param {number[]} xs
 */
export function describe(xs) {
  const v = xs.filter((x) => x !== null && x !== undefined && Number.isFinite(x));
  if (!v.length) return { n: 0, hit_rate: null, mean: null, median: null, min: null, max: null, q1: null, q3: null };
  return {
    n: v.length,
    hit_rate: (v.filter((x) => x > 0).length / v.length) * 100,
    mean: mean(v),
    median: median(v),
    min: Math.min(...v),
    max: Math.max(...v),
    q1: quantile(v, 0.25),
    q3: quantile(v, 0.75),
  };
}

/**
 * Worst peak-to-trough drawdown of values[a..b] (inclusive), in %.
 * The running peak starts at values[a].
 * @param {number[]} values @param {number} a @param {number} b
 * @returns {{dd: number, troughIndex: number, peakIndex: number}}
 */
export function maxDrawdown(values, a, b) {
  let peak = values[a], peakI = a, worst = 0, troughI = a, worstPeakI = a;
  for (let i = a; i <= b; i++) {
    const v = values[i];
    if (v > peak) { peak = v; peakI = i; }
    const dd = (v / peak - 1) * 100;
    if (dd < worst) { worst = dd; troughI = i; worstPeakI = peakI; }
  }
  return { dd: worst, troughIndex: troughI, peakIndex: worstPeakI };
}

export const EPS = 1e-9;
