// Laboratory results as structured series, and derived values computed with their inputs on show.
import { ToolError, refOf, idOf, source, labelOf, codings, shortSystem, clinicalTime, epochOf, bound, hoursBetween, ageAt, norm, matchesText, parseValueText, clean, round, uniq, groupBy, completeness, intArg, listArg, extensionValue } from '../util.mjs';
import { labAlternatives, VOCAB_NOTE } from '../vocab.mjs';
import { isLab, encounterOf } from './record.mjs';

const codeKey = (o) => { const c = codings(o.code)[0]; return c ? `${c.system}|${c.code}` : `text|${norm(labelOf(o.code))}`; };
const specimenOf = (o, chart) => { const s = o.specimen?.reference ? chart.byRef.get(o.specimen.reference) : null; return s ? (labelOf(s.type) || null) : null; };

/** One laboratory result as explicit parts: number, comparator, text, unit, range, flag, comment. */
export function labPoint(o, chart) {
  const t = clinicalTime(o); const q = o.valueQuantity; let number = null; let comparator = null; let text = null; let comment = (o.note || []).map((n) => n.text).filter(Boolean).join(' ') || null;
  if (q && q.value != null) { number = clean(q.value); comparator = q.comparator ?? null; } else if (typeof o.valueString === 'string') {
    const pv = parseValueText(o.valueString); number = pv.number; comparator = pv.comparator; text = pv.number == null ? o.valueString.trim() : null;
    if (pv.rest) comment = comment && norm(comment) !== norm(o.valueString) ? `${pv.rest} ${comment}` : pv.rest;
    if (comment && norm(comment) === norm(o.valueString) && pv.number == null) comment = null;
  } else if (o.valueCodeableConcept) text = labelOf(o.valueCodeableConcept);
  const rr = o.referenceRange?.[0] || null; const low = rr?.low?.value ?? null; const high = rr?.high?.value ?? null;
  let flag; let flagBasis;
  if (o.interpretation?.length) { flag = codings(o.interpretation)[0]?.code || labelOf(o.interpretation); flagBasis = 'interpretation stored on the record'; } else if (number == null) { flag = 'not-evaluable'; flagBasis = text != null ? 'the result is not a number' : 'the record holds no value'; } else if (low == null && high == null) { flag = 'not-evaluable'; flagBasis = 'no reference range on the record'; } else {
    flagBasis = 'computed here from the reference range on the record';
    if (comparator && comparator.startsWith('<')) flag = low != null && number <= low ? 'L' : high != null && number <= high ? 'N' : 'not-evaluable';
    else if (comparator && comparator.startsWith('>')) flag = high != null && number >= high ? 'H' : low != null && number >= low && high == null ? 'N' : 'not-evaluable';
    else flag = low != null && number < low ? 'L' : high != null && number > high ? 'H' : 'N';
    if (flag === 'not-evaluable') flagBasis = 'the value is a bound that straddles the reference range';
  }
  return {
    ref: refOf(o), collected: t.at, time_basis: t.basis, resulted: o.issued ?? null, epoch: t.epoch,
    value: { number, comparator, text, unit: q?.unit ?? rr?.high?.unit ?? rr?.low?.unit ?? null, as_recorded: q && q.value != null ? `${q.comparator || ''}${q.value}${q.unit ? ` ${q.unit}` : ''}` : (o.valueString ?? text ?? null) },
    reference_range: rr ? { low, high, text: rr.text ?? null } : null, flag, flag_basis: flagBasis, comment,
    status: o.status, priority: extensionValue(o, 'http://mimic.mit.edu/fhir/mimic/StructureDefinition/lab-priority'), specimen: specimenOf(o, chart), encounter: encounterOf(o) ? `Encounter/${encounterOf(o)}` : null, version: o.meta?.versionId ?? null,
  };
}

function analyteGroups(chart) {
  const groups = new Map();
  for (const o of chart.of('Observation')) {
    if (!isLab(o)) continue;
    const k = `${codeKey(o)}|${specimenOf(o, chart) || ''}`; const c = codings(o.code)[0];
    if (!groups.has(k)) groups.set(k, { key: k, name: labelOf(o.code), code: c?.code ?? null, system: shortSystem(c?.system), specimen: specimenOf(o, chart), feed: (o.meta?.profile || [])[0]?.split('/').pop() || null, rows: [] });
    groups.get(k).rows.push(o);
  }
  return [...groups.values()];
}

