// The general primitives: query, get (with provenance), timeline, compare. They work on any record type.
import {
  ToolError, refOf, idOf, source, labelOf, codings, shortSystem, profileOf, tagsOf, clinicalTime, epochOf, bound, dayOf, hoursBetween,
  matchesText, conceptStrings, textOf, reportSections, diffSentences, diffFields, brief, valueSummary, clean, round, countBy, uniq,
  completeness, page, intArg, listArg, parseValueText,
} from '../util.mjs';

const INACTIVE = new Set(['cancelled', 'entered-in-error', 'revoked', 'not-done']);
export const BEDSIDE_PROFILES = new Set(['mimic-observation-chartevents', 'mimic-observation-datetimeevents', 'mimic-observation-outputevents']);
export const encounterOf = (r) => idOf(r.encounter?.reference || r.context?.reference || r.context?.encounter?.[0]?.reference || (r.resourceType === 'Encounter' ? `Encounter/${r.id}` : null));
export const medName = (r) => r.medicationCodeableConcept?.text || codings(r.medicationCodeableConcept).find((c) => c.display)?.display || codings(r.medicationCodeableConcept)[0]?.code || r.medicationReference?.display || null;
export const categoryCodes = (r) => codings(r.category).map((c) => c.code).filter(Boolean);
// Same rules as the chart (web/ehr/chart.js hasCat): an Observation with no category whose code is a MIMIC lab item is a lab,
// and MIMIC's "Routine Vital Signs" category is vital signs.
const isMimicLabItem = (r) => !(r.category || []).length && codings(r.code).some((c) => /mimic-d-labitems/.test(c.system || ''));
export const isLab = (r) => r.resourceType === 'Observation' && (categoryCodes(r).includes('laboratory') || /labevents|micro/.test(profileOf(r) || '') || isMimicLabItem(r));
export const isVital = (r) => r.resourceType === 'Observation' && categoryCodes(r).some((c) => c === 'vital-signs' || c === 'Routine Vital Signs');
/** Does a record carry this category code, by the chart's rules (laboratory and vital-signs include the MIMIC forms)? */
export const hasCategory = (r, cat) => { const c = String(cat).toLowerCase(); return categoryCodes(r).some((x) => x.toLowerCase() === c) || (c === 'laboratory' && isLab(r)) || (c === 'vital-signs' && isVital(r)); };
export const isEcgWave = (r) => r.resourceType === 'Observation' && (r.component || []).some((c) => c.valueSampledData);
// Bedside charting = nursing flowsheet rows. Rows the chart shows as vital signs or labs are not bedside charting.
export const isBedside = (r) => r.resourceType === 'Observation' && BEDSIDE_PROFILES.has(profileOf(r)) && !isVital(r) && !isLab(r);
const doseText = (d) => (d?.dose?.value != null ? `${clean(d.dose.value)} ${d.dose.unit || ''}`.trim() : d?.text || null);

/** Every string a text search should look in for a record. */
export function searchText(r) {
  const parts = [...conceptStrings(r.code), ...conceptStrings(r.medicationCodeableConcept), ...conceptStrings(r.type), ...conceptStrings(r.category), ...conceptStrings(r.valueCodeableConcept), ...conceptStrings(r.class), ...conceptStrings(r.topic), ...conceptStrings(r.appointmentType)];
  for (const k of ['description', 'valueString', 'conclusion']) if (typeof r[k] === 'string') parts.push(r[k].slice(0, 400));
  for (const d of r.dosageInstruction || []) if (d.text) parts.push(d.text);
  for (const s of r.series || []) if (s.description) parts.push(s.description);
  for (const p of r.participant || []) if (p.actor?.display) parts.push(p.actor.display);
  return parts.join(' | ');
}

