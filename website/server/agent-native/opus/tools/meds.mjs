// meds_*: order vs administration vs dispense, with names resolved from local codes, clean doses, infusion awareness,
// per-day/shift totals and a pharmacodynamic response correlator. Discrepancies are flagged, never "fixed".
import { ToolError, clean, round, ms, HOUR, DAY, codings, conceptText, refOf, idFromRef, localHour, localDate, norm, similarity, ctMs, clinicalTime, toIso } from '../core/util.mjs';
import { points, seriesByName } from '../core/clinical.mjs';
import { loadPatient } from './patient.mjs';
import { MEDICATIONS, DRUG_CLASSES as CATALOG_CLASSES } from '../../../lib/catalog.mjs';
import { labPoints, vitalPoints, matchSeries, encounterWindow, WINDOW_INPUT } from './labs.mjs';

// Drug classes come from the platform's own formulary catalogue (classes on each medication), never from a list
// hard-coded here. Callers can add their own names with drugs:[...] (any of), e.g. local MAR product names.
const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const DRUG_CLASSES = Object.fromEntries(Object.keys(CATALOG_CLASSES).map((c) => { const names = MEDICATIONS.filter((m) => (m.classes || []).includes(c)).map((m) => esc(m.name)); return [c, names.length ? new RegExp(names.join('|'), 'i') : null]; }).filter(([, re]) => re));

const UNIT_MG = { mg: 1, g: 1000, gm: 1000, mcg: 0.001, ug: 0.001, 'µg': 0.001 };

export async function medContext(env, pid) {
  const idx = await env.data.medIndex();
  const orders = await env.data.forPatient('MedicationRequest', pid);
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const admins = await env.data.forPatient('MedicationAdministration', pid);
  const dispenses = await env.data.forPatient('MedicationDispense', pid);
  return { idx, orders, orderById, admins, dispenses };
}
function routeOf(rec, order) {
  const r = rec.dosage?.route || order?.dosageInstruction?.[0]?.route;
  return r ? (conceptText(r) || codings(r)[0]?.code) : null;
}
export function adminView(env, ad, ctx) {
  const order = ad.request?.reference ? ctx.orderById.get(idFromRef(ad.request.reference)) : null;
  const nm = env.data.medNameOf(ad, ctx.idx, ctx.orderById);
  const t = clinicalTime(ad).at; const end = ad.effectivePeriod?.end ?? null;
  const dose = ad.dosage?.dose; const rate = ad.dosage?.rateQuantity;
  const method = conceptText(ad.dosage?.method) || codings(ad.dosage?.method)[0]?.code || null;
  const continuous = Boolean(rate) || /continuous|drip|infusion/i.test(method || '');
  const h = localHour(t);
  return {
    id: ad.id, source: refOf(ad), at: toIso(t), atLocal: t, end, drug: nm.name, nameSource: nm.nameSource, ...(nm.alternatives ? { alsoKnownAs: nm.alternatives } : {}), codes: nm.codes || [],
    dose: dose?.value != null ? clean(dose.value) : null, unit: dose?.unit ?? dose?.code ?? null, ...(dose?.value != null && clean(dose.value) !== dose.value ? { rawDose: dose.value } : {}),
    rate: rate ? { value: clean(rate.value), unit: rate.unit ?? rate.code } : null, kind: continuous ? 'continuous-infusion-segment' : 'dose',
    route: routeOf(ad, order), method, status: ad.status ?? null, order: ad.request?.reference ?? null, encounter: ad.context?.reference ?? null,
    localDate: localDate(t), shift: h == null ? null : h >= 7 && h < 19 ? 'day (07-19)' : 'night (19-07)', doseText: ad.dosage?.text ?? null,
  };
}
export function drugMatcher(q, cls, drugs = null) {
  if (cls && !DRUG_CLASSES[cls]) throw new ToolError(`Unknown drug class "${cls}"`, { hint: `Known (from the formulary catalogue): ${Object.keys(DRUG_CLASSES).join(', ')}. Or pass drugs:[names].` });
  const parts = [cls ? DRUG_CLASSES[cls].source : null, ...(Array.isArray(drugs) ? drugs.filter(Boolean).map(esc) : [])].filter(Boolean);
  const re = parts.length ? new RegExp(parts.join('|'), 'i') : null;
  const qn = q ? norm(q) : null;
  return (name, extra = []) => {
    const n = norm(name);
    if (re && !re.test(name || '') && !extra.some((e) => re.test(e))) return false;
    if (!qn) return true;
    return [n, ...extra.map(norm)].some((x) => x && (x.includes(qn) || qn.includes(x) && x.length > 3 || similarity(qn, x) >= 0.82));
  };
}
function inWin(t, lo, hi) { if (lo == null && hi == null) return true; const v = ms(t); return v != null && (lo == null || v >= lo) && (hi == null || v <= hi); } // no window: undated records are kept
async function windowFor(env, a) {
  const enc = await encounterWindow(env, a.encounter);
  const lo = a.from ? ms(a.from) : enc ? ms(enc.from) : a.around ? ms(a.around) - (a.hoursBefore ?? 24) * HOUR : null;
  const hi = a.to ? ms(a.to) : enc ? ms(enc.to) : a.around ? ms(a.around) + (a.hoursAfter ?? 24) * HOUR : null;
  return { lo, hi, enc };
}
const DRUG_INPUT = { drug: { type: 'string', description: 'Name fragment, brand, or local formulary code' }, drugClass: { type: 'string', enum: Object.keys(DRUG_CLASSES), description: 'Class from the formulary catalogue' }, drugs: { type: 'array', items: { type: 'string' }, description: 'Any of these name fragments (your own class definition)' } };