/** The analyte groups a free-text or code query means. Exact names (after synonyms) win over partial matches. */
export function resolveAnalytes(groups, query) {
  const q = String(query).trim(); const alts = labAlternatives(q);
  const byCode = groups.filter((g) => g.code === q); if (byCode.length) return { groups: byCode, how: 'exact code' };
  const exact = groups.filter((g) => alts.includes(norm(g.name))); if (exact.length) return { groups: exact, how: alts.length > 1 && norm(q) !== norm(exact[0].name) ? `synonym of "${exact[0].name}"` : 'exact name' };
  const partial = groups.filter((g) => alts.some((a) => matchesText(g.name, a))); return { groups: partial, how: partial.length ? 'partial name match' : 'no match' };
}

async function labSeries(args, ctx) {
  const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); const groups = analyteGroups(chart);
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const enc = args.encounter ? idOf(String(args.encounter)) : null; const limit = intArg(args.limit, 200, 1, 2000);
  const allTimes = groups.flatMap((g) => g.rows.map((o) => clinicalTime(o).epoch)).filter((e) => e != null);
  const chartSpan = allTimes.length ? { first_lab_in_chart: new Date(Math.min(...allTimes)).toISOString(), last_lab_in_chart: new Date(Math.max(...allTimes)).toISOString(), lab_results_in_chart: allTimes.length } : { lab_results_in_chart: 0 };
  const inScope = (o) => { const e = clinicalTime(o).epoch; if (enc && encounterOf(o) !== enc) return false; if (from != null && (e == null || e < from)) return false; if (to != null && (e == null || e > to)) return false; return true; };
  const queries = listArg(args.analyte);
  if (!queries.length) {
    const rows = groups.filter((g) => !args.text || matchesText(g.name, args.text)).map((g) => { const pts = g.rows.filter(inScope).map((o) => labPoint(o, chart)).sort((a, b) => (a.epoch ?? 0) - (b.epoch ?? 0)); return pts.length ? { analyte: g.name, code: g.code, code_system: g.system, specimen: g.specimen, results: pts.length, first: pts[0].collected, last: pts.at(-1).collected, latest_value: pts.at(-1).value.as_recorded, numeric: pts.some((x) => x.value.number != null) } : null; }).filter(Boolean).sort((a, b) => b.results - a.results);
    const lim = intArg(args.limit, 300, 1, 2000);
    return { patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch, mode: 'catalogue of analytes with results in scope', scope: { from: args.from ?? null, to: args.to ?? null, encounter: enc ? `Encounter/${enc}` : null }, ...chartSpan, completeness: completeness(rows.length, Math.min(lim, rows.length)), analytes: rows.slice(0, lim), note: 'Two rows with the same name are different tests (different code or specimen). Give analyte to get a series.' };
  }
  const series = []; const notFound = [];
  for (const q of queries) {
    const res = resolveAnalytes(groups, q);
    if (!res.groups.length) { notFound.push({ query: q, meaning: 'No result with this name or code exists anywhere in this chart. That is "not measured or not on file here", not "normal".', similar_names: groups.filter((g) => norm(g.name).split(' ').some((w) => w.length > 3 && norm(q).includes(w.slice(0, 4)))).slice(0, 8).map((g) => g.name) }); continue; }
    for (const g of res.groups) {
      const all = g.rows.map((o) => labPoint(o, chart)).sort((a, b) => (a.epoch ?? Infinity) - (b.epoch ?? Infinity));
      const scoped = g.rows.filter(inScope).map((o) => labPoint(o, chart)).filter((x) => args.include_cancelled || !['cancelled', 'entered-in-error'].includes(x.status)).sort((a, b) => (a.epoch ?? Infinity) - (b.epoch ?? Infinity));
      const shown = scoped.slice(-limit);
      let prev = null;
      const points = shown.map((pt) => {
        const out = { ...pt }; delete out.epoch;
        if (pt.value.number != null && !pt.value.comparator && prev && prev.value.unit === pt.value.unit) out.change_from_previous = { absolute: clean(pt.value.number - prev.value.number), percent: prev.value.number !== 0 ? round(((pt.value.number - prev.value.number) / Math.abs(prev.value.number)) * 100, 1) : null, hours_since_previous: hoursBetween(prev.epoch, pt.epoch), previous: prev.ref };
        else if (pt.value.number != null && prev) out.change_from_previous = { absolute: null, reason: pt.value.comparator ? 'this value is a bound, not a number' : 'the unit changed' };
        if (pt.value.number != null && !pt.value.comparator) prev = pt;
        return out;
      });
      const nums = scoped.filter((x) => x.value.number != null && !x.value.comparator); const units = uniq(scoped.map((x) => x.value.unit));
      const dupes = [...groupBy(scoped.filter((x) => x.epoch != null), (x) => x.epoch).values()].filter((v) => v.length > 1).map((v) => ({ collected: v[0].collected, results: v.map((x) => ({ ref: x.ref, value: x.value.as_recorded, status: x.status })) }));
      series.push({
        query: q, matched_by: res.how, analyte: { name: g.name, code: g.code, code_system: g.system, specimen: g.specimen ?? 'not recorded', source_feed: g.feed, units },
        completeness: completeness(scoped.length, points.length, { results_for_this_analyte_in_whole_chart: all.length, first_ever: all[0]?.collected ?? null, last_ever: all.at(-1)?.collected ?? null, ...(scoped.length > points.length ? { shown: `the ${points.length} most recent in scope` } : {}) }),
        summary: scoped.length ? { results: scoped.length, numeric: nums.length, bounded_or_text: scoped.length - nums.length, first: { time: scoped[0].collected, value: scoped[0].value.as_recorded }, last: { time: scoped.at(-1).collected, value: scoped.at(-1).value.as_recorded }, ...(nums.length ? { min: Math.min(...nums.map((x) => x.value.number)), max: Math.max(...nums.map((x) => x.value.number)) } : {}), flags: Object.fromEntries(['H', 'L', 'N', 'not-evaluable'].map((f) => [f, scoped.filter((x) => x.flag === f).length]).filter(([, n]) => n)), ...(units.length > 1 ? { warning: `Units vary in this series (${units.join(', ')}): do not compare across them.` } : {}) } : { results: 0, meaning: all.length ? `No result in this window or encounter, but ${all.length} exist elsewhere in the chart (${all[0].collected} to ${all.at(-1).collected}). Widen the window.` : 'none' },
        ...(dupes.length ? { same_collection_time: dupes, same_collection_time_note: 'More than one result shares a collection time (repeat, correction or duplicate feed). All are listed; none was removed.' } : {}),
        points,
      });
    }
  }
  const ambiguous = queries.filter((q) => series.filter((s) => s.query === q).length > 1);
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch, scope: { from: args.from ?? null, to: args.to ?? null, encounter: enc ? `Encounter/${enc}` : null }, ...chartSpan,
    series, not_found: notFound,
    notes: [...(ambiguous.length ? [`"${ambiguous.join('", "')}" matched more than one test (different code or specimen). They are returned as separate series: choose by specimen and code, do not merge them.`] : []), 'Order is oldest first by collection time. flag_basis says whether a flag was stored or computed here. A flag of not-evaluable is not "normal".', VOCAB_NOTE],
  };
}