/** One compact row for any record: what it is, when (and which field says so), its value and status. */
export function summarize(r) {
  const t = clinicalTime(r);
  const row = { ref: refOf(r), kind: r.resourceType, time: t.at, ...(t.end ? { time_end: t.end } : {}), time_basis: t.basis, ...(t.precision && t.precision !== 'time' ? { time_precision: t.precision } : {}), status: r.docStatus ?? r.status ?? null };
  const enc = encounterOf(r); if (enc && r.resourceType !== 'Encounter') row.encounter = `Encounter/${enc}`;
  switch (r.resourceType) {
    case 'Observation': {
      const c = codings(r.code)[0];
      Object.assign(row, { label: labelOf(r.code), value: valueSummary(r), category: categoryCodes(r).join(',') || null, code: c ? `${shortSystem(c.system)}|${c.code}` : null });
      if (r.referenceRange?.[0]) { const rr = r.referenceRange[0]; row.reference_range = rr.text || `${rr.low?.value ?? ''}-${rr.high?.value ?? ''}${rr.high?.unit || rr.low?.unit ? ` ${rr.high?.unit || rr.low?.unit}` : ''}`; }
      if (r.interpretation?.length) row.interpretation = r.interpretation.map((i) => labelOf(i)).join('; ');
      if (r.note?.length) row.comment = brief(r.note.map((n) => n.text).join(' '), 200);
      break;
    }
    case 'MedicationAdministration': Object.assign(row, { label: medName(r), dose: doseText(r.dosage), ...(r.dosage?.rateQuantity ? { rate: `${clean(r.dosage.rateQuantity.value)} ${r.dosage.rateQuantity.unit || ''}`.trim() } : {}), method: labelOf(r.dosage?.method), route: labelOf(r.dosage?.route), order: r.request?.reference || null }); break;
    case 'MedicationRequest': { const d = r.dosageInstruction?.[0]; Object.assign(row, { label: medName(r), product: d?.text || null, dose: d?.doseAndRate?.[0]?.doseQuantity ? `${clean(d.doseAndRate[0].doseQuantity.value)} ${d.doseAndRate[0].doseQuantity.unit || ''}`.trim() : null, route: labelOf(d?.route), frequency: labelOf(d?.timing?.code), valid_until: r.dispenseRequest?.validityPeriod?.end || null }); break; }
    case 'MedicationDispense': Object.assign(row, { label: medName(r), route: labelOf(r.dosageInstruction?.[0]?.route), frequency: labelOf(r.dosageInstruction?.[0]?.timing?.code), order: r.authorizingPrescription?.[0]?.reference || null }); break;
    case 'MedicationStatement': Object.assign(row, { label: medName(r), classes: codings(r.medicationCodeableConcept).filter((c) => c.display).map((c) => c.display) }); break;
    case 'Condition': { const c = codings(r.code)[0]; Object.assign(row, { label: labelOf(r.code), code: c ? `${shortSystem(c.system)}|${c.code}` : null, category: categoryCodes(r).join(',') || null, clinical_status: labelOf(r.clinicalStatus) }); break; }
    case 'Procedure': { const c = codings(r.code)[0]; Object.assign(row, { label: labelOf(r.code), code: c ? `${shortSystem(c.system)}|${c.code}` : null, category: categoryCodes(r).join(',') || null }); break; }
    case 'DiagnosticReport': Object.assign(row, { label: labelOf(r.code), category: categoryCodes(r).join(',') || null, conclusion: r.conclusion ? brief(r.conclusion, 240) : null, study: r.imagingStudy?.[0]?.reference || null, result: r.result?.[0]?.reference || null }); break;
    case 'ImagingStudy': Object.assign(row, { label: r.description || null, modality: codings(r.modality?.map((m) => ({ coding: [m] }))).map((m) => m.code).join(',') || null, series: (r.series || []).map((s) => s.description).filter(Boolean), instances: r.numberOfInstances ?? null, accession: r.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'ACSN'))?.value || null }); break;
    case 'Encounter': Object.assign(row, { label: `${r.class?.display || r.class?.code || 'encounter'} encounter`, class: r.class?.code || null, admit_source: labelOf(r.hospitalization?.admitSource), discharge_disposition: labelOf(r.hospitalization?.dischargeDisposition), service: labelOf(r.serviceType), part_of: r.partOf?.reference || null }); break;
    case 'DocumentReference': Object.assign(row, { label: r.description || labelOf(r.type), type: labelOf(r.type), author: r.author?.map((a) => a.display).filter(Boolean).join(', ') || null, signed: ['final', 'amended'].includes(r.docStatus) }); break;
    case 'Communication': Object.assign(row, { label: r.topic?.text || 'Message', from: r.sender?.display || r.sender?.reference || null, text: brief(textOf(r).text || '', 200) }); break;
    case 'Appointment': Object.assign(row, { label: [r.appointmentType?.text, r.description].filter(Boolean).join(': ') || 'Appointment', provider: r.participant?.find((p) => p.type?.[0]?.text === 'provider')?.actor?.display || null, location: r.participant?.find((p) => p.type?.[0]?.text === 'location')?.actor?.display || null, patient: r.participant?.find((p) => p.actor?.reference?.startsWith('Patient/'))?.actor.reference || null, minutes: r.minutesDuration ?? null }); break;
    case 'ServiceRequest': Object.assign(row, { label: labelOf(r.code), category: categoryCodes(r).join(',') || null, priority: r.priority || null, reason: r.reasonCode?.map((x) => x.text).filter(Boolean).join('; ') || null, requester: r.requester?.display || null }); break;
    case 'Task': Object.assign(row, { label: r.code?.text || labelOf(r.code), description: r.description ? brief(r.description, 200) : null, owner: r.owner?.display || null }); break;
    case 'AllergyIntolerance': Object.assign(row, { label: labelOf(r.code), clinical_status: labelOf(r.clinicalStatus), criticality: r.criticality || null, reactions: (r.reaction || []).flatMap((x) => (x.manifestation || []).map(labelOf)) }); break;
    case 'Specimen': Object.assign(row, { label: labelOf(r.type) }); break;
    default: row.label = labelOf(r.code) || labelOf(r.type) || r.description || null;
  }
  const flags = tagsOf(r); if (flags.length) row.flags = flags;
  return row;
}

