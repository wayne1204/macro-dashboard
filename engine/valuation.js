// Index valuation against a bond yield (the 台股估值 tab).
//
//   level = EPS / (yield + ERP)        (yield and ERP in percent)
//   ERP   = EPS / level − yield        (implied equity risk premium)
//
// EPS is in index points (aggregate earnings mapped onto the index), so EPS / level
// is the earnings yield and level / EPS the P/E. Pure functions; no DOM.

const round = (x, nd = 6) => Math.round(x * 10 ** nd) / 10 ** nd;

/** Index level implied by EPS at yield + ERP (both in %). null when the required yield is ≤ 0. */
export function impliedLevel(eps, yieldPct, erpPct) {
  const ey = (yieldPct + erpPct) / 100;
  return ey > 0 && eps > 0 ? eps / ey : null;
}

/** Equity risk premium (percentage points) implied by EPS at the current level. */
export function impliedERP(eps, level, yieldPct) {
  return eps > 0 && level > 0 ? (eps / level) * 100 - yieldPct : null;
}

export const peRatio = (eps, level) => (eps > 0 && level > 0 ? level / eps : null);
export const earningsYield = (eps, level) => (eps > 0 && level > 0 ? (eps / level) * 100 : null);

/** Inclusive arithmetic range, rounded so 0.1-steps do not drift. */
export function steps(min, max, step) {
  if (!(step > 0) || !(max >= min)) throw new Error(`steps: bad range ${min}..${max} by ${step}`);
  const n = Math.floor(round((max - min) / step)) + 1;
  if (n > 200) throw new Error('steps: more than 200 values');
  return Array.from({ length: n }, (_, i) => round(min + i * step));
}

/** Validate valuation.yaml and fill defaults. */
export function normalizeValuation(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('valuation: empty config');
  const eps = (cfg.eps ?? []).map((e, i) => {
    const value = Number(e.value);
    if (!(value > 0)) throw new Error(`valuation: eps[${i}] needs a positive value`);
    return { id: String(e.id ?? `eps${i + 1}`), label_zh: e.label_zh ?? String(e.id ?? value), value, note_zh: e.note_zh ?? null };
  });
  if (!eps.length) throw new Error('valuation: at least one eps scenario is required');
  if (new Set(eps.map((e) => e.id)).size !== eps.length) throw new Error('valuation: eps ids must be unique');
  const erp = { min: 0.5, max: 2.5, step: 0.5, ...(cfg.erp ?? {}) };
  steps(erp.min, erp.max, erp.step); // throws on a bad range
  const def = eps.some((e) => e.id === cfg.default) ? cfg.default : eps[0].id;
  return {
    updated: cfg.updated ?? null,
    index: cfg.index ?? 'TAIEX',
    yield: cfg.yield ?? 'TNX',
    erp,
    yield_offsets: (cfg.yield_offsets ?? [-1, -0.5, 0, 0.5, 1]).map(Number),
    default: def,
    eps,
  };
}

/**
 * Everything the tab shows, from one set of inputs.
 * @param {{eps: {id:string,label_zh:string,value:number}[], level:number, yieldPct:number,
 *          erps:number[], yields:number[], focus:string}} p
 */
export function valuationTable({ eps, level, yieldPct, erps, yields, focus }) {
  const scenarios = eps.map((e) => ({
    ...e,
    pe: peRatio(e.value, level),
    earnings_yield: earningsYield(e.value, level),
    implied_erp: impliedERP(e.value, level, yieldPct),
  }));
  // rows: ERP; columns: EPS scenarios
  const byErp = erps.map((erp) => ({
    erp,
    required_yield: yieldPct + erp,
    pe: 100 / (yieldPct + erp),
    cells: eps.map((e) => {
      const lv = impliedLevel(e.value, yieldPct, erp);
      return { id: e.id, level: lv, vs_now: lv && level ? (lv / level - 1) * 100 : null };
    }),
  }));
  // rows: yield; columns: ERP — for the focused EPS scenario
  const f = eps.find((e) => e.id === focus) ?? eps[0];
  const byYield = yields.map((y) => ({
    yield: y,
    cells: erps.map((erp) => {
      const lv = impliedLevel(f.value, y, erp);
      return { erp, level: lv, vs_now: lv && level ? (lv / level - 1) * 100 : null };
    }),
  }));
  return { level, yield: yieldPct, scenarios, byErp, byYield, focus: f.id };
}