// ---------- derived values ----------
const num = (v) => (v == null || v === '' ? null : typeof v === 'object' ? Number(v.value) : Number(v));
const LABS = { creatinine: { names: ['creatinine'], unit: 'mg/dL' }, sodium: { names: ['sodium'], unit: 'mEq/L' }, chloride: { names: ['chloride'], unit: 'mEq/L' }, bicarbonate: { names: ['bicarbonate', 'carbon dioxide', 'calculated total co2'], unit: 'mEq/L' }, calcium: { names: ['calcium total', 'calcium'], unit: 'mg/dL' }, albumin: { names: ['albumin'], unit: 'g/dL' }, ast: { names: ['asparate aminotransferase ast', 'aspartate aminotransferase ast', 'ast'], unit: 'IU/L' }, alt: { names: ['alanine aminotransferase alt', 'alt'], unit: 'IU/L' }, alp: { names: ['alkaline phosphatase'], unit: 'IU/L' } };
const BODY = { weight_kg: [[/^(daily weight|admission weight \(kg\)|body weight|weight \(kg\)|weight)$/i, (v, u) => (/lb/i.test(u || '') ? v * 0.45359237 : v), 'kg'], [/^admission weight \(lbs\.?\)$/i, (v) => v * 0.45359237, 'kg (converted from lb)']], height_cm: [[/^(height \(cm\)|body height)$/i, (v, u) => (/in/i.test(u || '') ? v * 2.54 : v), 'cm'], [/^height$/i, (v, u) => (/cm/i.test(u || '') ? v : v * 2.54), 'cm (converted from inches)']] };