const NON_CHART_TYPES = new Set(['Appointment', 'Task', 'ServiceRequest', 'Location', 'Communication', 'Medication', 'Organization', 'Practitioner', 'Schedule', 'Slot', 'DocumentReference', 'Encounter', 'ImagingStudy', 'DiagnosticReport', 'Patient']);

async function recordQuery(args, ctx) {
  const types = listArg(args.type); if (!types.length) throw new ToolError('invalid-input', 'type is required: one or more record types, for example "Observation" or ["MedicationAdministration","MedicationRequest"].');
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const limit = intArg(args.limit, 50, 1, 500); const offset = intArg(args.offset, 0, 0, 1e7);
  let rows = []; const notes = []; let scope;
  if (args.patient) {
    const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); scope = { patient: `Patient/${p.id}`, mrn: p.mrn };
    for (const t of types) rows.push(...chart.of(t));
    const unknown = types.filter((t) => !chart.of(t).length); if (unknown.length) notes.push(`No ${unknown.join(', ')} records exist in this chart (the type may also be misspelt: types present are ${chart.types.join(', ')}).`);
  } else {
    scope = { patient: null, note: 'all patients visible to this role' };
    for (const t of types) {
      if (!NON_CHART_TYPES.has(t)) throw new ToolError('patient-required', `${t} is only searched inside one chart: give "patient". Without a patient these types can be listed: ${[...NON_CHART_TYPES].join(', ')}.`);
      const got = await ctx.search(t, {}); rows.push(...got.rows); if (got.truncated) notes.push(`${t}: the platform returned ${got.rows.length} of ${got.total}; narrow with a patient.`);
    }
  }
  const total_in_scope = rows.length;
  const enc = args.encounter ? idOf(String(args.encounter)) : null; const cat = args.category ? String(args.category).toLowerCase() : null; const code = args.code ? String(args.code) : null; const statuses = listArg(args.status);
  let excludedInactive = 0;
  rows = rows.filter((r) => {
    if (enc && encounterOf(r) !== enc) return false;
    if (cat && !hasCategory(r, cat) && !(profileOf(r) || '').toLowerCase().includes(cat)) return false;
    if (code && ![...codings(r.code), ...codings(r.medicationCodeableConcept), ...codings(r.type)].some((c) => String(c.code) === code)) return false;
    if (args.text && !matchesText(searchText(r), args.text)) return false;
    const st = r.docStatus ?? r.status;
    if (statuses.length) { if (!statuses.includes(st)) return false; } else if (!args.include_inactive && INACTIVE.has(st)) { excludedInactive += 1; return false; }
    if (from != null || to != null) { const e = clinicalTime(r).epoch; if (e == null) return false; if (from != null && e < from) return false; if (to != null && e > to) return false; }
    return true;
  });
  const desc = (args.sort || 'desc') !== 'asc';
  const timed = rows.map((r) => ({ r, e: clinicalTime(r).epoch }));
  const undated = timed.filter((x) => x.e == null).length;
  timed.sort((a, b) => (a.e == null) - (b.e == null) || (desc ? b.e - a.e : a.e - b.e));
  const slice = page(timed, { limit, offset }).map((x) => x.r);
  return {
    scope: { ...scope, branch: ctx.branch, types },
    filters: { text: args.text ?? null, code, category: cat, encounter: enc ? `Encounter/${enc}` : null, from: args.from ?? null, to: args.to ?? null, status: statuses.length ? statuses : null, sort: desc ? 'newest first' : 'oldest first' },
    completeness: completeness(rows.length, slice.length, { offset, records_of_these_types_in_scope: total_in_scope, without_a_clinical_time: undated, excluded_as_cancelled_or_in_error: excludedInactive, next_offset: offset + slice.length < rows.length ? offset + slice.length : null }),
    ...(rows.length ? { by_status: countBy(rows, (r) => r.docStatus ?? r.status ?? 'none') } : {}),
    records: args.detail === 'full' ? slice : slice.map(summarize),
    notes: [...notes, ...(rows.length === 0 ? ['Nothing matched. This means "no record matched these filters", not that the event did not happen.'] : [])],
  };
}

