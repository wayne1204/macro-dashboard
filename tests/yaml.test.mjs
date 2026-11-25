import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYAML, toYAML, normalizeRule, ruleSeries } from '../engine/index.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scenarios');

test('parse the built-in scenario', () => {
  const sc = parseYAML(fs.readFileSync(path.join(dir, 'tnx-rapid-rise.yaml'), 'utf8'));
  assert.equal(sc.id, 'tnx-rapid-rise');
  assert.equal(sc.since, '2021-12-01');
  assert.equal(sc.until, null);
  assert.deepEqual(sc.trigger, { type: 'swing_rise', series: 'TNX', reversal: 0.4, min_move: 0.6, units: 'abs' });
  assert.deepEqual(sc.include_windows, [['2025-04-04', '2025-05-21'], ['2026-08-04', '2026-10-05']]);
  assert.deepEqual(sc.exclude_windows, []);
  assert.deepEqual(sc.horizons, [5, 21, 63, 126]);
  assert.equal(sc.labels['2021-12-03'], '2022H1 Fed 啟動升息');
});

test('all ten built-ins parse and reference known series', () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'));
  assert.equal(files.length, 10);
  for (const f of files) {
    const sc = parseYAML(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.equal(`${sc.id}.yaml`, f);
    assert.ok(sc.name_zh);
    normalizeRule(sc.trigger);
    assert.ok(ruleSeries(sc.trigger).size >= 1, f);
  }
});

test('nested block sequences of mappings (combinators)', () => {
  const sc = parseYAML(fs.readFileSync(path.join(dir, 'risk-off-sync.yaml'), 'utf8'));
  assert.equal(sc.trigger.all.length, 3);
  assert.deepEqual(sc.trigger.all[2], { type: 'rolling_change', series: 'TNX', window: 10, threshold: -0.15, units: 'abs' });
  assert.equal(sc.trigger.as_point, true);
});

test('flow maps, quotes, comments', () => {
  const y = parseYAML('a: {x: 1, y: [1, 2]}  # c\nb: "q: #1"\nc: \'it\'\'s\'\nd: ~\ne: -0.5\nf: "0.00"\n');
  assert.deepEqual(y, { a: { x: 1, y: [1, 2] }, b: 'q: #1', c: "it's", d: null, e: -0.5, f: '0.00' });
});

test('toYAML round-trips scenarios', () => {
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
    const sc = parseYAML(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.deepEqual(parseYAML(toYAML(sc)), sc, f);
  }
  const odd = { s: 'a: b', n: '123', t: 'true', zh: '殖利率', e: [], arr: [{ k: 1 }, { k: 2, m: [1, [2, 3]] }] };
  assert.deepEqual(parseYAML(toYAML(odd)), odd);
});