function latestLab(chart, key, at) {
  const spec = LABS[key]; let best = null;
  for (const o of chart.of('Observation')) {
    if (!isLab(o) || ['cancelled', 'entered-in-error'].includes(o.status) || !spec.names.includes(norm(labelOf(o.code)))) continue;
    const sp = specimenOf(o, chart); if (sp && !/blood|serum|plasma/i.test(sp)) continue;
    const pt = labPoint(o, chart); if (pt.value.number == null || pt.value.comparator || pt.epoch == null || (at != null && pt.epoch > at)) continue;
    if (!best || pt.epoch > best.epoch) best = pt;
  }
  return best;
}
function latestBody(chart, key, at) {
  let best = null;
  for (const o of chart.of('Observation')) {
    const name = labelOf(o.code) || ''; const rule = BODY[key].find(([re]) => re.test(name)); if (!rule || o.valueQuantity?.value == null || ['cancelled', 'entered-in-error'].includes(o.status)) continue;
    const t = clinicalTime(o); if (t.epoch == null || (at != null && t.epoch > at)) continue;
    if (!best || t.epoch > best.epoch) best = { epoch: t.epoch, time: t.at, value: clean(rule[1](Number(o.valueQuantity.value), o.valueQuantity.unit)), unit: rule[2], ref: refOf(o), recorded_as: `${name} ${clean(o.valueQuantity.value)} ${o.valueQuantity.unit || ''}`.trim() };
  }
  return best;
}

