// One strip that carries several PO rows (colours) of an order is ONE
// quantity for all of them. Counting it once per row made every row "planned"
// against the whole strip while most of the order was on no strip at all
// (planner, 2026-12-09, 26SPNAU027: 15,000 order, 9,405 sewn, one strip with
// 558 pcs left to sew — three colour rows said Planned, tiles Unplanned 0).
//
//   rows      [{ key, qty, sewn }]  the PO rows the strips carry (qty = PO qty, sewn = ERP output)
//   linePool  what is still to sew on the strips standing on lines (strip qty − its output)
//   holdPool  what the strips on the Holding Row hold
//   planQty   order qty → plan qty (+3 %)
// Returns null when the strips cover what is left of the rows (each row then
// keeps its own reading); else Map key → { line, hold, cap }: the strips'
// quantity shared over the rows, row after row, each up to what is left of it.
export function groupAllocation(rows, linePool, holdPool, planQty = x => x) {
    const need = planQty(Math.max(0, rows.reduce((t, r) => t + (Number(r.qty) || 0), 0)
        - rows.reduce((t, r) => t + Math.max(0, Number(r.sewn) || 0), 0)));
    if (!(need > 0) || (linePool > 0 && linePool >= need * 0.9)) return null;
    const out = new Map();
    let lp = Math.max(0, linePool), hp = Math.max(0, holdPool);
    for (const r of rows) {
        const cap = planQty(Math.max(0, (Number(r.qty) || 0) - Math.max(0, Number(r.sewn) || 0)));
        const line = Math.min(cap, lp); lp -= line;
        const hold = Math.min(cap - line, hp); hp -= hold;
        out.set(r.key, { line, hold, cap });
    }
    return out;
}
