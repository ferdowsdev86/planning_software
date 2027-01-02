// GateIn2InventoryController: assigned rolls and accessory barcodes belong to
// an ERP order. Never fall back to a PO (buyers can reuse the same PO).
const items = ['Fabric', 'Thread', 'Zipper', 'Label', 'Button'];
function family(r) {
    if (Number(r.category) === 1) return 'Fabric';
    const ref = String(r.ref_item || '').trim().toLowerCase();
    const match = items.find(x => x.toLowerCase() === ref);
    if (match) return match;
    const name = String(r.item || '');
    if (/\bthreads?\b/i.test(name)) return 'Thread';
    if (/\bzip(?:per)?s?\b/i.test(name)) return 'Zipper';
    if (/\b(?:label|lable)s?\b/i.test(name)) return 'Label';
    if (/\bbuttons?\b/i.test(name)) return 'Button';
}

export function materialRows(bookings = [], receipts = []) {
    return items.flatMap(item => {
        const info = bookings.filter(r => family(r) === item);
        const booked = info.filter(r => Number(r.booked));
        const eta = booked.map(r => r.eta).filter(Boolean).sort()[0] || null;
        const units = new Map();
        for (const r of receipts) {
            if (family(r) !== item || !(Number(r.received) > 0)) continue;
            const unit = r.unit || '';
            const row = units.get(unit) || { unit, received: 0, available: null, date: null };
            row.received += Number(r.received);
            if (r.available != null) row.available = (row.available || 0) + Number(r.available);
            if (r.dt && (!row.date || r.dt > row.date)) row.date = r.dt;
            units.set(unit, row);
        }
        const booking = booked.length ? 'Yes' : info.length ? 'No' : null;
        if (!units.size) return [{ item, booking, eta, date: null, received: null, available: null, unit: '' }];
        return [...units.values()].map(row => ({ item, booking, eta: null, ...row,
            received: Number(row.received.toFixed(2)),
            available: row.available == null ? null : Number(row.available.toFixed(2)) }));
    });
}

// Keep booking, gate-in and inventory totals independent. One booking can
// cover many deliveries and one receipt can have several inventory entries.
export async function storeMaterial(db, orderCode) {
    const [orders] = await db.query('SELECT order_id FROM cuttingedgedb.mr_order_entry WHERE order_code = ? LIMIT 2', [orderCode]);
    if (orders.length !== 1) return materialRows();
    const id = orders[0].order_id;
    const [bookings] = await db.query(`
        SELECT i.item_name item, i.ref_item, b.mr_cat_item_mcat_id category, 1 booked,
               DATE_FORMAT(COALESCE(b.delivery_date,m.delivery_date),'%Y-%m-%d') eta
          FROM cuttingedgedb.mr_booking b
          JOIN cuttingedgedb.mr_cat_item i ON i.id=b.mr_cat_item_id
          JOIN cuttingedgedb.mr_booking_masters m ON m.id=b.booking_master_id
         WHERE b.order_id=? AND m.draft_status=1
        UNION ALL
        SELECT i.item_name, i.ref_item, b.mr_material_category_mcat_id, 0, NULL
          FROM cuttingedgedb.mr_order_bom_costing_booking b
          JOIN cuttingedgedb.mr_cat_item i ON i.id=b.mr_cat_item_id
         WHERE b.order_id=?`, [id,id]);
    const [fabric] = await db.query(`
        SELECT 1 category, 'yd' unit, DATE_FORMAT(g.receive_date,'%Y-%m-%d') dt,
               SUM(COALESCE(v.received,NULLIF(f.act_yds,0),f.inv_yds)) received,
               SUM(CASE WHEN f.is_liability=0 AND f.relaxation_status<>2 THEN v.available ELSE 0 END) available
          FROM mbm_store_inventory.fabric_color_rolls f
          JOIN mbm_store_inventory.gate_in g ON g.id=f.gi_id
          JOIN cuttingedgedb.mr_cat_item i ON i.id=f.item_id AND i.mcat_id=1
          LEFT JOIN (
              SELECT roll, SUM(qty) received,
                     SUM(CASE WHEN roll_stage IN (1,99) THEN remaining_qty ELSE 0 END) available
                FROM mbm_store_inventory.st_inventory
               WHERE order_id=? AND roll IS NOT NULL GROUP BY roll
          ) v ON v.roll=f.roll_no
         WHERE (f.order_id=? OR (f.order_id IS NULL AND f.gi_order_id=?))
           AND f.roll_type IN (1,2,3)
         GROUP BY g.receive_date`, [id,id,id]);
    const [accessories] = await db.query(`
        SELECT i.item_name item, i.ref_item, u.measurement_short_name unit,
               DATE_FORMAT(g.receive_date,'%Y-%m-%d') dt, SUM(d.receive_qty) received,
               SUM(v.available) available
          FROM (
              SELECT gate_in_id, mr_cat_item_id, pi_uom_id, barcode, SUM(receive_qty) receive_qty
                FROM mbm_store_inventory.st_accessories_details
               WHERE order_id=? AND receive_qty>0
               GROUP BY gate_in_id,mr_cat_item_id,pi_uom_id,barcode
          ) d
          JOIN mbm_store_inventory.gate_in g ON g.id=d.gate_in_id
          JOIN cuttingedgedb.mr_cat_item i ON i.id=d.mr_cat_item_id
          LEFT JOIN cuttingedgedb.uom u ON u.id=d.pi_uom_id
          LEFT JOIN (
              SELECT acc_code, SUM(remaining_qty) available
                FROM mbm_store_inventory.st_inventory
               WHERE order_id=? AND acc_code IS NOT NULL GROUP BY acc_code
          ) v ON v.acc_code=d.barcode
         WHERE g.mr_cat_id=2 AND (g.bin_status=2 OR g.packing_status=1)
         GROUP BY i.item_name,i.ref_item,u.measurement_short_name,g.receive_date`, [id,id]);
    return materialRows(bookings, [...fabric,...accessories]);
}
