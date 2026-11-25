// Forward returns, drawdowns, date alignment, cooldown and manual windows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignSeries, fromRows, targetMetrics, targetCalendar, runScenario, maxDrawdown, describe, baselineReturns,
} from '../engine/index.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const days = (start, n, skip = []) => {
  const out = [];
  for (let t = Date.parse(start); out.length < n; t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6 && !skip.includes(d)) out.push(d);
  }
  return out;
};

test('maxDrawdown: running peak starts at the first value', () => {
  const r = maxDrawdown([100, 110, 99, 105, 88, 120], 0, 5);
  close(r.dd, (88 / 110 - 1) * 100);
  assert.equal(r.troughIndex, 4);
  assert.equal(r.peakIndex, 1);
  assert.equal(maxDrawdown([1, 2, 3], 0, 2).dd, 0);
});

test('describe: hit rate, median, quartiles', () => {
  const s = describe([1, -1, 2, 3, null]);
  assert.equal(s.n, 4);
  assert.equal(s.hit_rate, 75);
  assert.equal(s.median, 1.5);
  assert.equal(s.min, -1);
  assert.equal(describe([]).n, 0);
});

test('targetMetrics: during, after, maxdd_after, unmatured = null, to_now', () => {
  const dates = days('2024-01-01', 10);
  const T = { dates, values: [100, 102, 98, 104, 106, 100, 103, 110, 108, 112] };
  const ep = { start: dates[1], end: dates[4], shape: 'interval' };
  const m = targetMetrics(T, ep, [2, 5, 6], 'end');
  close(m.ret_during, (106 / 102 - 1) * 100);
  close(m.maxdd_during, (98 / 102 - 1) * 100);
  assert.equal(m.maxdd_date, dates[2]);
  close(m.ret_after_2, (103 / 106 - 1) * 100);
  close(m.maxdd_after_2, (100 / 106 - 1) * 100);
  close(m.ret_after_5, (112 / 106 - 1) * 100); // index 9 = last, matured
  assert.equal(m.ret_after_6, null);
  assert.equal(m.maxdd_after_6, null);
  close(m.to_now, (112 / 106 - 1) * 100);
  // anchor start
  const s = targetMetrics(T, ep, [2], 'start');
  close(s.ret_after_2, (104 / 102 - 1) * 100);
  // point event: no during fields
  const p = targetMetrics(T, { start: dates[3], end: dates[3], shape: 'point' }, [1], 'end');
  assert.equal(p.ret_during, undefined);
  close(p.ret_after_1, (106 / 104 - 1) * 100);
});

test('alignSeries: intersection of trading dates', () => {
  const a = fromRows([['2024-01-01', 1], ['2024-01-02', 2], ['2024-01-04', 4], ['2024-01-05', 5]]);
  const b = fromRows([['2024-01-02', 20], ['2024-01-03', 30], ['2024-01-04', 40], ['2024-01-06', 60]]);
  const al = alignSeries({ a, b });
  assert.deepEqual(al.dates, ['2024-01-02', '2024-01-04']);
  assert.deepEqual(al.values, { a: [2, 4], b: [20, 40] });
});

test('cross-calendar target: enter on first target day on/after the event, count its own days', () => {
  // US trigger calendar skips 01-15; TW target skips 01-10 and 01-11 (e.g. a holiday)
  const us = days('2024-01-08', 12, ['2024-01-15']);
  const tw = days('2024-01-08', 12, ['2024-01-10', '2024-01-11']);
  const full = {
    X: { dates: us, values: us.map((_, i) => i) },
    TW: { dates: tw, values: tw.map((_, i) => 100 + i) },
    US: { dates: days('2024-01-08', 12), values: days('2024-01-08', 12).map((_, i) => 200 + i) },
  };
  const meta = { X: { calendar: 'us' }, TW: { calendar: 'tw' }, US: { calendar: 'us' } };
  const tTW = targetCalendar(full, ['X'], 'TW', meta);
  assert.equal(tTW, full.TW); // other calendar: unchanged
  const m = targetMetrics(tTW, { start: '2024-01-10', end: '2024-01-10', shape: 'point' }, [1], 'end');
  assert.equal(m.start, '2024-01-12'); // first TW trading day on/after 01-10
  close(m.ret_after_1, (103 / 102 - 1) * 100);
  // same calendar: aligned on intersection (01-15 dropped because X lacks it)
  const tUS = targetCalendar(full, ['X'], 'US', meta);
  assert.ok(!tUS.dates.includes('2024-01-15'));
  const mu = targetMetrics(tUS, { start: '2024-01-12', end: '2024-01-12', shape: 'point' }, [1], 'end');
  assert.equal(tUS.dates[tUS.dates.indexOf('2024-01-12') + 1], '2024-01-16');
  close(mu.ret_after_1, ((200 + 6) / (200 + 4) - 1) * 100);
});

test('target without data near the event -> null metrics', () => {
  const T = { dates: ['2024-06-03', '2024-06-04'], values: [1, 2] };
  assert.equal(targetMetrics(T, { start: '2024-01-02', end: '2024-01-02', shape: 'point' }, [1], 'end'), null);
});

