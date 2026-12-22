// terminology_*, orders_*, chart_*, notes_*: one resolver for every code system the hospital uses, catalogue-exact
// order entry through the FHIR write path (duplicate/allergy safety and order mode preserved), and full-text chart
// search with negation context and record-level provenance.
import { ToolError, round, norm, similarity, idFromRef, toIso, ctMs, conceptText, codings, decodeB64 } from '../core/util.mjs';
import { LOINC_XWALK, SYNONYMS, PANEL_GROUPS } from '../core/clinical.mjs';
import { isHiddenChartObs } from '../core/data.mjs';
import { LABS, PANELS, IMAGING, PROCEDURES, PATHOLOGY, MEDICATIONS, PROBLEMS, SYSTEMS } from '../../../lib/catalog.mjs';
import { branchNowIso } from '../../../lib/sim-clock.mjs';
import { orderModeRequired } from '../../../lib/roles.mjs';
import { loadPatient } from './patient.mjs';

const slugCode = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
const inferOrderCategory = (text, chosen) => {
  if (chosen && chosen !== 'auto') return chosen;
  if (/\b(referral|consult|evaluation|specialist|clinic)\b/i.test(text)) return 'referral';
  if (/\b(biopsy|pathology|cytology|histopath|immunofluorescence)\b/i.test(text)) return 'pathology';
  if (/\b(ct|cta|hrct|ldct|mri|mr\b|mra|mrcp|xr|x-?ray|ultrasound|\bus\b|doppler|duplex|dxa|dexa|pet|mammogram|echo|echocardiogram|elastography|fibroscan|radiograph|tomograph)\b/i.test(text)) return 'imaging';
  if (/\b(ecg|ekg|holter|zio|colonoscopy|egd|endoscopy|spirometry|pft|audiogram|polysomnography|sleep study|emg|eeg|phlebotomy|admission|telemetry)\b/i.test(text)) return 'procedure';
  return 'laboratory';
};
const ORDERABLE = () => [
  ...PANELS.map((x) => ({ kind: 'panel', category: 'laboratory', code: x.code, system: x.system || SYSTEMS.loinc, display: x.name, short: x.short, components: x.components })),
  ...LABS.map((x) => ({ kind: 'lab', category: 'laboratory', code: x.code, system: x.system || SYSTEMS.loinc, display: x.name, unit: x.unit })),
  ...IMAGING.map((x) => ({ kind: 'imaging', category: 'imaging', code: x.code, system: x.system || SYSTEMS.loinc, display: x.name, modality: x.modality, bodySite: x.bodySite })),
  ...PATHOLOGY.map((x) => ({ kind: 'pathology', category: 'pathology', code: x.code, system: x.system || SYSTEMS.loinc, display: x.name, specimen: x.specimen })),
  ...PROCEDURES.map((x) => ({ kind: 'procedure', category: x.category, code: x.code, system: x.system || SYSTEMS.localOrder, display: x.name })),
];
// The exact label the EHR order picker shows, so humans and agents name the same item.
const codeTag = (o) => (o.system === SYSTEMS.cpt ? `CPT ${o.code}` : o.system === SYSTEMS.localOrder ? o.code : `LOINC ${o.code}`);
const uiLabel = (o) => (o.kind === 'imaging' ? `${o.display} (${o.modality}) · ${codeTag(o)}` : o.kind === 'pathology' ? `${o.display} (pathology) · ${codeTag(o)}` : `${o.display} · ${codeTag(o)}`);
const LAY = { 'x-ray': 'xr', xray: 'xr', 'x ray': 'xr', radiograph: 'xr', cxr: 'xr chest', 'ct scan': 'ct', 'cat scan': 'ct', mri: 'mr', 'ultrasound': 'us', sonogram: 'us', ekg: 'ecg', 'electrocardiogram': 'ecg', 'blood count': 'cbc', 'metabolic panel': 'cmp', 'cholesterol panel': 'lipid panel', 'doppler': 'us' };
const expand = (q) => {
  const n = norm(q); const out = new Set([n]);
  let lay = n; for (const [k, v] of Object.entries(LAY)) lay = lay.replace(new RegExp(`\\b${k}\\b`, 'g'), v); out.add(lay);
  for (const base of [...out]) for (const t of base.split(' ')) for (const s of SYNONYMS[t] || []) out.add(base.replace(t, s));
  return [...out];
};
const tokenCover = (q, f) => { const qt = norm(q).split(' ').filter(Boolean); const ft = new Set(norm(f).split(/[^a-z0-9]+/).filter(Boolean)); return qt.length && qt.every((t) => ft.has(t)) ? 0.85 : 0; };
function scoreOf(q, fields) {
  let best = 0; let via = null;
  for (const qq of expand(q)) for (const f of fields.filter(Boolean)) {
    const fn = norm(f); let s = fn === qq ? 1 : fn.includes(qq) && qq.length >= 3 ? 0.9 : Math.max(tokenCover(qq, f), similarity(qq, f));
    if (String(f).toUpperCase() === String(q).toUpperCase()) s = 1;
    if (s > best) { best = s; via = f; }
  }
  return { score: best, via };
}