const F = (id, title, expression, reference, inputs, compute, extra = {}) => ({ id, title, expression, reference, inputs, compute, ...extra });
export const FORMULAS = [
  F('egfr_ckd_epi_2021', 'Estimated GFR, CKD-EPI creatinine equation (2021, without race)', '142 x min(Scr/k,1)^a x max(Scr/k,1)^-1.200 x 0.9938^age x 1.012 if female; k 0.7 female, 0.9 male; a -0.241 female, -0.302 male', 'Inker LA et al. N Engl J Med 2021;385:1737-49',
    [{ name: 'creatinine', unit: 'mg/dL', chart: 'lab' }, { name: 'age', unit: 'years', chart: 'age' }, { name: 'sex', unit: 'male|female', chart: 'sex' }],
    ({ creatinine, age, sex }) => { const f = sex === 'female'; const k = f ? 0.7 : 0.9; const a = f ? -0.241 : -0.302; return { value: 142 * Math.min(creatinine / k, 1) ** a * Math.max(creatinine / k, 1) ** -1.2 * 0.9938 ** age * (f ? 1.012 : 1), unit: 'mL/min/1.73 m2', digits: 0, caveats: [...(age < 18 ? ['The equation is validated for adults (18 and over).'] : []), 'Assumes stable creatinine: not valid during acute kidney injury or on dialysis.'] }; }),
  F('creatinine_clearance_cockcroft_gault', 'Creatinine clearance, Cockcroft-Gault', '((140 - age) x weight_kg) / (72 x Scr) x 0.85 if female', 'Cockcroft DW, Gault MH. Nephron 1976;16:31-41',
    [{ name: 'creatinine', unit: 'mg/dL', chart: 'lab' }, { name: 'age', unit: 'years', chart: 'age' }, { name: 'sex', unit: 'male|female', chart: 'sex' }, { name: 'weight_kg', unit: 'kg', chart: 'body' }],
    ({ creatinine, age, sex, weight_kg }) => ({ value: (((140 - age) * weight_kg) / (72 * creatinine)) * (sex === 'female' ? 0.85 : 1), unit: 'mL/min', digits: 0, caveats: ['Uses the weight given (actual body weight unless the caller supplied another). Ideal or adjusted weight is a clinical choice not made here.', 'Assumes stable creatinine.'] })),
  F('anion_gap', 'Serum anion gap', 'Na - (Cl + HCO3); albumin-corrected: + 2.5 x (4.0 - albumin) when albumin is given', 'Standard formula; correction per Figge J et al. Crit Care Med 1998;26:1807-10',
    [{ name: 'sodium', unit: 'mEq/L', chart: 'lab' }, { name: 'chloride', unit: 'mEq/L', chart: 'lab' }, { name: 'bicarbonate', unit: 'mEq/L', chart: 'lab' }, { name: 'albumin', unit: 'g/dL', chart: 'lab', optional: true }],
    ({ sodium, chloride, bicarbonate, albumin }) => { const ag = sodium - (chloride + bicarbonate); return { value: ag, unit: 'mEq/L', digits: 1, also: albumin != null ? { albumin_corrected: round(ag + 2.5 * (4 - albumin), 1) } : { albumin_corrected: 'not computed: no albumin' }, caveats: ['Inputs should come from the same blood draw: check the input times.'] }; }),
  F('corrected_calcium', 'Albumin-corrected calcium', 'Ca + 0.8 x (4.0 - albumin)', 'Payne RB et al. Br Med J 1973;4:643-6',
    [{ name: 'calcium', unit: 'mg/dL', chart: 'lab' }, { name: 'albumin', unit: 'g/dL', chart: 'lab' }], ({ calcium, albumin }) => ({ value: calcium + 0.8 * (4 - albumin), unit: 'mg/dL', digits: 1, caveats: ['An estimate: ionised calcium is the direct measure.'] })),
  F('bmi', 'Body mass index', 'weight_kg / (height_cm/100)^2', 'Quetelet index', [{ name: 'weight_kg', unit: 'kg', chart: 'body' }, { name: 'height_cm', unit: 'cm', chart: 'body' }], ({ weight_kg, height_cm }) => ({ value: weight_kg / (height_cm / 100) ** 2, unit: 'kg/m2', digits: 1 })),
  F('bsa_mosteller', 'Body surface area, Mosteller', 'sqrt(height_cm x weight_kg / 3600)', 'Mosteller RD. N Engl J Med 1987;317:1098', [{ name: 'weight_kg', unit: 'kg', chart: 'body' }, { name: 'height_cm', unit: 'cm', chart: 'body' }], ({ weight_kg, height_cm }) => ({ value: Math.sqrt((height_cm * weight_kg) / 3600), unit: 'm2', digits: 2 })),
  F('mean_arterial_pressure', 'Mean arterial pressure', '(systolic + 2 x diastolic) / 3', 'Standard formula', [{ name: 'systolic', unit: 'mmHg' }, { name: 'diastolic', unit: 'mmHg' }], ({ systolic, diastolic }) => ({ value: (systolic + 2 * diastolic) / 3, unit: 'mmHg', digits: 0 })),
  F('qtc', 'Heart-rate-corrected QT', 'Bazett: QT / sqrt(RR s); Fridericia: QT / cbrt(RR s); RR = 60 / heart_rate when rr_ms is not given', 'Bazett HC. Heart 1920;7:353; Fridericia LS. Acta Med Scand 1920;53:469',
    [{ name: 'qt_ms', unit: 'ms' }, { name: 'heart_rate', unit: '/min', optional: true }, { name: 'rr_ms', unit: 'ms', optional: true }],
    ({ qt_ms, heart_rate, rr_ms }) => { const rr = rr_ms != null ? rr_ms / 1000 : heart_rate != null ? 60 / heart_rate : null; if (rr == null) throw new ToolError('missing-input', 'qtc needs heart_rate or rr_ms.'); return { value: qt_ms / Math.sqrt(rr), unit: 'ms (Bazett)', digits: 0, also: { fridericia_ms: round(qt_ms / Math.cbrt(rr), 0), rr_seconds_used: round(rr, 3) }, caveats: ['Bazett over-corrects at fast heart rates and under-corrects at slow ones.', 'Not valid in atrial fibrillation without averaging, or with a wide QRS.'] }; }),
  F('ratio', 'Ratio of two measurements', 'numerator / denominator', 'Arithmetic', [{ name: 'numerator' }, { name: 'denominator' }], ({ numerator, denominator }) => { if (denominator === 0) throw new ToolError('invalid-input', 'The denominator is zero.'); return { value: numerator / denominator, unit: 'ratio (no unit)', digits: 3, also: { percent: round((numerator / denominator) * 100, 1) }, caveats: ['Both measurements must be in the same unit and, for image measurements, on the same image.'] }; }),
  F('percent_change', 'Percent change between two values', '(to - from) / |from| x 100', 'Arithmetic', [{ name: 'from' }, { name: 'to' }], ({ from, to }) => { if (from === 0) throw new ToolError('invalid-input', 'The starting value is zero: percent change is undefined.'); return { value: ((to - from) / Math.abs(from)) * 100, unit: '%', digits: 1, also: { absolute_change: clean(to - from) } }; }),
  F('multiple_of_upper_limit', 'Multiple of the upper limit of normal', 'value / upper_limit', 'Arithmetic', [{ name: 'value' }, { name: 'upper_limit' }], ({ value, upper_limit }) => ({ value: value / upper_limit, unit: 'x ULN', digits: 2, caveats: ['Use the upper limit from the same laboratory and record as the value.'] })),
  F('ast_alt_ratio', 'AST to ALT ratio', 'AST / ALT', 'De Ritis F et al. Clin Chim Acta 1957;2:70-4', [{ name: 'ast', unit: 'IU/L', chart: 'lab' }, { name: 'alt', unit: 'IU/L', chart: 'lab' }], ({ ast, alt }) => ({ value: ast / alt, unit: 'ratio', digits: 2, caveats: ['Both values should come from the same draw.'] })),
  F('r_factor_liver', 'R factor for the pattern of liver injury', '(ALT / ALT upper limit) / (ALP / ALP upper limit)', 'Danan G, Benichou C. J Clin Epidemiol 1993;46:1323-30 (RUCAM)', [{ name: 'alt', unit: 'IU/L', chart: 'lab' }, { name: 'alt_upper_limit', unit: 'IU/L', chart: 'range:alt' }, { name: 'alp', unit: 'IU/L', chart: 'lab' }, { name: 'alp_upper_limit', unit: 'IU/L', chart: 'range:alp' }],
    ({ alt, alt_upper_limit, alp, alp_upper_limit }) => { const r = (alt / alt_upper_limit) / (alp / alp_upper_limit); return { value: r, unit: 'R', digits: 2, category: r >= 5 ? 'R >= 5 (the cited rule calls this hepatocellular)' : r <= 2 ? 'R <= 2 (the cited rule calls this cholestatic)' : '2 < R < 5 (the cited rule calls this mixed)', caveats: ['A pattern label from a published rule, not a diagnosis.'] }; }),
  F('kdigo_aki_stage', 'Acute kidney injury stage by creatinine (KDIGO)', 'stage 1: 1.5-1.9 x baseline or rise >= 0.3 mg/dL within 48 h; stage 2: 2.0-2.9 x; stage 3: >= 3.0 x or creatinine >= 4.0 mg/dL', 'KDIGO Clinical Practice Guideline for Acute Kidney Injury. Kidney Int Suppl 2012;2:1-138',
    [{ name: 'baseline_creatinine', unit: 'mg/dL', chart: 'baseline' }, { name: 'current_creatinine', unit: 'mg/dL', chart: 'current' }, { name: 'rise_within_48h', unit: 'mg/dL', chart: 'rise48', optional: true }],
    ({ baseline_creatinine: b, current_creatinine: c, rise_within_48h: rise }) => { const ratio = c / b; const stage = ratio >= 3 || c >= 4 ? 3 : ratio >= 2 ? 2 : ratio >= 1.5 || (rise != null && rise >= 0.3) ? 1 : 0; return { value: stage, unit: 'KDIGO stage (0 = creatinine criteria not met)', digits: 0, also: { ratio_to_baseline: round(ratio, 2), rise_within_48h: rise ?? 'not given' }, caveats: ['Creatinine criteria only: urine-output criteria and renal replacement therapy were not evaluated.', 'The stage depends on the baseline chosen: check which value was used as baseline.', ...(c >= 4 && ratio < 3 ? ['Stage 3 by absolute value needs an acute rise as well; confirm it.'] : [])] }; }),
];

