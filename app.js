// 市場五大儀表板 — front end (plain JS + ECharts). The backtest engine is the
// same module the Node precompute uses, so custom scenarios run in the browser.
import {
  runScenario, PARAMS, toYAML, normalizeRule, parseYAML, normalizeValuation, valuationTable, impliedLevel, steps,
} from './engine/index.js';

const $ = (sel, el = document) => el.querySelector(sel);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
};

const state = {
  summary: null,
  meta: {},            // registry by key
  registry: [],
  scenarios: [],       // built-in index
  cache: new Map(),    // series key -> rows promise
  result: null,
  target: null,
  sort: { key: 'start', dir: 1 },
  builtinId: null,
  extras: null,        // include/exclude windows + labels carried over from a built-in
  charts: {},
};

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------
const decimalsOf = (fmt) => (fmt && fmt.includes('.') ? fmt.split('.')[1].length : 0);
function fmtNum(v, decimals = 2, thousands = false) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: thousands });
}
function fmtSeries(key, v) {
  const f = state.meta[key]?.format ?? '0.00';
  return fmtNum(v, decimalsOf(f), f.includes(','));
}
const fmtPct = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(d)}%`);
const signCls = (x) => (x === null || x === undefined ? '' : x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const yymmdd = (d) => (d ? `${d.slice(2, 4)}/${d.slice(5, 7)}/${d.slice(8, 10)}` : '');
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const nameOf = (k) => state.meta[k]?.name_zh ?? k;
const shortOf = (k) => state.meta[k]?.short_zh ?? nameOf(k);
/** trigger series of a result, primary first (older results only carry the primary) */
const trigKeys = (res) => {
  const ks = res.series_keys?.length ? res.series_keys : [res.trigger_series];
  return [res.trigger_series, ...ks.filter((k) => k !== res.trigger_series)];
};
const TRIG_COLORS = ['--accent', '--accent-3', '--accent-4'];

// display range of the time-series charts: 1 / 5 / 10 years back from the last date, or everything
const RANGES = [['1y', '1 年'], ['5y', '5 年'], ['10y', '10 年'], ['all', '全部']];
state.range = 'all';      // backtest chart
state.corrRange = 'all';  // rolling-correlation charts
const rangeStart = (lastDate, k) => (k === 'all' ? null : `${Number(lastDate.slice(0, 4)) - parseInt(k, 10)}${lastDate.slice(4)}`);
function rangeTabs(current, onPick, label) {
  return h('div', { class: 'tabs range-tabs', role: 'group', 'aria-label': label },
    RANGES.map(([k, lab]) => h('button', { type: 'button', class: 'tab', 'aria-pressed': String(k === current), text: lab, onclick: () => onPick(k) })));
}

/**
 * Y-axis for a price series. Wide ranges (max/min >= 3) are drawn on a log scale
 * with readable "doubling" ticks (500, 1,000, 2,000, 4,000 …): values are plotted
 * as log10 and the axis steps by log10(2). Narrow ranges use a linear axis.
 * @returns {{tf: (v: number) => number, axis: object, log: boolean}}
 */
function priceAxis(values) {
  const lo = Math.min(...values), hi = Math.max(...values);
  if (!(lo > 0) || hi / lo < 3) return { tf: (v) => v, axis: { type: 'value', scale: true }, log: false };
  const p = 10 ** Math.floor(Math.log10(lo));
  const base = [5, 2, 1].map((m) => m * p).find((b) => b <= lo);
  const nice = (v) => Number(v.toPrecision(2)).toLocaleString('en-US');
  return {
    tf: (v) => Math.log10(v),
    log: true,
    axis: {
      type: 'value', min: Math.log10(base), max: Math.log10(hi) + 0.03, interval: Math.log10(2),
      axisLabel: { formatter: (v) => nice(10 ** v), showMaxLabel: false },
    },
  };
}
const trigVal = (e, k, which = 'start') => e.trigger.by_series?.[k]?.[which] ?? (k === e.trigger.series ? e.trigger[which] : null);
const fmtMove = (m, unit) => (m === null || m === undefined ? '—' : unit === 'bp' ? `${m > 0 ? '+' : m < 0 ? '−' : ''}${Math.abs(Math.round(m))} bp` : fmtPct(m));

async function getJSON(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
function loadSeries(key) {
  if (!state.cache.has(key)) state.cache.set(key, getJSON(`data/series/${key}.json`));
  return state.cache.get(key);
}

// ---------------------------------------------------------------------------
// header + cards
// ---------------------------------------------------------------------------
function renderHeader(s) {
  $('#headline').textContent = s.headline_zh;
  $('#updated').textContent = s.updated_tw ? `更新時間：${s.updated_tw}（台北時間）` : '';
}

function renderCards(s) {
  const root = $('#cards');
  root.replaceChildren();
  for (const c of s.indicators) {
    const thousands = c.key === 'GOLD';
    const f = (v) => fmtNum(v, c.decimals, thousands);
    const span = c.max - c.min;
    const pos = span ? ((c.last - c.min) / span) * 100 : 50;
    const firstPos = span ? ((c.first - c.min) / span) * 100 : 50;
    const spark = h('div', { class: 'spark', role: 'img', 'aria-label': `${c.name_zh} 近一年每日收盤走勢` });
    const unit = c.unit === '%' ? '%' : c.unit;
    const card = h('article', { class: 'card', 'aria-label': c.name_zh },
      h('div', { class: 'card-top' },
        h('div', {}, h('div', { class: 'card-name', text: c.name_zh }), h('div', { class: 'card-look', text: c.look_zh })),
        h('span', { class: `pill ${c.zone}`, text: c.zone_zh })),
      h('div', { class: 'big' }, f(c.last), h('span', { class: 'unit', text: unit })),
      h('div', { class: 'card-sub' },
        h('span', {}, '近一年 ', h('b', { class: signCls(c.chg), text: fmtPct(c.chg) })),
        h('span', {}, '位於區間 ', h('b', { text: `${c.pos}%` }))),
      h('div', { class: 'range', role: 'img', 'aria-label': `近一年區間 ${f(c.min)} 到 ${f(c.max)}，目前位於 ${c.pos}%，一年前 ${f(c.first)}` },
        h('div', { class: 'track' }),
        h('div', { class: 'fill', style: `width:${pos}%` }),
        h('div', { class: 'tick', style: `left:${firstPos}%`, title: `一年前 ${f(c.first)}` }),
        h('div', { class: 'dot', style: `left:${pos}%` })),
      h('div', { class: 'range-labels' },
        h('span', {}, `低 ${f(c.min)}`, h('small', { text: yymmdd(c.minDate) })),
        h('span', { class: 'hi' }, `高 ${f(c.max)}`, h('small', { text: yymmdd(c.maxDate) }))),
      spark,
      h('div', { class: 'spark-dates' }, h('span', { class: 'sd0' }), h('span', { class: 'sd1' })),
      h('p', { class: 'interp', text: c.interpretation_zh, style: 'margin:0' }));
    root.append(card);
    card._spark = { el: spark, c, f };
  }
}

async function renderSparks() {
  const cardsData = await getJSON('data/cards.json');
  for (const card of document.querySelectorAll('.card')) {
    const { el, c, f } = card._spark;
    const rows = cardsData[c.key]?.rows ?? [];
    if (!rows.length) continue;
    $('.sd0', card).textContent = yymmdd(rows[0][0]);
    $('.sd1', card).textContent = yymmdd(rows[rows.length - 1][0]);
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el, null, { renderer: 'svg' });
    const last = rows[rows.length - 1];
    const mk = (d, v, color, size = 8) => ({ coord: [d, v], symbol: 'circle', symbolSize: size, itemStyle: { color, borderColor: css('--surface'), borderWidth: 2 }, label: { show: false } });
    chart.setOption({
      animation: false,
      grid: { left: 4, right: 6, top: 6, bottom: 4 },
      xAxis: { type: 'category', data: rows.map((r) => r[0]), show: false, boundaryGap: false },
      yAxis: { type: 'value', show: false, scale: true },
      tooltip: {
        trigger: 'axis', confine: true, axisPointer: { type: 'line', lineStyle: { color: css('--text-3') } },
        backgroundColor: css('--surface'), borderColor: css('--border'), textStyle: { color: css('--text'), fontSize: 12 },
        formatter: (p) => `${p[0].axisValue}<br><b>${f(p[0].value)}</b>`,
      },
      series: [{
        type: 'line', data: rows.map((r) => r[1]), showSymbol: false, smooth: false,
        lineStyle: { width: 1.5, color: css('--accent') }, itemStyle: { color: css('--accent') },
        areaStyle: { color: css('--shade') },
        markPoint: {
          silent: true, animation: false,
          data: [mk(c.minDate, c.min, css('--green')), mk(c.maxDate, c.max, css('--amber')), mk(last[0], last[1], css('--accent'), 10)],
        },
      }],
    }, true);
    state.charts[`spark-${c.key}`] = chart;
  }
}

// ---------------------------------------------------------------------------
// correlation section
// ---------------------------------------------------------------------------
const CORR_PERIODS = [['1y', '近 1 年'], ['5y', '近 5 年'], ['20y', '近 20 年']];
state.corr = null;
state.corrPeriod = '1y';
state.corrCols = 0;

const fmtCorr = (v) => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}`);
const pairName = (id) => id.split('/').map(shortOf).join(' × ');