async function recordGet(args, ctx) {
  const ref = String(args.ref || ''); const [type, id] = ref.split('/');
  if (!type || !id) throw new ToolError('invalid-input', 'ref must look like "Observation/<id>".');
  const doc = await ctx.read(ref);
  const hist = await ctx.call('GET', `/fhir/R4/${type}/${encodeURIComponent(id)}/_history`);
  const versions = hist.status === 200 ? (hist.body.entry || []).map((e) => e.resource).sort((a, b) => Number(a.meta?.versionId) - Number(b.meta?.versionId)) : [];
  const t = clinicalTime(doc); const { text, from } = textOf(doc);
  const refs = []; const walk = (v, path) => { if (!v || typeof v !== 'object' || refs.length >= 40) return; if (typeof v.reference === 'string') refs.push({ path, reference: v.reference, ...(v.display ? { display: v.display } : {}) }); for (const [k, x] of Object.entries(v)) if (x && typeof x === 'object') walk(x, Array.isArray(v) ? path : path ? `${path}.${k}` : k); };
  walk(doc, '');
  const links = [];
  for (const l of refs.filter((x) => !x.reference.startsWith('Patient/') && !x.reference.startsWith('Organization/')).slice(0, args.resolve_links === false ? 0 : 8)) {
    const r = await ctx.call('GET', `/fhir/R4/${l.reference}`);
    links.push(r.status === 200 ? { ...l, resolved: summarize(r.body) } : { ...l, resolved: null, unresolved: `HTTP ${r.status}: the referenced record could not be read` });
  }
  const slim = (d) => { const c = structuredClone(d); for (const a of [...(c.content || []).map((x) => x.attachment), ...(c.presentedForm || [])]) if (a?.data && a.data.length > 200) a.data = `(${a.data.length} base64 chars; decoded under "text")`; for (const comp of c.component || []) if (comp.valueSampledData?.data?.length > 200) comp.valueSampledData.data = `(${comp.valueSampledData.data.split(' ').length} samples; use ecg_studies or ecg_render)`; return c; };
  return {
    ref, branch: ctx.branch, summary: summarize(doc),
    provenance: {
      clinical_time: t.at, clinical_time_basis: t.basis, recorded_at: doc.meta?.lastUpdated ?? null, version: doc.meta?.versionId ?? null,
      note: t.epoch != null && epochOf(doc.meta?.lastUpdated) != null && Math.abs(epochOf(doc.meta.lastUpdated) - t.epoch) > 366 * 864e5 ? 'Clinical time and record time are more than a year apart: this record was imported with shifted dates. Compare clinical times with clinical times only.' : null,
      source_feed: profileOf(doc), authors: uniq([...(doc.author || []).map((a) => a.display), ...(doc.performer || []).map((a) => a.display || a.actor?.display), doc.requester?.display, doc.sender?.display, doc.recorder?.display]),
      flags: tagsOf(doc), released_to_patient_portal: tagsOf(doc).includes('released'), identifiers: (doc.identifier || []).map((i) => ({ system: shortSystem(i.system) || i.type?.coding?.[0]?.code || null, value: i.value })),
    },
    versions: versions.map((v, i) => ({ version: v.meta?.versionId, recorded_at: v.meta?.lastUpdated, status: v.docStatus ?? v.status ?? null, changed: i === 0 ? '(first version)' : diffFields(slim(versions[i - 1]), slim(v)).filter((d) => !d.path.startsWith('meta.')).slice(0, 25) })),
    version_note: versions.length > 1 ? `${versions.length} versions: this record was changed after it was first written. Oldest first.` : 'One version: never amended.',
    ...(text != null ? { text: text.length > 20000 ? `${text.slice(0, 20000)}…` : text, text_from: from, text_truncated: text.length > 20000, sections: reportSections(text).sections.map((s) => ({ heading: s.heading, standard_name: s.key, chars: s.text.length })) } : {}),
    links,
    record: slim(doc),
    sources: [source(doc)],
  };
}

