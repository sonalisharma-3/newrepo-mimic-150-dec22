// Data access for the agent-native layer: one place that reads the platform store (versioned, branch-aware, as-of aware),
// with a cache validated by the store's change mark so repeated tool calls in one agent session cost one query.
import { ToolError, codings, conceptText, norm, similarity, idFromRef, ms, ctMs } from './util.mjs';

const CACHE = new WeakMap(); // store -> Map(key -> { mark, rows, at })
const MAX_ENTRIES = 300;

export const SYS = {
  mrn: 'urn:hospital-desktop:mrn', mimicPatient: 'http://mimic.mit.edu/fhir/mimic/identifier/patient',
  medName: /medication-name/i, formulary: /formulary-drug-cd/i, ndc: /medication-ndc/i,
  labItems: 'http://mimic.mit.edu/fhir/mimic/CodeSystem/mimic-d-labitems', chartItems: 'http://mimic.mit.edu/fhir/mimic/CodeSystem/mimic-chartevents-d-items',
  loinc: 'http://loinc.org',
};
// Exactly the chart's rules (web/ehr/chart.js hasCat): labs = category 'laboratory' or an uncategorized MIMIC lab-item
// result; vitals = 'vital-signs' or MIMIC 'Routine Vital Signs'. MIMIC ICU chart categories the chart does not show
// ('Labs', 'Respiratory', 'General', ...) are not served as labs or vitals.
export const LAB_CONTAINS = [{ category: [{ coding: [{ code: 'laboratory' }] }] },
  { code: { coding: [{ system: SYS.labItems }] } }]; // uncategorized MIMIC lab results, as the chart's Labs view counts them
export const VITAL_CONTAINS = [{ category: [{ coding: [{ code: 'Routine Vital Signs' }] }] }, { category: [{ coding: [{ code: 'vital-signs' }] }] }];
const isChartLab = (o) => (o.category || []).some((c) => (c.coding || []).some((x) => x.code === 'laboratory'))
  || (!(o.category || []).length && (o.code?.coding || []).some((x) => /mimic-d-labitems/.test(x.system || '')));
/** MIMIC ICU chart-event observations whose category the chart never displays (only 'Routine Vital Signs' is shown). */
export const isHiddenChartObs = (o) => { const cats = codings(o.category); return cats.length > 0 && cats.every((c) => /mimic-observation-category/.test(c.system || '') && c.code !== 'Routine Vital Signs'); };

/** JSONB @> semantics in JS: every key of the fragment is in the doc; arrays need each fragment element to match some element. */
export function jsonContains(doc, frag) {
  if (frag === null || typeof frag !== 'object') return doc === frag;
  if (Array.isArray(frag)) return Array.isArray(doc) && frag.every((f) => doc.some((d) => jsonContains(d, f)));
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return false;
  return Object.entries(frag).every(([k, v]) => k in doc && jsonContains(doc[k], v));
}
export function mrnOf(p) { return (p?.identifier || []).find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ?? null; }
export function mimicIdOf(p) { return (p?.identifier || []).find((i) => i.system === SYS.mimicPatient)?.value ?? null; }

