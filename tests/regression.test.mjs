// Regression: scenario tnx-rapid-rise vs the reference numbers computed on
// 2026-11-25 (README, "驗證目標"). Uses frozen fixtures in tests/fixtures/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScenario, parseYAML } from '../engine/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (k) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', `${k}.json`), 'utf8'));
const sc = parseYAML(fs.readFileSync(path.join(here, '..', 'scenarios', 'tnx-rapid-rise.yaml'), 'utf8'));
const meta = { TNX: { kind: 'level', calendar: 'us' }, SPX: { kind: 'price', calendar: 'us' } };
const res = runScenario({ ...sc, targets: ['SPX'], horizons: [21, 63, 126] }, { TNX: fx('TNX'), SPX: fx('SPX') }, meta);

// start, end, bp, ret_during, maxdd_during, after 21 / 63 / 126 (undefined = "compute", null = not matured)
const EXPECTED = [
  ['2021-12-03', '2022-06-14', 214, -17.7, -22.1, 3.4, 5.6, 4.3],
  ['2022-08-01', '2022-10-24', 165, -7.8, -16.9, 6.1, 6.9, 8.9],
  ['2023-01-18', '2023-03-02', 71, 1.3, -5.5, 3.2, 6.0, 13.2],
  ['2023-04-05', '2023-10-19', 168, 4.6, -7.8, 5.5, 13.4, 17.1],
  ['2023-12-27', '2024-04-25', 91, 5.6, -5.5, 5.1, 8.1, 15.0],
  ['2024-09-16', '2025-01-13', 116, 3.6, -4.3, 3.7, -7.4, 7.3],
  ['2025-04-04', '2025-05-21', 57, 15.2, -5.5, 3.1, 9.0, undefined],
  ['2026-08-04', '2026-10-05', 68, 0.5, -3.2, -1.1, null, null],
];
const TOL = 0.06; // reference values are rounded to 0.1

const near = (actual, expected, what) =>
  assert.ok(Math.abs(actual - expected) <= TOL, `${what}: got ${actual?.toFixed(3)}, expected ${expected}`);

test('tnx-rapid-rise: 8 episodes with the reference start/end dates', () => {
  assert.deepEqual(res.episodes.map((e) => [e.start, e.end]), EXPECTED.map((r) => [r[0], r[1]]));
  assert.ok(res.episodes.every((e) => e.shape === 'interval'));
});

test('tnx-rapid-rise: per-episode SPX metrics', () => {
  res.episodes.forEach((e, i) => {
    const [s, , bp, rd, dd, a21, a63, a126] = EXPECTED[i];
    const t = e.targets.SPX;
    assert.equal(e.trigger.move_unit, 'bp');
    near(e.trigger.move, bp, `${s} bp`);
    near(t.ret_during, rd, `${s} ret_during`);
    near(t.maxdd_during, dd, `${s} maxdd_during`);
    near(t.ret_after_21, a21, `${s} after 21`);
    for (const [h, x] of [[63, a63], [126, a126]]) {
      if (x === null) assert.equal(t[`ret_after_${h}`], null, `${s} after ${h} should be unmatured`);
      else if (x === undefined) assert.ok(Number.isFinite(t[`ret_after_${h}`]), `${s} after ${h} should be computed`);
      else near(t[`ret_after_${h}`], x, `${s} after ${h}`);
    }
  });
});

test('tnx-rapid-rise: summary + baseline', () => {
  const a = res.aggregates.SPX;
  assert.equal(a.during.n, 8);
  assert.equal(a.during.negative, 2, '2 of 8 legs negative');
  near(a.during.maxdd_median, -5.5, 'median max drawdown');
  near(a.horizons[21].mean, 3.6, 'average after 1M');
  assert.ok(Math.abs(a.horizons[63].mean - 5.9) <= 0.1, `average after 3M ~5.9, got ${a.horizons[63].mean}`);
  assert.equal(a.horizons[21].n, 8);
  assert.equal(a.horizons[63].n, 7);
  near(a.horizons[21].baseline.median, 1.3, 'baseline 1M median');
  near(a.horizons[63].baseline.median, 3.9, 'baseline 3M median');
  near(a.horizons[21].edge, a.horizons[21].median - a.horizons[21].baseline.median, 'edge');
});

test('tnx-rapid-rise: labels and plain-language summary', () => {
  assert.equal(res.episodes[0].label, '2022H1 Fed 啟動升息');
  assert.match(res.summary_zh, /共 8 次/);
});