const KIND_TESTS = {
  labs: isLab, vitals: isVital, bedside: isBedside,
  medications: (r) => ['MedicationAdministration', 'MedicationRequest', 'MedicationDispense', 'MedicationStatement'].includes(r.resourceType),
  administrations: (r) => r.resourceType === 'MedicationAdministration',
  imaging: (r) => r.resourceType === 'ImagingStudy' || (r.resourceType === 'DiagnosticReport' && categoryCodes(r).some((c) => /^(RAD|imaging)$/i.test(c))),
  ecg: (r) => isEcgWave(r) || (r.resourceType === 'DiagnosticReport' && categoryCodes(r).includes('ecg')),
  notes: (r) => r.resourceType === 'DocumentReference', messages: (r) => r.resourceType === 'Communication',
  orders: (r) => ['ServiceRequest', 'MedicationRequest', 'Task'].includes(r.resourceType), encounters: (r) => r.resourceType === 'Encounter',
  procedures: (r) => r.resourceType === 'Procedure', diagnoses: (r) => r.resourceType === 'Condition', appointments: (r) => r.resourceType === 'Appointment',
  reports: (r) => r.resourceType === 'DiagnosticReport',
};
const SKIP_TYPES = new Set(['Patient', 'Specimen', 'AuditEvent', 'Medication', 'Coverage']);
export const kindOf = (r) => (isBedside(r) ? 'bedside' : isEcgWave(r) ? 'ecg' : isLab(r) ? 'labs' : KIND_TESTS.vitals(r) ? 'vitals' : r.resourceType === 'Observation' ? 'observation' : KIND_TESTS.imaging(r) ? 'imaging' : KIND_TESTS.ecg(r) ? 'ecg' : r.resourceType === 'MedicationAdministration' ? 'administrations' : r.resourceType === 'DocumentReference' ? 'notes' : r.resourceType === 'Communication' ? 'messages' : r.resourceType === 'Encounter' ? 'encounters' : r.resourceType === 'Procedure' ? 'procedures' : r.resourceType === 'Condition' ? 'diagnoses' : r.resourceType === 'Appointment' ? 'appointments' : r.resourceType === 'DiagnosticReport' ? 'reports' : r.resourceType.startsWith('Medication') ? 'medications' : ['ServiceRequest', 'Task'].includes(r.resourceType) ? 'orders' : r.resourceType);

