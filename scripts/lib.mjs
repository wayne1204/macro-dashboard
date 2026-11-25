// Node-side helpers shared by precompute.mjs and backtest.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYAML, ruleSeries, normalizeScenario } from '../engine/index.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.join(ROOT, 'data');

export const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** Registry info by key (from data/series/index.json written by fetch.py). */
export function loadMeta(dataDir = DATA) {
  const idx = readJSON(path.join(dataDir, 'series', 'index.json'));
  return Object.fromEntries(idx.series.map((s) => [s.key, s]));
}

/** Load the series a scenario needs: {KEY: [[date, value], ...]}. */
export function loadStore(sc, dataDir = DATA) {
  const n = normalizeScenario(sc);
  const keys = new Set([...ruleSeries(n.trigger), ...n.targets]);
  const store = {};
  for (const k of keys) {
    const p = path.join(dataDir, 'series', `${k}.json`);
    if (!fs.existsSync(p)) throw new Error(`missing ${path.relative(ROOT, p)} — run python fetch.py`);
    store[k] = readJSON(p);
  }
  return store;
}

export function loadScenarioFile(p) {
  const sc = parseYAML(fs.readFileSync(p, 'utf8'));
  if (!sc.id) sc.id = path.basename(p).replace(/\.ya?ml$/, '');
  return sc;
}

/** JSON.stringify with numbers rounded to `nd` decimals. */
export function stringifyRounded(obj, nd = 4) {
  const f = 10 ** nd;
  return JSON.stringify(obj, (_k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * f) / f : v));
}
