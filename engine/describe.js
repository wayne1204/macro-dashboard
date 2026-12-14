// Plain-language (zh-TW) descriptions of rules and scenarios.

import { normalizeRule } from './triggers.js';

const nameOf = (meta, k) => meta[k]?.short_zh ?? meta[k]?.name_zh ?? k;

function unitOf(meta, k, units) {
  if (units === 'pct') return '%';
  if (meta[k]?.kind === 'level') return ' 個百分點';
  const u = meta[k]?.unit;
  return u ? ` ${u}` : '';
}

const num = (x) => (Number.isInteger(x) ? String(x) : String(Number(x.toFixed(4))));

/** @param {any} rule @param {Record<string, any>} meta */
export function describeRule(rule, meta = {}) {
  const r = normalizeRule(rule);
  const nm = r.series ? nameOf(meta, r.series) : '';
  switch (r.type) {
    case 'swing_rise':
    case 'swing_fall': {
      const u = unitOf(meta, r.series, r.units ?? 'abs');
      const up = r.type === 'swing_rise';
      return `${nm} 從波段${up ? '低點上升' : '高點下降'} ${num(r.min_move ?? 0)}${u}以上（反轉門檻 ${num(r.reversal)}${u}）`;
    }
    case 'rolling_change': {
      const up = r.direction ? r.direction === 'up' : r.threshold >= 0;
      const u = unitOf(meta, r.series, r.units ?? 'pct');
      let s = `${nm} ${r.window ?? 21} 個交易日內${up ? '上升' : '下跌'} ${num(Math.abs(r.threshold))}${u}以上`;
      if ((r.min_days ?? 1) > 1) s += `，持續 ${r.min_days} 天以上`;
      if (r.as_point) s += '（取第一天）';
      return s;
    }
    case 'above':
    case 'below': {
      let s = `${nm} ${r.type === 'above' ? '高於' : '低於'} ${num(r.value)}`;
      if ((r.min_days ?? 1) > 1) s += ` 連續 ${r.min_days} 個交易日以上`;
      if (r.as_point) s += r.type === 'above' ? '（突破當天）' : '（跌破當天）';
      return s;
    }
    case 'percentile': {
      const low = (r.side ?? 'low') === 'low';
      if (r.mode === 'ytd') return `${nm} 位於今年區間 ${low ? '≤' : '≥'} ${num(r.pct ?? 5)}%`;
      if (r.mode === 'range') return `${nm} 位於過去 ${r.window ?? 252} 日區間 ${low ? '≤' : '≥'} ${num(r.pct ?? 5)}%`;
      return `${nm} 位於過去 ${r.window ?? 252} 日的 ${low ? '≤' : '≥'} 第 ${num(r.pct ?? 5)} 百分位`;
    }
    case 'drawdown':
      return `${nm} 自高點回落 ${num(Math.abs(r.pct ?? 10))}% 以上`;
    case 'cross_ma':
      return `${nm} ${(r.direction ?? 'up') === 'up' ? '向上突破' : '向下跌破'} ${r.window ?? 200} 日均線`;
    case 'all':
    case 'any': {
      const parts = r.rules.map((x) => describeRule(x, meta));
      let s = parts.join(r.type === 'all' ? '，且 ' : '，或 ');
      if (r.within) s += `（${r.within} 個交易日內）`;
      if (r.as_point) s += '（取第一天）';
      return s;
    }
    case 'not':
      return `並非「${describeRule(r.rule, meta)}」`;
    default:
      return r.type;
  }
}

/**
 * One-line description of a scenario.
 * @param {any} sc normalized scenario @param {Record<string, any>} meta @param {number} [n] episode count
 */
export function describeScenario(sc, meta = {}, n) {
  let s = '';
  if (sc.since_rel) s += `近 ${parseInt(sc.since_rel, 10)} 年（${sc.since} 起${sc.until ? `至 ${sc.until}` : ''}），`;
  else if (sc.since && sc.until) s += `${sc.since} 至 ${sc.until}，`;
  else if (sc.since) s += `${sc.since} 起，`;
  else if (sc.until) s += `至 ${sc.until}，`;
  s += describeRule(sc.trigger, meta);
  if (sc.cooldown) s += `，事件間隔至少 ${sc.cooldown} 個交易日`;
  if (sc.include_windows?.length) s += `，另手動加入 ${sc.include_windows.length} 段`;
  if (n !== undefined) s += `：共 ${n} 次`;
  return s + '。';
}