async function chartTimeline(args, ctx) {
  const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); const locations = await ctx.locations().catch(() => new Map());
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const limit = intArg(args.limit, 200, 1, 1000); const offset = intArg(args.offset, 0, 0, 1e7);
  const kinds = listArg(args.kinds).map((k) => k.toLowerCase()); const enc = args.encounter ? idOf(String(args.encounter)) : null; const desc = args.order === 'desc';
  for (const k of kinds) if (!KIND_TESTS[k] && !chart.types.some((t) => t.toLowerCase() === k)) throw new ToolError('invalid-input', `Unknown kind "${k}". Kinds: ${Object.keys(KIND_TESTS).join(', ')}, or a record type (${chart.types.join(', ')}).`);
  const wantsBedside = kinds.includes('bedside') || args.include_bedside_charting === true || Boolean(args.text);
  const encounters = new Map(chart.of('Encounter').map((e) => [e.id, e]));
  const events = []; let undated = 0; let bedsideHidden = 0; const undatedKinds = {};
  for (const r of chart.all) {
    if (SKIP_TYPES.has(r.resourceType)) continue;
    const kind = kindOf(r);
    if (kinds.length && !kinds.some((k) => (KIND_TESTS[k] ? KIND_TESTS[k](r) : r.resourceType.toLowerCase() === k))) continue;
    if (kind === 'bedside' && !wantsBedside) { bedsideHidden += 1; continue; }
    if (enc && encounterOf(r) !== enc) continue;
    if (args.text && !matchesText(searchText(r), args.text)) continue;
    if (!args.include_inactive && INACTIVE.has(r.docStatus ?? r.status)) continue;
    let t = clinicalTime(r); let basis = t.basis; let precision = t.precision;
    if (t.epoch == null && r.resourceType === 'Condition') { const e = encounters.get(encounterOf(r)); if (e?.period?.end || e?.period?.start) { const at = e.period.end || e.period.start; t = { at, end: null, epoch: epochOf(at) }; basis = 'end of its encounter (a diagnosis has no date of its own in this record)'; precision = 'encounter'; } }
    if (t.epoch == null) { undated += 1; undatedKinds[kind] = (undatedKinds[kind] || 0) + 1; continue; }
    const s = summarize(r);
    const ev = { time: t.at, ...(t.end ? { time_end: t.end } : {}), time_basis: basis, ...(precision && precision !== 'time' ? { time_precision: precision } : {}), kind, what: s.label, ...(s.value != null ? { value: s.value } : {}), ...(s.dose ? { dose: s.dose } : {}), ...(s.conclusion ? { conclusion: s.conclusion } : {}), status: s.status, ...(s.encounter ? { encounter: s.encounter } : {}), ref: s.ref, _e: t.epoch };
    if (r.resourceType === 'Encounter') {
      ev.what = `${r.class?.display || r.class?.code || ''} encounter starts`.trim(); ev.admit_source = labelOf(r.hospitalization?.admitSource);
      if (r.period?.end) events.push({ time: r.period.end, time_basis: 'period.end', kind, what: `${r.class?.display || r.class?.code || ''} encounter ends`.trim(), discharge_disposition: labelOf(r.hospitalization?.dischargeDisposition), status: r.status, ref: s.ref, _e: epochOf(r.period.end) });
      for (const l of r.location || []) if (l.period?.start) events.push({ time: l.period.start, ...(l.period.end ? { time_end: l.period.end } : {}), time_basis: 'location.period.start', kind: 'movement', what: `in ${locations.get(idOf(l.location?.reference))?.name || l.location?.display || l.location?.reference || 'unnamed location'}`, status: l.status || null, encounter: s.ref, ref: s.ref, _e: epochOf(l.period.start) });
    }
    const rec = epochOf(r.meta?.lastUpdated); if (rec != null && Math.abs(rec - t.epoch) > 366 * 864e5) ev.recorded_at = r.meta.lastUpdated;
    events.push(ev);
  }
  let inWindow = events.filter((e) => e._e != null && (from == null || e._e >= from) && (to == null || e._e <= to));
  // Within one instant, the order is: day-precision items last (their time of day is not known), then by kind for a stable read.
  inWindow.sort((a, b) => (desc ? b._e - a._e : a._e - b._e) || (a.time_precision === 'day') - (b.time_precision === 'day') || String(a.kind).localeCompare(String(b.kind)));
  const total = inWindow.length; const slice = page(inWindow, { limit, offset });
  const days = {}; if (total > slice.length) for (const e of inWindow) { const d = dayOf(e.time); days[d] = days[d] || {}; days[d][e.kind] = (days[d][e.kind] || 0) + 1; }
  const all = events.filter((e) => e._e != null).map((e) => e._e);
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch,
    window: { from: args.from ?? null, to: args.to ?? null, encounter: enc ? `Encounter/${enc}` : null, kinds: kinds.length ? kinds : 'all except bedside charting', text: args.text ?? null, order: desc ? 'newest first' : 'oldest first' },
    clock_note: 'Times are the clinical times written in the record (date-shifted for imported patients). They are not comparable with today\'s date. recorded_at appears where the filing time is far from the clinical time.',
    completeness: completeness(total, slice.length, { offset, next_offset: offset + slice.length < total ? offset + slice.length : null, records_without_a_clinical_time: undated, ...(undated ? { without_time_by_kind: undatedKinds } : {}), bedside_charting_rows_left_out: bedsideHidden, earliest_event_matching: all.length ? new Date(Math.min(...all)).toISOString() : null, latest_event_matching: all.length ? new Date(Math.max(...all)).toISOString() : null }),
    ...(total > slice.length ? { counts_by_day_and_kind: Object.fromEntries(Object.entries(days).sort().slice(0, 400)), advice: 'More events matched than were returned. Narrow with from/to, encounter, kinds or text, or page with offset.' } : {}),
    events: slice.map(({ _e, ...e }) => e),
    notes: [...(bedsideHidden ? [`${bedsideHidden} bedside charting rows (nursing flowsheet items, outputs) were left out. Ask for kinds:["bedside"] or give text to include them.`] : []), ...(total === 0 ? ['No event matched. That is not evidence that nothing happened: check completeness.earliest_event_matching and the window.'] : [])],
  };
}

function comparable(r) {
  const t = clinicalTime(r); const { text } = textOf(r);
  if (r.resourceType === 'Observation' && isEcgWave(r)) return { type: 'ecg', t };
  if (r.resourceType === 'Observation') {
    let number = r.valueQuantity?.value ?? null; let unit = r.valueQuantity?.unit ?? null; let comparator = r.valueQuantity?.comparator ?? null;
    if (number == null && typeof r.valueString === 'string') { const pv = parseValueText(r.valueString); number = pv.number; comparator = pv.comparator; }
    return { type: 'observation', t, number, unit, comparator, value: valueSummary(r), code: codings(r.code)[0]?.code ?? null, label: labelOf(r.code) };
  }
  if (text != null && ['DiagnosticReport', 'DocumentReference', 'Communication'].includes(r.resourceType)) return { type: 'text', t, text, sections: reportSections(text) };
  return { type: 'record', t };
}

