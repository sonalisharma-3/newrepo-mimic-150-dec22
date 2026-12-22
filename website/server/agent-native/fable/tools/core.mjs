// Session and patient tools: who am I and where, find a patient, and an overview that tells "none" from "not documented".
import { ToolError, refOf, labelOf, codings, shortSystem, clinicalTime, epochOf, ageAt, hoursBetween, norm, valueSummary, countBy, uniq, groupBy, completeness, intArg, tagsOf, source } from '../util.mjs';
import { mrnOf } from '../context.mjs';
import { encounterOf, medName, categoryCodes, isBedside, kindOf } from './record.mjs';

async function sessionContext(args, ctx) {
  const branch = await ctx.branchInfo();
  const roles = await ctx.call('GET', '/auth/roles'); const perm = roles.status === 200 ? (roles.body.roles || []).find((r) => r.id === ctx.role) : null;
  const mode = await ctx.call('GET', '/auth/mode');
  const writable = ctx.branch !== 'main' || ctx.env.AGENT_NATIVE_ALLOW_MAIN_WRITES === '1';
  return {
    identity: { role: ctx.role, user_id: ctx.userId, known_role: Boolean(perm), sign_in: mode.status === 200 ? (mode.body.demo ? 'demo ("Try as": the role named by the client is trusted)' : mode.body.locked ? 'password' : mode.body.signedIn ? 'session' : 'open') : 'unknown', note: perm ? null : `"${ctx.role}" is not a role this platform knows. Reads may work; every write will be refused. Known roles: ${(roles.body?.roles || []).map((r) => r.id).join(', ')}. Name the role in the X-Role header (or ?role= in demo mode).` },
    permissions: perm ? { label: perm.label, apps: perm.apps, read_only_role: Boolean(perm.readOnly), may_write: perm.writes === '*' ? 'every record type (all interactions)' : perm.writes, read_only_chart_tabs: perm.readOnlyTabs, how_refusals_look: 'A write this role may not make is answered 403 with the roles that may; nothing is written. It is never silently dropped.' } : null,
    branch: { id: branch.id, kind: branch.kind || (branch.id === 'main' ? 'main (the live record)' : null), parent: branch.parentBranch, forked_at: branch.forkedAt, dropped_at: branch.droppedAt, time_machine_care_cap: branch.careCap, writes_from_this_layer: writable ? 'allowed (they go through the platform\'s audited routes and stay on this branch)' : 'refused: this is main. Connect with ?branch=<practice copy>.', isolation: branch.id === 'main' ? null : 'Reads see this branch\'s own writes plus main as it was at forked_at. Writes never reach main.' },
    clocks: { wall_clock_now: new Date().toISOString(), server_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, warning: 'Imported patients carry date-shifted clinical times (often a century ahead). New notes, orders, messages, appointments and insurance records carry wall-clock times. Never subtract one from the other: use patient_overview.time_frame for the patient\'s own latest clinical time.' },
    endpoint: { mcp: '/agent-native/mcp', info: '/agent-native/info', branch_parameter: '?branch=<id> on the endpoint URL fixes the branch for every call on the connection' },
  };
}

const patientRow = (p) => ({ id: p.id, ref: `Patient/${p.id}`, mrn: mrnOf(p), gender: p.gender ?? null, birth_date: p.birthDate ?? null, deceased: p.deceasedDateTime ?? (p.deceasedBoolean ? true : null), other_identifiers: (p.identifier || []).filter((i) => i.value !== mrnOf(p)).map((i) => ({ system: shortSystem(i.system), value: i.value })) });

async function patientFind(args, ctx) {
  const q = String(args.query ?? '').trim(); const limit = intArg(args.limit, 25, 1, 200);
  const { rows, total, truncated } = await ctx.search('Patient', {});
  if (!q) { const out = rows.map(patientRow).sort((a, b) => String(a.mrn).localeCompare(String(b.mrn))); return { query: null, completeness: completeness(total, Math.min(limit, out.length), { platform_truncated: truncated }), patients: out.slice(0, limit), note: 'No query given: patients are listed by MRN. The platform serves no patient names; a patient is known by number.' }; }
  const nq = norm(q).replace(/ /g, '');
  const has = (p, test) => [mrnOf(p), p.id, ...(p.identifier || []).map((i) => i.value)].filter(Boolean).some((v) => test(norm(v).replace(/ /g, '')));
  const exact = rows.filter((p) => has(p, (v) => v === nq)); const partial = rows.filter((p) => !exact.includes(p) && has(p, (v) => v.includes(nq)));
  return {
    query: q, branch: ctx.branch,
    exact_matches: exact.map(patientRow), partial_matches: partial.slice(0, limit).map(patientRow),
    completeness: completeness(exact.length + partial.length, exact.length + Math.min(limit, partial.length), { patients_searched: rows.length, platform_truncated: truncated }),
    note: exact.length === 1 ? 'One exact match.' : exact.length > 1 ? 'More than one patient carries this exact identifier: do not pick one without another identifier.' : partial.length ? 'No exact match. The partial matches differ from the query: check the number digit by digit before using one.' : 'No patient matched. Matching is on MRN, record id and other identifiers (not on names: the platform serves none).',
  };
}

