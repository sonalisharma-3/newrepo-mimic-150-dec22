// patient_*, encounter_*, problems_*: who is this patient, what does the record hold, how do the visits chain together.
import { ToolError, clocks, codings, conceptText, ctMs, ctIso, endTime, ms, refOf, src, HOUR, DAY, round, shortSystem, idFromRef, localDate } from '../core/util.mjs';
import { mrnOf, mimicIdOf } from '../core/data.mjs';
import { points, seriesByName, vitalKind, NOISE, ageAt } from '../core/clinical.mjs';

export async function loadPatient(env, q) {
  const p = await env.data.resolvePatient(q);
  return { patient: p, pid: p.id, pref: `Patient/${p.id}` };
}

export async function allergyStatus(env, pid) {
  const rows = await env.data.forPatient('AllergyIntolerance', pid);
  const active = rows.filter((a) => (a.verificationStatus?.coding?.[0]?.code ?? 'confirmed') !== 'entered-in-error');
  const nka = active.filter((a) => codings(a.code).some((c) => ['716186003', '409137002', '428607008'].includes(c.code)) || /no known/i.test(conceptText(a.code) || ''));
  if (!active.length) return { status: 'not-documented', note: 'No allergy record and no "no known allergies" entry. This is NOT the same as NKDA.', items: [] };
  if (nka.length === active.length) return { status: 'no-known-allergies', items: nka.map((a) => ({ text: conceptText(a.code), ...src(a) })) };
  return { status: 'documented', items: active.filter((a) => !nka.includes(a)).map((a) => ({ substance: conceptText(a.code), criticality: a.criticality ?? null, reactions: (a.reaction || []).flatMap((r) => (r.manifestation || []).map(conceptText)), clinicalStatus: a.clinicalStatus?.coding?.[0]?.code ?? null, ...src(a) })) };
}

async function inventory(env, pid) {
  const db = env.store.sql;
  const branches = env.branch === 'main' ? ['main'] : ['main', env.branch];
  const rows = await db.all(`SELECT resource_type AS t, COUNT(DISTINCT id) AS n FROM resource_versions WHERE patient = ? AND branch IN (${branches.map(() => '?').join(',')}) AND internal = 0 GROUP BY resource_type`, [`Patient/${pid}`, ...branches]);
  return Object.fromEntries(rows.filter((r) => !['AuditEvent', 'TraceStep'].includes(r.t)).map((r) => [r.t, Number(r.n)]).sort((a, b) => b[1] - a[1]));
}

export function encounterView(e, locNames) {
  const start = e.period?.start ?? null; const end = e.period?.end ?? null;
  const losH = start && end ? (ms(end) - ms(start)) / HOUR : null;
  const midnights = start && end ? Math.max(0, Math.round((Date.parse(`${localDate(end)}T00:00:00Z`) - Date.parse(`${localDate(start)}T00:00:00Z`)) / DAY)) : null;
  return {
    id: e.id, ref: `Encounter/${e.id}`, class: e.class?.code ?? null, classDisplay: e.class?.display ?? null, status: e.status ?? null,
    start, end: end ?? null, endStatus: end ? 'documented' : 'ongoing-or-not-documented', lengthOfStayHours: losH != null ? round(losH, 1) : null, midnightsCrossed: midnights,
    type: (e.type || []).map(conceptText).filter(Boolean), service: conceptText(e.serviceType) ?? null, priority: conceptText(e.priority) ?? null,
    admitSource: conceptText(e.hospitalization?.admitSource) ?? null, dischargeDisposition: conceptText(e.hospitalization?.dischargeDisposition) ?? null,
    partOf: e.partOf?.reference ?? null, reason: (e.reasonCode || []).map(conceptText).filter(Boolean),
    locations: (e.location || []).map((l) => ({ name: locNames.get(l.location?.reference) ?? l.location?.display ?? null, ref: l.location?.reference ?? null, start: l.period?.start ?? null, end: l.period?.end ?? null, status: l.status ?? null }))
      .sort((a, b) => (ms(a.start) ?? 0) - (ms(b.start) ?? 0)),
    identifier: (e.identifier || []).map((i) => `${shortSystem(i.system)}|${i.value}`),
    missing: ['type', 'reasonCode', 'participant'].filter((k) => !e[k]?.length),
    versionId: e.meta?.versionId ?? null,
  };
}

