// Each trigger type on small synthetic series.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TRIGGERS, evaluateRule, zigzag, runs, maskEpisodes } from '../engine/index.js';

/** aligned series with consecutive fake dates */
function al(values, start = '2024-01-01') {
  const keys = Object.keys(values);
  const n = values[keys[0]].length;
  const d0 = Date.parse(start);
  const dates = Array.from({ length: n }, (_, i) => new Date(d0 + i * 86400000).toISOString().slice(0, 10));
  return { dates, values };
}
const spans = (eps) => eps.map((e) => [e.si, e.ei]);

test('registry: every trigger is a function', () => {
  for (const [k, fn] of Object.entries(TRIGGERS)) assert.equal(typeof fn, 'function', k);
});

test('runs / maskEpisodes', () => {
  assert.deepEqual(runs([0, 1, 1, 0, 1]), [[1, 2], [4, 4]]);
  const eps = maskEpisodes(5, [0, 1, 1, 0, 1], { min_days: 2 });
  assert.deepEqual(spans(eps), [[1, 2]]);
  const pts = maskEpisodes(5, [0, 1, 1, 0, 1], { as_point: true });
  assert.deepEqual(pts.map((e) => [e.shape, e.si, e.ui, e.open]), [['point', 1, 2, false], ['point', 4, 4, true]]);
});

test('zigzag pivots (abs)', () => {
  const v = [1.0, 1.2, 0.9, 1.6, 1.4, 2.0, 1.5, 1.7, 1.0];
  //        0    1    2    3    4    5    6    7    8
  const { pivots, dir, ext } = zigzag(v, 0.4, 'abs');
  // 0.9 low confirmed at i=3 (1.6); 2.0 high confirmed at i=6 (1.5); falling leg open toward 1.0
  assert.deepEqual(pivots, [{ i: 2, type: 'low' }, { i: 5, type: 'high' }]);
  assert.equal(dir, -1);
  assert.equal(ext, 8);
});

test('swing_rise / swing_fall with min_move, open legs', () => {
  const v = [1.0, 1.2, 0.9, 1.6, 1.4, 2.0, 1.5, 1.7, 1.0, 1.3, 2.2];
  const a = al({ X: v });
  // legs: low 2 (0.9) -> high 5 (2.0): +1.1; low 8 (1.0) -> open high 10 (2.2): +1.2
  const up = evaluateRule(a, { type: 'swing_rise', series: 'X', reversal: 0.4, min_move: 0.6 });
  assert.deepEqual(spans(up), [[2, 5], [8, 10]]);
  assert.deepEqual(up.map((e) => e.open), [false, true]);
  const bigOnly = evaluateRule(a, { type: 'swing_rise', series: 'X', reversal: 0.4, min_move: 1.15 });
  assert.deepEqual(spans(bigOnly), [[8, 10]]);
  const down = evaluateRule(a, { type: 'swing_fall', series: 'X', reversal: 0.4, min_move: 0.6 });
  assert.deepEqual(spans(down), [[5, 8]]); // 2.0 -> 1.0
  // pct units: 0.9 -> 2.0 is +122%
  const pct = evaluateRule(a, { type: 'swing_rise', series: 'X', reversal: 20, min_move: 100, units: 'pct' });
  assert.deepEqual(spans(pct), [[2, 5], [8, 10]]);
});

test('rolling_change: pct up, abs down, as_point, min_days', () => {
  const v = [100, 100, 100, 110, 112, 104, 100, 100];
  const a = al({ X: v });
  // 2-day change >= +10%: i=3 (110/100), i=4 (112/100)
  assert.deepEqual(spans(evaluateRule(a, { type: 'rolling_change', series: 'X', window: 2, threshold: 10, units: 'pct' })), [[3, 4]]);
  const pt = evaluateRule(a, { type: 'rolling_change', series: 'X', window: 2, threshold: 10, units: 'pct', as_point: true });
  assert.deepEqual(pt.map((e) => [e.shape, e.si, e.ui]), [['point', 3, 4]]);
  // 2-day abs change <= -8: i=5 (104-110=-6 no), i=6 (100-112=-12 yes)
  assert.deepEqual(spans(evaluateRule(a, { type: 'rolling_change', series: 'X', window: 2, threshold: -8, units: 'abs' })), [[6, 6]]);
  assert.deepEqual(spans(evaluateRule(a, { type: 'rolling_change', series: 'X', window: 2, threshold: 10, min_days: 3 })), []);
});