function renderCorrelation() {
  const c = state.corr;
  if (!c) return;
  $('#corr-tabs').replaceChildren(...CORR_PERIODS.filter(([k]) => c.matrices[k]).map(([k, lab]) => h('button', {
    class: 'tab', role: 'tab', 'aria-selected': String(k === state.corrPeriod), text: lab,
    onclick: () => { state.corrPeriod = k; renderCorrelation(); },
  })));
  const m = c.matrices[state.corrPeriod];
  $('#corr-matrix-note').textContent = `${m.from} 至 ${m.to}，${m.n.toLocaleString()} 個交易日。`;
  renderCorrTable(c);
  drawCorrMatrix(c);
  drawCorrRolling(c);
}

function renderCorrTable(c) {
  const rows = Object.entries(c.stats);
  const head = h('tr', {}, ['組合', '目前', '3 個月前', '1 年前', '20 年平均', '20 年分位'].map((t, i) => h('th', { class: i ? '' : 'l', scope: 'col', style: 'cursor:default', text: t })));
  const body = rows.map(([id, s]) => {
    const p = Math.round(s.percentile);
    const tag = s.now >= s.max - 1e-9 ? ['hi', '20 年新高'] : s.now <= s.min + 1e-9 ? ['lo', '20 年新低']
      : p >= 90 ? ['hi', '偏高'] : p <= 10 ? ['lo', '偏低'] : null;
    return h('tr', {},
      h('td', { class: 'l', text: pairName(id) }),
      h('td', {}, h('b', { text: fmtCorr(s.now) })),
      h('td', { text: fmtCorr(s.m3) }),
      h('td', { text: fmtCorr(s.y1) }),
      h('td', { text: fmtCorr(s.mean) }),
      h('td', {}, `${p}%`, tag ? h('span', { class: `tag ${tag[0]}`, text: tag[1] }) : null));
  });
  $('#corr-table').replaceChildren(h('thead', {}, head), h('tbody', {}, body));
}

function drawCorrMatrix(c) {
  const el = $('#corr-matrix');
  const m = c.matrices[state.corrPeriod].matrix;
  const names = c.keys.map(shortOf);
  const data = [];
  m.forEach((row, i) => row.forEach((v, j) => { if (i !== j) data.push([j, i, v]); }));
  const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
  const narrow = el.clientWidth < 420;
  chart.setOption({
    animation: false,
    grid: { left: 4, right: narrow ? 26 : 8, top: 6, bottom: 52, containLabel: true },
    tooltip: { ...tooltipBase(), formatter: (p) => `${names[p.value[1]]} × ${names[p.value[0]]}<br><b>${fmtCorr(p.value[2])}</b>` },
    xAxis: { type: 'category', data: names, axisTick: { show: false }, axisLine: { show: false }, splitArea: { show: false },
      axisLabel: { color: css('--text-2'), fontSize: narrow ? 10 : 11, interval: 0, rotate: narrow ? 30 : 0 } },
    yAxis: { type: 'category', data: names, inverse: true, axisTick: { show: false }, axisLine: { show: false },
      axisLabel: { color: css('--text-2'), fontSize: 11 } },
    visualMap: {
      min: -0.6, max: 0.6, calculable: false, orient: 'horizontal', left: 'center', bottom: 0, itemWidth: 12, itemHeight: 160,
      text: ['+0.6 以上', '−0.6 以下'], textStyle: { color: css('--text-2'), fontSize: 11 },
      inRange: { color: [css('--div-neg'), css('--div-neg-2'), css('--div-mid'), css('--div-pos-2'), css('--div-pos')] },
    },
    series: [{
      type: 'heatmap', data,
      itemStyle: { borderColor: css('--surface'), borderWidth: 2, borderRadius: 4 },
      label: { show: true, fontSize: 12, fontWeight: 600, formatter: (p) => fmtCorr(p.value[2]),
        color: css('--text') },
      emphasis: { itemStyle: { borderColor: css('--text'), borderWidth: 1 } },
    }, {
      // diagonal: the indicator itself
      type: 'scatter', symbol: 'rect', symbolSize: 1, silent: true,
      data: names.map((_, i) => [i, i]),
      label: { show: true, formatter: '—', color: css('--text-3'), fontSize: 12 },
    }],
  }, true);
  state.charts.corrMatrix = chart;
}

function drawCorrRolling(c) {
  const el = $('#corr-rolling');
  const ids = Object.keys(c.rolling.series);
  const W = el.clientWidth || 1000;
  const cols = W >= 1000 ? 5 : W >= 520 ? 2 : 1;
  state.corrCols = cols;
  const cellH = 170, gapY = 52, top0 = 40;
  const rowsN = Math.ceil(ids.length / cols);
  el.style.height = `${top0 + rowsN * cellH + (rowsN - 1) * gapY}px`;
  const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
  chart.resize();
  const accent = css('--accent'), ax = axisStyle();
  $('#corr-range').replaceChildren(rangeTabs(state.corrRange, (k) => { state.corrRange = k; drawCorrRolling(c); }, '滾動相關顯示期間'));
  const rd = c.rolling.dates, rs = rangeStart(rd[rd.length - 1], state.corrRange);
  const startIdx = rs ? Math.max(0, rd.findIndex((d) => d >= rs)) : 0;
  const shortRange = state.corrRange === '1y' || state.corrRange === '5y';
  $('#corr-leg-line').style.background = accent;
  $('#corr-leg-dot').style.cssText = `background:${accent};border-radius:50%;width:9px;height:9px`;
  const padL = 34, colW = W / cols;
  const grids = [], xAxis = [], yAxis = [], series = [], titles = [];
  ids.forEach((id, i) => {
    const r = Math.floor(i / cols), col = i % cols;
    const top = top0 + r * (cellH + gapY);
    grids.push({ left: col * colW + padL, width: colW - padL - 22, top, height: cellH - 34 });
    const s = c.stats[id];
    titles.push({
      text: pairName(id), left: col * colW + padL - 4, top: top - 34,
      textStyle: { fontSize: 13, fontWeight: 600, color: css('--text') },
      subtext: `目前 ${fmtCorr(s.now)}　平均 ${fmtCorr(s.mean)}　分位 ${Math.round(s.percentile)}%`,
      subtextStyle: { fontSize: 11, color: css('--text-2') }, itemGap: 2,
    });
    xAxis.push({ type: 'category', gridIndex: i, data: c.rolling.dates, boundaryGap: false, ...ax, splitLine: { show: false },
      axisLabel: { ...ax.axisLabel, fontSize: 10, formatter: (v) => (shortRange ? v.slice(0, 7) : v.slice(0, 4)),
        interval: (idx) => (idx - startIdx) % Math.max(1, Math.ceil((rd.length - startIdx) / 4)) === 0 } });
    yAxis.push({ type: 'value', gridIndex: i, min: -0.8, max: 0.8, interval: 0.4, ...ax,
      axisLabel: { ...ax.axisLabel, fontSize: 10, formatter: (v) => v.toFixed(1) } });
    const arr = c.rolling.series[id];
    series.push({
      id, name: pairName(id), type: 'line', xAxisIndex: i, yAxisIndex: i, data: arr, showSymbol: false,
      lineStyle: { width: 1.5, color: accent }, itemStyle: { color: accent }, areaStyle: { origin: 0, color: css('--shade') },
      markLine: { silent: true, symbol: 'none', label: { show: false }, data: [
        { yAxis: 0, lineStyle: { color: css('--text-3'), width: 1, type: 'solid' } },
        { yAxis: s.mean, lineStyle: { color: css('--text-3'), width: 1, type: 'dashed' } }] },
      markPoint: { silent: true, symbol: 'circle', symbolSize: 8, itemStyle: { color: accent, borderColor: css('--surface'), borderWidth: 2 },
        label: { show: false }, data: [{ coord: [arr.length - 1, arr[arr.length - 1]] }] },
    });
  });
  chart.setOption({
    animation: false, title: titles, grid: grids, xAxis, yAxis, series,
    // hidden slider: only the range buttons move the window
    dataZoom: [{ type: 'slider', show: false, xAxisIndex: ids.map((_, i) => i), startValue: startIdx, endValue: rd.length - 1 }],
    tooltip: { ...tooltipBase(), trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: css('--text-3') } },
      formatter: (ps) => `${ps[0].axisValue}<br>${ps[0].seriesName}：<b>${fmtCorr(ps[0].value)}</b>` },
  }, true);
  state.charts.corrRolling = chart;
}