/** Group a condition list into code families with descriptions; collapse duplicates. */
export function consolidateProblems(conds) {
  const fam = new Map();
  for (const c of conds) {
    const cod = codings(c.code)[0] || {};
    const sys = cod.system || ''; const code = String(cod.code || conceptText(c.code) || '?');
    const scheme = /icd9/i.test(sys) ? 'ICD-9-CM' : /icd10/i.test(sys) ? 'ICD-10-CM' : /snomed/i.test(sys) ? 'SNOMED CT' : shortSystem(sys) || 'text';
    const key = `${scheme}|${code}`;
    if (!fam.has(key)) fam.set(key, { code, scheme, display: cod.display || conceptText(c.code) || null, count: 0, encounters: new Set(), first: null, last: null, categories: new Set(), sources: [] });
    const f = fam.get(key); f.count += 1; if (c.encounter?.reference) f.encounters.add(c.encounter.reference);
    for (const cat of codings(c.category)) f.categories.add(cat.code);
    const t = ctIso(c) || c._recordedAt; if (t) { if (!f.first || t < f.first) f.first = t; if (!f.last || t > f.last) f.last = t; }
    if (f.sources.length < 3) f.sources.push(refOf(c));
    if (!f.display && cod.display) f.display = cod.display;
  }
  const out = [...fam.values()].map((f) => ({ ...f, encounters: f.encounters.size, categories: [...f.categories], chapter: f.code.slice(0, 3) }));
  return out.sort((a, b) => b.count - a.count || String(b.last).localeCompare(String(a.last)));
}

