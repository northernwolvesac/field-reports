// One cost formula for every estimating page (estimating.html, bid-project.html, takeoff.html,
// ai-estimator.html, nw-proposal.js, PC.estStrip). No dependencies — never requires PC.
//
// FORMULA CONTRACT (Procore Estimating shape — everyone uses these words):
//   line labor cost   = hours × labor rate            (hours = Total Quantity × Unit Labor Time × Difficulty Factor)
//   line labor sales  = hours × labor SALES rate × (1 + labor markup)   (sales rate = settings.labor_sales_rate,
//                       falls back to the labor cost rate when the setting is empty / 0 → sales = cost)
//   line Total Sales  = Subtotal Item Sales + Total Labor Sales
//   Subtotal          = Σ line Total Sales             (optional / alternate lines excluded everywhere)
//   Pre-Tax Markups   = on Subtotal: OH&P (30 %, 30 % OFCI), Miscellaneous (2 %), + settings.markups stage 'pre'
//                       (company standard NW_EST_STD below; Ruslan 10/29/2026: OH&P 30 %, labor $65/h, prevailing wage $200/h (12/03/2026; was $175))
//   Taxes             = Materials Tax (8.875 % NY) on taxable material sales + Labor Tax (settings.labor_tax_rate, 0)
//                       (taxable material sales = Σ line taxableSales of EVERY non-optional line, whatever its cost type,
//                        so a wet-tap / services line with is_taxable = true is taxed like the grid says)
//   Post-Tax Markups  = settings.markups stage 'post' on Subtotal + Pre-Tax + Taxes
//   Estimate Total    = Subtotal + Pre-Tax + Taxes + Post-Tax        (bidPrice === total)
//   Overtime add      = OT man-hours × 0.5 × labor sales rate × (1 + Pre-Tax / Subtotal) — a separate add alternate, NOT in the total
//                       (Russ 11/11/2026: OT = 1.5 × rate; es_settings.ot_hours or es_settings.ot_all = every labor hour)
//
// Kastriot's Cost Breakdown Template maps onto it 1:1 (legacy keys are kept for every old caller):
//   Equipment/Material           = equipment quotes + ductwork material + piping material    → materialTotal
//     (legacy bucket — the TAX BASE is taxes.materials.taxableSales, which honours line.is_taxable)
//   Labor              (untaxed) = hours × rate on every ML line                              → labor / laborHours
//   Wet-tap            (untaxed) = every wet-tap line (cost type S = subcontractor)           → wetTap
//   Services           (untaxed) = shop drawings, TAB, rigging, crane… (cost type O = other)  → services
//   Base Subtotal = Subtotal; Overhead / Miscellaneous = Pre-Tax; Sales Tax = Materials Tax; PROJECT TOTAL = Estimate Total
//
// Line columns read: category, quantity, unit, unit_material_cost, unit_labor_hours, labor_crew_type, is_wet_tap,
//   is_optional, group_name, and (procore-ui-schema.sql, all optional / nullable) waste_pct, markup_pct,
//   labor_markup_pct, labor_factor, labor_rate, is_taxable.  Percent columns are FRACTIONS (0.05 = 5 %), the same
//   convention as estimates.overhead_pct / tax_rate.  (Takeoff layers and est_catalog_items store waste_pct as a
//   whole percent — divide by 100 when rolling a layer / catalog item into a line.  Safety net: a line waste_pct
//   greater than 1 is treated as a whole percent (5 → 0.05) so a mis-scaled row cannot multiply the estimate.)
// TAKEOFF-LINKED LINES (layer_id set): takeoff.html syncLayerLines() owns quantity, unit, unit_material_cost (layer
//   waste already baked in), unit_labor_hours (layer labor_factor already baked in), group_name, description, category,
//   catalog_item_id and notes, and rewrites them after every takeoff change; those lines keep waste_pct / labor_factor
//   NULL and estimating.html shows the columns read-only for them (LAYER_FIELDS). Markups, labor_rate, is_taxable,
//   vendor fields and flags stay editable on the estimate side.
// Estimate columns read: labor_rate, overhead_pct, miscellaneous_pct, tax_rate, is_ofci, square_footage, settings
//   (JSONB or JSON string): markups[] {id,name,type:'basic'|'compound'|'lump',pct,amount,stage:'pre'|'post'},
//   labor_tax_rate, labor_sales_rate, manual_groups[] {name,multiplier} (or {name:{multiplier}}),
//   es_settings { individual_labor_rates, round_ea, count_install_material } — booleans (true or 'true' count as on):
//     individual_labor_rates  per-line labor_rate replaces the global labor cost rate
//     round_ea                Total Quantity of 'ea' lines is rounded to a whole number BEFORE pricing (Procore)
//     count_install_material  material on disconnects / equipment_install / air_outlets lines is priced (Procore:
//                             material is material) and is taxable by default.  DEFAULT ON since 2026-09-28
//                             (Russ: 'как в Procore'); only an explicit false / 'false' restores the legacy
//                             behaviour where that material is dropped from Subtotal (line reports materialDropped).
// laborBreakdown counts hours by labor_crew_type only for the four known crews; a line with a null / '' crew is
//   priced but not counted in any crew bucket (same as the pre-Procore formula).
//
// UNIT TEST (defaults since v585: labor 65, overhead 30 %, misc 2 %, tax 8.875 %; no waste / markup / factor / extra markups):
//   A  equipment  qty 2  unit_material_cost 1000  unit_labor_hours 4   → material 2000, 8 hrs, labor 520
//   B  pipework   qty 1  unit_material_cost 500   unit_labor_hours 10  is_wet_tap → wetTap 500 + 650 = 1150
//   C  services   qty 1  unit_material_cost 1500  unit_labor_hours 0   → services 1500
//   nwEstTotals([A,B,C], {})  →  materialTotal 2000 · labor 520 · laborHours 8 · wetTap 1150 · services 1500
//     baseSubtotal 5170 · overhead 1551 · miscellaneous 103.40 · tax 177.50 · bidPrice = total = 7001.90
//   (before v585 - labor 60, overhead 20 % - the same lines gave 5080 / 1016 / 101.60 / 177.50 = 6375.10, as the pre-Procore formula)
(function () {
  var TAXABLE_CATS = { equipment: true, ductwork: true, pipework: true };
  var KNOWN_CREWS = { sm: true, pipe: true, startup: true, other: true };

  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  // an empty setting falls back to the company standard; an explicit 0 stays 0
  function pct(v, def) { return (v === null || v === undefined || v === '') ? def : num(v); }
  // es_settings flags arrive as JSONB booleans, but a form may have stored the string 'true' / 'false'
  function flag(v) { return v === true || v === 'true'; }
  function flagOn(v) { return !(v === false || v === 'false'); }   // default ON; only an explicit false turns it off

  // Company bid standard, by the day the estimate is created (New York date). Saved estimates keep the rates stored on them.
  //   until 12/31/2026: OH&P 30 %, misc 2 %, labor $65/h (Ruslan 10/29/2026), prevailing wage $200/h (Russ 12/03/2026)
  //   from   1/1/2027: OH&P 40 %, misc 3 %, labor $75/h (Russ 12/27/2026)
  // An estimate made before the change (or whose date is not loaded) always resolves to the old standard, also when a column
  // is empty or its prevailing-wage / OFCI switch is flipped later.
  var NW_EST_STD_2026 = { labor: 65, pwLabor: 200, overhead: 0.30, ofciOverhead: 0.30, misc: 0.02, tax: 0.08875 };
  var NW_EST_STD_2027 = { labor: 75, pwLabor: 200, overhead: 0.40, ofciOverhead: 0.40, misc: 0.03, tax: 0.08875 };
  var NW_EST_STD_FROM = '2027-01-01';
  function nyDate(d) { return new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }   // YYYY-MM-DD
  function nwEstStdOn(when) { return when && nyDate(when) >= NW_EST_STD_FROM ? NW_EST_STD_2027 : NW_EST_STD_2026; }
  function nwEstStdFor(est) { return nwEstStdOn(est && est.created_at); }
  var NW_EST_STD = nwEstStdOn(new Date());   // the standard a NEW estimate gets today
  // rate columns for a new estimates row (OFCI from the flag); prevailing wage is the settings.prevailing_wage switch
  function nwEstStdRow(ofci, pw) {
    var NW_EST_STD = nwEstStdOn(new Date());   // a page left open over New Year still stamps the right rates
    return { labor_rate: pw ? NW_EST_STD.pwLabor : NW_EST_STD.labor, overhead_pct: ofci ? NW_EST_STD.ofciOverhead : NW_EST_STD.overhead,
             miscellaneous_pct: NW_EST_STD.misc };
  }

  function nwEstRates(est) {
    est = est || {};
    var NW_EST_STD = nwEstStdFor(est);
    return {
      // an explicit $0/h is kept (Procore estimates priced material-only, e.g. Pura Vida COs); empty falls back to the standard
      labor: (est.labor_rate === 0 || est.labor_rate === '0') ? 0 : Number(est.labor_rate || NW_EST_STD.labor),
      overhead: pct(est.overhead_pct, est.is_ofci ? NW_EST_STD.ofciOverhead : NW_EST_STD.overhead),
      misc: pct(est.miscellaneous_pct, NW_EST_STD.misc),
      tax: pct(est.tax_rate, NW_EST_STD.tax)
    };
  }

  // estimates.settings may arrive as JSONB object, JSON string, null or garbage — always returns an object
  function nwEstSettings(est) {
    var s = est && est.settings;
    if (typeof s === 'string') { try { s = JSON.parse(s); } catch (e) { s = null; } }
    if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
    return s;
  }

  // Global labor SALES rate (settings.labor_sales_rate); falls back to the labor cost rate (sales = cost)
  function laborSalesRate(settings, rates) {
    var v = num(settings && settings.labor_sales_rate);
    return v > 0 ? v : rates.labor;
  }

  // Group multiplier from settings.manual_groups — accepts [{name, multiplier}] or {name: {multiplier}} / {name: n}
  function nwGroupMultiplier(est, groupName) {
    if (!groupName) return 1;
    var mg = nwEstSettings(est).manual_groups, m = null;
    if (Array.isArray(mg)) {
      for (var i = 0; i < mg.length; i++) { if (mg[i] && mg[i].name === groupName) { m = mg[i].multiplier; break; } }
    } else if (mg && typeof mg === 'object' && mg[groupName] != null) {
      m = (typeof mg[groupName] === 'object') ? mg[groupName].multiplier : mg[groupName];
    }
    m = (m === null || m === undefined || m === '') ? 1 : Number(m);
    return isFinite(m) && m >= 0 ? m : 1;   // 0 is allowed: the group stays in the estimate but is not priced
  }

  // Every Procore grid column for one line. ctx: {groupMultiplier, rates, settings} (rates/settings are optional caches).
  // ── insulation budget (2026-10-19, Russ): duct and pipe lines carry insulation inside their price — split it out so the
  // insulation budget is visible, and optionally (es_settings.insulation_sub) move its labor to a subcontract bucket ──
  var INS_PIPE_FT = { 0.5: 3.0, 0.75: 3.2, 1: 3.6, 1.25: 4.1, 1.5: 4.6, 2: 5.4, 2.5: 6.3, 3: 7.2, 4: 9.0, 5: 11, 6: 13.5 };   // $/ft fiberglass ASJ 1" (material only, self-perform)
  var DUCT_INS_LABOR_SHARE = 0.2;   // Russ 2026-10-28: duct line labor is about 80 % installation, 20 % insulation (lining or field wrap)
  // ── Energy Plus NY installed rates (material + labor), quote of 2026-10-19 valid 60 days: non-prevailing wage, normal hours,
  // accessible new construction, below 12 ft; pipe rates = straight pipe, fittings 25 % allowance, valves/flanges/jackets quoted
  // separately, hangers excluded; minimum $1,500 per project (one mobilization). Duct = bare surface sq ft. ──
  var EP = { name: 'Energy Plus NY', date: '2026-10-19', r6: 4.50, r8: 6.00, outdoor: 18.50, grease: 34.00, board: 11.00, fittings: 0.25, minimum: 1500,
    fg:   [[1, 7.50, 9.00], [2, 9.00, 11.00], [3, 12.00, 15.00], [4, 16.00, 19.00], [6, 22.00, 27.00]],   // [max nominal size, 1" wall, 1-1/2" wall]
    arma: [[1, 11.50, 13.50], [2, 15.00, 18.00]] };                                                        // [max nominal copper size (OD ≤ 1-1/8 / ≤ 2-1/8), 3/4" wall, 1" wall]
  function epPipeRate(size, armaflex, thick) { var t = armaflex ? EP.arma : EP.fg, row = t.filter(function (r) { return size <= r[0] + 1e-6; })[0] || t[t.length - 1]; return row[thick ? 2 : 1]; }
  if (typeof window !== 'undefined') window.NW_EP_RATES = EP;
  function pipeSize(desc) { var m = /(\d+(?:-\d\/\d)?|\d\/\d)"/.exec(desc || ''); if (!m) return 0; var t = m[1], v = 0; if (t.indexOf('-') >= 0) { var a = t.split('-'); var f = a[1].split('/'); v = +a[0] + (+f[0]) / (+f[1]); } else if (t.indexOf('/') >= 0) { var g = t.split('/'); v = (+g[0]) / (+g[1]); } else v = +t; return v; }
  function nearest(tbl, s) { var ks = Object.keys(tbl).map(Number).sort(function (a, b) { return a - b; }), best = ks[0]; ks.forEach(function (k) { if (k <= s) best = k; }); return tbl[best]; }
  // returns { kind:'duct'|'pipe'|'explicit', qtyUnit: sq ft or ft per line unit, mat: $ per line unit, min: labor minutes per line unit } or null
  function insulationOf(line, cat, unit) {
    var d = String(line.description || ''), dl = d.toLowerCase();
    if (/duct wrap|duct liner|pipe insulation|duct board|grease duct wrap|pvc jacket/i.test(d)) return { kind: 'explicit', label: d.replace(/\s+/g, ' ').trim().slice(0, 60), unit: unit || 'ea', qtyUnit: 1, mat: num(line.unit_material_cost), min: num(line.unit_labor_hours) * 60 };
    if (cat === 'ductwork' && /^(ft|lf)$/i.test(unit) && window.NWDuct) {
      var w = NWDuct.weightOf(d); if (!w) return null;
      var sqft = w.perim_in / 12;                                         // duct surface per ft
      var liner = /acl|lined|liner/i.test(d), wrap = /\bR6\b|\bR8\b|wrap|1\.5"|2"\s*(acl)?\s*$/i.test(d) && !liner;
      if (!liner && !wrap) return null;
      var rate = liner ? 2.4 : (/R8|2"/.test(d) ? 1.7 : 1.35), min = liner ? 5 : 4.5;   // $/sq ft and min/sq ft (catalog NW Insulation)
      var dl2 = liner ? 'Duct liner 1" (acoustic)' : (/R8|2"/.test(d) ? 'Duct wrap 2" R8 FSK' : 'Duct wrap 1-1/2" R6 FSK');
      var epRate = /outdoor|exterior|rooftop|weather/i.test(d) ? EP.outdoor : (/R8|2"/.test(d) ? EP.r8 : EP.r6);   // installed $/sq ft by the insulation sub (liner lines → R6 wrap for the field part)
      return { kind: 'duct', liner: liner, label: dl2, unit: 'sq ft', qtyUnit: sqft, mat: sqft * rate, min: sqft * min, wrapMat: sqft * 1.35, wrapMin: sqft * 4.5, epUnit: sqft * (liner ? EP.r6 : epRate) };
    }
    if (cat === 'pipework' && /^(ft|lf)$/i.test(unit) && /insulat/i.test(d) && !/bare/i.test(d)) {
      var s = pipeSize(d); if (!s) return null;
      var svc = /chilled|chw/i.test(d) ? 'chilled water' : /hot water|hhw|heating/i.test(d) ? 'hot water' : /condensate|drain/i.test(d) ? 'condensate' : /refrig|suction|liquid/i.test(d) ? 'refrigerant' : /pvc/i.test(d) ? 'PVC (condensate)' : /copper/i.test(d) ? 'copper' : /steel|black iron/i.test(d) ? 'steel' : 'piping';
      var thick = /1-1\/2"\s*(insul|thick)/i.test(d) ? '1-1/2"' : /2"\s*(insul|thick)/i.test(d) ? '2"' : '1"';
      var armaflex = /condensate|drain|refrig|suction|liquid|pvc|armaflex|closed.cell|line set/i.test(d);
      var epPipe = epPipeRate(s, armaflex, armaflex ? thick === '1"' : thick !== '1"') * (1 + EP.fittings);   // straight pipe + 25 % fittings allowance (Energy Plus)
      return { kind: 'pipe', label: 'Pipe insulation ' + thick + ' — ' + svc + ' ' + ((/(\d+(?:-\d\/\d)?|\d\/\d)"/.exec(d) || ['', '?'])[1]) + '" pipe', unit: 'ft', qtyUnit: 1, mat: nearest(INS_PIPE_FT, s), min: 10, epUnit: epPipe, armaflex: armaflex };
    }
    return null;
  }
  function nwLineTotals(line, est, ctx) {
    line = line || {}; est = est || {}; ctx = ctx || {};
    var rates = ctx.rates || nwEstRates(est);
    var settings = ctx.settings || nwEstSettings(est);
    var es = settings.es_settings || {};
    var cat = line.category || '';
    var wet = !!line.is_wet_tap;
    var unit = String(line.unit || '');
    var costType = wet ? 'S' : (cat === 'services' ? 'O' : 'ML');
    var installCat = costType === 'ML' && !TAXABLE_CATS[cat];   // disconnects / equipment_install / air_outlets
    var countInstall = flagOn(es.count_install_material);   // Procore default (Russ 2026-09-28): install-line material is priced
    var materialDropped = installCat && !countInstall;

    var qty = num(line.quantity);
    var gmRaw = (ctx.groupMultiplier === null || ctx.groupMultiplier === undefined || ctx.groupMultiplier === '') ? 1 : Number(ctx.groupMultiplier);
    var gm = isFinite(gmRaw) && gmRaw >= 0 ? gmRaw : 1;
    var totalQty = qty * gm;
    if (flag(es.round_ea) && /^ea$/i.test(unit.trim())) totalQty = Math.round(totalQty);

    var unitCost = num(line.unit_material_cost);
    var unitLaborTime = num(line.unit_labor_hours);
    var ins = insulationOf(line, cat, unit), insSub = flag(es.insulation_sub);
    // acoustic lining is applied by the duct shop; es_settings.al_shop_pct (default 100) = share of the lined duct that really gets lining
    // (first runs of the mains), the rest is bare duct wrapped in the field by the insulation sub (R6 rate) — Russ 2026-10-19
    if (ins) {
      var shopFrac = ins.kind === 'duct' && ins.liner ? Math.min(1, Math.max(0, (es.al_shop_pct == null || es.al_shop_pct === '' ? 100 : num(es.al_shop_pct)) / 100)) : 0;
      ins.shopQty = ins.kind === 'duct' && ins.liner ? ins.qtyUnit * shopFrac : 0; ins.shopMat = ins.shopQty ? ins.mat * shopFrac : 0; ins.shopMin = ins.shopQty ? ins.min * shopFrac : 0;
      ins.fieldQty = ins.kind === 'explicit' ? 0 : ins.kind === 'duct' && ins.liner ? ins.qtyUnit * (1 - shopFrac) : ins.qtyUnit;
      ins.fieldMat = ins.kind === 'explicit' ? 0 : ins.kind === 'duct' && ins.liner ? ins.wrapMat * (1 - shopFrac) : ins.mat;
      ins.fieldMin = ins.kind === 'explicit' ? 0 : ins.kind === 'duct' && ins.liner ? ins.wrapMin * (1 - shopFrac) : ins.min;
      ins.fieldEp = ins.kind === 'explicit' ? 0 : ins.kind === 'duct' && ins.liner ? (ins.epUnit || 0) * (1 - shopFrac) : (ins.epUnit || 0);   // what Energy Plus charges for the field part
    }
    // insulation by subcontractor: the field part leaves the line before the line is priced. Duct lines (Russ 2026-10-31): duct labor
    // is about 80 % installation and 20 % insulation, so 20 % of the line labor times the field share goes, with the insulation money
    // the line price carries for that share (liner 2.40/sq ft on lined lines). Pipe lines keep their own minutes and material per ft.
    var insSubMat = 0;
    if (ins && insSub && ins.kind !== 'explicit') {
      if (ins.kind === 'duct') {
        var fieldShare = ins.qtyUnit ? ins.fieldQty / ins.qtyUnit : 0;
        ins.fieldMin = unitLaborTime * DUCT_INS_LABOR_SHARE * fieldShare * 60;
        ins.fieldMat = ins.mat * fieldShare;
      }
      unitLaborTime = Math.max(0, unitLaborTime - ins.fieldMin / 60);   // insulators do the field part; lining stays with the shop
      insSubMat = ins.fieldMat;                                          // … and their material leaves the line as well (the sub price is installed)
    }
    if (insSubMat) unitCost = Math.max(0, unitCost - insSubMat);   // sub-installed insulation: its material is no longer ours
    var pricedUnitCost = materialDropped ? 0 : unitCost;   // legacy: install-category material is not priced
    var wastePct = num(line.waste_pct);
    if (wastePct > 1) wastePct = wastePct / 100;           // whole percent slipped through (catalog / layer scale)
    var subtotalItemCost = totalQty * pricedUnitCost * (1 + wastePct);
    var markupPct = num(line.markup_pct);
    var unitSales = pricedUnitCost * (1 + markupPct);
    var subtotalItemSales = subtotalItemCost * (1 + markupPct);
    var profit = subtotalItemSales - subtotalItemCost;

    var indiv = flag(es.individual_labor_rates);
    var laborRate = (indiv && num(line.labor_rate) > 0) ? num(line.labor_rate) : rates.labor;
    var globalSalesRate = num(settings.labor_sales_rate);
    var salesRate = globalSalesRate > 0 ? globalSalesRate : laborRate;   // no setting → sales rate = this line's cost rate
    var difficulty = num(line.labor_factor) || 1;
    var totalLaborTime = totalQty * unitLaborTime * difficulty;
    var laborCost = totalLaborTime * laborRate;
    var laborMarkupPct = num(line.labor_markup_pct);
    var totalLaborSales = totalLaborTime * salesRate * (1 + laborMarkupPct);
    var laborProfit = totalLaborSales - laborCost;

    var totalSales = subtotalItemSales + totalLaborSales;
    var totalCost = subtotalItemCost + laborCost;
    // default taxable rule: equipment / ductwork / pipework material, not wet-tap; install-category material joins
    // the rule once it is priced (count_install_material) — NY sales tax applies to diffusers / grilles / dampers
    var defaultTaxable = !wet && (!!TAXABLE_CATS[cat] || (installCat && countInstall));
    var taxable = (line.is_taxable !== null && line.is_taxable !== undefined) ? !!line.is_taxable : defaultTaxable;
    var crew = String(line.labor_crew_type || '');
    // sheet-metal weight: duct lines measured in feet, size parsed from the description / catalog name (nw-duct-weight.js)
    var weightLb = 0, ductKind = '';
    if (window.NWDuct && cat === 'ductwork' && /^(ft|lf|feet)$/i.test(unit.trim())) { var wd = NWDuct.weightOf(line.description || '', { pressure: flag(es.duct_medium_pressure) ? 'medium' : 'low' }); if (wd) { weightLb = totalQty * wd.lb_ft; ductKind = wd.kind; } }

    return {
      insulation: ins ? { kind: ins.kind, liner: !!ins.liner, label: ins.label, unit: ins.unit, qty: totalQty * ins.qtyUnit, mat: totalQty * ins.mat, min: totalQty * ins.min, sub: insSub,
        shopQty: totalQty * ins.shopQty, shopMat: totalQty * ins.shopMat, shopMin: totalQty * ins.shopMin, fieldQty: totalQty * ins.fieldQty, fieldMat: totalQty * ins.fieldMat, fieldMin: totalQty * ins.fieldMin, fieldEp: totalQty * ins.fieldEp } : null,
      weightLb: weightLb, ductKind: ductKind, qty: qty, totalQty: totalQty, groupMultiplier: gm, unit: unit,
      unitCost: unitCost, wastePct: wastePct, subtotalItemCost: subtotalItemCost,
      markupPct: markupPct, marginPct: subtotalItemSales > 0 ? profit / subtotalItemSales : 0,
      unitSales: unitSales, subtotalItemSales: subtotalItemSales, profit: profit,
      unitLaborTime: unitLaborTime, laborRate: laborRate, laborSalesRate: salesRate, difficulty: difficulty,
      totalLaborTime: totalLaborTime, laborCost: laborCost, laborMarkupPct: laborMarkupPct,
      laborMarginPct: totalLaborSales > 0 ? laborProfit / totalLaborSales : 0,
      totalLaborSales: totalLaborSales, laborProfit: laborProfit,
      totalSales: totalSales, totalCost: totalCost, totalProfit: totalSales - totalCost,
      costType: costType, category: cat, crew: crew,
      // Procore cost-type buckets (only one of the three is non-zero, + labor for ML lines)
      materialCost: (costType === 'ML' && TAXABLE_CATS[cat]) ? subtotalItemCost : 0,   // equipment / ductwork / pipework material
      otherMaterialCost: installCat ? subtotalItemCost : 0,                            // priced install-line material (0 unless count_install_material)
      materialDropped: materialDropped,                                                // install material present in the line but not priced
      droppedMaterialCost: materialDropped ? totalQty * unitCost * (1 + wastePct) : 0,
      subcontractorCost: costType === 'S' ? totalCost : 0,
      otherCost: costType === 'O' ? totalCost : 0,
      taxable: taxable,
      taxableSales: taxable ? subtotalItemSales : 0,
      isOptional: !!line.is_optional
    };
  }

  // amount of one markup row against a base (basic = base × pct, compound = (base + earlier rows) × pct, lump = amount)
  function markupAmount(m, base, earlier) {
    var type = m.type || 'basic';
    if (type === 'lump') return num(m.amount);
    var p = num(m.pct);
    if (type === 'compound') return (base + earlier) * p;
    return base * p;
  }

  // ── company estimating rules (est_rules, loaded by the page into window.NW_EST_RULES or est.rules) ──
  // min_charge {min_amount}: matched lines are topped up to the minimum; pct_add {pct}: + % of matched material;
  // add_line {amount}: + fixed amount when a match exists; reminder: a note for the estimator. Match = description contains
  // match_text (case-insensitive) AND/OR category = match_category. Optional lines are ignored.
  function nwEstRules(lines, perLine, rules) {
    var out = { adjustments: [], flags: [] };
    (rules || []).forEach(function (rule) {
      if (!rule || rule.active === false) return;
      var mt = String(rule.match_text || '').trim().toLowerCase(), mc = String(rule.match_category || '').trim();
      var alts = mt ? mt.split('|').map(function (a) { return a.trim(); }).filter(Boolean) : [];   // "coil|wshp|fan coil" = any of them
      if (!alts.length && !mc) return;
      var hits = [];
      (lines || []).forEach(function (li, i) {
        if (!li || li.is_optional || !perLine[i]) return;
        if (alts.length) { var d = String(li.description || '').toLowerCase(); if (!alts.some(function (a) { return d.indexOf(a) >= 0; })) return; }
        if (mc && String(li.category || '') !== mc) return;
        hits.push(perLine[i]);
      });
      if (!hits.length) return;
      var p = rule.params || {}, first = hits[0];
      var matchedCost = hits.reduce(function (a, lt) { return a + (lt.costType === 'ML' ? lt.subtotalItemCost : lt.totalCost); }, 0);
      var base = { rule: rule.name, type: rule.rule_type, costType: first.costType, markupPct: first.markupPct, taxable: first.taxable, notes: rule.notes || '', lines: hits.length, matchedCost: matchedCost };
      if (rule.rule_type === 'min_charge') { var min = num(p.min_amount); if (min > matchedCost) out.adjustments.push(Object.assign(base, { amount: min - matchedCost, label: 'Minimum ' + min.toFixed(2) + ' (lines ' + matchedCost.toFixed(2) + ')' })); }
      else if (rule.rule_type === 'pct_add') { var pct = num(p.pct); if (pct > 0 && matchedCost > 0) out.adjustments.push(Object.assign(base, { amount: matchedCost * pct / 100, label: pct + ' % of ' + matchedCost.toFixed(2) })); }
      else if (rule.rule_type === 'add_line') { var amt = num(p.amount); if (amt > 0) out.adjustments.push(Object.assign(base, { amount: amt, label: 'fixed amount' })); }
      else if (rule.rule_type === 'reminder') out.flags.push(base);
    });
    return out;
  }
  function nwEstTotals(lines, est) {
    est = est || {};
    var r = nwEstRates(est);
    var settings = nwEstSettings(est);

    var equipMat = 0, ductMat = 0, pipeMat = 0, otherMat = 0, droppedMat = 0;
    var labor = 0, laborHours = 0, laborRawHours = 0, laborSales = 0;
    var matCost = 0, matSales = 0, matBase = 0, matWaste = 0, taxableSales = 0;
    var wetTap = 0, wetTapSales = 0, services = 0, servicesSales = 0;
    var subtotal = 0, count = 0, optionalTotal = 0;
    var breakdown = { sm: 0, pipe: 0, startup: 0, other: 0 };
    var duct = { lb: 0, rect: 0, round: 0, oval: 0, shopCost: 0, lineMaterial: 0, lines: 0 };   // sheet-metal weight (lb) + shop $/lb check
    var insul = { duct_sqft: 0, duct_mat: 0, duct_min: 0, pipe_ft: 0, pipe_mat: 0, pipe_min: 0, explicit_mat: 0, explicit_min: 0, lines: 0, sub: flag(settings.es_settings && settings.es_settings.insulation_sub), subCost: 0, detail: {},
      al_shop_pct: (settings.es_settings && settings.es_settings.al_shop_pct != null && settings.es_settings.al_shop_pct !== '') ? num(settings.es_settings.al_shop_pct) : 100,
      liner_sqft: 0, shop: { sqft: 0, mat: 0, min: 0 }, field: { duct_sqft: 0, duct_mat: 0, duct_min: 0, from_liner_sqft: 0, from_liner_mat: 0, from_liner_min: 0, pipe_ft: 0, pipe_mat: 0, pipe_min: 0, ep_duct: 0, ep_pipe: 0, ep_total: 0, ep_min_applied: false }, ep: EP };
    var perLine = [];   // per-line totals in line order, for the rules

    (lines || []).forEach(function (li) {
      if (!li) return;
      var lt = nwLineTotals(li, est, { rates: r, settings: settings, groupMultiplier: nwGroupMultiplier(est, li.group_name) });
      perLine[(lines || []).indexOf(li)] = lt;
      if (li.is_optional) { optionalTotal += lt.totalSales; return; }
      count++;
      subtotal += lt.totalSales;
      taxableSales += lt.taxableSales;   // every cost type — a taxable wet-tap / services line is taxed too

      if (lt.insulation) { var I = lt.insulation; insul.lines++; var dk = I.label || I.kind, dd = insul.detail[dk] = insul.detail[dk] || { kind: I.kind, unit: I.unit, qty: 0, mat: 0, min: 0, lines: 0 }; dd.qty += I.qty; dd.mat += I.mat; dd.min += I.min; dd.lines++; dd.fieldQty = (dd.fieldQty || 0) + I.fieldQty; dd.fieldMat = (dd.fieldMat || 0) + I.fieldMat; dd.fieldMin = (dd.fieldMin || 0) + I.fieldMin; dd.liner = !!I.liner;
        if (I.kind === 'duct' && I.liner) { insul.liner_sqft += I.qty; insul.shop.sqft += I.shopQty; insul.shop.mat += I.shopMat; insul.shop.min += I.shopMin; insul.field.from_liner_sqft += I.fieldQty; insul.field.from_liner_mat += I.fieldMat; insul.field.from_liner_min += I.fieldMin; insul.field.duct_sqft += I.fieldQty; insul.field.duct_mat += I.fieldMat; insul.field.duct_min += I.fieldMin; insul.field.ep_duct += I.fieldEp || 0; }
        else if (I.kind === 'duct') { insul.field.duct_sqft += I.fieldQty; insul.field.duct_mat += I.fieldMat; insul.field.duct_min += I.fieldMin; insul.field.ep_duct += I.fieldEp || 0; }
        else if (I.kind === 'pipe') { insul.field.pipe_ft += I.fieldQty; insul.field.pipe_mat += I.fieldMat; insul.field.pipe_min += I.fieldMin; insul.field.ep_pipe += I.fieldEp || 0; } if (I.kind === 'duct') { insul.duct_sqft += I.qty; insul.duct_mat += I.mat; insul.duct_min += I.min; } else if (I.kind === 'pipe') { insul.pipe_ft += I.qty; insul.pipe_mat += I.mat; insul.pipe_min += I.min; } else { insul.explicit_mat += I.mat; insul.explicit_min += I.min; } }
      if (lt.costType === 'S') { wetTap += lt.subcontractorCost; wetTapSales += lt.totalSales; return; }
      if (lt.costType === 'O') { services += lt.otherCost; servicesSales += lt.totalSales; return; }

      // ML lines: material + labor
      if (lt.category === 'equipment') equipMat += lt.materialCost;
      else if (lt.category === 'ductwork') { ductMat += lt.materialCost; if (lt.weightLb) { duct.lb += lt.weightLb; duct[lt.ductKind] += lt.weightLb; duct.shopCost += window.NWDuct ? NWDuct.metalCost(lt.weightLb, lt.ductKind) : 0; duct.lineMaterial += lt.subtotalItemCost; duct.lines++; } }
      else if (lt.category === 'pipework') pipeMat += lt.materialCost;
      else { otherMat += lt.otherMaterialCost; droppedMat += lt.droppedMaterialCost; }   // disconnects / equipment_install / air_outlets
      matCost += lt.subtotalItemCost;
      matSales += lt.subtotalItemSales;
      matBase += lt.totalQty * (lt.materialDropped ? 0 : lt.unitCost);
      matWaste += lt.totalQty * (lt.materialDropped ? 0 : lt.unitCost) * lt.wastePct;

      labor += lt.laborCost;
      laborHours += lt.totalLaborTime;
      laborRawHours += lt.totalQty * lt.unitLaborTime;
      laborSales += lt.totalLaborSales;
      if (KNOWN_CREWS[lt.crew]) breakdown[lt.crew] += lt.totalLaborTime;
    });

    // ── insulation by subcontractor: the labor taken out of the duct / pipe lines comes back as a services amount ──
    // Energy Plus budget for the field insulation: their installed rates, $1,500 minimum per project
    var epRaw = insul.field.ep_duct + insul.field.ep_pipe;
    insul.field.ep_total = epRaw > 0 ? Math.max(epRaw, EP.minimum) : 0; insul.field.ep_min_applied = epRaw > 0 && epRaw < EP.minimum;
    // insulation by subcontractor: the field insulation (material + labor) left the duct / pipe lines; the sub's installed price joins services
    // Russ 2026-10-21: 15 % on top of Energy Plus's price (es_settings.insulation_sub_markup, %); our overhead / misc then apply as to any services amount
    insul.subMarkupPct = (settings.es_settings && settings.es_settings.insulation_sub_markup != null && settings.es_settings.insulation_sub_markup !== '') ? num(settings.es_settings.insulation_sub_markup) : 15;
    insul.subMarkup = insul.field.ep_total * insul.subMarkupPct / 100;
    if (insul.sub) { insul.subCost = insul.field.ep_total; services += insul.subCost; servicesSales += insul.subCost + insul.subMarkup; subtotal += insul.subCost + insul.subMarkup; }
    // ── company rules: minimum charges / allowances join the buckets of the lines they matched ──
    var ruleSet = Array.isArray(est.rules) ? est.rules : (typeof window !== 'undefined' && Array.isArray(window.NW_EST_RULES) ? window.NW_EST_RULES : []);
    var rulesOut = nwEstRules(lines, perLine, ruleSet);
    rulesOut.adjustments.forEach(function (a) {
      var sales = a.amount * (1 + num(a.markupPct));
      a.sales = sales;
      if (a.costType === 'S') { wetTap += a.amount; wetTapSales += sales; }
      else if (a.costType === 'O') { services += a.amount; servicesSales += sales; }
      else { matCost += a.amount; matSales += sales; otherMat += a.amount; if (a.taxable) taxableSales += sales; }
      subtotal += sales;
    });
    // equipment + ductwork + pipework material (legacy bucket; the tax base is taxes.materials.taxableSales)
    var materialTotal = equipMat + ductMat + pipeMat;

    // ── Pre-Tax markups on Subtotal ──
    var preTax = [
      { id: 'overhead', name: 'Overhead' + (est.is_ofci ? ' (OFCI)' : ''), type: 'basic', pct: r.overhead, amount: subtotal * r.overhead, builtin: true },
      { id: 'misc', name: 'Miscellaneous', type: 'basic', pct: r.misc, amount: subtotal * r.misc, builtin: true }
    ];
    var preTaxTotal = preTax[0].amount + preTax[1].amount;
    var markups = Array.isArray(settings.markups) ? settings.markups : [];
    markups.forEach(function (m) {
      if (!m || (m.stage || 'pre') !== 'pre') return;
      var amt = markupAmount(m, subtotal, preTaxTotal);
      preTax.push({ id: m.id || m.name, name: m.name || 'Untitled markup', type: m.type || 'basic', pct: num(m.pct), amount: amt, builtin: false });
      preTaxTotal += amt;
    });

    // ── Taxes ──
    var laborTaxPct = num(settings.labor_tax_rate);
    var taxes = {
      labor: { pct: laborTaxPct, amount: laborSales * laborTaxPct },
      materials: { pct: r.tax, amount: taxableSales * r.tax, taxableSales: taxableSales }
    };
    taxes.total = taxes.labor.amount + taxes.materials.amount;

    // ── Post-Tax markups on Subtotal + Pre-Tax + Taxes ──
    var postBase = subtotal + preTaxTotal + taxes.total;
    var postTax = [], postTaxTotal = 0;
    markups.forEach(function (m) {
      if (!m || m.stage !== 'post') return;
      var amt = markupAmount(m, postBase, postTaxTotal);
      postTax.push({ id: m.id || m.name, name: m.name || 'Untitled markup', type: m.type || 'basic', pct: num(m.pct), amount: amt, builtin: false });
      postTaxTotal += amt;
    });

    var total = subtotal + preTaxTotal + taxes.total + postTaxTotal;
    var sqft = num(est.square_footage);

    // ── Overtime add alternate (Russ 11/11/2026: OT = 1.5 × the labor rate) — NOT in the Estimate Total ──
    // es_settings.ot_hours = man-hours the building / GC forces after hours; es_settings.ot_all = every labor hour on OT (full-OT add).
    // The base hours are already priced in the lines at the normal rate, so the add is only the premium: OT h × 0.5 × labor sales rate,
    // then the same pre-tax markups as any alternate line on the proposal (OH&P + misc = preTaxTotal / subtotal); labor is not taxed.
    var otEs = settings.es_settings || {};
    var otAll = flag(otEs.ot_all);
    var otHours = otAll ? laborHours : Math.max(0, num(otEs.ot_hours));
    var otRate = laborSalesRate(settings, r);
    var otOhRatio = subtotal > 0 ? preTaxTotal / subtotal : (r.overhead + r.misc);
    var otPremium = otHours * otRate * 0.5;
    var overtime = {
      hours: otHours, all: otAll, factor: 1.5,
      rate: otRate, otRate: otRate * 1.5, premiumRate: otRate * 0.5,
      premium: otPremium, ohRatio: otOhRatio, markup: otPremium * otOhRatio,
      price: otPremium * (1 + otOhRatio),
      label: 'Overtime premium' + (otAll ? ' (all labor on overtime)' : '') + ' — ' + (Math.round(otHours * 10) / 10) + ' man-hours at 1.5x ($' + (Math.round(otRate * 150) / 100).toFixed(2) + '/h)'
    };

    var summary = {
      labor: {
        hours: laborHours,
        factor: laborRawHours > 0 ? laborHours / laborRawHours : 1,
        waste: 0,
        cost: labor,
        markupPct: labor > 0 ? (laborSales - labor) / labor : 0,
        sales: laborSales,
        profit: laborSales - labor,
        rate: r.labor,                          // global labor cost rate
        salesRate: laborSalesRate(settings, r)  // global labor sales rate (= rate when settings.labor_sales_rate is empty)
      },
      materials: {
        cost: matCost,
        waste: matBase > 0 ? matWaste / matBase : 0,
        markupPct: matCost > 0 ? (matSales - matCost) / matCost : 0,
        sales: matSales,
        profit: matSales - matCost,
        dropped: droppedMat                     // install-line material left out of pricing (count_install_material off)
      },
      subcontractor: { cost: wetTap, sales: wetTapSales, profit: wetTapSales - wetTap },
      services: { cost: services, sales: servicesSales, profit: servicesSales - services },
      subtotal: subtotal
    };

    return {
      // ── legacy keys (Kastriot's template) — unchanged for every existing caller ──
      equipmentMaterial: equipMat, ductworkMaterial: ductMat, pipeworkMaterial: pipeMat,
      materialTotal: materialTotal, otherMaterial: otherMat, droppedMaterial: droppedMat,
      labor: labor, laborHours: laborHours, laborBreakdown: breakdown, laborRate: r.labor,
      wetTap: wetTap, services: services,
      baseSubtotal: subtotal,
      overhead: preTax[0].amount, miscellaneous: preTax[1].amount,
      tax: taxes.total, materialsTax: taxes.materials.amount, laborTax: taxes.labor.amount,
      extraMarkups: (preTaxTotal - preTax[0].amount - preTax[1].amount) + postTaxTotal,
      bidPrice: total,
      rates: r, settings: settings,
      // legacy aliases for existing callers
      material: materialTotal, baseCost: subtotal,
      // ── Procore-shaped block ──
      summary: summary, duct: duct, rules: rulesOut, insulation: insul,
      preTax: preTax, preTaxTotal: preTaxTotal,
      taxes: taxes,
      postTax: postTax, postTaxTotal: postTaxTotal,
      subtotal: subtotal,
      total: total,
      perSqFt: sqft > 0 ? total / sqft : null,
      squareFootage: sqft > 0 ? sqft : null,
      count: count,
      optionalTotal: optionalTotal,
      overtime: overtime               // OT add alternate (not in total)
    };
  }

  // Sums of every $ / hrs column for a group row or the grid footer.
  // mult: a number (explicit group multiplier) or ctx {groupMultiplier, includeOptional}. Without it each line
  // uses its own group's multiplier from est.settings.manual_groups.
  function nwGroupTotals(lines, est, mult) {
    est = est || {};
    var ctx = (mult && typeof mult === 'object') ? mult : { groupMultiplier: mult };
    var r = nwEstRates(est), settings = nwEstSettings(est);
    var g = {
      qty: 0, totalQty: 0,
      subtotalItemCost: 0, subtotalItemSales: 0, profit: 0,
      totalLaborTime: 0, laborCost: 0, totalLaborSales: 0, laborProfit: 0,
      totalSales: 0, totalCost: 0, totalProfit: 0,
      materialCost: 0, subcontractorCost: 0, otherCost: 0, taxableSales: 0,
      count: 0, uom: ''
    };
    var units = {};
    (lines || []).forEach(function (li) {
      if (!li) return;
      if (li.is_optional && !ctx.includeOptional) return;
      var gm = (ctx.groupMultiplier === null || ctx.groupMultiplier === undefined) ? nwGroupMultiplier(est, li.group_name) : ctx.groupMultiplier;
      var lt = nwLineTotals(li, est, { rates: r, settings: settings, groupMultiplier: gm });
      g.qty += lt.qty; g.totalQty += lt.totalQty;
      g.subtotalItemCost += lt.subtotalItemCost; g.subtotalItemSales += lt.subtotalItemSales; g.profit += lt.profit;
      g.totalLaborTime += lt.totalLaborTime; g.laborCost += lt.laborCost; g.totalLaborSales += lt.totalLaborSales; g.laborProfit += lt.laborProfit;
      g.totalSales += lt.totalSales; g.totalCost += lt.totalCost; g.totalProfit += lt.totalProfit;
      g.materialCost += lt.materialCost + lt.otherMaterialCost; g.subcontractorCost += lt.subcontractorCost; g.otherCost += lt.otherCost;
      g.taxableSales += lt.taxableSales;
      g.count++;
      var u = String(li.unit || '').trim().toLowerCase();
      if (u) units[u] = true;   // blank units do not make a group 'Mixed'
    });
    var keys = Object.keys(units);
    g.uom = keys.length === 0 ? '' : keys.length === 1 ? keys[0] : 'Mixed';
    g.marginPct = g.subtotalItemSales > 0 ? g.profit / g.subtotalItemSales : 0;
    g.markupPct = g.subtotalItemCost > 0 ? g.profit / g.subtotalItemCost : 0;
    g.laborMarkupPct = g.laborCost > 0 ? g.laborProfit / g.laborCost : 0;
    return g;
  }

  // Dependency-free money formatter (same output as PC.money): '$1,234.56' / '-$1,234.56'
  function nwEstMoney(n, decimals) {
    var d = (decimals === null || decimals === undefined) ? 2 : decimals;
    var v = num(n);
    var s = Math.abs(v).toFixed(d);
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (v < 0 ? '-$' : '$') + parts.join('.');
  }

  window.nwEstRates = nwEstRates;
  window.NW_EST_STD = NW_EST_STD;
  window.nwEstStdOn = nwEstStdOn; window.nwEstStdFor = nwEstStdFor;
  // Default unit material price when an item is taken from the Cost Catalog (Alikhan 12/04/2026, Russ OK):
  // air outlets (diffusers, grilles, registers, louvers ...) $0, since their material is rarely priced separately;
  // thermostats $500 (not thermostat wiring / install-only items). Anything else keeps the catalog price.
  function nwDefaultMat(name, cat, cost) {
    var n = String(name || '');
    if (/thermostat|\bt-?stat\b/i.test(n) && !/wir(e|ing)|install|relocat|remov|disconnect|labor/i.test(n)) return 500;
    if (cat === 'air_outlets' || /diffuser|grille|register|louver|louvre/i.test(n)) return 0;
    return Number(cost || 0);
  }
  window.nwDefaultMat = nwDefaultMat;
  window.nwEstStdRow = nwEstStdRow;
  window.nwEstSettings = nwEstSettings;
  window.nwGroupMultiplier = nwGroupMultiplier;
  window.nwLineTotals = nwLineTotals;
  window.nwInsulationOf = insulationOf;   // takeoff.html: insulation per sheet / zone in the Excel exports
  window.nwEstTotals = nwEstTotals;
  window.nwGroupTotals = nwGroupTotals;
  window.nwEstMoney = nwEstMoney;
})();