// ---------------------------------------------------------------------------
// builder
// ---------------------------------------------------------------------------
const indicatorKeys = () => state.registry.filter((s) => (s.roles ?? []).includes('indicator') && s.n > 0).map((s) => s.key);
const targetKeys = () => state.registry.filter((s) => (s.roles ?? []).includes('target') && s.n > 0).map((s) => s.key);

function defaultRule(type = 'above', series = 'VIX') {
  const p = { type, series };
  for (const f of PARAMS[type].params) p[f.key] = f.def;
  return p;
}
let rules = [defaultRule()];

function renderRules() {
  const root = $('#rules');
  root.replaceChildren();
  rules.forEach((r, i) => {
    const schema = PARAMS[r.type];
    const typeSel = h('select', { 'aria-label': '觸發類型', onchange: (e) => { rules[i] = { ...defaultRule(e.target.value, r.series) }; renderRules(); } },
      Object.entries(PARAMS).map(([k, v]) => h('option', { value: k, selected: k === r.type, text: v.label_zh })));
    const serSel = h('select', { 'aria-label': '序列', onchange: (e) => { r.series = e.target.value; } },
      indicatorKeys().map((k) => h('option', { value: k, selected: k === r.series, text: nameOf(k) })));
    const fields = schema.params.filter((f) => !(f.key === 'window' && r.type === 'percentile' && r.mode === 'ytd')).map((f) => {
      const v = r[f.key] ?? f.def;
      if (f.type === 'bool') {
        return h('label', { class: 'field check' }, h('input', { type: 'checkbox', checked: !!v, onchange: (e) => { r[f.key] = e.target.checked; } }), h('span', { text: f.label_zh }));
      }
      if (f.type === 'select') {
        return h('label', { class: 'field' }, h('span', { text: f.label_zh }),
          h('select', { onchange: (e) => { r[f.key] = e.target.value; if (f.key === 'mode') renderRules(); } },
            f.options.map(([val, lab]) => h('option', { value: val, selected: val === v, text: lab }))));
      }
      return h('label', { class: 'field' }, h('span', { text: f.label_zh }),
        h('input', { type: 'number', step: f.step ?? 'any', value: v, onchange: (e) => { r[f.key] = e.target.value === '' ? f.def : Number(e.target.value); } }));
    });
    root.append(h('div', { class: 'rule' },
      h('div', { class: 'rule-head' }, h('span', { text: `規則 ${i + 1}` }),
        i > 0 ? h('button', { type: 'button', class: 'btn ghost small', text: '移除', onclick: () => { rules.splice(i, 1); renderRules(); } }) : null),
      h('div', { class: 'rule-grid' },
        h('label', { class: 'field' }, h('span', { text: '類型' }), typeSel),
        h('label', { class: 'field' }, h('span', { text: '序列' }), serSel),
        ...fields)));
  });
  $('#add-rule').hidden = rules.length >= 3;
  $('#join-wrap').hidden = rules.length < 2;
  $('#within-wrap').hidden = rules.length < 2 || $('#join').value !== 'all';
}

function renderTargets(selected) {
  const root = $('#target-boxes');
  root.replaceChildren(...targetKeys().map((k) => h('label', { class: 'chip' },
    h('input', { type: 'checkbox', value: k, checked: selected.includes(k) }), nameOf(k))));
}

/** Clean a rule for output: drop params irrelevant to the type/mode and default-false flags. */
function cleanRule(r) {
  const out = { type: r.type, series: r.series };
  for (const f of PARAMS[r.type].params) {
    let v = r[f.key] ?? f.def;
    if (f.key === 'window' && r.type === 'percentile' && r.mode === 'ytd') continue;
    if (f.type === 'bool' && !v) continue;
    if (f.key === 'min_days' && v <= 1) continue;
    out[f.key] = v;
  }
  return out;
}

function readBuilder() {
  const trig = rules.length === 1 ? cleanRule(rules[0]) : (() => {
    const t = { [$('#join').value]: rules.map(cleanRule) };
    const w = Number($('#within').value);
    if ($('#join').value === 'all' && w > 0) t.within = w;
    return t;
  })();
  const targets = [...document.querySelectorAll('#target-boxes input:checked')].map((x) => x.value);
  const horizons = $('#horizons').value.split(/[,\s，]+/).map(Number).filter((x) => Number.isInteger(x) && x > 0);
  const sc = {
    id: 'custom',
    name_zh: state.extras?.name_zh ? `${state.extras.name_zh}（自訂）` : '自訂情境',
    since: readSince(),
    until: $('#until').value || null,
    trigger: trig,
    targets: targets.length ? targets : ['SPX'],
    horizons: horizons.length ? horizons : [5, 21, 63, 126],
    anchor: $('#anchor').value,
    cooldown: Number($('#cooldown').value) || 0,
  };
  // A built-in's manual windows and labels only make sense for the same trigger
  // (same types and series); drop them once the rules change shape.
  if (state.extras && state.extras.sig === ruleSig(rules)) {
    for (const k of ['include_windows', 'exclude_windows', 'labels']) if (state.extras[k] && Object.keys(state.extras[k]).length) sc[k] = state.extras[k];
  } else if (state.extras) {
    sc.name_zh = '自訂情境';
  }
  return sc;
}

function readSince() {
  const lb = $('#lookback').value;
  if (lb === 'all') return null;
  if (lb === 'date') return $('#since').value || null;
  return lb;
}
function setSince(since) {
  const opts = [...$('#lookback').options].map((o) => o.value);
  if (since === null || since === undefined || since === '') $('#lookback').value = 'all';
  else if (/^\d+y$/.test(since) && opts.includes(since)) $('#lookback').value = since;
  else { $('#lookback').value = 'date'; $('#since').value = /^\d+y$/.test(since) ? '' : since; }
  $('#since-wrap').hidden = $('#lookback').value !== 'date';
}

const ruleSig = (rs) => rs.map((r) => `${r.type}:${r.series}`).join('|');

/** Populate the form from a scenario. Returns false if the trigger is too complex for the form. */
function fillBuilder(sc) {
  let t;
  try { t = normalizeRule(sc.trigger); } catch { return false; }
  const prim = (r) => { try { const n = normalizeRule(r); return PARAMS[n.type] ? n : null; } catch { return null; } };
  let rs, join = 'all', within = 0;
  if (PARAMS[t.type]) rs = [t];
  else if ((t.type === 'all' || t.type === 'any') && t.rules.length <= 3 && t.rules.every(prim)) {
    rs = t.rules.map(prim); join = t.type; within = t.within ?? 0;
  } else return false;
  rules = rs.map((r) => ({ ...defaultRule(r.type, r.series), ...r }));
  // a combinator's as_point applies to the result; carry it onto rule 1 so the shape is kept
  if (t.as_point && rules.length > 1) rules[0].as_point = rules[0].as_point ?? true;
  $('#join').value = join;
  $('#within').value = within;
  setSince(sc.since);
  $('#until').value = sc.until ?? '';
  $('#horizons').value = (sc.horizons ?? [5, 21, 63, 126]).join(', ');
  $('#anchor').value = sc.anchor ?? 'end';
  $('#cooldown').value = sc.cooldown ?? 0;
  renderTargets(sc.targets ?? ['SPX']);
  renderRules();
  if (state.extras) state.extras.sig = ruleSig(rules);
  return true;
}

// URL hash: #id=<builtin> or #s=<base64url(JSON)>
const b64enc = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64dec = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
function setHash(obj) {
  const p = new URLSearchParams(obj);
  history.replaceState(null, '', `#${p.toString()}`);
}