async function clinicalCalculate(args, ctx) {
  if (!args.formula) return { formulas: FORMULAS.map((f) => ({ id: f.id, title: f.title, expression: f.expression, reference: f.reference, inputs: f.inputs.map((i) => ({ name: i.name, unit: i.unit ?? 'same unit for all inputs', optional: Boolean(i.optional), can_be_read_from_chart: Boolean(i.chart) })) })), usage: 'Give formula and inputs. Add patient to let the tool read missing inputs from the chart (each is then cited with its record and time). at fixes the anchor time: inputs are the latest values at or before it.' };
  const f = FORMULAS.find((x) => x.id === args.formula); if (!f) throw new ToolError('unknown-formula', `No formula "${args.formula}". Available: ${FORMULAS.map((x) => x.id).join(', ')}.`);
  const given = args.inputs && typeof args.inputs === 'object' ? args.inputs : {};
  let chart = null; let pt = null; const at = bound(args.at, 'to', 'at');
  if (args.patient) { const p = await ctx.patient(args.patient); chart = await ctx.chart(p.id); pt = chart.patient || p.patient; }
  const anchor = at ?? null; const used = []; const values = {}; const missing = [];
  const fromChart = (i) => {
    if (!chart || !i.chart) return null;
    if (i.chart === 'sex') return pt.gender ? { value: pt.gender, origin: 'chart', ref: `Patient/${pt.id}`, field: 'Patient.gender' } : null;
    if (i.chart === 'age') { const when = anchor != null ? new Date(anchor).toISOString() : values.__anchorTime; if (!pt.birthDate || !when) return null; return { value: ageAt(pt.birthDate, when), origin: 'chart', ref: `Patient/${pt.id}`, field: `Patient.birthDate, age at ${when}` }; }
    if (i.chart === 'lab') { const l = latestLab(chart, i.name, anchor); return l ? { value: l.value.number, unit: l.value.unit, origin: 'chart', ref: l.ref, time: l.collected, epoch: l.epoch } : null; }
    if (i.chart.startsWith('range:')) { const l = latestLab(chart, i.chart.slice(6), anchor); return l?.reference_range?.high != null ? { value: l.reference_range.high, origin: 'chart', ref: l.ref, time: l.collected, field: 'referenceRange.high of the same result' } : null; }
    if (i.chart === 'body') { const b = latestBody(chart, i.name, anchor); return b ? { value: b.value, unit: b.unit, origin: 'chart', ref: b.ref, time: b.time, epoch: b.epoch, recorded_as: b.recorded_as } : null; }
    if (i.chart === 'current') { const l = latestLab(chart, 'creatinine', anchor); return l ? { value: l.value.number, unit: l.value.unit, origin: 'chart', ref: l.ref, time: l.collected, epoch: l.epoch } : null; }
    if (i.chart === 'baseline' || i.chart === 'rise48') {
      const cur = latestLab(chart, 'creatinine', anchor); if (!cur) return null; const span = i.chart === 'baseline' ? 7 * 864e5 : 48 * 36e5; let low = null;
      for (const o of chart.of('Observation')) { if (!isLab(o) || ['cancelled', 'entered-in-error'].includes(o.status) || norm(labelOf(o.code)) !== 'creatinine') continue; const sp = specimenOf(o, chart); if (sp && !/blood|serum|plasma/i.test(sp)) continue; const x = labPoint(o, chart); if (x.value.number == null || x.value.comparator || x.epoch == null || x.epoch >= cur.epoch || x.epoch < cur.epoch - span) continue; if (!low || x.value.number < low.value.number) low = x; }
      if (!low) return null;
      return i.chart === 'baseline' ? { value: low.value.number, unit: low.value.unit, origin: 'chart', ref: low.ref, time: low.collected, epoch: low.epoch, rule: 'lowest creatinine in the 7 days before the current value' } : { value: clean(cur.value.number - low.value.number), unit: cur.value.unit, origin: 'chart', ref: low.ref, time: low.collected, rule: 'current value minus the lowest value in the preceding 48 hours' };
    }
    return null;
  };
  // Labs first, so the age can be taken at the time of the newest input when no anchor was given.
  const order = [...f.inputs].sort((a, b) => (a.chart === 'age') - (b.chart === 'age'));
  for (const i of order) {
    let entry = null; const g = given[i.name];
    if (g != null && g !== '') { const v = i.chart === 'sex' ? String(typeof g === 'object' ? g.value : g).toLowerCase() : num(g); entry = { value: v, unit: (typeof g === 'object' && g.unit) || i.unit || null, origin: 'given by the caller' }; } else entry = fromChart(i);
    if (!entry || entry.value == null || (i.chart !== 'sex' && !Number.isFinite(entry.value))) { if (!i.optional) missing.push(i.name); continue; }
    if (i.chart === 'sex' && !['male', 'female'].includes(entry.value)) throw new ToolError('invalid-input', `sex must be "male" or "female" for this formula; the ${entry.origin === 'chart' ? 'chart holds' : 'caller gave'} "${entry.value}". The formula has no validated form for other values: a clinician must choose.`);
    if (i.unit && entry.unit && i.chart === 'lab' && norm(entry.unit).replace(/ /g, '') !== norm(i.unit).replace(/ /g, '') && !(/^(iu l|u l|iul|ul)$/.test(norm(entry.unit)) && /iu/.test(norm(i.unit))) && !(/^(meq l|mmol l|meql|mmoll)$/.test(norm(entry.unit)) && /meq/.test(norm(i.unit)))) {
      if (i.name.includes('creatinine') && /mol/i.test(entry.unit)) { entry.converted_from = `${entry.value} ${entry.unit}`; entry.value = clean(entry.value / 88.4); entry.unit = 'mg/dL'; } else throw new ToolError('unit-mismatch', `${i.name} is ${entry.value} ${entry.unit} but the formula needs ${i.unit}. No conversion is built in for this pair: convert it yourself and pass it in inputs.`);
    }
    values[i.name] = entry.value; if (entry.epoch != null && (values.__anchorEpoch == null || entry.epoch > values.__anchorEpoch)) { values.__anchorEpoch = entry.epoch; values.__anchorTime = entry.time; }
    used.push({ name: i.name, ...entry });
  }
  if (missing.length) throw new ToolError('missing-input', `Cannot compute ${f.id}: no value for ${missing.join(', ')}${chart ? ' (not given, and not found in the chart at or before the anchor time)' : ' (give them in inputs, or give patient to read them from the chart)'}. Nothing was estimated or assumed.`, { missing, found: used.map(({ epoch, ...u }) => u) });
  const { __anchorEpoch, __anchorTime, ...clean_values } = values;
  for (const i of f.inputs) if (!(i.name in clean_values)) clean_values[i.name] = null;
  const out = f.compute(clean_values); const refEpoch = anchor ?? __anchorEpoch ?? null;
  const inputs = used.map(({ epoch, ...u }) => ({ ...u, ...(epoch != null && refEpoch != null ? { hours_before_anchor: hoursBetween(epoch, refEpoch) } : {}) }));
  const spread = used.filter((u) => u.epoch != null).map((u) => u.epoch);
  return {
    formula: { id: f.id, title: f.title, expression: f.expression, reference: f.reference },
    anchor_time: refEpoch != null ? new Date(refEpoch).toISOString() : null, anchor_basis: anchor != null ? 'given (at)' : __anchorEpoch != null ? 'time of the newest chart input' : 'none (all inputs were given)',
    inputs,
    result: { value: round(out.value, out.digits ?? 2), unit: out.unit, unrounded: clean(out.value), rounded_to_decimals: out.digits ?? 2, ...(out.category ? { category: out.category } : {}), ...(out.also || {}) },
    caveats: [...(out.caveats || []), ...(spread.length > 1 && Math.max(...spread) - Math.min(...spread) > 24 * 36e5 ? [`The chart inputs were measured ${round((Math.max(...spread) - Math.min(...spread)) / 36e5, 1)} hours apart: they may not describe the same clinical state.`] : [])],
    sources: uniq(inputs.map((u) => u.ref)),
    note: 'A computed value. It is not written to the chart and it is not a dose, a diagnosis or a decision.',
  };
}