async function recordCompare(args, ctx) {
  const refs = listArg(args.refs); if (refs.length < 2 || refs.length > 8) throw new ToolError('invalid-input', 'refs must list 2 to 8 record references of the same kind, for example ["DiagnosticReport/a","DiagnosticReport/b"].');
  const docs = []; for (const ref of refs) docs.push(await ctx.read(ref));
  const kinds = uniq(docs.map((d) => d.resourceType)); if (kinds.length > 1) throw new ToolError('not-comparable', `These records are of different types (${kinds.join(', ')}). Compare records of one type.`);
  const items = docs.map((d) => ({ d, c: comparable(d) })).sort((a, b) => (a.c.t.epoch ?? Infinity) - (b.c.t.epoch ?? Infinity));
  const types = uniq(items.map((x) => x.c.type)); const type = types.length === 1 ? types[0] : 'record';
  const head = items.map(({ d, c }) => ({ ref: refOf(d), time: c.t.at, time_basis: c.t.basis, status: d.docStatus ?? d.status ?? null, label: summarize(d).label }));
  const pairs = [];
  for (let i = 0; i + 1 < items.length; i += 1) {
    const a = items[i]; const b = items[i + 1]; const pair = { first: refOf(a.d), second: refOf(b.d), hours_between: hoursBetween(a.c.t.epoch, b.c.t.epoch) };
    if (type === 'text') {
      const keys = uniq([...a.c.sections.sections, ...b.c.sections.sections].map((s) => s.key || s.heading));
      pair.sections = keys.map((k) => { const ta = a.c.sections.sections.filter((s) => (s.key || s.heading) === k).map((s) => s.text).join('\n'); const tb = b.c.sections.sections.filter((s) => (s.key || s.heading) === k).map((s) => s.text).join('\n'); const d = diffSentences(ta, tb); return { section: k, in_first: Boolean(ta), in_second: Boolean(tb), only_in_first: d.only_in_first, only_in_second: d.only_in_second, unchanged_sentences: d.in_both.length }; });
    } else if (type === 'observation') {
      const same = a.c.code === b.c.code; const units = a.c.unit === b.c.unit;
      Object.assign(pair, { first_value: a.c.value, second_value: b.c.value, same_code: same });
      if (a.c.number != null && b.c.number != null && same && units && !a.c.comparator && !b.c.comparator) Object.assign(pair, { change: clean(b.c.number - a.c.number), percent_change: a.c.number !== 0 ? round(((b.c.number - a.c.number) / Math.abs(a.c.number)) * 100, 1) : null, unit: a.c.unit });
      else pair.change = null, pair.no_change_computed_because = !same ? 'the two results have different codes' : !units ? `units differ (${a.c.unit} against ${b.c.unit})` : a.c.comparator || b.c.comparator ? 'a value is a bound (< or >), not a number' : 'a value is not numeric';
    } else if (type === 'ecg') {
      pair.note = 'Use ecg_studies with compare_to for measurement and statement differences between two ECGs.';
    } else {
      const strip = (d) => { const { meta, id, ...rest } = d; return rest; };
      pair.fields_that_differ = diffFields(strip(a.d), strip(b.d)).slice(0, 80);
    }
    pairs.push(pair);
  }
  return { compared_as: type, order: 'oldest first by clinical time', records: head, differences: pairs, sources: docs.map(source), note: 'This lists what differs. Whether a difference is an improvement, a worsening or an error is for the reader to judge.' };
}