export function createData(store, { branch = 'main', asOf = null } = {}) {
  if (!CACHE.has(store)) CACHE.set(store, new Map());
  const cache = CACHE.get(store);
  const marks = new Map(); // per-call memo of change marks
  async function mark(type) {
    if (!marks.has(type)) marks.set(type, store.changeMark([type]).catch(() => String(Date.now())));
    return marks.get(type);
  }
  /** store.query with the shared cache. filters: { patient, contains, ...equals } */
  async function query(type, filters = {}, { fresh = false } = {}) {
    const key = JSON.stringify([type, filters.patient ?? null, filters.contains ?? null, filters.groupKey ?? null, branch, asOf]);
    const m = await mark(type);
    const hit = cache.get(key);
    if (!fresh && hit && hit.mark === m) return hit.rows;
    const { contains, patient, groupKey } = filters;
    let rows = await store.query(type, { ...(patient ? { patient } : {}), ...(contains ? { contains } : {}), ...(groupKey ? { groupKey } : {}) }, { branch, asOf });
    // The store applies contains only as a PostgreSQL pre-filter; make it exact and backend-independent.
    if (contains?.length) rows = rows.filter((r) => contains.some((f) => jsonContains(r, f)));
    if (cache.size > MAX_ENTRIES) { for (const k of [...cache.keys()].slice(0, 60)) cache.delete(k); }
    cache.set(key, { mark: m, rows, at: Date.now() });
    return rows;
  }
  const get = (type, id) => store.get(type, id, { branch, asOf });
  const pref = (pid) => `Patient/${pid}`;

  // ---------- patients ----------
  async function patients() { return query('Patient'); }
  /** Resolve any identifier to patients: FHIR id, Patient/id, MRN, MIMIC subject id, MRN prefix (>=4 chars). */
  async function resolvePatient(q, { allowMany = false } = {}) {
    const raw = String(q ?? '').trim();
    if (!raw) throw new ToolError('patient is required (MRN, MIMIC subject id, or Patient id)', { code: 'required' });
    const id = raw.replace(/^Patient\//, '');
    const direct = await get('Patient', id).catch(() => null);
    if (direct) return allowMany ? [direct] : direct;
    const all = await patients();
    const up = raw.toUpperCase();
    const exact = all.filter((p) => (p.identifier || []).some((i) => String(i.value).toUpperCase() === up));
    if (exact.length === 1 || (exact.length && allowMany)) return allowMany ? exact : exact[0];
    if (exact.length > 1) throw new ToolError(`Identifier "${raw}" matches ${exact.length} patients`, { code: 'ambiguous', details: exact.map(brief) });
    const prefix = up.length >= 4 ? all.filter((p) => (p.identifier || []).some((i) => String(i.value).toUpperCase().startsWith(up))) : [];
    if (allowMany) return prefix;
    if (prefix.length === 1) return prefix[0];
    if (prefix.length > 1) throw new ToolError(`"${raw}" is a prefix of ${prefix.length} identifiers; give the full MRN`, { code: 'ambiguous', details: prefix.slice(0, 20).map(brief) });
    throw new ToolError(`No patient with id or identifier "${raw}" on branch ${branch}`, { code: 'not-found', status: 404, hint: 'patient_resolve accepts MRN (e.g. <MRN>), MIMIC subject id, or a FHIR Patient id; MRN prefixes of 4+ characters list candidates.' });
  }
  const brief = (p) => ({ id: p.id, mrn: mrnOf(p), mimicSubjectId: mimicIdOf(p), gender: p.gender ?? null, birthDate: p.birthDate ?? null });

  // ---------- patient-scoped record sets ----------
  const forPatient = (type, pid, contains) => query(type, { patient: pref(pid), ...(contains ? { contains } : {}) });
  // All observations, then the chart's own test: lab-item code systems vary ('http://mimic.mit.edu/...mimic-d-labitems',
  // 'local:mimic-d-labitems'), which an exact JSON-containment pre-filter would miss.
  const labs = async (pid) => (await forPatient('Observation', pid)).filter((o) => isChartLab(o) && o.status !== 'cancelled'); // the chart hides cancelled labs
  const vitals = (pid) => forPatient('Observation', pid, VITAL_CONTAINS);
  const observations = (pid) => forPatient('Observation', pid);
  const encounters = (pid) => forPatient('Encounter', pid);
  // Every ECG observation, as the chart's Cardiology history lists them (with or without a stored waveform).
  const ecgs = (pid) => forPatient('Observation', pid, [{ code: { coding: [{ code: '11524-6' }] } }]);

  // ---------- medications ----------
  async function medIndex() {
    const meds = await query('Medication');
    const byId = new Map(); const byFormulary = new Map(); const byNdc = new Map();
    for (const m of meds) {
      const ids = m.identifier || [];
      const names = ids.filter((i) => SYS.medName.test(i.system || '')).map((i) => i.value);
      const formulary = ids.find((i) => SYS.formulary.test(i.system || ''))?.value ?? null;
      const ndc = ids.find((i) => SYS.ndc.test(i.system || ''))?.value ?? null;
      const info = { id: m.id, names, formulary, ndc, text: names[0] || m.code?.text || conceptText(m.code) || formulary };
      byId.set(`Medication/${m.id}`, info);
      if (formulary) { if (!byFormulary.has(formulary)) byFormulary.set(formulary, new Set()); for (const n of names) byFormulary.get(formulary).add(n); }
      if (ndc) byNdc.set(ndc, info);
    }
    return { byId, byFormulary, byNdc };
  }
  /**
   * The best human name for a medication-bearing record (order, administration, dispense), and how it was found.
   * Order of trust: explicit medication-name coding > Medication resource of the record > its order's Medication > ICU item display > formulary code lookup.
   */
  function medNameOf(rec, idx, orderById) {
    const cc = rec.medicationCodeableConcept;
    const cods = codings(cc);
    const named = cods.find((c) => SYS.medName.test(c.system || ''));
    if (named) return { name: named.code || named.display, nameSource: 'medication-name', codes: cods.map((c) => ({ system: c.system, code: c.code })) };
    const viaRef = rec.medicationReference?.reference ? idx.byId.get(rec.medicationReference.reference) : null;
    if (viaRef?.names?.length) return { name: viaRef.names[0], nameSource: 'Medication', codes: [{ formulary: viaRef.formulary, ndc: viaRef.ndc }] };
    const order = rec.request?.reference ? orderById?.get(idFromRef(rec.request.reference)) : (rec.authorizingPrescription?.[0]?.reference ? orderById?.get(idFromRef(rec.authorizingPrescription[0].reference)) : null);
    if (order) {
      const o = medNameOf(order, idx, null);
      if (o.name && o.nameSource !== 'code-only') return { ...o, nameSource: `order:${o.nameSource}`, codes: cods.length ? cods.map((c) => ({ system: c.system, code: c.code })) : o.codes };
    }
    const disp = cods.find((c) => c.display);
    if (disp) return { name: disp.display, nameSource: 'coding-display', codes: cods.map((c) => ({ system: c.system, code: c.code })) };
    const form = cods.find((c) => SYS.formulary.test(c.system || ''));
    if (form && idx.byFormulary.has(form.code)) { const names = [...idx.byFormulary.get(form.code)]; return { name: names[0], nameSource: 'formulary-lookup', alternatives: names.slice(1, 6), codes: [{ formulary: form.code }] }; }
    if (cc?.text) return { name: cc.text, nameSource: 'text', codes: cods.map((c) => ({ system: c.system, code: c.code })) };
    const code = cods[0]?.code ?? null;
    return { name: code, nameSource: code ? 'code-only' : 'missing', codes: cods.map((c) => ({ system: c.system, code: c.code })) };
  }

  // ---------- locations ----------
  async function locationNames() { const m = new Map(); for (const l of await query('Location')) m.set(`Location/${l.id}`, l.name || l.description || l.id); return m; }

  /** The patient's own data epoch: earliest and latest clinical times across their records. */
  async function epochOf(pid) {
    const sample = [...await encounters(pid), ...await forPatient('ImagingStudy', pid), ...await forPatient('MedicationRequest', pid), ...await forPatient('DiagnosticReport', pid)];
    let lo = null; let hi = null;
    for (const r of sample) { const t = ctMs(r); if (t == null) continue; if (lo == null || t < lo) lo = t; if (hi == null || t > hi) hi = t; }
    const labRows = await labs(pid);
    for (const r of labRows) { const t = ctMs(r); if (t == null) continue; if (lo == null || t < lo) lo = t; if (hi == null || t > hi) hi = t; }
    return { first: lo != null ? new Date(lo).toISOString() : null, last: hi != null ? new Date(hi).toISOString() : null };
  }

  return { store, branch, asOf, query, get, pref, patients, resolvePatient, brief, forPatient, labs, vitals, observations, encounters, ecgs, medIndex, medNameOf, locationNames, epochOf, mrnOf, mimicIdOf };
}

/** Fuzzy search helper over a list of { label, ... } with scores. */
export function rank(q, items, labelFns, { min = 0.45, limit = 25 } = {}) {
  const scored = [];
  for (const it of items) {
    let best = 0; let via = null;
    for (const fn of labelFns) { for (const lab of [].concat(fn(it) ?? [])) { if (!lab) continue; const s = similarity(q, lab); if (s > best) { best = s; via = lab; } } }
    if (best >= min) scored.push({ item: it, score: Math.round(best * 100) / 100, matched: via });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
export { norm, ms };