export const tools = [
  {
    name: 'lab_series', namespace: 'labs', readOnly: true,
    title: 'A laboratory analyte as a structured series',
    description: 'For one or more analytes (by name, common abbreviation or code) returns every result in time order with the number, comparator ("<0.01" stays a bound), unit, reference range, a high/low flag with its basis (stored, or computed from the range on the record), the comment kept apart from the value, specimen, collection and result times, and the change from the previous value. Same-named tests with different codes or specimens are kept as separate series. With no analyte it lists every analyte that has results in scope. Always reports the first and last result in the whole chart, so an empty window is not read as "never measured".',
    input: { type: 'object', required: ['patient'], properties: {
      patient: { type: 'string' }, analyte: { description: 'Name, abbreviation or local code; or a list. Omit to list available analytes.', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      text: { type: 'string', description: 'When listing analytes: filter names.' }, from: { type: 'string' }, to: { type: 'string' }, encounter: { type: 'string' }, limit: { type: 'integer', description: 'Most recent N per analyte. Default 200.' }, include_cancelled: { type: 'boolean' },
    } },
    removes: 'RC4, RC1, RC6. An analyte as a structured series. Practice frictions: S06 F2, S06 F5, S06 F6 (blank cells, value and comment merged, same-day order), S10 F1, S12 F5 (range and flag hidden), S10 F2, S11 F4, S12 F7 (`undefined`), S10 F3 (two rows named Glucose), S06 F7, S13 F9 (rows named "H", "L", "I"), S11 F7, S13 F7.',
    example: { patient: '<MRN>', analyte: ['creatinine', 'potassium'], from: '<YYYY-MM-DD>', to: '<YYYY-MM-DD>' },
    handler: labSeries,
  },
  {
    name: 'clinical_calculate', namespace: 'calc', readOnly: true,
    title: 'Derived values with their inputs and formula',
    description: 'Computes a named formula (eGFR CKD-EPI 2021, Cockcroft-Gault, KDIGO creatinine stage, anion gap, corrected calcium, BMI, BSA, MAP, QTc, AST/ALT, R factor, multiple of upper limit, ratio, percent change). Inputs are given by the caller or, with a patient, read from the chart as the latest value at or before the anchor time; each input is returned with its record, time and age. A missing input or an unconvertible unit stops the calculation: nothing is assumed. Call with no formula to list formulas.',
    input: { type: 'object', properties: { formula: { type: 'string', description: 'Formula id. Omit to list all.' }, inputs: { type: 'object', description: 'Input name to number (or { value, unit }).' }, patient: { type: 'string', description: 'Read missing inputs from this chart.' }, at: { type: 'string', description: 'Anchor time: use the latest inputs at or before it. Default: the latest in the chart.' } } },
    removes: 'RC5. Derived values with their inputs. Practice frictions: S03 F3 (ratio by hand), S10 F9 (eGFR, AKI staging), S12 F16 (multiples of the upper limit, AST/ALT), S05 F10, S08 F11, S13 F2 (dose totals), S06 F9.',
    example: { formula: 'egfr_ckd_epi_2021', patient: '<MRN>', at: '<YYYY-MM-DDTHH:MM>' },
    handler: clinicalCalculate,
  },
];
