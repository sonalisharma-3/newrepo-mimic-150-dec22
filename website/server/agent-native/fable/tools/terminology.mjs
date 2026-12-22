// One search over the vocabularies an agent meets: what can be ordered here (exact catalogue labels), the hospital
// drug file, the payer's code lists and policies, and the names and codes actually present in a patient's chart.
import { codings, shortSystem, norm, matchesText, groupBy, uniq, intArg, listArg, labelOf } from '../util.mjs';
import { labAlternatives, drugAlternatives, panelConcept, sameAnalyte, drugClassesOf, VOCAB_NOTE } from '../vocab.mjs';
import { medicationDictionary } from './medication.mjs';
import { isLab } from './record.mjs';

/** Every orderable item of the catalogue as { kind, code, name, label, ... }: the label is the exact text the order screen lists. */
export function orderables(cat) {
  return [
    ...(cat.panels || []).map((x) => ({ kind: 'lab panel', category: 'laboratory', code: x.code, system: 'LOINC', name: x.name, short: x.short || null, label: `${x.name} · LOINC ${x.code}`, components: (x.components || []).map((c) => (cat.labs || []).find((l) => l.code === c)?.name || c) })),
    ...(cat.labs || []).map((x) => ({ kind: 'lab test', category: 'laboratory', code: x.code, system: 'LOINC', name: x.name, label: `${x.name} · LOINC ${x.code}`, unit: x.unit ?? null })),
    ...(cat.imaging || []).map((x) => ({ kind: 'imaging', category: 'imaging', code: x.code, system: 'LOINC', name: x.name, label: `${x.name} (${x.modality}) · LOINC ${x.code}`, modality: x.modality, body_site: x.bodySite })),
    ...(cat.pathology || []).map((x) => ({ kind: 'pathology', category: 'pathology', code: x.code, system: 'LOINC', name: x.name, label: `${x.name} (pathology) · LOINC ${x.code}`, specimen: x.specimen ?? null })),
    ...(cat.procedures || []).map((x) => ({ kind: 'procedure', category: x.category, code: x.code, system: 'LOINC', name: x.name, label: `${x.name} · LOINC ${x.code}` })),
  ];
}
const hit = (item, alts) => alts.some((a) => norm(item.code) === a || norm(item.short || '') === a || matchesText(item.name, a) || (item.short && matchesText(item.short, a)));