const NKA_CODES = new Set(['716186003', '409137002', '429625007']);
const VITAL_HINTS = [['heart rate', /^heart rate$/i], ['respiratory rate', /^respiratory rate$/i], ['oxygen saturation', /^(o2 saturation pulseoxymetry|oxygen saturation.*|spo2)$/i], ['temperature', /^(temperature( fahrenheit| celsius)?|body temperature)$/i], ['blood pressure', /blood pressure|^(non invasive|arterial) blood pressure (systolic|diastolic|mean)$/i], ['weight', /^(daily weight|admission weight \(kg\)|admission weight \(lbs\.\)|body weight|weight)$/i], ['height', /^(height|height \(cm\)|body height)$/i], ['code status', /^code status$/i]];

async function patientOverview(args, ctx) {
  const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); const pt = chart.patient || p.patient; const locations = await ctx.locations().catch(() => new Map());
  const counts = countBy(chart.all.filter((r) => r.resourceType !== 'Patient'), (r) => kindOf(r));
  // The patient's own clock: the first and last clinical times anywhere in the chart.
  let first = null; let last = null; let lastImported = null; let firstImported = null; let firstLocal = null; let lastLocal = null; let localCount = 0;
  for (const r of chart.all) { if (r.resourceType === 'Patient') continue; const t = clinicalTime(r); if (t.epoch == null) continue; if (first == null || t.epoch < first.epoch) first = { ...t, ref: refOf(r) }; if (last == null || t.epoch > last.epoch) last = { ...t, ref: refOf(r) }; const imported = (r.meta?.profile || []).length > 0; if (imported) { if (lastImported == null || t.epoch > lastImported.epoch) lastImported = { ...t, ref: refOf(r) }; if (firstImported == null || t.epoch < firstImported.epoch) firstImported = { ...t, ref: refOf(r) }; } else { localCount += 1; if (lastLocal == null || t.epoch > lastLocal.epoch) lastLocal = { ...t, ref: refOf(r) }; if (firstLocal == null || t.epoch < firstLocal.epoch) firstLocal = { ...t, ref: refOf(r) }; } }
  const now = Date.now(); const shifted = lastImported && Math.abs(lastImported.epoch - now) > 5 * 366 * 864e5;
  const encs = chart.of('Encounter').map((e) => ({ e, s: epochOf(e.period?.start), x: epochOf(e.period?.end) })).sort((a, b) => (a.s ?? 0) - (b.s ?? 0));
  const perEnc = groupBy(chart.all.filter((r) => encounterOf(r) && r.resourceType !== 'Encounter'), (r) => encounterOf(r));
  const encounters = encs.map(({ e, s, x }) => ({
    ref: refOf(e), class: e.class?.code ?? null, class_display: e.class?.display ?? null, status: e.status, start: e.period?.start ?? null, end: e.period?.end ?? null, hours: hoursBetween(s, x),
    admit_source: labelOf(e.hospitalization?.admitSource), discharge_disposition: labelOf(e.hospitalization?.dischargeDisposition), service: labelOf(e.serviceType), priority: labelOf(e.priority), part_of: e.partOf?.reference ?? null,
    age_at_start: ageAt(pt.birthDate, e.period?.start),
    locations: (e.location || []).map((l) => ({ name: locations.get(l.location?.reference?.split('/')[1])?.name || l.location?.display || l.location?.reference || null, from: l.period?.start ?? null, to: l.period?.end ?? null })),
    records_filed_under_it: (perEnc.get(e.id) || []).length,
    identifiers: (e.identifier || []).map((i) => `${shortSystem(i.system)}:${i.value}`),
    not_documented: [...(!labelOf(e.hospitalization?.admitSource) ? ['admit source'] : []), ...(!e.reasonCode?.length ? ['reason for visit'] : []), ...(!e.participant?.length ? ['attending'] : []), ...(!e.period?.end && e.status === 'finished' ? ['end time'] : [])],
  }));
  const sameDay = groupBy(encounters.filter((e) => e.start), (e) => e.start.slice(0, 10)); const sameDayNote = [...sameDay.values()].filter((g) => g.length > 1).map((g) => `${g.length} encounters start on ${g[0].start.slice(0, 10)}: tell them apart by start time and class (${g.map((e) => `${e.class} ${e.start.slice(11, 16)}`).join(', ')}).`);

  // Allergies: three different states that the banner shows as one.
  const allergies = chart.of('AllergyIntolerance').filter((a) => !['entered-in-error'].includes(labelOf(a.verificationStatus)) && (codings(a.clinicalStatus)[0]?.code ?? 'active') === 'active');
  const nka = allergies.filter((a) => codings(a.code).some((c) => NKA_CODES.has(c.code))); const real = allergies.filter((a) => !nka.includes(a));
  const allergyState = real.length ? 'documented' : nka.length ? 'documented-none' : 'not-documented';
  // Problems: grouped, because imported encounter diagnoses repeat on every stay and mix code versions.
  const conds = chart.of('Condition'); const grouped = [...groupBy(conds, (c) => norm(labelOf(c.code))).values()].map((g) => ({ name: labelOf(g[0].code), times_recorded: g.length, codes: uniq(g.flatMap((c) => codings(c.code).map((k) => `${shortSystem(k.system)}|${k.code}`))), encounters: uniq(g.map((c) => encounterOf(c))).length, categories: uniq(g.flatMap(categoryCodes)), clinical_status: uniq(g.map((c) => labelOf(c.clinicalStatus))).join(',') || 'not recorded' })).sort((a, b) => b.times_recorded - a.times_recorded || String(a.name).localeCompare(String(b.name)));
  const plimit = intArg(args.problem_limit, 40, 1, 500);
  // Medications: orders by status; nothing here says what the patient takes today.
  const mr = chart.of('MedicationRequest'); const ms = chart.of('MedicationStatement');
  const obs = chart.of('Observation'); const latest = {};
  for (const o of obs) { const name = labelOf(o.code) || ''; const hint = VITAL_HINTS.find(([, re]) => re.test(name)); if (!hint) continue; const t = clinicalTime(o); if (t.epoch == null) continue; const k = `${hint[0]}|${name}`; if (!latest[k] || t.epoch > latest[k].epoch) latest[k] = { measure: hint[0], name, value: valueSummary(o), time: t.at, epoch: t.epoch, ref: refOf(o) }; }
  const measures = Object.values(latest).sort((a, b) => a.measure.localeCompare(b.measure) || b.epoch - a.epoch).map(({ epoch, ...m }) => m);
  const missingMeasures = VITAL_HINTS.map(([k]) => k).filter((k) => !measures.some((m) => m.measure === k));
  return {
    patient: { ...patientRow(pt), age_today_by_wall_clock: ageAt(pt.birthDate, new Date().toISOString()), age_at_latest_clinical_event: (lastImported || last) ? ageAt(pt.birthDate, (lastImported || last).at) : null, age_note: 'Use the age at the encounter you are reasoning about (encounters[].age_at_start). Age by the wall clock is meaningless for date-shifted patients.', data_source: (pt.extension || []).find((e) => /restricted-source/.test(e.url))?.valueString ?? null },
    branch: ctx.branch,
    time_frame: { earliest_imported_clinical_event: firstImported ? { time: firstImported.at, ref: firstImported.ref } : null, latest_imported_clinical_event: lastImported ? { time: lastImported.at, ref: lastImported.ref } : null, records_entered_in_this_platform: localCount ? { count: localCount, earliest: { time: firstLocal.at, ref: firstLocal.ref }, latest: { time: lastLocal.at, ref: lastLocal.ref }, clock: 'wall clock' } : { count: 0 }, wall_clock_now: new Date(now).toISOString(), date_shifted: Boolean(shifted), note: shifted ? 'This chart\'s clinical times are date-shifted. "Recent", "upcoming" and "last 36 hours" have no meaning against today\'s date: anchor on an encounter or on latest_imported_clinical_event. Records written through the platform (notes, orders, messages) carry wall-clock times.' : 'Clinical times in this chart are close to the wall clock.' },
    encounters: { total: encounters.length, open: encounters.filter((e) => ['in-progress', 'arrived', 'planned'].includes(e.status)).length, list: encounters, notes: sameDayNote },
    allergies: { state: allergyState, meaning: { documented: 'At least one active allergy is on file.', 'documented-none': 'A "no known allergy" entry is on file.', 'not-documented': 'Nothing is on file. This is NOT "no known allergies": allergy status was never recorded.' }[allergyState], list: real.map((a) => ({ ref: refOf(a), substance: labelOf(a.code), criticality: a.criticality ?? null, reactions: (a.reaction || []).flatMap((x) => (x.manifestation || []).map(labelOf)), recorded: a.recordedDate ?? null })) },
    problems: { state: conds.length ? 'documented' : 'not-documented', records: conds.length, distinct: grouped.length, code_systems: countBy(conds.flatMap((c) => codings(c.code)), (k) => shortSystem(k.system)), shown: Math.min(plimit, grouped.length), list: grouped.slice(0, plimit), note: conds.length ? 'These are diagnoses coded per encounter, repeated across stays and across ICD versions. None carries an onset date or a resolved flag: "active" cannot be read from this list.' : 'No diagnoses are on file. That is not the same as "no problems".' },
    medications: { orders: { total: mr.length, by_status: countBy(mr, (m) => m.status || 'none'), status_meaning: 'completed and stopped describe the ORDER (it ran its course or was discontinued), not whether doses were given. Use medication_ledger for doses.' }, home_medication_statements: { total: ms.length, names: uniq(ms.map(medName)).slice(0, 60), note: ms.length ? 'Recorded at emergency-department medication reconciliation; status is as asserted then.' : 'No home-medication list is on file (not the same as "takes no medications").' }, administrations: chart.of('MedicationAdministration').length, dispenses: chart.of('MedicationDispense').length },
    latest_measurements: { found: measures, not_documented: missingMeasures, note: 'Latest by clinical time anywhere in the chart; check the time before using a value.' },
    record_counts: counts,
    other: { notes: chart.of('DocumentReference').length, messages: chart.of('Communication').length, open_orders: chart.of('ServiceRequest').filter((s) => ['active', 'draft', 'on-hold'].includes(s.status)).length, immunizations: chart.of('Immunization').length ? chart.of('Immunization').length : 'not-documented', imaging_studies: chart.of('ImagingStudy').length, ecgs: chart.of('Observation').filter((o) => (o.component || []).some((c) => c.valueSampledData)).length, released_to_portal: chart.all.filter((r) => tagsOf(r).includes('released')).length, bedside_charting_rows: obs.filter(isBedside).length },
    see_also: ['coverage_summary for insurance', 'lab_series for results', 'medication_ledger for doses', 'imaging_studies and ecg_studies for studies'],
    sources: [source(pt)],
  };
}

