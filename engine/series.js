// Series helpers: conversion, slicing, calendar alignment, date lookup.

/**
 * @typedef {[string, number][]} Rows            [[YYYY-MM-DD, value], ...] sorted by date
 * @typedef {{dates: string[], values: number[]}} Series
 * @typedef {{dates: string[], values: Record<string, number[]>}} AlignedSeries
 * @typedef {{key: string, name_zh?: string, unit?: string, kind?: 'level'|'price', format?: string, calendar?: string}} SeriesMeta
 */

/** @param {Rows} rows @returns {Series} */
export function fromRows(rows) {
  const dates = [], values = [];
  for (const [d, v] of rows) {
    if (v === null || v === undefined || Number.isNaN(v)) continue;
    if (dates.length && d <= dates[dates.length - 1]) {
      if (d === dates[dates.length - 1]) { values[values.length - 1] = v; continue; }
      throw new Error(`rows not sorted at ${d}`);
    }
    dates.push(d); values.push(v);
  }
  return { dates, values };
}

/** First index i with dates[i] >= d (dates.length if none). @param {string[]} dates @param {string} d */
export function lowerBound(dates, d) {
  let lo = 0, hi = dates.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (dates[m] < d) lo = m + 1; else hi = m;
  }
  return lo;
}

/** Index of the first date on or after d, or -1. */
export function indexOnOrAfter(dates, d) {
  const i = lowerBound(dates, d);
  return i < dates.length ? i : -1;
}

/** Index of the last date on or before d, or -1. */
export function indexOnOrBefore(dates, d) {
  const i = lowerBound(dates, d);
  if (i < dates.length && dates[i] === d) return i;
  return i - 1;
}

/**
 * Restrict a series to [since, until] (inclusive; either may be null).
 * @param {Series} s @param {string|null|undefined} since @param {string|null|undefined} until
 * @returns {Series}
 */
export function sliceSeries(s, since, until) {
  const a = since ? lowerBound(s.dates, since) : 0;
  const b = until ? indexOnOrBefore(s.dates, until) + 1 : s.dates.length;
  return { dates: s.dates.slice(a, b), values: s.values.slice(a, b) };
}

/**
 * Align several series on the intersection of their dates.
 * @param {Record<string, Series>} map
 * @returns {AlignedSeries}
 */
export function alignSeries(map) {
  const keys = Object.keys(map);
  if (!keys.length) return { dates: [], values: {} };
  const idx = keys.map(() => 0);
  const dates = [];
  const values = Object.fromEntries(keys.map((k) => [k, []]));
  const ss = keys.map((k) => map[k]);
  for (;;) {
    let maxD = null, done = false;
    for (let j = 0; j < ss.length; j++) {
      if (idx[j] >= ss[j].dates.length) { done = true; break; }
      const d = ss[j].dates[idx[j]];
      if (maxD === null || d > maxD) maxD = d;
    }
    if (done) break;
    let all = true;
    for (let j = 0; j < ss.length; j++) {
      while (idx[j] < ss[j].dates.length && ss[j].dates[idx[j]] < maxD) idx[j]++;
      if (idx[j] >= ss[j].dates.length) { done = true; break; }
      if (ss[j].dates[idx[j]] !== maxD) all = false;
    }
    if (done) break;
    if (all) {
      dates.push(maxD);
      for (let j = 0; j < ss.length; j++) { values[keys[j]].push(ss[j].values[idx[j]]); idx[j]++; }
    }
  }
  return { dates, values };
}

/** Collect the series keys a rule tree references. @param {any} rule @param {Set<string>} [out] */
export function ruleSeries(rule, out = new Set()) {
  if (!rule || typeof rule !== 'object') return out;
  if (Array.isArray(rule)) { rule.forEach((r) => ruleSeries(r, out)); return out; }
  if (rule.series) out.add(rule.series);
  for (const k of ['all', 'any', 'rules']) if (rule[k]) ruleSeries(rule[k], out);
  if (rule.not) ruleSeries(rule.not, out);
  if (rule.rule) ruleSeries(rule.rule, out);
  return out;
}

/** First primitive rule (depth-first) — the "trigger series" for display. */
export function primaryRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  if (rule.series && rule.type && !['all', 'any', 'not'].includes(rule.type)) return rule;
  for (const k of ['all', 'any', 'rules']) {
    if (Array.isArray(rule[k])) for (const r of rule[k]) { const p = primaryRule(r); if (p) return p; }
  }
  if (rule.not) return primaryRule(rule.not);
  if (rule.rule) return primaryRule(rule.rule);
  return null;
}