/** For a panel name the catalogue does not stock (e.g. a basic or hepatic panel), the catalogue panel that covers most
 * of its analytes, with what it adds and what it misses, and the individually orderable analytes. */
function closestPanel(q) {
  const key = norm(q).replace(/ panel$/, '').replace(/^(basic metabolic|basic)$/, 'bmp').replace(/^(liver|liver function|hepatic function)$/, 'hepatic').replace(/^(comprehensive metabolic)$/, 'cmp').replace(/^(complete blood count|blood count)$/, 'cbc');
  const want = PANEL_GROUPS[key]; if (!want) return null;
  const labOf = (n) => LABS.map((l) => ({ l, s: Math.max(similarity(n, l.name), norm(l.name).includes(norm(n).split(',')[0].split(' (')[0]) ? 0.85 : 0) })).sort((x, y) => y.s - x.s)[0];
  const codes = want.map((n) => { const m = labOf(n); return m && m.s >= 0.75 ? { analyte: n, code: m.l.code, display: m.l.name } : { analyte: n, code: null, display: null }; });
  const exact = PANELS.find((pn) => norm(pn.short) === key || norm(pn.name).startsWith(key)); if (exact) return null;
  const wanted = new Set(codes.filter((c) => c.code).map((c) => c.code));
  const ranked = PANELS.map((pn) => { const comp = new Set(pn.components); const covered = [...wanted].filter((c) => comp.has(c)); return { panel: pn, covered, extra: pn.components.filter((c) => !wanted.has(c)), missing: [...wanted].filter((c) => !comp.has(c)) }; }).sort((x, y) => y.covered.length - x.covered.length || x.extra.length - y.extra.length);
  const best = ranked[0]; const name = (c) => LABS.find((l) => l.code === c)?.name ?? c;
  return { requested: key, inCatalogue: false, closestPanel: best && best.covered.length ? { label: uiLabel({ kind: 'panel', display: best.panel.name, code: best.panel.code }), code: best.panel.code, covers: best.covered.map(name), adds: best.extra.map(name), stillMissing: best.missing.map(name) } : null, individualAnalytes: codes.map((c) => ({ ...c, orderable: Boolean(c.code), label: c.code ? `${c.display} · LOINC ${c.code}` : null })), note: 'The catalogue has no such panel. Choose the superset panel or order analytes individually; that choice is clinical.' };
}

