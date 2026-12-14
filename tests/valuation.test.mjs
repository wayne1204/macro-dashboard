// Index valuation vs the 10-year yield (engine/valuation.js + valuation.yaml).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseYAML, impliedLevel, impliedERP, peRatio, steps, normalizeValuation, valuationTable,
} from '../engine/index.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('impliedLevel: EPS / (yield + ERP)', () => {
  close(impliedLevel(2650, 4.9, 0.5), 2650 / 0.054);
  close(impliedLevel(2650, 4.9, 2.5), 2650 / 0.074);
  assert.equal(Math.round(impliedLevel(2385, 4.9, 1.5)), 37266);
  assert.equal(impliedLevel(2650, -1, 0.5), null);
  assert.equal(impliedLevel(0, 4.9, 0.5), null);
});

test('impliedERP inverts impliedLevel', () => {
  const lv = impliedLevel(2070, 4.9, 1.3);
  close(impliedERP(2070, lv, 4.9), 1.3);
  close(impliedERP(2650, 37028.17, 4.9), 2650 / 37028.17 * 100 - 4.9);
  close(peRatio(2070, 37028.17), 37028.17 / 2070);
});

test('steps: inclusive, no float drift, rejects bad ranges', () => {
  assert.deepEqual(steps(0.5, 2.5, 0.5), [0.5, 1, 1.5, 2, 2.5]);
  assert.deepEqual(steps(0.1, 0.4, 0.1), [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(steps(1, 1, 0.5), [1]);
  assert.throws(() => steps(2, 1, 0.5));
  assert.throws(() => steps(0, 1, 0));
});

test('valuation.yaml parses and normalizes', () => {
  const v = normalizeValuation(parseYAML(fs.readFileSync(path.join(ROOT, 'valuation.yaml'), 'utf8')));
  assert.equal(v.index, 'TAIEX');
  assert.equal(v.yield, 'TNX');
  assert.deepEqual(v.erp, { min: 0.5, max: 2.5, step: 0.5 });
  assert.ok(v.eps.length >= 2);
  assert.ok(v.eps.some((e) => e.id === v.default));
  assert.ok(v.yield_offsets.includes(0));
  const series = parseYAML(fs.readFileSync(path.join(ROOT, 'series.yaml'), 'utf8')).series.map((s) => s.key);
  assert.ok(series.includes(v.index) && series.includes(v.yield));
});

test('normalizeValuation rejects bad configs', () => {
  assert.throws(() => normalizeValuation({ eps: [] }));
  assert.throws(() => normalizeValuation({ eps: [{ id: 'a', value: -1 }] }));
  assert.throws(() => normalizeValuation({ eps: [{ id: 'a', value: 1 }, { id: 'a', value: 2 }] }));
  assert.equal(normalizeValuation({ eps: [{ id: 'a', value: 1 }], default: 'zzz' }).default, 'a');
});

test('valuationTable: grid by ERP and by yield (2026-12-15 reference)', () => {
  const eps = [{ id: 'a', label_zh: '2027', value: 2650 }, { id: 'b', label_zh: '2027 −10%', value: 2385 }];
  const t = valuationTable({ eps, level: 37028.17, yieldPct: 4.9, erps: [0.5, 1.5, 2.5], yields: [4.4, 4.9, 5.4], focus: 'b' });
  assert.deepEqual(t.byErp.map((r) => r.cells.map((c) => Math.round(c.level))), [[49074, 44167], [41406, 37266], [35811, 32230]]);
  close(t.byErp[0].pe, 100 / 5.4);
  close(t.scenarios[0].implied_erp, 2.2567, 1e-4);
  close(t.scenarios[1].implied_erp, 1.5411, 1e-4);
  assert.equal(t.focus, 'b');
  assert.deepEqual(t.byYield[1].cells.map((c) => Math.round(c.level)), [44167, 37266, 32230]);
  close(t.byErp[1].cells[1].vs_now, (2385 / 0.064 / 37028.17 - 1) * 100);
});