// ---------------------------------------------------------------------------
// running
// ---------------------------------------------------------------------------
async function runCustom(sc) {
  const msg = $('#builder-msg');
  msg.textContent = '計算中…';
  try {
    const keys = new Set([...seriesKeysOf(sc.trigger), ...sc.targets]);
    const store = {};
    await Promise.all([...keys].map(async (k) => { store[k] = await loadSeries(k); }));
    const t0 = performance.now();
    const res = runScenario(sc, store, state.meta);
    msg.textContent = `完成（${Math.round(performance.now() - t0)} ms，瀏覽器端計算）`;
    state.builtinId = null;
    $('#scenario-picker').value = '';
    setHash({ s: b64enc(JSON.stringify(sc)), t: state.target && sc.targets.includes(state.target) ? state.target : sc.targets[0] });
    showResult(res);
  } catch (e) {
    msg.textContent = '';
    $('#result').replaceChildren(h('p', { class: 'error', text: `無法計算：${e.message}` }));
  }
}

function seriesKeysOf(rule, out = new Set()) {
  if (Array.isArray(rule)) { rule.forEach((r) => seriesKeysOf(r, out)); return out; }
  if (!rule || typeof rule !== 'object') return out;
  if (rule.series) out.add(rule.series);
  for (const k of ['all', 'any', 'rules']) if (rule[k]) seriesKeysOf(rule[k], out);
  if (rule.not) seriesKeysOf(rule.not, out);
  return out;
}

async function loadBuiltin(id, target) {
  const entry = state.scenarios.find((s) => s.id === id) ?? state.scenarios[0];
  if (!entry) return;
  state.builtinId = entry.id;
  $('#scenario-picker').value = entry.id;
  $('#result').replaceChildren(h('p', { class: 'muted', text: '載入中…' }));
  const res = await getJSON(entry.file);
  const sc = res.scenario;
  state.extras = { name_zh: sc.name_zh, include_windows: sc.include_windows, exclude_windows: sc.exclude_windows, labels: sc.labels };
  const ok = fillBuilder(sc);
  $('#builder-msg').textContent = ok ? (sc.include_windows?.length ? `已載入「${sc.name_zh}」，沿用其 ${sc.include_windows.length} 段手動區段與標籤。` : `已載入「${sc.name_zh}」。`) : '此情境的規則較複雜，無法以表單編輯。';
  if (target && sc.targets.includes(target)) state.target = target;
  setHash({ id: entry.id, ...(state.target && sc.targets.includes(state.target) ? { t: state.target } : {}) });
  showResult(res);
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------
function showResult(res) {
  state.result = res;
  const targets = res.scenario.targets ?? ['SPX'];
  if (!targets.includes(state.target)) state.target = targets[0];
  renderResult();
}

function renderResult() {
  const res = state.result, tk = state.target;
  const root = $('#result');
  const agg = res.aggregates[tk];
  const isPoint = res.shape === 'point';
  const cur = res.current;
  const badge = h('span', { class: `badge ${cur.active ? 'on' : ''}` },
    cur.active ? '● 目前符合' : '○ 目前不符合',
    cur.active && cur.episode !== null ? h('a', { href: `#ep-${cur.episode}`, text: '（查看這一段）', onclick: (e) => { e.preventDefault(); flashRow(cur.episode); } }) : null);
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '標的' },
    (res.scenario.targets ?? []).map((k) => h('button', {
      class: 'tab', role: 'tab', 'aria-selected': String(k === tk), text: nameOf(k),
      onclick: () => {
        state.target = k;
        const p = new URLSearchParams(location.hash.slice(1)); p.set('t', k); history.replaceState(null, '', `#${p}`);
        renderResult();
      },
    })));

  root.replaceChildren(
    h('div', { class: 'res-head' },
      h('div', { class: 'res-title' }, h('h3', { text: res.name_zh }), badge),
      h('p', { class: 'muted', style: 'margin:0', text: `${res.summary_zh}資料至 ${res.last_date}。` }),
      tabs),
    renderTiles(res, agg, isPoint),
    h('div', { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' },
        h('h3', { text: `${trigKeys(res).map(shortOf).join('、')} 與 ${shortOf(tk)}` }),
        rangeTabs(state.range, (k) => { state.range = k; renderResult(); }, '走勢圖顯示期間')),
      h('div', { class: 'legend' },
        trigKeys(res).slice(0, 3).map((k, i) => h('span', {}, h('i', { style: `background:${css(TRIG_COLORS[i])}` }), nameOf(k))),
        h('span', {}, h('i', { style: `background:${css('--accent-2')}` }), nameOf(tk), '（最下）'),
        isPoint ? h('span', {}, h('i', { class: 'box', style: `background:${css('--accent')};border-radius:50%;width:9px;height:9px` }), '事件')
          : h('span', {}, h('i', { class: 'box', style: `background:${css('--shade')};border:1px solid ${css('--accent')}` }), '情境期間')),
      h('div', { id: 'main-chart', role: 'img', 'aria-label': '觸發序列與標的走勢圖，情境期間以陰影標示' })),
    h('div', { class: 'panel chart-panel' },
      h('h3', { text: `之後報酬分布：${nameOf(tk)}` }),
      h('div', { class: 'legend' },
        h('span', {}, h('i', { class: 'box', style: `background:${css('--shade')};border:1px solid ${css('--accent')}` }), '四分位箱'),
        h('span', {}, h('i', { class: 'box', style: `background:${css('--accent-2')};border-radius:50%;width:8px;height:8px` }), '每次結果'),
        h('span', {}, h('i', { style: `background:${css('--text-2')}` }), '基準中位數（所有交易日）')),
      h('div', { id: 'dist-chart', role: 'img', 'aria-label': '各天期之後報酬的分布與基準中位數' })),
    renderTable(res, tk, isPoint),
    h('p', { class: 'footnote', text: '樣本只有幾次，而且每次背景不同，只能當參考，不代表之後會重演。空白表示還沒滿那段時間。n < 5 的結果僅供參考。' }));
  drawMain(res, tk);
  drawDist(res, tk);
}

function renderTiles(res, agg, isPoint) {
  const tiles = [];
  for (const hz of res.scenario.horizons ?? Object.keys(agg.horizons)) {
    const s = agg.horizons[hz];
    if (!s) continue;
    const dim = s.n < 5;
    tiles.push(h('div', { class: `tile ${dim ? 'dim' : ''}`, title: dim ? 'n < 5，僅供參考' : '' },
      h('div', { class: 'tile-h' }, h('span', { text: `之後 ${hz} 日` }), h('span', { text: `n = ${s.n}` })),
      h('div', { class: 'tile-pair' },
        h('div', {},
          h('div', { class: 'tile-val', text: s.hit_rate === null ? '—' : `${Math.round(s.hit_rate)}%` }),
          h('div', { class: 'tile-base', text: `勝率 · 基準 ${s.baseline.hit_rate === null ? '—' : Math.round(s.baseline.hit_rate) + '%'}` })),
        h('div', {},
          h('div', { class: `tile-val ${signCls(s.median)}`, text: fmtPct(s.median) || '—' }),
          h('div', { class: 'tile-base', text: `中位數 · 基準 ${fmtPct(s.baseline.median) || '—'}` })))));
  }
  if (!isPoint && agg.during) {
    const d = agg.during, dim = d.n < 5;
    tiles.push(h('div', { class: `tile ${dim ? 'dim' : ''}` },
      h('div', { class: 'tile-h' }, h('span', { text: '期間內下跌次數' }), h('span', { text: `n = ${d.n}` })),
      h('div', { class: 'tile-val', text: `${d.negative} / ${d.n}` }),
      h('div', { class: 'tile-base', text: `期間報酬中位數 ${fmtPct(d.median)}` })));
    tiles.push(h('div', { class: `tile ${dim ? 'dim' : ''}` },
      h('div', { class: 'tile-h' }, h('span', { text: '期間內最大回檔中位數' }), h('span', { text: `n = ${d.n}` })),
      h('div', { class: `tile-val ${signCls(d.maxdd_median)}`, text: fmtPct(d.maxdd_median) }),
      h('div', { class: 'tile-base', text: `最深 ${fmtPct(d.maxdd_worst)}` })));
  }
  return h('div', { class: 'tiles' }, tiles);
}