/** Lab codes actually used in this hospital's records (one aggregate query per change mark). */
const LABUSE = new WeakMap();
async function labUsage(env) {
  const mark = await env.store.changeMark(['Observation']); const hit = LABUSE.get(env.store);
  if (hit && hit.mark === mark && hit.branch === env.branch) return hit.rows;
  const db = env.store.sql; const branches = env.branch === 'main' ? ['main'] : ['main', env.branch]; let rows = [];
  if (db?.dialect === 'postgres' || env.store.raw?.().dialect === 'postgres' || db?.pool) {
    rows = await db.all(`SELECT c->>'system' AS system, c->>'code' AS code, MAX(c->>'display') AS display, COUNT(DISTINCT patient) AS patients, COUNT(*) AS n FROM resource_versions, jsonb_array_elements(COALESCE(body->'code'->'coding','[]'::jsonb)) c
      WHERE resource_type = 'Observation' AND (body @> '{"category":[{"coding":[{"code":"laboratory"}]}]}' OR (COALESCE(jsonb_array_length(body->'category'), 0) = 0 AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(body->'code'->'coding','[]'::jsonb)) k WHERE k->>'system' LIKE '%mimic-d-labitems%'))) AND branch IN (${branches.map(() => '?').join(',')}) GROUP BY 1,2`, branches);
  } else {
    const m = new Map(); for (const o of await env.store.query('Observation', {}, { branch: env.branch })) { if (!(o.category || []).some((c) => (c.coding || []).some((x) => x.code === 'laboratory')) && ((o.category || []).length || !(o.code?.coding || []).some((x) => /mimic-d-labitems/.test(x.system || '')))) continue; for (const c of o.code?.coding || []) { const k = `${c.system}|${c.code}`; const x = m.get(k) || { system: c.system, code: c.code, display: c.display, pats: new Set(), n: 0 }; x.n += 1; x.pats.add(o._patient); m.set(k, x); } }
    rows = [...m.values()].map(({ pats, ...x }) => ({ ...x, patients: pats.size }));
  }
  rows = rows.map((r) => ({ ...r, n: Number(r.n), patients: Number(r.patients) }));
  LABUSE.set(env.store, { mark, branch: env.branch, rows }); return rows;
}

// ---------- chart search ----------
const NEG = /\b(no|not|without|negative for|denies|denied|free of|absent|ruled out|r\/o|resolved|no evidence of|unremarkable)\b[^.;:\n]{0,40}$/i;
const UNCERTAIN = /\b(possible|possibly|probable|probably|question|questionable|cannot be excluded|may represent|likely|suspicious for|concern for|versus|vs\.?)\b[^.;:\n]{0,40}$/i;
function textsOf(r) {
  const out = [];
  const add = (field, t) => { if (t && typeof t === 'string' && t.trim()) out.push({ field, text: t }); };
  add('conclusion', r.conclusion); add('description', r.description); add('valueString', r.valueString);
  for (const e of r.extension || []) if (typeof e.valueString === 'string' && /report-|findings|technique|comparison|history|impression|note|gross|micro|clinical|comment/.test(e.url)) add(`extension:${e.url.split(':').pop()}`, e.valueString);
  for (const [i, c] of (r.content || []).entries()) if (c.attachment?.data && /text|json|xml/.test(c.attachment.contentType || 'text/plain')) add(`content[${i}]`, decodeB64(c.attachment.data));
  for (const [i, f] of (r.presentedForm || []).entries()) if (f.data && /text/.test(f.contentType || 'text/plain')) add(`presentedForm[${i}]`, decodeB64(f.data));
  for (const [i, p] of (r.payload || []).entries()) add(`payload[${i}]`, p.contentString);
  for (const [i, n] of (r.note || []).entries()) add(`note[${i}]`, n.text);
  if (['Condition', 'Procedure', 'ServiceRequest', 'AllergyIntolerance'].includes(r.resourceType)) { add('code', conceptText(r.code)); for (const rc of r.reasonCode || []) add('reasonCode', conceptText(rc)); }
  return out;
}
const SEARCH_TYPES = ['DiagnosticReport', 'DocumentReference', 'Communication', 'Condition', 'Procedure', 'ServiceRequest', 'AllergyIntolerance', 'Observation', 'Task'];

