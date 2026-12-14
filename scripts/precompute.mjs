#!/usr/bin/env node
// Run every scenarios/*.yaml and write data/backtests/{id}.json + index.json.
import fs from 'node:fs';
import path from 'node:path';
import { runScenario, correlationAnalysis } from '../engine/index.js';
import { ROOT, DATA, loadMeta, loadStore, loadScenarioFile, stringifyRounded } from './lib.mjs';

const dir = path.join(ROOT, 'scenarios');
const out = path.join(DATA, 'backtests');
fs.mkdirSync(out, { recursive: true });
const meta = loadMeta();
const index = [];
let failed = 0;

for (const f of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
  try {
    const sc = loadScenarioFile(path.join(dir, f));
    const res = runScenario(sc, loadStore(sc), meta);
    res.generated_at = new Date().toISOString();
    fs.writeFileSync(path.join(out, `${sc.id}.json`), stringifyRounded(res) + '\n');
    index.push({
      id: sc.id, name_zh: sc.name_zh, description_zh: sc.description_zh ?? null,
      file: `data/backtests/${sc.id}.json`, shape: res.shape, n: res.episodes.length,
      targets: res.scenario.targets ?? null, current_active: res.current.active, last_date: res.last_date,
    });
    console.log(`${sc.id.padEnd(22)} ${String(res.episodes.length).padStart(4)} episodes  ${res.current.active ? '● 目前符合' : ''}`);
  } catch (e) {
    failed++;
    console.error(`!! ${f}: ${e.message}`);
  }
}
// keep the order of a curated list first, then the rest alphabetically
const ORDER = ['tnx-rapid-rise', 'tnx-rapid-fall', 'vix-spike-30', 'vix-calm-15', 'dxy-surge',
  'oil-shock', 'oil-crash', 'gold-up-stocks-down', 'risk-off-sync', 'vix-dxy-high', 'dxy-1y-high'];
index.sort((a, b) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99) || a.id.localeCompare(b.id));
fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify({ generated_at: new Date().toISOString(), scenarios: index }, null, 2) + '\n');

// correlation analysis of the five dashboard indicators -> data/correlation.json
try {
  const keys = ['VIX', 'DXY', 'OIL', 'GOLD', 'TNX'];
  const store = Object.fromEntries(keys.map((k) => [k, JSON.parse(fs.readFileSync(path.join(DATA, 'series', `${k}.json`), 'utf8'))]));
  const corr = correlationAnalysis(store, keys, meta, { window: 252, years: [1, 5, 20], historyYears: 20, sampleEvery: 5 });
  corr.generated_at = new Date().toISOString();
  fs.writeFileSync(path.join(DATA, 'correlation.json'), stringifyRounded(corr, 3) + '\n');
  const s = corr.stats;
  console.log(`correlation            ${Object.keys(s).length} pairs, ${corr.rolling.dates.length} points  ` +
    Object.entries(s).filter(([, v]) => v.percentile >= 90 || v.percentile <= 10).map(([k, v]) => `${k} ${v.now.toFixed(2)} (${Math.round(v.percentile)}%)`).join(', '));
} catch (e) {
  failed++;
  console.error(`!! correlation: ${e.message}`);
}
process.exit(failed ? 1 : 0);