test('above / below: runs, crossing points, min_days, open flag', () => {
  const v = [20, 31, 33, 29, 35, 36, 12, 13, 14];
  const a = al({ V: v });
  assert.deepEqual(spans(evaluateRule(a, { type: 'above', series: 'V', value: 30 })), [[1, 2], [4, 5]]);
  const pts = evaluateRule(a, { type: 'above', series: 'V', value: 30, as_point: true });
  assert.deepEqual(pts.map((e) => e.si), [1, 4]);
  const calm = evaluateRule(a, { type: 'below', series: 'V', value: 15, min_days: 3 });
  assert.deepEqual(spans(calm), [[6, 8]]);
  assert.equal(calm[0].open, true);
});

test('percentile: trailing window and YTD position', () => {
  const v = [5, 4, 3, 2, 1, 6, 7];
  const a = al({ X: v });
  // window 3: rank of today's value among last 3 (0 = lowest). lows at i=2,3,4
  const lo = evaluateRule(a, { type: 'percentile', series: 'X', window: 3, side: 'low', pct: 0 });
  assert.deepEqual(lo.map((e) => [e.shape, e.si, e.ui]), [['point', 2, 4]]);
  const hi = evaluateRule(a, { type: 'percentile', series: 'X', window: 3, side: 'high', pct: 100 });
  assert.deepEqual(hi.map((e) => [e.si, e.ui]), [[5, 6]]);
  // ytd: new calendar year resets the range
  const y = { dates: ['2023-12-28', '2023-12-29', '2024-01-02', '2024-01-03', '2024-01-04'], values: { G: [10, 1, 5, 8, 5.1] } };
  // 2024: pos(5)=50 (single obs), pos(8)=100, pos(5.1)=(0.1/3)*100=3.3
  const ytd = evaluateRule(y, { type: 'percentile', series: 'G', mode: 'ytd', side: 'low', pct: 5 });
  assert.deepEqual(ytd.map((e) => e.si), [1, 4]);
});

test('percentile mode range: position within the trailing min..max', () => {
  // window 3: i=2 [1,5,3] -> 50; i=3 [5,3,4.6] -> 80; i=4 [3,4.6,4.5] -> 93.75; i=5 [4.6,4.5,1] -> 0
  const a = al({ X: [1, 5, 3, 4.6, 4.5, 1] });
  const hi = evaluateRule(a, { type: 'percentile', series: 'X', mode: 'range', window: 3, side: 'high', pct: 80 });
  assert.deepEqual(hi.map((e) => [e.si, e.ui]), [[3, 4]]);
  const lo = evaluateRule(a, { type: 'percentile', series: 'X', mode: 'range', window: 3, side: 'low', pct: 20 });
  assert.deepEqual(lo.map((e) => e.si), [5]);
});

test('drawdown from running peak', () => {
  const a = al({ X: [100, 120, 110, 107, 125, 100] });
  // dd: 0, 0, -8.3, -10.8, 0, -20
  const eps = evaluateRule(a, { type: 'drawdown', series: 'X', pct: 10 });
  assert.deepEqual(eps.map((e) => e.si), [3, 5]);
});

test('cross_ma up / down', () => {
  const v = [10, 10, 10, 9, 8, 12, 13, 9];
  const a = al({ X: v });
  // MA(3): i=2 10, i=3 9.67, i=4 9, i=5 9.67, i=6 11, i=7 11.33
  assert.deepEqual(evaluateRule(a, { type: 'cross_ma', series: 'X', window: 3, direction: 'up' }).map((e) => e.si), [5]);
  assert.deepEqual(evaluateRule(a, { type: 'cross_ma', series: 'X', window: 3, direction: 'down' }).map((e) => e.si), [3, 7]);
});

test('combinators: all / any / not / within', () => {
  const a = al({ A: [0, 1, 1, 1, 0, 0, 1, 0], B: [0, 0, 1, 1, 1, 0, 0, 1] });
  const ra = { type: 'above', series: 'A', value: 0.5 };
  const rb = { type: 'above', series: 'B', value: 0.5 };
  assert.deepEqual(spans(evaluateRule(a, { all: [ra, rb] })), [[2, 3]]);
  assert.deepEqual(spans(evaluateRule(a, { any: [ra, rb] })), [[1, 4], [6, 7]]);
  assert.deepEqual(spans(evaluateRule(a, { not: ra })), [[0, 0], [4, 5], [7, 7]]);
  // within 1 day: A at 6 and B at 7 count together
  assert.deepEqual(spans(evaluateRule(a, { all: [ra, rb], within: 1 })), [[2, 4], [7, 7]]);
  // point child -> point output
  const pts = evaluateRule(a, { all: [{ ...ra, as_point: true }, rb] });
  assert.deepEqual(pts.map((e) => [e.shape, e.si]), [['point', 2]]);
});

test('unknown trigger type throws', () => {
  assert.throws(() => evaluateRule(al({ X: [1] }), { type: 'nope', series: 'X' }), /unknown trigger/);
});