export default [
  {
    name: 'terminology_resolve', title: 'Resolve any clinical term or code across every code system in use here',
    description: 'One resolver for labs (LOINC catalogue, MIMIC lab itemids with the curated LOINC crosswalk and real usage counts), orderables (exact EHR picker labels), imaging (with modality), procedures, pathology, formulary medications (RxNorm) and problems (ICD-10 + SNOMED). Accepts abbreviations (K, Cr, Hgb, CBC) and codes. Each match carries its system, how it was matched and whether it is orderable.',
    input: { term: { type: 'string' }, domains: { type: 'array', items: { type: 'string', enum: ['lab', 'order', 'imaging', 'medication', 'problem', 'procedure'] } }, limit: { type: 'integer' } },
    required: ['term'], rootCauses: ['RC3'], frictions: ['S11 F7', 'S11 F2', 'S12 F1', 'S06 F4'], example: { term: '<abbreviation, name or code>' },
    async handler(a, env) {
      const q = String(a.term).trim(); if (!q) throw new ToolError('term is empty'); const want = new Set(a.domains || ['lab', 'order', 'imaging', 'medication', 'problem', 'procedure']); const hits = [];
      if (want.has('order') || want.has('lab') || want.has('imaging') || want.has('procedure')) for (const o of ORDERABLE()) {
        if (o.kind === 'imaging' && !want.has('imaging') && !want.has('order')) continue; if (o.kind === 'procedure' && !want.has('procedure') && !want.has('order')) continue;
        const s = scoreOf(q, [o.display, o.short, o.code, uiLabel(o)]); if (s.score >= 0.6) hits.push({ domain: o.kind, system: o.system, code: o.code, display: o.display, orderable: true, orderLabel: uiLabel(o), category: o.category, ...(o.modality ? { modality: o.modality } : {}), ...(o.components ? { components: o.components } : {}), score: round(s.score, 2), matchedOn: s.via, source: 'hospital order catalogue (unverified starter set)' });
      }
      if (want.has('lab')) {
        for (const u of await labUsage(env)) {
          const s = scoreOf(q, [u.display, u.code]); if (s.score < 0.7) continue; const x = LOINC_XWALK[u.code];
          hits.push({ domain: 'lab-result', system: u.system, code: u.code, display: u.display, orderable: false, loinc: x ? { code: x[0], display: x[1], source: 'agent-native curated crosswalk (verify locally)' } : null, usage: { results: u.n, patients: u.patients }, score: round(s.score, 2), matchedOn: s.via, source: 'codes present in this hospital\'s results' });
        }
      }
      if (want.has('medication')) for (const m of MEDICATIONS) { const s = scoreOf(q, [m.name, m.code, ...(m.classes || [])]); if (s.score >= 0.6) hits.push({ domain: 'medication', system: SYSTEMS.rxnorm, code: m.code, display: m.name, orderable: true, orderLabel: `${m.name} (RxNorm ${m.code})`, classes: m.classes, defaults: { dose: m.dose, unit: m.unit, route: m.route, frequency: m.frequency }, highAlert: Boolean(m.highAlert), controlled: Boolean(m.controlled), score: round(s.score, 2), matchedOn: s.via, source: 'formulary catalogue (prescribing); MAR names: use meds_resolve' }); }
      if (want.has('problem')) for (const p of PROBLEMS) { const s = scoreOf(q, [p.name, p.code, p.snomed]); if (s.score >= 0.6) hits.push({ domain: 'problem', system: SYSTEMS.icd10, code: p.code, display: p.name, snomed: p.snomed ?? null, score: round(s.score, 2), matchedOn: s.via, source: 'problem catalogue' }); }
      hits.sort((x, y) => y.score - x.score || (y.usage?.results ?? 0) - (x.usage?.results ?? 0));
      const top = hits.slice(0, a.limit || 20);
      return { term: q, expandedTo: expand(q), matches: top, ambiguous: top.length > 1 && top[0].score === top[1].score && top[0].code !== top[1].code, note: top.length ? null : 'No match in any catalogue or result code: try a synonym, or meds_resolve for MAR medication names.' };
    },
  },
  {
    name: 'orders_catalog_search', title: 'Search the orderable catalogue with exact EHR labels and duplicate pre-check',
    description: 'Returns orderables (labs, panels with components, imaging with modality, pathology, ECG/referrals) matching a query, each with the exact EHR picker label, LOINC code and category. With patient, flags any active/on-hold order for the same code (the server will 409 a duplicate unless an override reason is given).',
    input: { query: { type: 'string' }, category: { type: 'string', enum: ['laboratory', 'imaging', 'pathology', 'ecg', 'referral'] }, patient: { type: 'string' }, limit: { type: 'integer' } },
    required: ['query'], rootCauses: ['RC3', 'RC12'], frictions: ['S11 F1', 'S11 F2', 'S12 F1', 'S11 F3', 'S12 F2'], example: { query: '<test name>' },
    async handler(a, env) {
      let active = []; let pref = null;
      if (a.patient) { const p = await loadPatient(env, a.patient); pref = p.pref; active = (await env.data.forPatient('ServiceRequest', p.pid)).filter((o) => ['active', 'on-hold', 'draft'].includes(o.status)); }
      const rows = ORDERABLE().filter((o) => !a.category || o.category === a.category).map((o) => ({ o, s: scoreOf(a.query, [o.display, o.short, o.code, uiLabel(o), o.modality && `${o.modality} ${o.bodySite}`]) })).filter((x) => x.s.score >= 0.55).sort((x, y) => y.s.score - x.s.score).slice(0, a.limit || 15)
        .map(({ o, s }) => { const dup = active.filter((r) => codings(r.code).some((c) => c.code === o.code)); return { label: uiLabel(o), code: o.code, system: o.system, display: o.display, category: o.category, ...(o.modality ? { modality: o.modality, bodySite: o.bodySite } : {}), ...(o.components ? { components: o.components.map((c) => ({ code: c, display: LABS.find((l) => l.code === c)?.name ?? null })) } : {}), score: round(s.score, 2), ...(a.patient ? { existingActive: dup.map((r) => ({ ref: `ServiceRequest/${r.id}`, status: r.status, authoredOn: r.authoredOn ?? null })) } : {}) }; });
      return { query: a.query, results: rows, ...(closestPanel(a.query) ? { panelSubstitute: closestPanel(a.query) } : {}), ...(pref ? { _patientRef: pref, patient: pref } : {}), note: 'Catalogue codes are the hospital\'s unverified starter set.' };
    },
  },
  {
    name: 'orders_place', title: 'Place a catalogue or custom order through the FHIR write path (dry-run preview by default)', write: true,
    description: 'Builds the same ServiceRequest the EHR order screen builds (category, code/system, priority, optional occurrenceDateTime, reason, encounter, imaging modality/body site; nurse verbal/telephone/protocol order mode with the ordering physician), runs the server dry-run (role, duplicate and safety checks) and returns the exact would-write document. Accepts catalogue codes/labels or custom free-text orders (with optional category). commit:true writes it on this branch and reads it back. Duplicate orders need overrideReason; nothing is overridden silently.',
    input: { patient: { type: 'string' }, item: { type: 'string', description: 'Catalogue code, exact label, or custom order name' }, category: { type: 'string', enum: ['auto', 'laboratory', 'imaging', 'pathology', 'ecg', 'procedure', 'referral'] }, priority: { type: 'string', enum: ['routine', 'urgent', 'stat', 'asap'] }, occurrenceDateTime: { type: 'string', description: 'Optional scheduled/target date (YYYY-MM-DD or ISO-8601)' }, reason: { type: 'string' }, encounter: { type: 'string' }, requester: { type: 'string' }, orderMode: { type: 'string', enum: ['verbal', 'telephone', 'protocol'] }, orderingPhysician: { type: 'string' }, overrideReason: { type: 'string' }, idempotencyKey: { type: 'string' }, commit: { type: 'boolean' } },
    required: ['patient', 'item'], rootCauses: ['RC12', 'RC13'], frictions: ['S11 F4', 'S11 F10', 'S12 F3', 'S12 F7'], example: { patient: '<mrn>', item: '<catalogue code or custom order>', priority: 'routine', commit: false },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const rawItem = String(a.item || '').trim();
      if (!rawItem) throw new ToolError('item is required.', { code: 'invalid-input', status: 422 });
      const all = ORDERABLE();
      const matched = all.find((o) => o.code === rawItem || uiLabel(o) === rawItem || o.display.toLowerCase() === rawItem.toLowerCase())
        || (() => { const r = all.map((o) => ({ o, s: scoreOf(rawItem, [o.display, o.short]).score })).sort((x, y) => y.s - x.s); if (r[0]?.s >= 0.95 && (r.length < 2 || r[1].s < r[0].s)) return r[0].o; return null; })();
      const customCode = slugCode(rawItem);
      if (!matched && !customCode) throw new ToolError('Enter an order including letters or numbers.', { code: 'invalid-input', status: 422 });
      const it = matched
        ? (a.category && a.category !== 'auto' ? { ...matched, category: a.category } : matched)
        : { kind: 'custom', category: inferOrderCategory(rawItem, a.category), code: customCode, system: 'urn:hospital-desktop:custom-order', display: rawItem, custom: true };
      const byMode = orderModeRequired(env.role, 'ServiceRequest');
      if (byMode && (!a.orderMode || !a.orderingPhysician)) throw new ToolError('This role enters orders by verbal/telephone/protocol mode: give orderMode and orderingPhysician (it then waits for the physician\'s co-signature).', { code: 'order-mode-required', status: 422 });
      let enc = a.encounter ? `Encounter/${idFromRef(a.encounter)}` : null;
      if (!enc) { const open = (await env.data.encounters(pid)).filter((e) => e.status === 'in-progress' || (e.period?.start && !e.period?.end)).sort((x, y) => (ctMs(y) ?? 0) - (ctMs(x) ?? 0))[0]; enc = open ? `Encounter/${open.id}` : null; }
      let occIso;
      if (a.occurrenceDateTime) {
        const rawOcc = String(a.occurrenceDateTime).trim();
        occIso = /^\d{4}-\d{2}-\d{2}$/.test(rawOcc) ? `${rawOcc}T12:00:00.000Z` : new Date(rawOcc).toISOString();
      }
      const doc = { resourceType: 'ServiceRequest', status: 'active', intent: 'order', subject: { reference: pref }, authoredOn: branchNowIso(env.branch), priority: a.priority || 'routine', requester: { display: byMode ? a.orderingPhysician : (a.requester || `${env.actor.id} (${env.role})`) },
        ...(occIso ? { occurrenceDateTime: occIso } : {}),
        ...(byMode ? { extension: [{ url: 'urn:hospital-desktop:order-mode', valueCode: a.orderMode }, { url: 'urn:hospital-desktop:entered-by', valueString: env.actor.id }] } : {}),
        ...(enc ? { encounter: { reference: enc } } : {}),
        category: [{ coding: [{ system: 'urn:hospital-desktop:order-category', code: it.category }] }], code: { text: it.display, coding: [{ system: it.system, code: it.code, display: it.display }] },
        ...(it.modality ? { bodySite: [{ text: it.bodySite }], orderDetail: [{ coding: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', code: it.modality }] }] } : {}),
        ...(a.reason ? { reasonCode: [{ text: a.reason }] } : {}) };
      if (a.overrideReason) doc.extension = [...(doc.extension || []), { url: 'urn:hospital-desktop:duplicate-override-reason', valueString: a.overrideReason }];
      const existing = (await env.data.forPatient('ServiceRequest', pid)).filter((o) => ['active', 'on-hold', 'draft'].includes(o.status) && codings(o.code).some((c) => c.code === it.code));
      const headers = a.idempotencyKey ? { 'Idempotency-Key': a.idempotencyKey } : {};
      const notes = [enc ? `Linked to ${enc} (${a.encounter ? 'given' : 'the open encounter'})` : 'No open encounter found: the order is not linked to an encounter.'];
      if (env.forbidWrites) return { committed: false, document: doc, existingActive: existing.map((o) => `ServiceRequest/${o.id}`), dryRun: 'not run: this is main (read-only for agents). Re-run with ?branch=<sandbox>.', notes, _patientRef: pref };
      const dry = await env.api('POST', '/fhir/R4/ServiceRequest', { body: doc, dry: true, headers });
      const preview = { route: `POST /fhir/R4/ServiceRequest?_branch=${env.branch}`, item: { label: it.custom ? it.display : uiLabel(it), code: it.code, system: it.system, category: it.category, custom: Boolean(it.custom) }, dryRunStatus: dry.status, dryRun: dry.body, existingActive: existing.map((o) => ({ ref: `ServiceRequest/${o.id}`, status: o.status, authoredOn: o.authoredOn ?? null, occurrenceDateTime: o.occurrenceDateTime ?? null })), notes };
      if (!a.commit || dry.status >= 300) return { committed: false, preview, document: doc, next: dry.status >= 300 ? 'Resolve the refusal above (e.g. overrideReason for a duplicate) before committing.' : 'Call again with commit:true to place the order.', _patientRef: pref };
      const res = await env.api('POST', '/fhir/R4/ServiceRequest', { body: doc, headers });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body, _patientRef: pref };
      const back = await env.data.get('ServiceRequest', res.body?.id);
      return { committed: true, status: res.status, ref: `ServiceRequest/${res.body?.id}`, versionId: back?.meta?.versionId ?? res.body?.meta?.versionId ?? null, readBack: back ? { status: back.status, code: back.code, category: back.category, priority: back.priority, occurrenceDateTime: back.occurrenceDateTime ?? null, encounter: back.encounter?.reference ?? null, orderMode: (back.extension || []).find((e) => e.url === 'urn:hospital-desktop:order-mode')?.valueCode ?? null } : null, _patientRef: pref };
    },
  },
  {
    name: 'chart_search', title: 'Full-text chart search with negation/uncertainty context and provenance',
    description: 'Searches every narrative field of a patient\'s reports (all sections and addenda), notes, messages, problems, procedures, orders, allergies and text results for words or phrases (OR across terms, synonyms expanded). Each hit returns the record, field, offset, a snippet and a context label: affirmed, negated or uncertain. "Negated" is a statement in the record, not absence of data.',
    input: { patient: { type: 'string' }, query: { type: 'string' }, types: { type: 'array', items: { type: 'string', enum: SEARCH_TYPES } }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'integer' } },
    required: ['patient', 'query'], rootCauses: ['RC5', 'RC1'], frictions: ['S06 F1', 'S13 P3', 'S20 E4', 'S16 P3'], example: { patient: '<mrn>', query: '<finding or phrase>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const terms = String(a.query).split(/\s*(?:\bOR\b|\|)\s*/i).flatMap((t) => expand(t)).filter((t) => t.length >= 2);
      const from = a.from ? Date.parse(a.from) : null; const to = a.to ? Date.parse(a.to) : null;
      const hits = []; const counts = {};
      for (const type of a.types || SEARCH_TYPES) {
        const rows = type === 'Observation' ? (await env.data.forPatient('Observation', pid)).filter((o) => typeof o.valueString === 'string' && o.valueString.length > 3 && !isHiddenChartObs(o)) /* only observations the chart displays */ : await env.data.forPatient(type, pid);
        for (const r of rows) {
          const t = ctMs(r); if ((from && t != null && t < from) || (to && t != null && t > to)) continue;
          for (const { field, text } of textsOf(r)) {
            const low = text.toLowerCase();
            for (const term of terms) {
              const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'); let m;
              while ((m = re.exec(low)) && hits.length < 2000) {
                const before = text.slice(Math.max(0, m.index - 80), m.index).replace(/\s+/g, ' ');
                const ctx = NEG.test(before) ? 'negated' : UNCERTAIN.test(before) ? 'uncertain' : 'affirmed';
                hits.push({ ref: `${type}/${r.id}`, type, at: toIso(r.effectiveDateTime || r.issued || r.date || r.sent || r.recordedDate || r.authoredOn || r.performedDateTime || r.onsetDateTime || r.started) ?? null, status: r.status ?? null, field, offset: m.index, term, context: ctx, snippet: `${m.index > 80 ? '…' : ''}${text.slice(Math.max(0, m.index - 80), m.index + term.length + 80).replace(/\s+/g, ' ')}${m.index + term.length + 80 < text.length ? '…' : ''}` });
                counts[ctx] = (counts[ctx] || 0) + 1;
              }
            }
          }
        }
      }
      hits.sort((x, y) => String(x.at).localeCompare(String(y.at)));
      const lim = a.limit || 50;
      return { patient: pref, query: a.query, terms, total: hits.length, byContext: counts, records: new Set(hits.map((h) => h.ref)).size, hits: hits.slice(0, lim), truncated: hits.length > lim, ...(hits.length >= 2000 ? { hitCap: 'Stopped collecting at 2000 hits: total is a lower bound; narrow the query, types or dates.' } : {}), note: hits.length ? 'Context labels are a lexical screen (window of ~40 chars before the term); read the snippet before relying on it.' : 'No mention found. Not mentioned is not the same as absent/negative.', _patientRef: pref };
    },
  },
  {
    name: 'notes_read', title: 'Read notes and narrative reports in full with sections, authorship and status',
    description: 'Returns notes (DocumentReference), narrative DiagnosticReports (radiology, pathology, ECG reads) and patient messages for a patient, newest first, with full decoded text (or sections), status (preliminary/final/amended/entered-in-error), author, addendum links and encounter. Filter by kind or text; use maxChars to bound each body.',
    input: { patient: { type: 'string' }, kind: { type: 'string', enum: ['all', 'notes', 'reports', 'messages'] }, contains: { type: 'string' }, maxChars: { type: 'integer' }, limit: { type: 'integer' } },
    required: ['patient'], rootCauses: ['RC5'], frictions: ['S01 F8', 'S12 F9', 'S16 P1'], example: { patient: '<mrn>', kind: 'notes' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const kind = a.kind || 'all'; const max = a.maxChars ?? 4000; const items = [];
      const pushIt = (r, k, title, author) => { const parts = textsOf(r).filter((t) => !['code', 'reasonCode'].includes(t.field)); const body = parts.map((p) => (parts.length > 1 ? `[${p.field}] ` : '') + p.text).join('\n\n'); if (a.contains && !body.toLowerCase().includes(a.contains.toLowerCase())) return;
        items.push({ ref: `${r.resourceType}/${r.id}`, kind: k, title, at: toIso(r.date || r.issued || r.effectiveDateTime || r.sent) ?? null, status: r.docStatus ? `${r.status}/${r.docStatus}` : r.status ?? null, author, encounter: r.encounter?.reference || r.context?.encounter?.[0]?.reference || null, addendumOf: (r.extension || []).find((e) => /addendum-of/.test(e.url))?.valueReference?.reference || (r.extension || []).find((e) => /addendum-of/.test(e.url))?.valueString || null, chars: body.length, text: body.length > max ? `${body.slice(0, max)}… [${body.length - max} more chars: raise maxChars]` : body, versionId: r.meta?.versionId ?? null }); };
      if (kind === 'all' || kind === 'notes') for (const d of await env.data.forPatient('DocumentReference', pid)) pushIt(d, 'note', d.description || conceptText(d.type) || 'Note', (d.author || []).map((x) => x.display || x.reference).join(', ') || null);
      if (kind === 'all' || kind === 'reports') for (const d of await env.data.forPatient('DiagnosticReport', pid)) if (textsOf(d).length) pushIt(d, 'report', conceptText(d.code) || 'Report', (d.performer || d.resultsInterpreter || []).map((x) => x.display || x.reference).join(', ') || null);
      if (kind === 'all' || kind === 'messages') for (const d of await env.data.forPatient('Communication', pid)) pushIt(d, 'message', conceptText(d.topic) || 'Message', d.sender?.display || d.sender?.reference || null);
      items.sort((x, y) => String(y.at).localeCompare(String(x.at)));
      const lim = a.limit || 20;
      return { patient: pref, total: items.length, byKind: items.reduce((m, i) => ({ ...m, [i.kind]: (m[i.kind] || 0) + 1 }), {}), items: items.slice(0, lim), truncated: items.length > lim, _patientRef: pref };
    },
  },
];
export { ORDERABLE, uiLabel, textsOf };