export const tools = [
  {
    name: 'record_query', namespace: 'record', readOnly: true,
    title: 'Search records in a chart with a true count',
    description: 'Finds records of one or more types (Observation, MedicationAdministration, MedicationRequest, Condition, Procedure, DiagnosticReport, ImagingStudy, Encounter, DocumentReference, Communication, Appointment, ServiceRequest, Task, AllergyIntolerance ...) for one patient, filtered by text, code, category, encounter, status and clinical-time window. Always returns total_matching and truncated, and every row carries its full timestamp and the field it came from. Reads the whole chart first, so nothing is lost to paging. Without a patient it lists small cross-patient types (Appointment, Task, ServiceRequest, Location).',
    input: { type: 'object', required: ['type'], properties: {
      patient: { type: 'string', description: 'Patient id or MRN. Omit only for cross-patient types.' },
      type: { description: 'One record type or a list of types.', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      text: { type: 'string', description: 'Words to find in the name, code or description. Every word must start a word of the record.' },
      code: { type: 'string', description: 'Exact code value (local or standard).' }, category: { type: 'string', description: 'Category code such as laboratory, vital-signs, or part of the source feed name.' },
      encounter: { type: 'string', description: 'Encounter id: only records filed under it.' }, from: { type: 'string', description: 'Clinical time lower bound (ISO date or date-time).' }, to: { type: 'string', description: 'Clinical time upper bound; a bare date includes that whole day.' },
      status: { description: 'Status or list of statuses to keep. Default: all except cancelled and entered-in-error.', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      include_inactive: { type: 'boolean' }, sort: { type: 'string', enum: ['asc', 'desc'], description: 'By clinical time. Default desc (newest first).' },
      limit: { type: 'integer', description: 'Default 50, at most 500.' }, offset: { type: 'integer' }, detail: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) gives one compact row per record; full gives the stored record.' },
    } },
    removes: 'RC1. One query primitive with a total, a truncation flag and full timestamps. Practice frictions: S05 F4, S06 F1, S06 F3, S08 F3, S08 F5, S09 F4, S13 F5 (50 at a time, no search), S03 F1, S01 F15 (default list hides read studies), S16 F10 (queue without search or sort).',
    example: { patient: '<MRN>', type: 'Procedure', from: '<YYYY-MM-DD>', sort: 'asc' },
    handler: recordQuery,
  },
  {
    name: 'record_get', namespace: 'record', readOnly: true,
    title: 'One record with its history, provenance and links',
    description: 'Returns one record by reference with: clinical time against record time, every version (what changed and when), authors, source feed, flags (released to the portal, critical, acknowledged), decoded note or report text split into sections, and each linked record resolved to a one-line summary. Use it to answer "who wrote this, when, was it amended, is it released, what does it point to".',
    input: { type: 'object', required: ['ref'], properties: { ref: { type: 'string', description: 'Record reference, for example "DiagnosticReport/<id>".' }, resolve_links: { type: 'boolean', description: 'Default true: read up to 8 linked records.' } } },
    removes: 'RC10. A record\'s history, author, lock, release state and links are spread over dialogs or absent. Practice frictions: S03 F4, S04 F5, S18 F5 ("saved" where?), S18 F11, S04 F12 (annotation author and time), S20 F5 (released to portal?), S01 F3 (reading lock), S10 F4 (recorded 2026, clinical 2125), S07 F4 (device or physician).',
    example: { ref: 'Observation/<id>' },
    handler: recordGet,
  },
  {
    name: 'chart_timeline', namespace: 'record', readOnly: true,
    title: 'One chronological sequence across every source',
    description: 'Merges encounters, movements, labs, vitals, medication orders and doses, imaging, ECGs, procedures, diagnoses, notes, messages and orders for one patient into a single list ordered by clinical time, with full timestamps. Filter by window, encounter, kinds or text. When more events match than are returned it says so and gives counts per day and kind. Bedside charting rows are left out unless asked for.',
    input: { type: 'object', required: ['patient'], properties: {
      patient: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, encounter: { type: 'string' },
      kinds: { description: 'Any of: labs, vitals, bedside, medications, administrations, imaging, ecg, notes, messages, orders, encounters, procedures, diagnoses, appointments, reports; or record type names.', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      text: { type: 'string' }, order: { type: 'string', enum: ['asc', 'desc'] }, limit: { type: 'integer', description: 'Default 200, at most 1000.' }, offset: { type: 'integer' }, include_bedside_charting: { type: 'boolean' }, include_inactive: { type: 'boolean' },
    } },
    removes: 'RC2, RC3. One ordered sequence over all sources, on the patient\'s clock. Practice frictions: S01 F4, S01 F5, S07 F8, S20 F2 (same-day studies indistinguishable or out of order), S06 F10, S19 F11, S12 F9 (labs, ECG, notes on separate tabs), S05 F9, S13 F3 (no encounter attribution), S16 F6.',
    example: { patient: '<MRN>', encounter: '<encounter id>', kinds: ['labs', 'administrations', 'ecg'], text: '<word or phrase>' },
    handler: chartTimeline,
  },
  {
    name: 'record_compare', namespace: 'record', readOnly: true,
    title: 'What differs between two or more records of one kind',
    description: 'Orders 2 to 8 records of the same type by clinical time and reports the differences between neighbours: for reports, notes and messages, the sentences added and removed per section; for numeric results, the change, percent change and hours apart (no change is computed across different codes, units or bounded values); for anything else, the fields that differ.',
    input: { type: 'object', required: ['refs'], properties: { refs: { type: 'array', items: { type: 'string' }, description: 'Record references of one type.' } } },
    removes: 'RC6. A generic comparison of two or more records of the same kind. Practice frictions: S01 F7, S20 F11, S02 P6 (reports one at a time), S07 F1, S19 F1 (ECG compare without the prior\'s numbers), S06 F9 (no delta view), S02 F5 (prior held in memory).',
    example: { refs: ['DiagnosticReport/<earlier>', 'DiagnosticReport/<later>'] },
    handler: recordCompare,
  },
];