export const tools = [
  {
    name: 'session_context', namespace: 'session', readOnly: true,
    title: 'Who you are, on which branch, on which clock',
    description: 'Returns the role and user this connection acts as, what that role may write, the branch (kind, fork time, whether writes are allowed) and a warning about the two clocks (date-shifted clinical time against wall-clock time). Call it first.',
    input: { type: 'object', properties: {} },
    removes: 'RC11, RC2. Role, branch and clock are implicit in the GUI. Practice frictions: S01 F18, S02 P3, S03 F14, S12 F14 (role switch per app); S14 F11, S20 F13 (one click leaves the branch); S16 F7, S17 F4, S17 F5 (links that silently bounce); S10 F4, S20 F6 (two clocks).',
    example: {},
    handler: sessionContext,
  },
  {
    name: 'patient_find', namespace: 'patient', readOnly: true,
    title: 'Find a patient by number',
    description: 'Looks a patient up by medical record number, record id or any other identifier. Exact matches are kept apart from partial ones and the number searched is reported, so a near-identical MRN is never taken by accident. With no query it lists patients by MRN.',
    input: { type: 'object', properties: { query: { type: 'string', description: 'MRN, Patient id or part of either.' }, limit: { type: 'integer', description: 'Default 25.' } } },
    removes: 'RC1, RC11. Patient pickers are unsorted 140-row dropdowns; the default list shows 10. Practice frictions: S08 F8, S14 F4, S15 F5, S17 F6 (wrong default patient), S01 F10, S14 F5 (context not carried).',
    example: { query: '<MRN>' },
    handler: patientFind,
  },
  {
    name: 'patient_overview', namespace: 'patient', readOnly: true,
    title: 'A chart overview that separates "none" from "not documented"',
    description: 'Demographics, the patient\'s own time frame (first and latest clinical event, whether the chart is date-shifted), every encounter with full start and end times, class, admit source, locations and age at that encounter, allergy state (documented, documented-none or not-documented), diagnoses grouped with duplicate counts and code systems, medication order counts by status with what the statuses mean, latest basic measurements, and record counts by kind.',
    input: { type: 'object', required: ['patient'], properties: { patient: { type: 'string', description: 'Patient id or MRN.' }, problem_limit: { type: 'integer', description: 'How many grouped diagnoses to list. Default 40.' } } },
    removes: 'RC2, RC7. The banner mixes clocks and shows absence as zero. Practice frictions: S09 F8, S11 F12, S12 F8, S13 F6, S13 F8, S20 F12 ("Current meds 0", three wordings for allergy status), S05 F9 (two same-day encounters without times), S11 F9, S13 F10 (60 duplicated problems, ICD-9 and ICD-10 mixed), S01 F19, S06 F11.',
    example: { patient: '<MRN>' },
    handler: patientOverview,
  },
];