function columns(res, tk, isPoint) {
  const hs = res.scenario.horizons ?? [];
  const ts = res.trigger_series;
  const cols = [
    { key: 'label', label: '背景', l: true, get: (e) => e.label, show: (e) => e.label ?? '—' },
    { key: 'start', label: isPoint ? '日期' : '開始', l: true, get: (e) => e.start, show: (e) => e.start },
  ];
  if (!isPoint) cols.push({ key: 'end', label: '結束', l: true, get: (e) => e.end, show: (e) => e.end });
  if (!isPoint) cols.push({ key: 'days', label: '交易日', get: (e) => e.days, show: (e) => e.days });
  const multi = trigKeys(res).length > 1;
  if (isPoint) {
    // one column per trigger series: its value on the event date
    for (const k of trigKeys(res)) cols.push({ key: `tv-${k}`, label: shortOf(k), get: (e) => trigVal(e, k), show: (e) => fmtSeries(k, trigVal(e, k)) });
  } else {
    const p = multi ? `${shortOf(ts)} ` : '';
    cols.push({ key: 'ts', label: `${p}起點`, get: (e) => e.trigger.start, show: (e) => fmtSeries(ts, e.trigger.start) });
    cols.push({ key: 'te', label: `${p}終點`, get: (e) => e.trigger.end, show: (e) => fmtSeries(ts, e.trigger.end) });
    cols.push({ key: 'mv', label: `${p}變動`, get: (e) => e.trigger.move, show: (e) => fmtMove(e.trigger.move, e.trigger.move_unit), sign: true });
    for (const k of trigKeys(res).slice(1)) {
      const m = (e) => e.trigger.by_series?.[k] ?? {};
      cols.push({ key: `mv-${k}`, label: `${shortOf(k)} 變動`, get: (e) => m(e).move ?? null, show: (e) => fmtMove(m(e).move, m(e).move_unit), sign: true });
    }
    cols.push({ key: 'rd', label: '期間報酬', get: (e) => e.targets[tk]?.ret_during ?? null, pct: true });
    cols.push({ key: 'dd', label: '期間最大回檔', get: (e) => e.targets[tk]?.maxdd_during ?? null, pct: true });
  }
  for (const hz of hs) cols.push({ key: `a${hz}`, label: `之後 ${hz}d`, get: (e) => e.targets[tk]?.[`ret_after_${hz}`] ?? null, pct: true });
  cols.push({ key: 'now', label: '至今', get: (e) => e.targets[tk]?.to_now ?? null, pct: true });
  return cols;
}

function renderTable(res, tk, isPoint) {
  const cols = columns(res, tk, isPoint);
  const idx = res.episodes.map((_, i) => i);
  const col = cols.find((c) => c.key === state.sort.key) ?? cols[1];
  idx.sort((a, b) => {
    const x = col.get(res.episodes[a]), y = col.get(res.episodes[b]);
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * state.sort.dir;
  });
  const thead = h('tr', {}, cols.map((c) => h('th', {
    class: c.l ? 'l' : '', scope: 'col', tabindex: 0,
    'aria-sort': c.key === col.key ? (state.sort.dir > 0 ? 'ascending' : 'descending') : 'none',
    onclick: () => sortBy(c.key), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sortBy(c.key); } },
  }, c.label)));
  const body = idx.map((i) => {
    const e = res.episodes[i];
    return h('tr', { id: `ep-${i}`, class: e.open ? 'open' : '' }, cols.map((c) => {
      const v = c.get(e);
      if (c.pct) return h('td', { class: signCls(v), text: v === null ? '' : fmtPct(v) });
      const content = c.show(e);
      const td = h('td', { class: `${c.l ? 'l' : ''} ${c.sign ? signCls(v) : ''}`, text: content });
      if (c.key === 'start' && e.open) td.append(h('span', { class: 'tag', text: '進行中' }));
      if (c.key === 'start' && e.manual) td.append(h('span', { class: 'tag', text: '手動', title: '由 include_windows 加入' }));
      return td;
    }));
  });
  return h('div', { class: 'table-wrap' }, h('table', { class: 'eps' },
    h('caption', { class: 'muted small', style: 'text-align:left;padding:8px 10px', text: `每一次的明細（${nameOf(tk)}，共 ${res.episodes.length} 次；點欄位標題排序）` }),
    h('thead', {}, thead), h('tbody', {}, body)));
}

function sortBy(key) {
  state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: 1 };
  const old = $('.table-wrap');
  const fresh = renderTable(state.result, state.target, state.result.shape === 'point');
  old.replaceWith(fresh);
  fresh.querySelector(`th[aria-sort="${state.sort.dir > 0 ? 'ascending' : 'descending'}"]`)?.focus();
}

function flashRow(i) {
  const row = document.getElementById(`ep-${i}`);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 2500);
}

function tooltipBase() {
  return {
    confine: true, backgroundColor: css('--surface'), borderColor: css('--border'),
    textStyle: { color: css('--text'), fontSize: 12 },
  };
}
function axisStyle() {
  const c = css('--text-3');
  return {
    axisLine: { lineStyle: { color: css('--border') } }, axisTick: { show: false },
    axisLabel: { color: c, fontSize: 11, hideOverlap: true },
    splitLine: { lineStyle: { color: css('--border'), opacity: 0.6 } },
  };
}

async function drawMain(res, tk) {
  const el = $('#main-chart');
  const keys = trigKeys(res).slice(0, 3);
  const [targ, ...trigs] = await Promise.all([loadSeries(tk), ...keys.map(loadSeries)]);
  if (state.result !== res || state.target !== tk) return;
  const from = res.window.start;
  const gRows = targ.filter((r) => r[0] >= from);
  const accent2 = css('--accent-2'), shade = css('--shade'), surface = css('--surface');
  const isPoint = res.shape === 'point';
  const areas = isPoint ? [] : res.episodes.map((e) => [{ xAxis: e.start }, { xAxis: e.end }]);
  const gMap = new Map(gRows);
  // the display range decides the target axis bounds (the trigger panels rescale on their own)
  const lastD = gRows.length ? gRows[gRows.length - 1][0] : res.window.end;
  const rs = rangeStart(lastD, state.range);
  const visible = rs && rs > from ? gRows.filter((r) => r[0] >= rs) : gRows;
  const pa = priceAxis((visible.length ? visible : gRows).map((r) => r[1]));
  // [date, plotted value, original value] — the tooltip shows the original
  const gData = gRows.map(([d, v]) => [d, pa.tf(v), v]);
  const ptsTarg = isPoint ? res.episodes.map((e) => { const d = e.targets[tk]?.start; return d && gMap.has(d) ? [d, pa.tf(gMap.get(d)), gMap.get(d)] : null; }).filter(Boolean) : [];
  const ax = axisStyle();

  // one stacked panel per trigger series, then the target; shared time axis
  const nP = keys.length + 1;
  const trigH = 130, targH = 150, gap = 22, top = 14, bottom = 64;
  el.style.height = `${top + keys.length * (trigH + gap) + targH + bottom}px`;
  const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
  chart.resize();
  const left = el.clientWidth < 500 ? 44 : 56;
  const grids = [], xAxes = [], yAxes = [], series = [];
  keys.forEach((k, i) => {
    const color = css(TRIG_COLORS[i]);
    grids.push({ left, right: 16, top: top + i * (trigH + gap), height: trigH });
    xAxes.push({ type: 'time', gridIndex: i, ...ax, axisLabel: { show: false }, splitLine: { show: false } });
    yAxes.push({ type: 'value', gridIndex: i, scale: true, ...ax, splitNumber: 3,
      name: shortOf(k), nameLocation: 'end', nameGap: 4, nameTextStyle: { color: css('--text-2'), fontSize: 11, align: 'left' } });
    const rows = trigs[i].filter((r) => r[0] >= from && r[0] <= res.window.end);
    series.push({ id: k, name: nameOf(k), type: 'line', xAxisIndex: i, yAxisIndex: i, data: rows, showSymbol: false, sampling: 'lttb',
      lineStyle: { width: 1.5, color }, itemStyle: { color },
      markArea: areas.length ? { silent: true, itemStyle: { color: shade }, data: areas } : undefined });
    if (isPoint) {
      series.push({ id: `ev-${k}`, name: '事件', type: 'scatter', xAxisIndex: i, yAxisIndex: i, z: 5, symbolSize: 8,
        data: res.episodes.map((e) => [e.start, trigVal(e, k)]).filter((p) => p[1] !== null && p[1] !== undefined),
        itemStyle: { color, borderColor: surface, borderWidth: 1.5 }, tooltip: { show: false } });
    }
  });
  const ti = keys.length;
  grids.push({ left, right: 16, top: top + ti * (trigH + gap), height: targH });
  xAxes.push({ type: 'time', gridIndex: ti, ...ax, splitLine: { show: false } });
  yAxes.push({ gridIndex: ti, ...ax, splitNumber: 3, ...pa.axis, axisLabel: { ...ax.axisLabel, ...(pa.axis.axisLabel ?? {}) },
    name: pa.log ? `${shortOf(tk)}（對數刻度）` : shortOf(tk), nameLocation: 'end', nameGap: 4, nameTextStyle: { color: css('--text-2'), fontSize: 11, align: 'left' } });
  series.push({ id: tk, name: nameOf(tk), type: 'line', xAxisIndex: ti, yAxisIndex: ti, data: gData, showSymbol: false, sampling: 'lttb',
    lineStyle: { width: 1.5, color: accent2 }, itemStyle: { color: accent2 },
    markArea: areas.length ? { silent: true, itemStyle: { color: shade }, data: areas } : undefined });
  if (isPoint) {
    series.push({ id: 'ev-target', name: '事件（標的）', type: 'scatter', xAxisIndex: ti, yAxisIndex: ti, data: ptsTarg, symbolSize: 7, z: 5,
      itemStyle: { color: accent2, borderColor: surface, borderWidth: 1.5 }, tooltip: { show: false } });
  }
  const all = Array.from({ length: nP }, (_, i) => i);
  const zoom = rs && rs > from ? { startValue: Date.parse(rs), endValue: Date.parse(lastD) } : { start: 0, end: 100 };
  chart.setOption({
    animation: false,
    grid: grids, xAxis: xAxes, yAxis: yAxes, series,
    axisPointer: { link: [{ xAxisIndex: 'all' }], lineStyle: { color: css('--text-3') } },
    tooltip: {
      ...tooltipBase(), trigger: 'axis',
      formatter: (ps) => {
        const d = echarts.time.format(ps[0].axisValue, '{yyyy}-{MM}-{dd}');
        const lines = ps.filter((p) => p.seriesType === 'line').map((p) => `${p.marker}${p.seriesName}：<b>${fmtSeries(p.seriesId, p.value[2] ?? p.value[1])}</b>`);
        return [d, ...lines].join('<br>');
      },
    },
    dataZoom: [
      { type: 'inside', xAxisIndex: all, ...zoom },
      { type: 'slider', xAxisIndex: all, ...zoom, bottom: 6, height: 22, borderColor: css('--border'), textStyle: { color: css('--text-3') },
        fillerColor: shade, dataBackground: { lineStyle: { color: css('--text-3') }, areaStyle: { color: css('--surface-2') } } },
    ],
  }, true);
  state.charts.main = chart;
}

