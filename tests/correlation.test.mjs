import test from 'node:test';
import assert from 'node:assert/strict';
import { pearson, rollingCorrelation, dailyChanges, alignedChanges, correlationAnalysis } from '../engine/index.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('pearson: perfect, inverse, none', () => {
  close(pearson([1, 2, 3, 4], [2, 4, 6, 8]), 1);
  close(pearson([1, 2, 3, 4], [8, 6, 4, 2]), -1);
  close(pearson([1, -1, 1, -1], [1, 1, -1, -1]), 0);
  assert.equal(pearson([1, 1, 1], [1, 2, 3]), null); // zero variance
});

test('rollingCorrelation equals pearson on each window', () => {
  const x = [], y = [];
  for (let i = 0; i < 60; i++) { x.push(Math.sin(i * 0.7) + i * 0.01); y.push(Math.cos(i * 0.3) - Math.sin(i * 0.7) * 0.5); }
  const r = rollingCorrelation(x, y, 20);
  assert.equal(r[18], null);
  for (const i of [19, 33, 59]) close(r[i], pearson(x.slice(i - 19, i + 1), y.slice(i - 19, i + 1)), 1e-9);
});

test('dailyChanges: log returns for prices, bp for levels', () => {
  const s = { dates: ['d1', 'd2', 'd3'], values: [100, 110, 99] };
  const p = dailyChanges(s, 'price');
  assert.deepEqual(p.dates, ['d2', 'd3']);
  close(p.values[0], Math.log(1.1));
  const l = dailyChanges({ dates: ['d1', 'd2'], values: [4.0, 4.25] }, 'level');
  close(l.values[0], 25);
  // non-positive prices are skipped
  assert.deepEqual(dailyChanges({ dates: ['a', 'b', 'c'], values: [10, -1, 5] }, 'price').dates, []);
});

test('alignedChanges uses the intersection of trading dates', () => {
  const store = {
    A: [['2024-01-01', 1], ['2024-01-02', 2], ['2024-01-03', 4], ['2024-01-04', 8]],
    B: [['2024-01-01', 10], ['2024-01-03', 20], ['2024-01-04', 40]],
  };
  const al = alignedChanges(store, ['A', 'B']);
  assert.deepEqual(al.dates, ['2024-01-03', '2024-01-04']);
  close(al.values.A[0], Math.log(4)); // 01-01 -> 01-03 (01-02 is not common)
  close(al.values.B[0], Math.log(2));
});

test('correlationAnalysis: matrices, stats and thinned rolling series', () => {
  const d0 = Date.parse('2020-01-01');
  const rows = (f) => Array.from({ length: 900 }, (_, i) => [new Date(d0 + i * 86400000).toISOString().slice(0, 10), f(i)]);
  let s = 1;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  const noise = Array.from({ length: 900 }, rnd);
  let a = 100, b = 100, c = 100;
  const store = {
    A: rows((i) => (a *= 1 + noise[i] * 0.02)),
    B: rows((i) => (b *= 1 + noise[i] * 0.02)),          // same shocks as A -> +1
    C: rows((i) => (c *= 1 - noise[i] * 0.01)),          // opposite shocks -> -1
  };
  const res = correlationAnalysis(store, ['A', 'B', 'C'], {}, { window: 100, years: [1], historyYears: 2, sampleEvery: 5 });
  close(res.matrices['1y'].matrix[0][1], 1, 1e-6);
  close(res.matrices['1y'].matrix[0][2], -1, 1e-3);
  assert.equal(res.matrices['1y'].matrix[1][1], 1);
  close(res.stats['A/B'].now, 1, 1e-6);
  assert.ok(res.stats['A/C'].now < -0.99);
  assert.equal(res.rolling.dates.length, res.rolling.series['A/B'].length);
  assert.equal(res.rolling.dates[res.rolling.dates.length - 1], res.last_date);
});