async function terminologySearch(args, ctx) {
  const q = String(args.query || '').trim(); const kinds = listArg(args.in); const want = (k) => !kinds.length || kinds.includes(k); const limit = intArg(args.limit, 25, 1, 200);
  const alts = uniq([norm(q), ...labAlternatives(q), ...drugAlternatives(q)]); const out = { query: q, also_tried: alts.filter((a) => a !== norm(q)), branch: ctx.branch };
  const cat = await ctx.catalog();
  if (want('orderable')) {
    const items = orderables(cat); const found = items.filter((i) => hit(i, alts)); const concept = panelConcept(q);
    out.orderable = { catalogue_verified: cat.verified === true, matches: found.slice(0, limit).map(({ components, ...i }) => ({ ...i, ...(components ? { components } : {}) })), total_matching: found.length, catalogue_size: items.length, note: found.length ? 'Use "label" (or the code) exactly as shown when ordering: write_preview with action order_create accepts either.' : `Nothing orderable matches "${q}". The catalogue has ${items.length} items; this hospital's order screen accepts only catalogue items.` };
    if (concept) {
      const panels = items.filter((i) => i.kind === 'lab panel'); const tests = items.filter((i) => i.kind === 'lab test');
      out.orderable.requested_group = { name: concept.name, usual_components: concept.components.map((c) => { const single = tests.find((t) => sameAnalyte(c, t.name)); const inPanels = panels.filter((p) => (p.components || []).some((n) => sameAnalyte(c, n))).map((p) => p.short || p.name); return { component: c, orderable_alone_as: single ? single.label : null, included_in_panels: inPanels, available: Boolean(single || inPanels.length) }; }), exact_panel_in_catalogue: panels.some((p) => norm(p.name).includes(norm(concept.name))) };
      const missing = out.orderable.requested_group.usual_components.filter((c) => !c.available).map((c) => c.component);
      out.orderable.requested_group.summary = `"${concept.name}" is not necessarily one catalogue item. ${missing.length ? `Not orderable here in any form: ${missing.join(', ')}.` : 'Every usual component is orderable, alone or inside a panel.'} Which combination meets the clinical intent is the orderer's decision. ${VOCAB_NOTE}`;
    }
    const meds = (cat.medications || []).filter((m) => alts.some((a) => matchesText(m.name, a) || String(m.code) === a)); if (meds.length) out.orderable.medications = meds.slice(0, limit).map((m) => ({ kind: 'medication', code: m.code, system: 'RxNorm', name: m.name, classes: m.classes, usual: `${m.dose} ${m.unit} ${m.route} ${m.frequency}`, form: m.form, high_alert: (cat.highAlert || []).includes(String(m.code)) }));
    const probs = (cat.problems || []).filter((p) => alts.some((a) => matchesText(p.name, a) || norm(p.code) === a)); if (probs.length) out.orderable.problem_list_terms = probs.slice(0, limit).map((p) => ({ code: p.code, system: 'ICD-10-CM', name: p.name, snomed: p.snomed ?? null }));
    const notes = (cat.noteTypes || []).filter((n) => alts.some((a) => matchesText(n.name, a) || n.code === a)); if (notes.length) out.orderable.note_types = notes.map((n) => ({ code: n.code, system: 'LOINC', name: n.name }));
  }
  if (want('medication')) {
    try { const dict = await medicationDictionary(ctx); const rows = []; for (const [code, names] of dict.byFormulary) { const list = [...names]; if (alts.some((a) => norm(code) === a || list.some((n) => matchesText(n, a)))) rows.push({ formulary_code: code, names: list.slice(0, 6), classes: drugClassesOf(list.join(' ')) }); }
      out.hospital_drug_file = { matches: rows.slice(0, limit), total_matching: rows.length, entries: dict.total, truncated_source: dict.truncated, note: 'Local formulary codes as they appear on administration records. The classes come from the starter vocabulary and are unverified.' };
    } catch (err) { out.hospital_drug_file = { error: `not readable by role "${ctx.role}": ${err.message}` }; }
  }
  if (want('payer')) {
    const ref = await ctx.call('GET', '/api/ins/reference/codes', { params: { q } }); const plans = await ctx.call('GET', '/api/ins/plans'); const pol = await ctx.call('GET', '/api/ins/policies');
    const listed = plans.status === 200 && Array.isArray(plans.body) ? plans.body.filter((p) => (p.authRequired || []).some((c) => norm(c) === norm(q))).map((p) => p.id) : []; const policies = pol.status === 200 && Array.isArray(pol.body) ? pol.body.filter((x) => (x.appliesTo || []).some((a) => norm(a.code) === norm(q)) || matchesText(x.title, q)).map((x) => ({ policy: x.policyId || x.id, version: x.version, title: x.title, applies_to: x.appliesTo })) : [];
    out.payer = { reference_codes: ref.status === 200 ? (Array.isArray(ref.body) && ref.body.length ? ref.body.slice(0, limit) : 'no match: the payer reference code sets (CPT, HCPCS, ICD descriptions) may not be loaded in this installation, so absence here does not mean the code is invalid') : `not readable by role "${ctx.role}" (${ref.status})`, plans_listing_this_code_for_authorization: listed, policies, };
  }
  if (want('chart') && args.patient) {
    const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); const seen = [];
    const add = (kind, r, concept) => { for (const c of codings(concept)) seen.push({ kind, name: c.display || concept?.text || null, code: c.code, system: shortSystem(c.system) }); if (!codings(concept).length && concept?.text) seen.push({ kind, name: concept.text, code: null, system: null }); };
    for (const o of chart.of('Observation')) add(isLab(o) ? 'lab result' : 'observation', o, o.code); for (const c of chart.of('Condition')) add('diagnosis', c, c.code); for (const m of [...chart.of('MedicationRequest'), ...chart.of('MedicationAdministration'), ...chart.of('MedicationStatement')]) add('medication', m, m.medicationCodeableConcept); for (const pr of chart.of('Procedure')) add('procedure', pr, pr.code); for (const s of chart.of('ServiceRequest')) add('order', s, s.code);
    const rows = [...groupBy(seen.filter((s) => alts.some((a) => (s.name && matchesText(s.name, a)) || (s.code && norm(s.code) === a))), (s) => `${s.kind}|${s.system}|${s.code}|${s.name}`)].map(([, xs]) => ({ ...xs[0], records: xs.length })).sort((a, b) => b.records - a.records);
    const concept = panelConcept(q); const group = concept ? concept.components.map((c) => { const xs = seen.filter((x) => x.kind === 'lab result' && x.name && sameAnalyte(c, x.name)); const names = [...groupBy(xs, (x) => `${x.name}|${x.code}`)].map(([, v]) => ({ name: v[0].name, code: v[0].code, system: v[0].system, records: v.length })); return { component: c, recorded_as: names.length ? names : 'no result under a matching name in this chart' }; }) : null;
    out.in_this_chart = { patient: `Patient/${p.id}`, matches: rows.slice(0, limit), total_matching: rows.length, ...(group ? { group_components_in_chart: group } : {}), note: rows.length ? 'Names and codes exactly as recorded. Imported results use the source hospital\'s local codes, not LOINC; diagnoses may be ICD-9 or ICD-10 depending on the year.' : `No record in this chart is named or coded "${q}"${alts.length > 1 ? ` (also tried: ${alts.slice(1).join(', ')})` : ''}. That is about names: the fact may be recorded under another term.` };
  } else if (want('chart') && kinds.includes('chart')) out.in_this_chart = { note: 'Give "patient" to search the names and codes recorded in a chart.' };
  out.notes = [VOCAB_NOTE, 'A match is a name match. Whether two terms mean the same clinical thing is for the caller to judge.'];
  return out;
}

export const tools = [
  {
    name: 'terminology_search', namespace: 'terminology', readOnly: true,
    title: 'Find the name or code this hospital actually uses',
    description: 'Searches by name, abbreviation, brand or code across: the order catalogue (labs, panels with their components, imaging, pathology, procedures, medications, problem terms, note types) with the exact label the order screen lists; the hospital drug file (local formulary codes to names); the payer side (reference codes, plans that list a code for authorization, policies that apply to it); and, with a patient, the names and codes actually recorded in that chart with counts. For a group request such as a panel name, it shows which usual components are orderable alone, inside which panels, or not at all.',
    input: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: 'A name, abbreviation, brand name or code.' }, in: { type: ['array', 'string'], description: 'Limit to: orderable, medication, payer, chart. Default all (chart needs patient).' }, patient: { type: 'string', description: 'Also search this patient\'s chart.' }, limit: { type: 'integer' } } },
    removes: 'RC4, RC9. Practice frictions: S11 F1, S12 F2, S12 F3 (catalogue reachable only by exact string), S11 F3, S12 F1 (panel not in catalogue), S10 F8 (local code labelled LOINC), S15 F7, S14 F8 (bare codes), S09 F2.',
    example: { query: '<test, drug or code>', patient: '<MRN>' },
    handler: terminologySearch,
  },
];