function drawDist(res, tk) {
  const el = $('#dist-chart');
  const hs = res.scenario.horizons ?? [];
  const agg = res.aggregates[tk];
  const cats = hs.map((x) => `${x} 日`);
  const box = [], pts = [], base = [];
  hs.forEach((hz, i) => {
    const s = agg.horizons[hz];
    const vals = res.episodes.map((e) => e.targets[tk]?.[`ret_after_${hz}`]).filter((v) => v !== null && v !== undefined);
    box.push(s.n ? [s.min, s.q1, s.median, s.q3, s.max] : [null, null, null, null, null]);
    vals.forEach((v, j) => pts.push({ value: [i + ((j * 0.618) % 1 - 0.5) * 0.36, v], dim: s.n < 5 }));
    base.push([i, s.baseline.median]);
  });
  const ax = axisStyle();
  const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
  chart.setOption({
    animation: false,
    grid: { left: 52, right: 16, top: 14, bottom: 30 },
    tooltip: { ...tooltipBase(), trigger: 'item' },
    xAxis: [{ type: 'category', data: cats, ...ax, splitLine: { show: false } },
      { type: 'value', min: -0.5, max: hs.length - 0.5, show: false }],
    yAxis: { type: 'value', ...ax, axisLabel: { ...ax.axisLabel, formatter: (v) => `${v}%` } },
    series: [
      { type: 'boxplot', data: box, itemStyle: { color: css('--shade'), borderColor: css('--accent'), borderWidth: 1.5 }, boxWidth: ['30%', '55%'],
        tooltip: { formatter: (p) => { const s = agg.horizons[hs[p.dataIndex]]; return `之後 ${hs[p.dataIndex]} 日（n = ${s.n}${s.n < 5 ? '，僅供參考' : ''}）<br>中位數 ${fmtPct(s.median)}　平均 ${fmtPct(s.mean)}<br>最小 ${fmtPct(s.min)}　最大 ${fmtPct(s.max)}<br>基準中位數 ${fmtPct(s.baseline.median)}`; } } },
      { type: 'scatter', xAxisIndex: 1, data: pts.map((p) => ({ value: p.value, itemStyle: { opacity: p.dim ? 0.35 : 0.85 } })), symbolSize: 7,
        itemStyle: { color: css('--accent-2'), borderColor: css('--surface'), borderWidth: 1 },
        tooltip: { formatter: (p) => fmtPct(p.value[1]) } },
      { type: 'scatter', xAxisIndex: 1, data: base, symbol: 'rect', symbolSize: [46, 3], itemStyle: { color: css('--text-2') }, z: 6,
        tooltip: { formatter: (p) => `基準中位數（所有交易日）${fmtPct(p.value[1])}` } },
    ],
  }, true);
  state.charts.dist = chart;
}

// ---------------------------------------------------------------------------
// YAML download / link
// ---------------------------------------------------------------------------
function saveYAML() {
  const sc = readBuilder();
  const id = state.builtinId ? `${state.builtinId}-custom` : 'custom-scenario';
  const out = { id, name_zh: sc.name_zh, ...sc };
  out.id = id;
  const text = `# 由「市場五大儀表板」自訂情境匯出\n${toYAML(out)}`;
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/yaml' })), download: `${id}.yaml` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function copyLink() {
  const sc = readBuilder();
  setHash({ s: b64enc(JSON.stringify(sc)), t: state.target ?? sc.targets[0] });
  try { await navigator.clipboard.writeText(location.href); $('#builder-msg').textContent = '已複製連結。'; }
  catch { $('#builder-msg').textContent = '請從網址列複製連結。'; }
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
function rerenderCharts() {
  if (state.summary) renderSparks();
  if (state.result) renderResult();
  if (state.corr && state.tab === 'corr') renderCorrelation();
  if (state.val && state.tab === 'val') renderValuation();
}

async function boot() {
  try {
    const [summary, reg, bt] = await Promise.all([
      getJSON('data/summary.json'), getJSON('data/series/index.json'), getJSON('data/backtests/index.json'),
    ]);
    state.summary = summary;
    state.registry = reg.series;
    state.meta = Object.fromEntries(reg.series.map((s) => [s.key, s]));
    state.scenarios = bt.scenarios;
    renderHeader(summary);
    renderCards(summary);
    renderSparks();
    getJSON('data/correlation.json').then((c) => { state.corr = c; if (state.tab === 'corr') renderCorrelation(); })
      .catch(() => { /* optional: section stays hidden without data/correlation.json */ });
    loadValuation().then(() => { if (state.tab === 'val') renderValuation(); })
      .catch((e) => { $('#val-msg').textContent = `估值資料載入失敗：${e.message}`; });
    $('#val-form').addEventListener('input', onValInput);
    $('#val-form').addEventListener('submit', (e) => e.preventDefault());
    $('#val-reset').addEventListener('click', () => { if (state.val) { resetValInputs(); renderValuation(); } });
  } catch (e) {
    $('#headline').textContent = `資料載入失敗：${e.message}（請先執行 python fetch.py 與 node scripts/precompute.mjs）`;
    return;
  }

  const picker = $('#scenario-picker');
  picker.replaceChildren(
    h('option', { value: '', text: '（自訂情境）', disabled: true }),
    ...state.scenarios.map((s) => h('option', { value: s.id, text: `${s.name_zh}（${s.n} 次${s.current_active ? '，目前符合' : ''}）` })));
  picker.addEventListener('change', () => picker.value && loadBuiltin(picker.value, state.target));
  $('#toggle-builder').addEventListener('click', () => {
    const b = $('#builder'); b.hidden = !b.hidden;
    $('#toggle-builder').setAttribute('aria-expanded', String(!b.hidden));
  });
  $('#add-rule').addEventListener('click', () => { if (rules.length < 3) { rules.push(defaultRule('rolling_change', 'DXY')); renderRules(); } });
  $('#join').addEventListener('change', renderRules);
  $('#lookback').addEventListener('change', () => { $('#since-wrap').hidden = $('#lookback').value !== 'date'; });
  $('#builder').addEventListener('submit', (e) => { e.preventDefault(); runCustom(readBuilder()); });
  $('#save-yaml').addEventListener('click', saveYAML);
  $('#copy-link').addEventListener('click', copyLink);
  renderTargets(['SPX', 'TAIEX']);
  renderRules();

  await routeFromHash();
  // a pasted scenario link or back/forward changes the hash (our own replaceState does not fire this)
  window.addEventListener('hashchange', routeFromHash);
}

/** Show the scenario named in the URL hash: #id=<built-in>[&t=TARGET] or #s=<base64url JSON>. */
async function routeFromHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  state.target = p.get('t');
  if (p.get('s')) {
    try {
      const sc = JSON.parse(b64dec(p.get('s')));
      state.extras = sc.include_windows || sc.labels ? { name_zh: sc.name_zh?.replace(/（自訂）$/, ''), include_windows: sc.include_windows, exclude_windows: sc.exclude_windows, labels: sc.labels } : null;
      fillBuilder(sc);
      $('#builder').hidden = false;
      $('#toggle-builder').setAttribute('aria-expanded', 'true');
      await runCustom(sc);
      return;
    } catch (e) {
      $('#builder-msg').textContent = `網址中的情境無法解析：${e.message}`;
    }
  }
  await loadBuiltin(p.get('id') ?? state.scenarios[0]?.id, state.target);
}

