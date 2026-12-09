// ---------------------------------------------------------------------------
// THE BOARD NEVER HOLDS MORE OF AN ORDER THAN THE ORDERS LIST SHOWS (planner,
// 2026-12-05, 26FAJCP050: the list shows 6,552 — GSL-251391 — while the board
// and Find still held 9,784; "simple rule: no more than the list, remove it").
//
// What the list holds of an order:
//   · a GSL (OS) order: its os_orders quantity — 0 when the GSL order is gone
//     from the OS system (deleted, or issued again under a new number);
//   · an MBM order handed to OS (os_status 1 / 2): the list shows its GSL
//     orders only, so the MBM strips may carry what those hold beyond the
//     GSL strips already standing;
//   · an MBM order back in-house whose strips still hold rows of a deleted
//     GSL order: the MBM rows' quantity;
//   · any other order: no ceiling here (the duplicate check as before).
//
// Pure — the server supplies the figures; node-tested.
// ---------------------------------------------------------------------------

const num = v => Math.max(0, Number(v) || 0);

export const isGslCode = code => /^GSL-/i.test(String(code || '').trim());

/**
 * @param {string} code — the order code of a bar
 * @param {object} o
 * @param {Map<string,{mr:string, qty:number}>} o.osOrders  ACTIVE GSL orders by code
 * @param {Map<string,number>} o.mrStatus  MBM order code → os_status
 * @param {Map<string,number>} o.carried   GSL code → ERP pieces on its strips
 * @param {Map<string,number>} o.returned  MBM code → its rows' quantity, for the
 *        orders whose strips still hold rows of a deleted GSL order
 * @param {Set<string>} o.elsewhere  MBM codes handed to OS whose active GSL
 *        orders all belong to ANOTHER production unit than this board's (a unit
 *        with no board, or one of the other boards): this list holds none of
 *        them (planner, 2026-12-09, 27SSOVS002: TBA, unit GSL / os_unit 91 —
 *        a strip stood on CEIL's Holding Row, in no Orders list)
 * @returns {{qty:number, gsl:number}|null}  qty = what the list holds, gsl =
 *        pieces of it that stand on GSL strips; null = no ceiling
 */
export function listCeilingOf(code, { osOrders = new Map(), mrStatus = new Map(), carried = new Map(), returned = new Map(), elsewhere = new Set() } = {}) {
    const c = String(code || '').trim();
    if (!c) return null;
    if (isGslCode(c)) return { qty : num(osOrders.get(c)?.qty), gsl : 0 };
    const twins = [...osOrders].filter(([, o]) => o.mr === c);
    const gsl = twins.reduce((t, [g, o]) => t + Math.min(num(o.qty), num(carried.get(g))), 0);
    if (num(mrStatus.get(c)) > 0 && twins.length) return { qty : twins.reduce((t, [, o]) => t + num(o.qty), 0), gsl };
    if (returned.has(c)) return { qty : num(returned.get(c)), gsl };
    if (!twins.length && num(mrStatus.get(c)) > 0 && elsewhere.has(c)) return { qty : 0, gsl : 0 };
    return null;
}