export default [
  {
    name: 'meds_administrations', title: 'Complete administration history (no paging), names resolved',
    description: 'Every MedicationAdministration for the patient (optionally by drug, class, encounter or window): exact time with local time-of-day and nursing shift, drug name resolved through the order and Medication records (local codes like formulary ids become names, with how the name was found), dose without float noise (raw kept), rate and continuous-infusion segments marked, route from the order, method, status and order link.',
    input: { patient: { type: 'string' }, ...DRUG_INPUT, includeNotGiven: { type: 'boolean', description: 'Include statuses other than completed (default true)' }, ...WINDOW_INPUT, offset: { type: 'integer' }, limit: { type: 'integer' } },
    required: ['patient'], rootCauses: ['RC1', 'RC5', 'RC2'], frictions: ['S05 E1', 'S05 E3', 'S05 E4', 'S05 E5', 'S08 F1', 'S08 F2', 'S08 F4', 'S09 F2', 'S09 F4', 'S09 F6', 'S13 F1', 'S13 F2', 'S13 F4'],
    example: { patient: '<mrn or Patient id>', drug: '<drug name fragment>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const ctx = await medContext(env, pid); const { lo, hi, enc } = await windowFor(env, a);
      const match = drugMatcher(a.drug, a.drugClass, a.drugs);
      let rows = ctx.admins.map((ad) => adminView(env, ad, ctx)).filter((r) => inWin(r.at, lo, hi) && match(r.drug, [...(r.alsoKnownAs || []), ...(r.codes || []).map((c) => c.code || c.formulary).filter(Boolean)]));
      if (a.includeNotGiven === false) rows = rows.filter((r) => r.status === 'completed');
      rows.sort((x, y) => ms(x.at) - ms(y.at));
      const byDrug = {}; for (const r of rows) byDrug[r.drug || 'unknown'] = (byDrug[r.drug || 'unknown'] || 0) + 1;
      const offset = a.offset ?? 0; const limit = a.limit ?? 500;
      return { patient: pref, window: { from: lo ? new Date(lo).toISOString() : null, to: hi ? new Date(hi).toISOString() : null, encounter: enc?.ref ?? null }, total: rows.length, countsByDrug: byDrug,
        codeOnlyNames: rows.filter((r) => r.nameSource === 'code-only').length, offset, nextOffset: offset + limit < rows.length ? offset + limit : null, administrations: rows.slice(offset, offset + limit), _patientRef: pref };
    },
  },
  {
    name: 'meds_reconcile', title: 'Order vs administration vs dispense reconciliation',
    description: 'For each medication order: status, lifecycle, dates, dose/route/frequency, PRN, administrations given (count, first/last), dispenses. Flags: ordered-never-given, completed-without-administration, administration-without-order, possible-double-documentation (same drug within 15 min from different records), blank-order-name, route-missing. Flags are leads for a human to review, not conclusions.',
    input: { patient: { type: 'string' }, ...DRUG_INPUT, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC3', 'RC6'], frictions: ['S05 E2', 'S05 E6', 'S05 P2', 'S08 F3', 'S08 F5', 'S08 F6', 'S09 F7', 'S09 P2', 'S13 P2'],
    example: { patient: '<mrn or Patient id>', drugClass: '<catalogue class>' }, leaves: 'Whether a flagged discrepancy is a real omission, a discharge prescription, or a documentation artefact.',
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const ctx = await medContext(env, pid); const { lo, hi, enc } = await windowFor(env, a);
      const match = drugMatcher(a.drug, a.drugClass, a.drugs);
      const adminViews = ctx.admins.map((ad) => adminView(env, ad, ctx));
      const byOrder = new Map(); for (const v of adminViews) if (v.order) { const k = idFromRef(v.order); if (!byOrder.has(k)) byOrder.set(k, []); byOrder.get(k).push(v); }
      const dispByOrder = new Map(); for (const d of ctx.dispenses) for (const p of d.authorizingPrescription || []) { const k = idFromRef(p.reference); if (!dispByOrder.has(k)) dispByOrder.set(k, []); dispByOrder.get(k).push(d); }
      const findings = []; const orders = [];
      for (const o of ctx.orders) {
        const nm = env.data.medNameOf(o, ctx.idx, null);
        const t = o.authoredOn ?? o.dispenseRequest?.validityPeriod?.start;
        const end = o.dispenseRequest?.validityPeriod?.end ?? null;
        if (!(inWin(t, lo, hi) || (lo != null && ms(t) < lo && (end == null || ms(end) >= lo)))) continue;
        if (!match(nm.name || '', [])) continue;
        const given = (byOrder.get(o.id) || []).sort((x, y) => ms(x.at) - ms(y.at));
        const completedGiven = given.filter((g) => g.status === 'completed');
        const di = o.dosageInstruction?.[0] || {};
        const lifecycle = (o.extension || []).find((e) => e.url === 'urn:hospital-desktop:lifecycle')?.valueCode ?? null;
        const freq = conceptText(di.timing?.code) || codings(di.timing?.code)[0]?.code || null;
        const prn = Boolean(di.asNeededBoolean) || /prn/i.test(`${freq} ${di.text || ''}`);
        const row = {
          order: refOf(o), drug: nm.name, nameSource: nm.nameSource, status: o.status ?? null, lifecycle, authoredOn: o.authoredOn ?? null, validUntil: end,
          dose: di.doseAndRate?.[0]?.doseQuantity ? { value: clean(di.doseAndRate[0].doseQuantity.value), unit: di.doseAndRate[0].doseQuantity.unit } : null, sig: di.text ?? null,
          route: conceptText(di.route) || codings(di.route)[0]?.code || null, frequency: freq, prn, encounter: o.encounter?.reference ?? null,
          administrations: { completed: completedGiven.length, otherStatus: given.length - completedGiven.length, first: completedGiven[0]?.at ?? null, last: completedGiven[completedGiven.length - 1]?.at ?? null },
          dispenses: (dispByOrder.get(o.id) || []).length,
        };
        orders.push(row);
        if (!nm.name || nm.nameSource === 'missing') findings.push({ flag: 'blank-order-name', order: row.order, detail: 'Order has no medication name or code that resolves.' });
        if (!completedGiven.length) findings.push({ flag: ['completed', 'stopped'].includes(o.status) ? 'completed-without-administration' : 'ordered-never-given', order: row.order, drug: row.drug, status: o.status, dispenses: row.dispenses, detail: o.status === 'completed' ? '"completed" status with no administration record: do not count as given. May be a discharge/outpatient prescription or undocumented.' : 'No administration recorded against this order.' });
        if (!row.route) findings.push({ flag: 'route-missing', order: row.order, drug: row.drug });
      }
      const orphan = adminViews.filter((v) => !v.order && inWin(v.at, lo, hi) && match(v.drug || '', []));
      const orphanByDrug = {}; for (const v of orphan) orphanByDrug[v.drug || 'unknown'] = (orphanByDrug[v.drug || 'unknown'] || 0) + 1;
      for (const [drug, n] of Object.entries(orphanByDrug)) findings.push({ flag: 'administration-without-order', drug, count: n, detail: 'Administrations with no order link (often ICU drips charted from flowsheets).' });
      const inScope = adminViews.filter((v) => inWin(v.at, lo, hi) && match(v.drug || '', []) && v.status === 'completed').sort((x, y) => ms(x.at) - ms(y.at));
      const fam = (n) => norm(n).split(' ')[0];
      for (let i = 0; i < inScope.length; i += 1) for (let j = i + 1; j < inScope.length && ms(inScope[j].at) - ms(inScope[i].at) <= 15 * 60e3; j += 1) {
        const x = inScope[i]; const y = inScope[j];
        if (fam(x.drug) === fam(y.drug) && (x.nameSource !== y.nameSource || x.order !== y.order) && x.kind === 'dose' && y.kind === 'dose') findings.push({ flag: 'possible-double-documentation', drug: x.drug, records: [x.source, y.source], at: [x.at, y.at], detail: 'Same drug family charted twice within 15 minutes from different records/sources.' });
      }
      const counts = findings.reduce((m, f) => ({ ...m, [f.flag]: (m[f.flag] || 0) + 1 }), {});
      return { patient: pref, window: { from: lo ? new Date(lo).toISOString() : null, to: hi ? new Date(hi).toISOString() : null, encounter: enc?.ref ?? null }, orders: orders.sort((x, y) => String(x.authoredOn).localeCompare(String(y.authoredOn))), administrationsWithoutOrder: orphan.length, findingCounts: counts, findings, _patientRef: pref };
    },
  },
  {
    name: 'meds_dose_totals', title: 'Per-drug totals per day, nursing shift or encounter',
    description: 'Counts and summed amounts per drug grouped by calendar day, nursing shift (boundary configurable, default 07:00/19:00 local) or encounter, with unit normalisation (g/mcg -> mg) and unit conflicts reported separately, never silently summed. Continuous infusion segments are counted as segments, not doses.',
    input: { patient: { type: 'string' }, ...DRUG_INPUT, groupBy: { type: 'string', enum: ['day', 'shift', 'encounter', 'none'] }, shiftStartHour: { type: 'integer' }, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC4'], frictions: ['S13 F3', 'S05 E3', 'S08 F2'], example: { patient: '<mrn or Patient id>', drug: '<drug name fragment>', groupBy: 'day' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const ctx = await medContext(env, pid); const { lo, hi } = await windowFor(env, a);
      const match = drugMatcher(a.drug, a.drugClass, a.drugs); const sh = a.shiftStartHour ?? 7; const g = a.groupBy || 'day';
      const rows = ctx.admins.map((ad) => adminView(env, ad, ctx)).filter((r) => r.status === 'completed' && inWin(r.at, lo, hi) && match(r.drug || '', r.alsoKnownAs || []));
      const groups = new Map();
      for (const r of rows) {
        const h = localHour(r.atLocal);
        let bucket = 'all';
        if (g === 'day') bucket = r.localDate;
        else if (g === 'shift') { const d = new Date(`${r.localDate}T00:00:00Z`); const day = h >= sh && h < sh + 12; const label = day ? 'day' : 'night'; if (!day && h < sh) d.setUTCDate(d.getUTCDate() - 1); bucket = `${d.toISOString().slice(0, 10)} ${label} (${String(day ? sh : (sh + 12) % 24).padStart(2, '0')}:00)`; }
        else if (g === 'encounter') bucket = r.encounter || 'no-encounter';
        const key = `${r.drug}||${bucket}`;
        if (!groups.has(key)) groups.set(key, { drug: r.drug, bucket, doses: 0, infusionSegments: 0, amounts: {}, sources: [] });
        const x = groups.get(key);
        if (r.kind === 'dose') x.doses += 1; else x.infusionSegments += 1;
        if (r.dose != null && r.unit) { const u = String(r.unit).toLowerCase(); const f = UNIT_MG[u]; const k = f ? 'mg' : r.unit; x.amounts[k] = round((x.amounts[k] || 0) + (f ? r.dose * f : r.dose), 4); }
        else x.amounts['(no dose documented)'] = (x.amounts['(no dose documented)'] || 0) + 1;
        if (x.sources.length < 50) x.sources.push(r.source);
      }
      const out = [...groups.values()].map((x) => ({ ...x, unitConflict: Object.keys(x.amounts).filter((k) => k !== '(no dose documented)').length > 1 })).sort((p, q) => p.drug.localeCompare(q.drug) || String(p.bucket).localeCompare(String(q.bucket)));
      const totals = {}; for (const x of out) { const t = (totals[x.drug] ||= { doses: 0, infusionSegments: 0, amounts: {} }); t.doses += x.doses; t.infusionSegments += x.infusionSegments; for (const [k, v] of Object.entries(x.amounts)) t.amounts[k] = round((t.amounts[k] || 0) + v, 4); }
      return { patient: pref, groupBy: g, shiftBoundary: g === 'shift' ? `${String(sh).padStart(2, '0')}:00 and ${String((sh + 12) % 24).padStart(2, '0')}:00 local (record offset)` : null, totals, groups: out, _patientRef: pref };
    },
  },
  {
    name: 'meds_response', title: 'Pharmacodynamic response correlator',
    description: 'For each administration of a drug, the chosen vital or lab before (last value within beforeHours) and after (min, max, last within afterHours), with per-dose deltas and an aggregate. Every pair cites both records. Association only: causality is left to the clinician.',
    input: { patient: { type: 'string' }, ...DRUG_INPUT, measure: { type: 'string', description: 'Vital or lab name, e.g. heart rate, systolic, potassium, glucose' }, beforeHours: { type: 'number' }, afterHours: { type: 'number' }, ...WINDOW_INPUT },
    required: ['patient', 'measure'], rootCauses: ['RC4', 'RC3'], frictions: ['S05 E2'], example: { patient: '<mrn or Patient id>', drug: '<drug name fragment>', measure: 'heart rate', afterHours: 4 },
    leaves: 'Whether the change was caused by the drug.',
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      if (!a.drug && !a.drugClass && !a.drugs?.length) throw new ToolError('Give drug, drugClass or drugs');
      const ctx = await medContext(env, pid); const { lo, hi } = await windowFor(env, a);
      const match = drugMatcher(a.drug, a.drugClass, a.drugs);
      const doses = ctx.admins.map((ad) => adminView(env, ad, ctx)).filter((r) => r.status === 'completed' && inWin(r.at, lo, hi) && match(r.drug || '', r.alsoKnownAs || [])).sort((x, y) => ms(x.at) - ms(y.at));
      const pts = [...(await labPoints(env, pid)).points, ...(await vitalPoints(env, pid))].filter((p) => typeof p.value === 'number');
      const series = seriesByName(pts); const hit = matchSeries(series, a.measure)[0];
      if (!hit) return { patient: pref, measure: a.measure, status: 'measure-not-found', hint: 'Use labs_search or vitals_summary to see available measures.', _patientRef: pref };
      const before = (a.beforeHours ?? 2) * HOUR; const after = (a.afterHours ?? 4) * HOUR;
      const pairs = doses.map((d) => {
        const t = ms(d.at);
        const pre = hit.pts.filter((p) => ms(p.clinicalTime) <= t && t - ms(p.clinicalTime) <= before).pop();
        const post = hit.pts.filter((p) => ms(p.clinicalTime) > t && ms(p.clinicalTime) - t <= after);
        if (!pre || !post.length) return { dose: d.source, at: d.at, drug: d.drug, amount: d.dose, unit: d.unit, status: !pre ? 'no-baseline-in-window' : 'no-follow-up-in-window' };
        const vals = post.map((p) => p.value); const mn = Math.min(...vals); const mx = Math.max(...vals);
        return { dose: d.source, at: d.at, drug: d.drug, amount: d.dose, unit: d.unit, baseline: { value: pre.value, at: pre.clinicalTime, source: pre.source }, after: { min: mn, max: mx, last: post[post.length - 1].value, n: post.length, minSource: post.find((p) => p.value === mn).source }, deltaToMin: round(mn - pre.value, 2), deltaToMax: round(mx - pre.value, 2), deltaToLast: round(post[post.length - 1].value - pre.value, 2) };
      });
      const ok = pairs.filter((p) => p.baseline);
      const mean = (k) => (ok.length ? round(ok.reduce((s, p) => s + p[k], 0) / ok.length, 2) : null);
      return { patient: pref, drug: a.drug ?? a.drugClass ?? a.drugs, measure: hit.name, unit: hit.pts[0]?.unit ?? null, windows: { beforeHours: before / HOUR, afterHours: after / HOUR }, doses: doses.length, evaluablePairs: ok.length, aggregate: { meanDeltaToMin: mean('deltaToMin'), meanDeltaToLast: mean('deltaToLast'), meanDeltaToMax: mean('deltaToMax') }, pairs, caveat: 'Temporal association only; co-administered drugs, procedures and measurement timing are not controlled.', _patientRef: pref };
    },
  },
  {
    name: 'meds_resolve', title: 'Resolve a medication code or name',
    description: 'Any medication string (formulary code like HEPA5I, NDC, ICU item id, brand or name fragment) -> canonical names, all codes, and how many orders/administrations/dispenses in the record use it (hospital-wide). Fixes code-only MAR rows.',
    input: { query: { type: 'string' }, limit: { type: 'integer' } },
    required: ['query'], rootCauses: ['RC5'], frictions: ['S09 F2', 'S09 F3', 'S08 F5'], example: { query: 'HEPA5I' },
    async handler(a, env) {
      const idx = await env.data.medIndex(); const q = String(a.query).trim(); const qn = norm(q);
      const hits = new Map();
      const addHit = (key, rec) => { if (!hits.has(key)) hits.set(key, { names: new Set(), formulary: new Set(), ndc: new Set(), icuItems: new Set(), score: 0, via: new Set() }); const h = hits.get(key); for (const k of ['names', 'formulary', 'ndc', 'icuItems', 'via']) for (const v of rec[k] || []) if (v) h[k].add(v); h.score = Math.max(h.score, rec.score || 0); };
      for (const info of idx.byId.values()) {
        const fields = [...info.names, info.formulary, info.ndc].filter(Boolean);
        let s = 0; for (const f of fields) { const x = String(f).toUpperCase() === q.toUpperCase() ? 1 : similarity(qn, f); if (x > s) s = x; }
        if (s >= 0.8 || fields.some((f) => norm(f).includes(qn) && qn.length >= 3)) addHit(info.formulary || info.names[0] || info.id, { names: info.names, formulary: [info.formulary], ndc: [info.ndc], score: Math.max(s, 0.8), via: ['Medication'] });
      }
      const usage = await codeUsage(env);
      for (const u of usage) {
        const fields = [u.code, u.display].filter(Boolean);
        let s = 0; for (const f of fields) { const x = String(f).toUpperCase() === q.toUpperCase() ? 1 : similarity(qn, f); if (x > s) s = x; }
        if (s >= 0.82 || fields.some((f) => norm(f).includes(qn) && qn.length >= 3)) { const key = /icu/.test(u.system || '') ? `icu:${u.code}` : u.code; addHit(key, { names: [u.display || (/name/.test(u.system || '') ? u.code : null)], formulary: /formulary/.test(u.system || '') ? [u.code] : [], icuItems: /icu/.test(u.system || '') ? [u.code] : [], score: s, via: [u.type] }); }
      }
      const byCode = new Map(usage.map((u) => [`${u.code}`, u]));
      const out = [...hits.entries()].map(([key, h]) => {
        const codes = [...h.formulary, ...h.icuItems, ...h.names];
        const use = {}; for (const c of codes) { const u = usage.filter((x) => x.code === c); for (const x of u) use[x.type] = (use[x.type] || 0) + x.n; }
        return { key, names: [...h.names].slice(0, 10), formularyCodes: [...h.formulary], ndc: [...h.ndc].slice(0, 10), icuItemIds: [...h.icuItems], foundVia: [...h.via], usage: use, score: round(h.score, 2) };
      }).sort((x, y) => y.score - x.score || Object.values(y.usage).reduce((s, v) => s + v, 0) - Object.values(x.usage).reduce((s, v) => s + v, 0)).slice(0, a.limit || 15);
      void byCode;
      return { query: q, matches: out, note: 'Usage counts are across all patients on this branch view; the same formulary code can map to several product names (shown).' };
    },
  },
];