// ---------------------------------------------------------------------------
// 台股估值: index level implied by EPS scenarios at 10Y yield + ERP (valuation.yaml)
// ---------------------------------------------------------------------------
state.val = null;        // { cfg, level, levelDate, yield, yieldDate, inputs, focus }
const EPS_COLORS = ['--accent', '--accent-2', '--accent-3', '--accent-4'];
const fmtPP = (x, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(d)}`);
const fmtLevel = (v) => fmtNum(v, 0, true);

async function loadValuation() {
  const r = await fetch('valuation.yaml', { cache: 'no-cache' });
  if (!r.ok) throw new Error(`valuation.yaml: HTTP ${r.status}`);
  const cfg = normalizeValuation(parseYAML(await r.text()));
  const [idx, yld, ytd] = await Promise.all([
    loadSeries(cfg.index), loadSeries(cfg.yield), getJSON('data/ytd.json').catch(() => null),
  ]);
  const [levelDate, level] = idx[idx.length - 1];
  // FRED's daily series lags a day; the YTD card (Yahoo) is usually fresher, so take the later one
  let [yieldDate, yieldPct] = yld[yld.length - 1];
  const yr = ytd?.[cfg.yield]?.rows;
  if (yr?.length && yr[yr.length - 1][0] > yieldDate) [yieldDate, yieldPct] = yr[yr.length - 1];
  state.val = { cfg, level, levelDate, yield: yieldPct, yieldDate, focus: cfg.default, inputs: null };
  resetValInputs();
}

function resetValInputs() {
  const v = state.val;
  v.inputs = {
    yield: Math.round(v.yield * 100) / 100,
    erp: { ...v.cfg.erp },
    eps: Object.fromEntries(v.cfg.eps.map((e) => [e.id, e.value])),
  };
  $('#val-yield').value = v.inputs.yield;
  $('#val-erp-min').value = v.inputs.erp.min;
  $('#val-erp-max').value = v.inputs.erp.max;
  $('#val-erp-step').value = v.inputs.erp.step;
  $('#val-eps').replaceChildren(...v.cfg.eps.map((e) => h('label', { class: 'field eps-field' },
    h('span', { text: e.label_zh }),
    h('input', { type: 'number', step: '10', min: '1', 'data-eps': e.id, value: e.value }))));
  $('#val-msg').textContent = '';
}

function readValInputs() {
  const v = state.val, num = (sel) => Number($(sel).value);
  const next = {
    yield: num('#val-yield'),
    erp: { min: num('#val-erp-min'), max: num('#val-erp-max'), step: num('#val-erp-step') },
    eps: Object.fromEntries([...document.querySelectorAll('#val-eps input')].map((el) => [el.dataset.eps, Number(el.value)])),
  };
  if (!Number.isFinite(next.yield)) return '請輸入殖利率';
  if (!(next.erp.max >= next.erp.min)) return '風險溢酬最高要大於或等於最低';
  if (!(next.erp.step > 0) || (next.erp.max - next.erp.min) / next.erp.step > 40) return '間隔太小（最多 40 列）';
  if (Object.values(next.eps).some((x) => !(x > 0))) return 'EPS 必須大於 0';
  v.inputs = next;
  return null;
}

function valModel() {
  const v = state.val, inp = v.inputs;
  const eps = v.cfg.eps.map((e) => ({ ...e, value: inp.eps[e.id] ?? e.value }));
  const yields = [...new Set(v.cfg.yield_offsets.map((o) => Math.round((inp.yield + o) * 100) / 100))].filter((y) => y > 0).sort((a, b) => a - b);
  return valuationTable({ eps, level: v.level, yieldPct: inp.yield, erps: steps(inp.erp.min, inp.erp.max, inp.erp.step), yields, focus: v.focus });
}

function renderValuation() {
  const v = state.val;
  if (!v) return;
  const t = valModel();
  const yieldEdited = Math.abs(t.yield - v.yield) > 0.004;
  const changed = (e) => e.value !== v.cfg.eps.find((c) => c.id === e.id).value;

  // tiles
  $('#val-tiles').replaceChildren(
    h('div', { class: 'tile' },
      h('div', { class: 'tile-h' }, h('span', { text: nameOf(v.cfg.index) }), h('span', { text: v.levelDate })),
      h('div', { class: 'tile-val', text: fmtLevel(v.level) }),
      h('div', { class: 'tile-base', text: '最新收盤' })),
    h('div', { class: 'tile' },
      h('div', { class: 'tile-h' }, h('span', { text: shortOf(v.cfg.yield) }), h('span', { text: v.yieldDate })),
      h('div', { class: 'tile-val', text: `${fmtNum(t.yield, 2)}%` }),
      h('div', { class: 'tile-base', text: yieldEdited ? `自訂值；最新 ${fmtNum(v.yield, 2)}%` : '最新值' })),
    ...t.scenarios.map((e) => h('div', { class: 'tile' },
      h('div', { class: 'tile-h' }, h('span', { text: e.label_zh }), h('span', { text: `EPS ${fmtLevel(e.value)}${changed(e) ? '（自訂）' : ''}` })),
      h('div', { class: 'tile-pair' },
        h('div', {}, h('div', { class: 'tile-val', text: `${fmtNum(e.pe, 1)}x` }), h('div', { class: 'tile-base', text: '本益比' })),
        h('div', {}, h('div', { class: `tile-val ${e.implied_erp < 0 ? 'neg' : ''}`, text: fmtPP(e.implied_erp) }), h('div', { class: 'tile-base', text: '隱含風險溢酬（百分點）' }))),
      e.note_zh && !changed(e) ? h('div', { class: 'tile-note', text: e.note_zh }) : null)));

  // ERP × EPS grid
  const nearest = (s) => t.byErp.reduce((bi, r, i) => (Math.abs(r.erp - s.implied_erp) < Math.abs(t.byErp[bi].erp - s.implied_erp) ? i : bi), 0);
  const near = t.scenarios.map(nearest);
  const cell = (c, isNow) => h('td', { class: isNow ? 'now' : '', title: isNow ? '最接近目前隱含風險溢酬的一列' : null },
    h('b', { text: fmtLevel(c.level) }), h('span', { class: `sub ${signCls(c.vs_now)}`, text: fmtPct(c.vs_now) }));
  $('#val-grid').replaceChildren(
    h('caption', { class: 'muted small', text: `對應點位（10 年期 ${fmtNum(t.yield, 2)}%）；小字為相對目前 ${fmtLevel(v.level)} 點的漲跌幅，框線為最接近目前隱含風險溢酬的一列` }),
    h('thead', {}, h('tr', {},
      h('th', { class: 'l', scope: 'col', text: '風險溢酬' }), h('th', { scope: 'col', text: '要求殖利率' }), h('th', { scope: 'col', text: '本益比' }),
      t.scenarios.map((e) => h('th', { scope: 'col', text: `${e.label_zh}（${fmtLevel(e.value)}）` })))),
    h('tbody', {}, t.byErp.map((r, i) => h('tr', {},
      h('td', { class: 'l', text: `${fmtPP(r.erp)}` }),
      h('td', { text: `${fmtNum(r.required_yield, 2)}%` }),
      h('td', { text: `${fmtNum(r.pe, 1)}x` }),
      r.cells.map((c, j) => cell(c, near[j] === i))))),
    h('tfoot', {}, h('tr', { class: 'hl' },
      h('td', { class: 'l', text: `目前 ${fmtLevel(v.level)}` }),
      h('td', { text: '' }), h('td', { text: '' }),
      t.scenarios.map((e) => h('td', {}, h('b', { text: `隱含 ${fmtPP(e.implied_erp)}` }), h('span', { class: 'sub', text: `本益比 ${fmtNum(e.pe, 1)}x` }))))));

  // yield × ERP grid for the focused scenario
  const f = t.scenarios.find((e) => e.id === t.focus);
  $('#val-focus').replaceChildren(...t.scenarios.map((e) => h('button', {
    type: 'button', class: 'tab', role: 'tab', 'aria-selected': String(e.id === t.focus), text: e.label_zh,
    onclick: () => { v.focus = e.id; renderValuation(); },
  })));
  $('#val-ygrid-title').textContent = `殖利率敏感度：${f.label_zh}（EPS ${fmtLevel(f.value)}）`;
  $('#val-ygrid').replaceChildren(
    h('caption', { class: 'muted small', text: '列為 10 年期殖利率、欄為風險溢酬；底色列為目前使用的殖利率' }),
    h('thead', {}, h('tr', {},
      h('th', { class: 'l', scope: 'col', text: '10 年期' }),
      t.byErp.map((r) => h('th', { scope: 'col', text: `溢酬 ${fmtPP(r.erp)}` })))),
    h('tbody', {}, t.byYield.map((r) => h('tr', { class: Math.abs(r.yield - t.yield) < 0.005 ? 'hl' : '' },
      h('td', { class: 'l', text: `${fmtNum(r.yield, 2)}%` }),
      r.cells.map((c) => cell(c, false))))));

  $('#val-note').textContent = `EPS 為指數點數口徑的投顧預估（valuation.yaml，更新於 ${v.cfg.updated ?? '—'}），可在上方暫時修改；`
    + '台股與殖利率每天自動更新。這是用新台幣計價的盈餘殖利率直接減美元公債殖利率的粗略比法，沒有考慮匯率避險成本與台灣本地利率。僅供參考，非投資建議。';
  drawValChart(t);
}

function drawValChart(t) {
  const el = $('#val-chart');
  if (!el.clientWidth) return; // hidden tab: drawn when shown
  const v = state.val, inp = v.inputs;
  const implied = t.scenarios.map((e) => e.implied_erp).filter(Number.isFinite);
  const x0 = Math.floor(Math.min(inp.erp.min, ...implied) * 2) / 2 - 0.5;
  const x1 = Math.ceil(Math.max(inp.erp.max, ...implied) * 2) / 2 + 0.5;
  const xs = steps(Math.max(x0, 0.05 - t.yield), x1, 0.05);
  const colors = t.scenarios.map((_, i) => css(EPS_COLORS[i % EPS_COLORS.length]));
  $('#val-legend').replaceChildren(
    ...t.scenarios.map((e, i) => h('span', {}, h('i', { style: `background:${colors[i]}` }), `${e.label_zh}（${fmtLevel(e.value)}）`)),
    h('span', {}, h('i', { class: 'dash' }), `目前 ${fmtLevel(v.level)}`),
    h('span', {}, h('i', { class: 'box', style: `background:${css('--shade')}` }), '設定的風險溢酬區間'));
  const ax = axisStyle();
  const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
  chart.setOption({
    animation: false,
    grid: { left: 8, right: 16, top: 16, bottom: 30, containLabel: true },
    tooltip: { ...tooltipBase(), trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: css('--text-3') } },
      formatter: (ps) => `風險溢酬 ${fmtPP(ps[0].value[0])}（要求殖利率 ${fmtNum(ps[0].value[0] + t.yield, 2)}%）<br>`
        + ps.filter((p) => p.seriesType === 'line').map((p) => `${p.marker}${p.seriesName}：<b>${fmtLevel(p.value[1])}</b>`).join('<br>') },
    xAxis: { type: 'value', min: xs[0], max: x1, ...ax, splitLine: { show: false }, name: '風險溢酬（百分點）', nameLocation: 'middle', nameGap: 26,
      nameTextStyle: { color: css('--text-2'), fontSize: 11 }, axisLabel: { ...ax.axisLabel, formatter: (x) => fmtPP(x, 1) } },
    yAxis: { type: 'value', scale: true, ...ax, axisLabel: { ...ax.axisLabel, formatter: (y) => fmtLevel(y) } },
    series: [
      ...t.scenarios.map((e, i) => ({
        name: e.label_zh, type: 'line', showSymbol: false, data: xs.map((x) => [x, impliedLevel(e.value, t.yield, x)]),
        lineStyle: { width: 2, color: colors[i] }, itemStyle: { color: colors[i] },
        ...(i === 0 ? {
          markArea: { silent: true, itemStyle: { color: css('--shade') }, data: [[{ xAxis: inp.erp.min }, { xAxis: inp.erp.max }]] },
          markLine: { silent: true, symbol: 'none', label: { show: true, position: 'insideEndTop', color: css('--text-2'), fontSize: 11, formatter: `目前 ${fmtLevel(v.level)}` },
            lineStyle: { color: css('--text-3'), type: 'dashed', width: 1 }, data: [{ yAxis: v.level }] },
        } : {}),
      })),
      {
        name: '目前隱含', type: 'scatter', symbolSize: 10, z: 5,
        data: t.scenarios.map((e, i) => ({ value: [e.implied_erp, v.level], itemStyle: { color: colors[i], borderColor: css('--surface'), borderWidth: 2 } })),
        tooltip: { show: false },
      },
    ],
  }, true);
  state.charts.valChart = chart;
}

let valT;
function onValInput() {
  clearTimeout(valT);
  valT = setTimeout(() => {
    const err = readValInputs();
    $('#val-msg').textContent = err ?? '';
    if (!err) renderValuation();
  }, 150);
}

// ---------------------------------------------------------------------------
// page tabs: 市場儀表板 / 指標相關性. Kept in ?tab= so the #scenario hash stays independent.
// ---------------------------------------------------------------------------
const TABS = ['dash', 'corr', 'val'];
state.tab = 'dash';
function showTab(name, { focus = false, push = true } = {}) {
  if (!TABS.includes(name)) name = 'dash';
  state.tab = name;
  for (const t of TABS) {
    const btn = $(`#tabbtn-${t}`), on = t === name;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    $(`#tab-${t}`).hidden = !on;
  }
  if (focus) $(`#tabbtn-${name}`).focus();
  if (push) {
    const u = new URL(location.href);
    if (name === 'dash') u.searchParams.delete('tab'); else u.searchParams.set('tab', name);
    history.replaceState(null, '', u);
  }
  // charts drawn while hidden have no size: draw or resize them now that the panel is visible
  if (name === 'corr') renderCorrelation();
  else if (name === 'val') renderValuation();
  else {
    Object.entries(state.charts).forEach(([k, c]) => !k.startsWith('corr') && c && !c.isDisposed() && c.resize());
    // the backtest charts pick their layout from the container width, so redraw rather than just resize
    if (state.result) { drawMain(state.result, state.target); drawDist(state.result, state.target); }
  }
}
for (const t of TABS) {
  const btn = $(`#tabbtn-${t}`);
  btn.addEventListener('click', () => showTab(t));
  btn.addEventListener('keydown', (e) => {
    const i = TABS.indexOf(t);
    const j = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
    if (j >= 0) { e.preventDefault(); showTab(TABS[j], { focus: true }); }
  });
}
showTab(new URLSearchParams(location.search).get('tab') ?? 'dash', { push: false });

// 黑色版 toggle. data-theme on <html> overrides prefers-color-scheme (see style.css).
const isDark = () => (document.documentElement.dataset.theme
  ? document.documentElement.dataset.theme === 'dark'
  : matchMedia('(prefers-color-scheme: dark)').matches);
function syncThemeButton() {
  const btn = $('#theme-toggle');
  btn.textContent = isDark() ? '白色版' : '黑色版';
  btn.setAttribute('aria-pressed', String(isDark()));
  btn.title = isDark() ? '切換為白色版' : '切換為黑色版';
}
$('#theme-toggle').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* storage unavailable: still switches for this visit */ }
  syncThemeButton();
  rerenderCharts();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeButton);
syncThemeButton();

let resizeT;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => {
    Object.values(state.charts).forEach((c) => c && !c.isDisposed() && c.resize());
    if (state.corr && state.tab === 'corr') drawCorrRolling(state.corr); // small-multiple layout is computed in px
  }, 120);
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', rerenderCharts);

boot();