test('runScenario: cooldown, include/exclude windows, labels, baseline, current', () => {
  const d = days('2024-01-01', 40);
  const v = d.map((_, i) => ([3, 5, 20, 30].includes(i) ? 40 : 20));
  v[39] = 45; // still above on the last day -> open
  const px = d.map((_, i) => 100 + i);
  const store = { V: { dates: d, values: v }, P: { dates: d, values: px } };
  const base = { trigger: { type: 'above', series: 'V', value: 30, as_point: true }, targets: ['P'], horizons: [1, 5] };
  assert.equal(runScenario(base, store).episodes.length, 5);
  const cd = runScenario({ ...base, cooldown: 10 }, store);
  assert.deepEqual(cd.episodes.map((e) => e.start), [d[3], d[20], d[30]]);
  // d[39] is dropped by the cooldown (39 - 30 < 10) but the condition still holds today:
  // active, linked to the latest kept event
  assert.equal(cd.current.active, true);
  assert.equal(cd.current.episode, 2);
  const ex = runScenario({ ...base, exclude_windows: [[d[18], d[22]]], include_windows: [[d[10], d[12]]],
    labels: { [d[10]]: '手動' } }, store);
  assert.deepEqual(ex.episodes.map((e) => [e.start, e.shape, e.manual]),
    [[d[3], 'point', false], [d[5], 'point', false], [d[10], 'interval', true], [d[30], 'point', false], [d[39], 'point', false]]);
  assert.equal(ex.episodes[2].label, '手動');
  assert.equal(ex.current.active, true);
  assert.equal(ex.current.episode, 4);
  // linear price: every 1-day forward return is the same sign -> hit rate 100
  const h1 = ex.aggregates.P.horizons[1];
  assert.equal(h1.baseline.hit_rate, 100);
  assert.equal(h1.baseline.n, baselineReturns(store.P, d[0], d[39], 1).length);
  assert.equal(h1.baseline.n, 39);
  assert.equal(ex.episodes[4].targets.P.ret_after_1, null);
});

test('rolling lookback: since "Ny" counts back from the latest shared trigger date', async () => {
  const { resolveSince } = await import('../engine/index.js');
  assert.equal(resolveSince('10y', '2026-11-25'), '2016-11-25');
  assert.equal(resolveSince('1y', '2024-02-29'), '2023-02-28');
  assert.equal(resolveSince('2021-12-01', '2026-11-25'), '2021-12-01');
  assert.equal(resolveSince(null, '2026-11-25'), null);
  const d = days('2020-01-01', 1300);
  const store = { V: { dates: d, values: d.map((_, i) => (i % 100 === 50 ? 40 : 20)) }, P: { dates: d, values: d.map((_, i) => 100 + i) } };
  const last = d[d.length - 1];
  const res = runScenario({ since: '2y', trigger: { type: 'above', series: 'V', value: 30, as_point: true }, targets: ['P'], horizons: [1] }, store);
  assert.ok(res.window.start >= resolveSince('2y', last));
  assert.ok(res.episodes.every((e) => e.start >= res.window.start));
  assert.equal(res.scenario.since, '2y'); // the original (rolling) definition is kept
  assert.match(res.summary_zh, /^近 2 年（/);
  const all = runScenario({ trigger: { type: 'above', series: 'V', value: 30, as_point: true }, targets: ['P'], horizons: [1] }, store);
  assert.ok(all.episodes.length > res.episodes.length);
});

test('multi-series triggers record every series value (by_series)', () => {
  const d = days('2024-01-01', 30);
  const store = {
    A: { dates: d, values: d.map((_, i) => (i === 10 || i === 20 ? 50 : 10)) },
    B: { dates: d, values: d.map((_, i) => 100 + i) },
    P: { dates: d, values: d.map((_, i) => 1000 + i) },
  };
  const meta = { B: { kind: 'level' } };
  const res = runScenario({ trigger: { all: [{ type: 'above', series: 'A', value: 30, as_point: true }, { type: 'above', series: 'B', value: 115 }] },
    targets: ['P'], horizons: [1] }, store, meta);
  assert.deepEqual(res.series_keys, ['A', 'B']);
  assert.deepEqual(res.episodes.map((e) => e.start), [d[20]]);
  assert.deepEqual(res.episodes[0].trigger.by_series, {
    A: { start: 50, end: 50, move: null, move_unit: '%' },
    B: { start: 120, end: 120, move: null, move_unit: 'bp' },
  });
  // interval: per-series moves in bp (level) and % (price)
  const iv = runScenario({ trigger: { all: [{ type: 'above', series: 'B', value: 104 }, { type: 'below', series: 'A', value: 20 }] },
    targets: ['P'], horizons: [1] }, store, meta);
  const e0 = iv.episodes[0];
  assert.equal(e0.start, d[5]);
  assert.equal(e0.end, d[9]);
  assert.equal(e0.trigger.by_series.B.move, (109 - 105) * 100);
  assert.equal(e0.trigger.by_series.A.move, 0);
});