/** Hospital-wide medication code usage (one aggregate query, cached by change mark). */
const USAGE = new WeakMap();
async function codeUsage(env) {
  const mark = await env.store.changeMark(['MedicationAdministration', 'MedicationRequest', 'MedicationDispense']);
  const hit = USAGE.get(env.store); if (hit && hit.mark === mark && hit.branch === env.branch) return hit.rows;
  let rows = [];
  const db = env.store.sql; const branches = env.branch === 'main' ? ['main'] : ['main', env.branch];
  if (env.store.raw?.().dialect === 'postgres' || db.dialect === 'postgres' || db.pool) {
    rows = await db.all(`SELECT resource_type AS type, c->>'system' AS system, c->>'code' AS code, MAX(c->>'display') AS display, COUNT(*) AS n FROM resource_versions, jsonb_array_elements(COALESCE(body->'medicationCodeableConcept'->'coding','[]'::jsonb)) c
      WHERE resource_type IN ('MedicationAdministration','MedicationRequest','MedicationDispense') AND branch IN (${branches.map(() => '?').join(',')}) GROUP BY 1,2,3`, branches);
  } else {
    for (const type of ['MedicationAdministration', 'MedicationRequest', 'MedicationDispense']) {
      const m = new Map(); for (const r of await env.store.query(type, {}, { branch: env.branch })) for (const c of r.medicationCodeableConcept?.coding || []) { const k = `${c.system}|${c.code}`; const x = m.get(k) || { type, system: c.system, code: c.code, display: c.display, n: 0 }; x.n += 1; m.set(k, x); }
      rows.push(...m.values());
    }
  }
  rows = rows.map((r) => ({ ...r, n: Number(r.n) }));
  USAGE.set(env.store, { mark, branch: env.branch, rows });
  return rows;
}
