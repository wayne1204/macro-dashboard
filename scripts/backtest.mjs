#!/usr/bin/env node
// Ad-hoc scenario runs.
//   node scripts/backtest.mjs --scenario scenarios/vix-spike-30.yaml
//   node scripts/backtest.mjs --trigger rolling_change --series OIL --window 21 \
//        --threshold 25 --units pct --targets SPX,TAIEX
// Options: --since --until --targets --horizons --anchor --cooldown --target (table target)
//          --json (print the full result)  --yaml (print the scenario as YAML)
// Any other --key value pair becomes a trigger parameter.
import { runScenario, toYAML } from '../engine/index.js';
import { loadMeta, loadStore, loadScenarioFile, stringifyRounded } from './lib.mjs';

const SCEN_KEYS = new Set(['since', 'until', 'targets', 'horizons', 'anchor', 'cooldown', 'id', 'name_zh']);
const FLAGS = new Set(['json', 'yaml', 'as_point']);

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2).replace(/-/g, '_');
    const next = argv[i + 1];
    if (FLAGS.has(k) && (next === undefined || next.startsWith('--'))) { o[k] = true; continue; }
    o[k] = next; i++;
  }
  return o;
}
const val = (s) => (s === 'true' ? true : s === 'false' ? false : s !== '' && !Number.isNaN(Number(s)) ? Number(s) : s);

export function scenarioFromArgs(o) {
  if (o.scenario) {
    const sc = loadScenarioFile(o.scenario);
    for (const k of SCEN_KEYS) if (o[k] !== undefined) sc[k] = o[k];
    if (typeof sc.targets === 'string') sc.targets = sc.targets.split(',');
    if (typeof sc.horizons === 'string') sc.horizons = sc.horizons.split(',').map(Number);
    if (o.cooldown !== undefined) sc.cooldown = Number(o.cooldown);
    return sc;
  }
  if (!o.trigger) throw new Error('need --scenario FILE or --trigger TYPE --series KEY ...');
  const trigger = { type: o.trigger };
  for (const [k, v] of Object.entries(o)) {
    if (['trigger', 'json', 'yaml', 'target', 'scenario'].includes(k) || SCEN_KEYS.has(k)) continue;
    trigger[k] = val(String(v));
  }
  return {
    id: o.id ?? 'cli', name_zh: o.name_zh ?? 'CLI 情境',
    since: o.since ?? null, until: o.until ?? null, trigger,
    targets: o.targets ? o.targets.split(',') : ['SPX'],
    horizons: o.horizons ? o.horizons.split(',').map(Number) : [5, 21, 63, 126],
    anchor: o.anchor ?? 'end', cooldown: o.cooldown ? Number(o.cooldown) : 0,
  };
}

const f1 = (x, sign = true) => (x === null || x === undefined ? '' : `${sign && x > 0 ? '+' : ''}${x.toFixed(1)}`);

function main() {
  const o = parseArgs(process.argv.slice(2));
  const sc = scenarioFromArgs(o);
  if (o.yaml) { process.stdout.write(toYAML(sc)); return; }
  const res = runScenario(sc, loadStore(sc), loadMeta());
  if (o.json) { process.stdout.write(stringifyRounded(res) + '\n'); return; }
  const tk = o.target ?? res.scenario.targets?.[0] ?? 'SPX';
  const hs = (sc.horizons ?? [5, 21, 63, 126]);
  console.log(res.summary_zh);
  console.log(`target ${tk}  window ${res.window.start} → ${res.window.end}  shape ${res.shape}`);
  const head = ['start', 'end', 'days', 'move', 'ret_dur', 'maxdd', ...hs.map((h) => `+${h}d`)];
  console.log(head.map((h) => h.padStart(11)).join(''));
  for (const e of res.episodes) {
    const t = e.targets[tk] ?? {};
    const mv = e.trigger.move === null ? '' : `${f1(e.trigger.move)}${e.trigger.move_unit}`;
    console.log([e.start, e.shape === 'interval' ? e.end : '', e.days, mv, f1(t.ret_during), f1(t.maxdd_during),
      ...hs.map((h) => f1(t[`ret_after_${h}`]))].map((x) => String(x).padStart(11)).join('') + (e.open ? '  (進行中)' : ''));
  }
  const a = res.aggregates[tk];
  console.log('\nh        n   hit%   mean  median    min    max | base_med  edge');
  for (const h of hs) {
    const s = a.horizons[h];
    console.log(`${String(h).padEnd(5)}${String(s.n).padStart(4)} ${f1(s.hit_rate, false).padStart(6)} ${f1(s.mean).padStart(6)} ${f1(s.median).padStart(7)} ${f1(s.min).padStart(6)} ${f1(s.max).padStart(6)} | ${f1(s.baseline.median).padStart(8)} ${f1(s.edge).padStart(5)}${s.n < 5 ? '  (n<5)' : ''}`);
  }
  if (a.during) console.log(`during: n ${a.during.n}, negative ${a.during.negative}, median maxdd ${f1(a.during.maxdd_median)}%`);
  console.log(`目前是否符合: ${res.current.active ? `是（第 ${res.current.episode + 1} 段）` : '否'}`);
}

try { main(); } catch (e) { console.error(e.message); process.exit(1); }
