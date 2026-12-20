// ---------------------------------------------------------------------------
// COST-BENEFIT ANALYSIS (planner, 2026-12-20: the factory's "Cost benefit
// Analysis for monthly Planning" sheet as a tab of the Day Plan Report).
// What a line costs to run over the report range against the CM it earns from
// what is planned on it:
//   Planned manhour = manpower × the line's working hours in the range
//   Planned SAH     = Σ orders  plan qty × SMV ÷ 60
//   Planned Eff %   = Planned SAH ÷ Planned manhour
//   Approx. Cost    = Planned manhour × 60 × CPM (cost per man-minute as per
//                     budget — wages, OT and the allotted overhead in one rate)
//   CM Earning      = Σ orders  plan qty × the order's OWN CM per piece
//                     × (1 + adjustment %)   — the sheet's "ERP + 20 %"
//   Profit / Loss   = CM Earning − Approx. Cost
//   Earned per man-minute = CM Earning ÷ (Planned manhour × 60) — the sheet's
//                     "Earned per SMV"; above the CPM = the line earns
//   Cost / pc       = Approx. Cost ÷ Planned Qty
//   Break-even Qty  = Approx. Cost ÷ average CM per piece (of the orders that
//                     carry a CM) — the pieces the line must sew to pay for
//                     itself
// An order without a CM in the ERP earns nothing here; its pieces are counted
// in noCmQty so the report can say the earning is understated.
// Lines are grouped by floor with a sub-total each and a grand total; every
// total is recomputed from its sums (never an average of percentages).
// ---------------------------------------------------------------------------
export const CPM_BUDGET  = 0.0466;   // $ per man-minute (the sheet's "CPM as per budget")
export const CM_ADJ_PCT  = 20;       // the sheet's "ERP + 20 %"

const r2 = v => Math.round(v * 100) / 100;

/**
 * Style changeovers of a line in the range: the strips that START inside it
 * on a style other than the one before them on the line (the first strip
 * counts when it starts inside the range — a new style comes onto the line).
 * rows : [{ start (ms), style }] in board sequence
 */
export function changeoversOf(rows, fromMs, toMs) {
    let n = 0, prev = null;
    for (const r of [...(rows || [])].sort((a, b) => a.start - b.start)) {
        const st = String(r.style || '').trim().toUpperCase();
        if (r.start >= fromMs && r.start <= toMs && st !== prev) n++;
        prev = st;
    }
    return n;
}

const blank = extra => ({ ...extra, manpower : 0, planQty : 0, changeovers : 0, manHours : 0, _sah : 0, _earn : 0, _cmQty : 0, noCmQty : 0 });

function close(a, cpm) {
    const { _sah, _earn, _cmQty, ...x } = a;
    const minutes = a.manHours * 60;
    x.manHours    = Math.round(a.manHours);
    x.sah         = Math.round(_sah);
    x.eff         = a.manHours > 0 ? Math.round(_sah / a.manHours * 100) : 0;
    x.cost        = Math.round(minutes * cpm);
    x.cmEarn      = Math.round(_earn);
    x.profit      = x.cmEarn - x.cost;
    x.cpm         = cpm;
    x.earnedPerMin = minutes > 0 ? Math.round(_earn / minutes * 10000) / 10000 : 0;
    x.costPerPc   = a.planQty > 0 ? r2(minutes * cpm / a.planQty) : null;
    x.cmPerPc     = _cmQty > 0 ? r2(_earn / _cmQty) : null;
    x.breakEvenQty = _cmQty > 0 && _earn > 0 ? Math.ceil(minutes * cpm / (_earn / _cmQty)) : null;
    return x;
}

/**
 * lines : [{ floor, line, manpower, manHours, changeovers,
 *            orders : [{ qty, smv, cm (per piece, null = none in the ERP) }] }]
 * returns { groups : [{ floor, rows, sub }], grand }
 */
export function buildCostBenefit(lines, { cpm = CPM_BUDGET, cmAdjPct = CM_ADJ_PCT } = {}) {
    const rate = Number(cpm) > 0 ? Number(cpm) : 0;
    const adj  = 1 + (Number(cmAdjPct) || 0) / 100;
    const add = (acc, l, o) => {
        acc.manpower    += l.manpower;
        acc.manHours    += l.manHours;
        acc.changeovers += l.changeovers;
        acc.planQty     += o.planQty;
        acc._sah        += o.sah;
        acc._earn       += o.earn;
        acc._cmQty      += o.cmQty;
        acc.noCmQty     += o.noCmQty;
    };
    const groups = new Map();
    const grand = blank({});
    for (const l of lines || []) {
        const key = l.floor || '—';
        if (!groups.has(key)) groups.set(key, { floor : key, rows : [], sub : blank({}) });
        const g = groups.get(key);
        const base = { manpower : Number(l.manpower) || 0, manHours : Number(l.manHours) || 0, changeovers : Number(l.changeovers) || 0 };
        const o = { planQty : 0, sah : 0, earn : 0, cmQty : 0, noCmQty : 0 };
        for (const x of l.orders || []) {
            const q = Number(x.qty) || 0;
            if (!(q > 0)) continue;
            o.planQty += q;
            o.sah     += q * (Number(x.smv) || 0) / 60;
            const cm = Number(x.cm);
            if (cm > 0) { o.earn += q * cm * adj; o.cmQty += q; }
            else o.noCmQty += q;
        }
        const row = blank({ floor : key, line : l.line });
        add(row, base, o);
        add(g.sub, base, o);
        add(grand, base, o);
        g.rows.push(close(row, rate));
    }
    return { groups : [...groups.values()].map(g => ({ floor : g.floor, rows : g.rows, sub : close(g.sub, rate) })), grand : close(grand, rate) };
}
