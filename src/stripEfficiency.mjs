// A strip stores only its multiplier. Never reuse a saved planEff as the
// base: a profile edit or a move to another line changes that base.
export function stripEfficiency(profile, strip) {
    return Number(profile) * (Number(strip) > 0 ? Number(strip) : 100) / 100;
}

export function resolveProfileEfficiency(profileValues, productType, fallback) {
    const lineEff = Number(fallback) || 0;
    let tv = Number(profileValues?.[productType]);
    if (!(tv > 0) && productType && profileValues) {
        const want = String(productType).trim().toLowerCase();
        const typed = Object.keys(profileValues)
            .filter(k => k !== '_Default' && Number(profileValues[k]) > 0);
        const hit = typed.find(k => k.toLowerCase() === want)
            || typed.find(k => want.includes(k.toLowerCase()) || k.toLowerCase().includes(want));
        if (hit) tv = Number(profileValues[hit]);
    }
    const dv = Number(profileValues?._Default);
    // The profile's product-type efficiency is authoritative — it may be
    // BELOW the line default (a 50% jacket on a 60% line); only when the
    // profile has no figure for the type do _Default / line efficiency apply
    if (tv > 0) return tv;
    if (dv > 0) return dv;
    return lineEff || 100;
}