export default [
  {
    name: 'patient_resolve', title: 'Resolve a patient from any identifier',
    description: 'MRN, MIMIC subject id, FHIR id or MRN prefix -> patient(s) with a record inventory (counts per type), the data epoch (first/last clinical event; date-shifted years are normal), age at the epoch and allergy documentation status (not-documented is not NKDA).',
    input: { patient: { type: 'string', description: 'MRN (e.g. <MRN>), MIMIC subject id, Patient id, Patient/<id>, or a 4+ character MRN prefix' }, list: { type: 'boolean', description: 'Return all candidates for a prefix instead of requiring a unique match' } },
    required: ['patient'], rootCauses: ['RC7', 'RC1', 'RC2', 'RC6'], frictions: ['S01 F1', 'S08 F7', 'S13 F6', 'S13 P1', 'S12 F8'],
    example: { patient: '<MRN>' },
    async handler(a, env) {
      const list = a.list ? await env.data.resolvePatient(a.patient, { allowMany: true }) : [await env.data.resolvePatient(a.patient)];
      if (!list.length) throw new ToolError(`No patient matches "${a.patient}"`, { code: 'not-found', status: 404 });
      const out = [];
      for (const p of list.slice(0, 25)) {
        const epoch = await env.data.epochOf(p.id);
        const age = ageAt(p.birthDate, epoch.last);
        out.push({
          id: p.id, ref: `Patient/${p.id}`, mrn: mrnOf(p), mimicSubjectId: mimicIdOf(p), gender: p.gender ?? null, birthDate: p.birthDate ?? null,
          deceased: p.deceasedDateTime ?? p.deceasedBoolean ?? null,
          epoch: { ...epoch, note: 'Clinical dates are de-identified (shifted years). "Latest" means the latest event in this record, not the system date.' },
          ageAtLatestEvent: age, inventory: list.length === 1 ? await inventory(env, p.id) : undefined, allergies: list.length === 1 ? await allergyStatus(env, p.id) : undefined,
          ...src(p),
        });
      }
      return { matches: out, count: list.length, ...(list.length === 1 ? { _patientRef: `Patient/${list[0].id}` } : {}) };
    },
  },
  {
    name: 'encounter_list', title: 'Encounters with ED-to-inpatient chains and per-visit record counts',
    description: 'All encounters ordered by real start time with class, admit source, priority, service, discharge disposition, location names (never raw ids), length of stay, midnights crossed, ED->admission chains (partOf / overlap), and counts of labs, administrations, orders, notes and imaging inside each visit window.',
    input: { patient: { type: 'string' }, classes: { type: 'array', items: { type: 'string' }, description: 'Filter by class code, e.g. ["ACUTE","EMER","OBSENC","AMB","SS","IMP"]' }, withCounts: { type: 'boolean', description: 'Count records inside each encounter window (default true)' } },
    required: ['patient'], rootCauses: ['RC3', 'RC5', 'RC2', 'RC6', 'RC11'], frictions: ['S06 F5', 'S16 F2', 'S16 F3', 'S16 F6', 'S16 P2', 'S05 E6'],
    example: { patient: '<MRN>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const locNames = await env.data.locationNames();
      let encs = (await env.data.encounters(pid)).map((e) => encounterView(e, locNames));
      if (a.classes?.length) encs = encs.filter((e) => a.classes.includes(e.class));
      encs.sort((x, y) => (ms(x.start) ?? 0) - (ms(y.start) ?? 0));
      // Chains: explicit partOf, or an emergency visit that overlaps / ends within 6 h of an admission's start.
      const chains = [];
      for (const e of encs) {
        if (e.partOf) chains.push({ from: e.ref, to: e.partOf, basis: 'partOf' });
        if (['EMER', 'OBSENC', 'AMB'].includes(e.class)) {
          const adm = encs.find((x) => x !== e && ['ACUTE', 'IMP', 'SS'].includes(x.class) && ms(x.start) != null && ms(e.start) != null && ms(x.start) >= ms(e.start) && ms(x.start) - (ms(e.end) ?? ms(e.start)) <= 6 * HOUR);
          if (adm && !chains.some((c) => c.from === e.ref && c.to === adm.ref)) chains.push({ from: e.ref, to: adm.ref, basis: 'time-overlap', gapHours: round(((ms(adm.start) - (ms(e.end) ?? ms(e.start))) / HOUR), 1), edArrival: e.locations[0]?.start ?? e.start, admitted: adm.start });
        }
      }
      if (a.withCounts !== false) {
        const sets = {
          labs: await env.data.labs(pid), administrations: await env.data.forPatient('MedicationAdministration', pid), medicationOrders: await env.data.forPatient('MedicationRequest', pid),
          notes: await env.data.forPatient('DocumentReference', pid), imaging: await env.data.forPatient('ImagingStudy', pid), procedures: await env.data.forPatient('Procedure', pid),
        };
        for (const e of encs) {
          const lo = ms(e.start); const hi = ms(e.end) ?? (lo != null ? lo + DAY : null);
          e.counts = {};
          for (const [k, rows] of Object.entries(sets)) {
            e.counts[k] = rows.filter((r) => { const linked = (r.encounter?.reference || r.context?.reference) === e.ref; if (linked) return true; const t = ctMs(r); return lo != null && t != null && t >= lo && t <= hi; }).length;
          }
        }
      }
      return { patient: pref, total: encs.length, encounters: encs, chains, note: 'Counts include records linked to the encounter or whose clinical time falls inside its period.', _patientRef: pref };
    },
  },
  {
    name: 'problems_consolidate', title: 'Problem list grouped, deduplicated and labelled by code system',
    description: 'Conditions grouped by code (ICD-9-CM vs ICD-10-CM vs SNOMED labelled), duplicates collapsed with counts, number of encounters, first/last dates and descriptions; optional text filter.',
    input: { patient: { type: 'string' }, filter: { type: 'string', description: 'Keep problems whose code or description contains this text' }, limit: { type: 'integer' } },
    required: ['patient'], rootCauses: ['RC5', 'RC1'], frictions: ['S11 F11', 'S17 E6'],
    example: { patient: '<MRN>', filter: 'kidney' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      let fam = consolidateProblems(await env.data.forPatient('Condition', pid));
      const total = fam.reduce((s, f) => s + f.count, 0);
      if (a.filter) { const f = a.filter.toLowerCase(); fam = fam.filter((x) => `${x.code} ${x.display}`.toLowerCase().includes(f)); }
      const schemes = fam.reduce((m, f) => ({ ...m, [f.scheme]: (m[f.scheme] || 0) + 1 }), {});
      return { patient: pref, conditionRecords: total, distinctProblems: fam.length, schemes, mixedCodeSystems: Object.keys(schemes).length > 1, problems: fam.slice(0, a.limit || 200), ...(fam.length > (a.limit || 200) ? { truncated: { total: fam.length, shown: a.limit || 200, hint: 'Raise limit or use filter.' } } : {}), _patientRef: pref };
    },
  },
  {
    name: 'patient_snapshot', title: 'One-call chart summary with explicit missingness',
    description: 'Demographics, encounters, deduplicated problems, allergy status, recent medications, latest vitals, key labs with flags, imaging/ECG/notes counts and latest items, coverage. clinicalAsOf filters everything to what had happened by that clinical time (true clinical time travel). Each section lists what is missing.',
    input: { patient: { type: 'string' }, clinicalAsOf: { type: 'string', description: 'ISO time: only events with clinical time at or before this' }, labs: { type: 'array', items: { type: 'string' }, description: 'Extra analyte names to include' } },
    required: ['patient'], rootCauses: ['RC1', 'RC2', 'RC6', 'RC3'], frictions: ['S06 F2', 'S08 F9', 'S12 F10', 'S11 F11', 'S13 P1'],
    example: { patient: '<MRN>' },
    async handler(a, env) {
      const { patient, pid, pref } = await loadPatient(env, a.patient);
      const cap = a.clinicalAsOf ? ms(a.clinicalAsOf) : null;
      if (a.clinicalAsOf && cap == null) throw new ToolError('clinicalAsOf must be an ISO date/time');
      const upto = (rows) => (cap == null ? rows : rows.filter((r) => { const t = ctMs(r); return t == null ? false : t <= cap; }));
      const epoch = await env.data.epochOf(pid);
      const locNames = await env.data.locationNames();
      const encs = upto(await env.data.encounters(pid)).map((e) => encounterView(e, locNames)).sort((x, y) => (ms(y.start) ?? 0) - (ms(x.start) ?? 0));
      const problems = consolidateProblems(upto(await env.data.forPatient('Condition', pid)));
      const idx = await env.data.medIndex();
      const orders = upto(await env.data.forPatient('MedicationRequest', pid));
      const orderById = new Map(orders.map((o) => [o.id, o]));
      const admins = upto(await env.data.forPatient('MedicationAdministration', pid));
      const ref = cap ?? ms(epoch.last) ?? Date.now();
      const recentOrders = orders.filter((o) => ctMs(o) != null && ref - ctMs(o) <= 7 * DAY).map((o) => ({ ...env.data.medNameOf(o, idx, null), status: o.status, authoredOn: o.authoredOn ?? null, source: refOf(o) }));
      const medNames = new Map();
      for (const ad of admins) { const n = env.data.medNameOf(ad, idx, orderById).name || 'unknown'; const t = ctIso(ad); const m = medNames.get(n) || { name: n, administrations: 0, last: null }; m.administrations += 1; if (!m.last || t > m.last) m.last = t; medNames.set(n, m); }
      const labPts = upto(await env.data.labs(pid)).flatMap((o) => points(o)).filter((p) => !NOISE(p.name));
      const labSeries = seriesByName(labPts);
      const KEY = ['Creatinine', 'Urea Nitrogen', 'Sodium', 'Potassium', 'Bicarbonate', 'Glucose', 'Hemoglobin', 'White Blood Cells', 'Platelet Count', 'Lactate', 'Troponin T', 'INR(PT)', ...(a.labs || [])];
      const keyLabs = [];
      for (const k of KEY) { const s = [...labSeries.entries()].find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1]; if (s?.length) { const l = s[s.length - 1]; keyLabs.push({ name: l.name, value: l.value, text: l.value == null ? l.text : undefined, unit: l.unit, flag: l.flag, at: l.clinicalTime, n: s.length, source: l.source }); } }
      const abnormalAll = [...labSeries.values()].map((s) => s[s.length - 1]).filter((l) => l.flag && !['N', 'normal'].includes(l.flag));
      const abnormalLatest = abnormalAll.slice(0, 30).map((l) => ({ name: l.name, value: l.value ?? l.text, unit: l.unit, flag: l.flag, at: l.clinicalTime, source: l.source }));
      const vit = upto(await env.data.vitals(pid)).flatMap((o) => points(o));
      const latestVitals = {};
      for (const p of vit) { const k = vitalKind(p.name); if (!k || p.value == null) continue; if (!latestVitals[k] || p.clinicalTime > latestVitals[k].at) latestVitals[k] = { value: p.value, unit: p.unit, at: p.clinicalTime, name: p.name, source: p.source }; }
      const imaging = upto(await env.data.forPatient('ImagingStudy', pid));
      const reports = upto(await env.data.forPatient('DiagnosticReport', pid));
      const ecgs = upto(await env.data.ecgs(pid));
      const notes = upto(await env.data.forPatient('DocumentReference', pid));
      const coverage = (await env.data.query('InsCoverage')).filter((c) => c.patient === pid);
      const missing = [];
      if (!encs.length) missing.push('encounters'); if (!problems.length) missing.push('problems'); if (!Object.keys(latestVitals).length) missing.push('vitals');
      if (!latestVitals.weightKg && !latestVitals.weightLb) missing.push('weight (needed for weight-based dosing and Cockcroft-Gault)');
      if (!labPts.length) missing.push('laboratory results'); if (!coverage.length) missing.push('insurance coverage');
      const allergies = await allergyStatus(env, pid); if (allergies.status === 'not-documented') missing.push('allergy documentation (not the same as NKDA)');
      return {
        patient: { id: pid, ref: pref, mrn: mrnOf(patient), gender: patient.gender ?? null, birthDate: patient.birthDate ?? null, ageAtReference: ageAt(patient.birthDate, new Date(ref).toISOString()) },
        reference: { clinicalAsOf: a.clinicalAsOf ?? null, epoch, basis: cap != null ? 'clinicalAsOf' : 'latest event in this record' },
        encounters: { total: encs.length, latest: encs.slice(0, 5) },
        problems: { distinct: problems.length, top: problems.slice(0, 15).map((p) => ({ code: p.code, scheme: p.scheme, display: p.display, count: p.count, last: p.last })) },
        allergies,
        medications: { orders: orders.length, ordersLast7DaysOfRecord: recentOrders.slice(0, 30), ordersLast7DaysTotal: recentOrders.length, administeredDrugs: [...medNames.values()].sort((x, y) => String(y.last).localeCompare(String(x.last))).slice(0, 30), administeredDrugsTotal: medNames.size, ...(recentOrders.length > 30 || medNames.size > 30 ? { note: 'Lists capped at 30; meds_reconcile / meds_administrations give everything.' } : {}) },
        vitals: latestVitals,
        labs: { results: labPts.length, analytes: labSeries.size, key: keyLabs, abnormalLatest, abnormalLatestTotal: abnormalAll.length, ...(abnormalAll.length > 30 ? { abnormalLatestNote: 'First 30 shown; labs_abnormal_scan lists all.' } : {}) },
        imaging: { studies: imaging.length, latest: imaging.sort((x, y) => (ctMs(y) ?? 0) - (ctMs(x) ?? 0)).slice(0, 3).map((s) => ({ id: s.id, at: s.started ?? null, modality: s.modality?.[0]?.code ?? null, description: s.description ?? null })) },
        reports: { total: reports.length, radiology: reports.filter((r) => r.imagingStudy?.length).length },
        ecgs: { total: ecgs.length, latest: ecgs.sort((x, y) => (ctMs(y) ?? 0) - (ctMs(x) ?? 0)).slice(0, 2).map((o) => ({ id: o.id, at: ctIso(o), statement: o.valueString ?? null })) },
        notes: { total: notes.length, unsigned: notes.filter((d) => (d.docStatus ?? 'preliminary') === 'preliminary').length },
        coverage: coverage.map((c) => ({ plan: c.plan, planName: c.planName, order: c.order, status: c.status, memberId: c.memberId })),
        missing,
        _patientRef: pref,
      };
    },
  },
];
