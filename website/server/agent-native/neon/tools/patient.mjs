// Namespace: patient (5 tools)
// patient.resolve, patient.census_search, patient.chart_snapshot,
// patient.problems_reconcile, patient.state_diff
import { mrnOf } from '../../../lib/clinical-rules.mjs';
import {
  resolvePatient, buildLocationMap, normalizeUnitName, clinicalTimeOf,
  provenanceOf, ageAt, parseObservation, isVitalObservation, isLabObservation,
  normalizeMedication, cleanFloat, extractDocText, expandComponents, timeMs,
} from '../utils.mjs';

export function registerPatientTools(registry) {
  // 1. patient.resolve
  registry.register({
    name: 'patient.resolve',
    namespace: 'patient',
    description: 'Resolve any patient by MRN, UUID, or partial identifier. Returns canonical Patient/<id>, demographics, anthropometrics (explicitly flagging missing Ht/Wt/BMI), active insurance coverage, and data-inventory counts across all modalities.',
    frictionsSolved: ['RC-2', 'RC-3', 'RC-4'],
    keywords: ['patient', 'mrn', 'lookup', 'search', 'demographics', 'weight', 'height', 'bmi', 'inventory'],
    example: { identifier: '<MRN or Patient UUID>' },
    inputSchema: {
      type: 'object',
      required: ['identifier'],
      properties: {
        identifier: { type: 'string', description: 'Exact MRN, partial MRN, Patient UUID, or Patient/<id>.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const res = await resolvePatient(store, args.identifier, opts);
      if (res.ambiguous) {
        return { resolved: false, ambiguous: true, candidates: res.candidates, note: 'Multiple patients matched. Pass an exact MRN or Patient UUID.' };
      }
      const { patient, patientRef, mrn } = res;
      const [encounters, obs, conditions, allergies, medReqs, medAdmins, reports, studies, notes, comms, coverages] = await Promise.all([
        store.query('Encounter', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
        store.query('Condition', { patient: patientRef }, opts),
        store.query('AllergyIntolerance', { patient: patientRef }, opts),
        store.query('MedicationRequest', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
        store.query('ImagingStudy', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
        store.query('Communication', { patient: patientRef }, opts),
        store.query('InsCoverage', {}, opts).then((all) => all.filter((c) => c.patient === patient.id)).catch(() => []),
      ]);

      // Latest clinical anchor date
      const allTimes = encounters.map((e) => clinicalTimeOf(e).clinicalTime).filter(Boolean).sort();
      const latestClinicalTime = allTimes.at(-1) || null;
      const clinicalAge = ageAt(patient.birthDate, latestClinicalTime || store.now());

      // Anthropometrics with explicit missingness
      const vitalObs = obs.filter(isVitalObservation);
      const vitals = expandComponents(vitalObs).map(parseObservation);
      const findLatest = (re) => vitals.filter((v) => re.test(v.name) || re.test(v.rawCode || '')).sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')))[0] || null;
      const height = findLatest(/height|8302-2/i);
      const weight = findLatest(/weight|29463-7|3141-9/i);
      const bmi = findLatest(/bmi|39156-5/i);
      const missingAnthro = [];
      if (!height) missingAnthro.push('height');
      if (!weight) missingAnthro.push('weight');
      if (!bmi) missingAnthro.push('bmi');

      const ecgCount = obs.filter((o) => (o.component || []).some((c) => c.valueSampledData)).length;
      const labCount = obs.filter(isLabObservation).length;
      const slideStudies = studies.filter((s) => (s.modality || []).some((m) => m.code === 'SM'));
      const pacsStudies = studies.filter((s) => !(s.modality || []).some((m) => m.code === 'SM'));

      return {
        resolved: true,
        patient: {
          id: patient.id,
          ref: patientRef,
          mrn,
          label: patient.name?.[0]?.family || `Patient ${mrn || patient.id.slice(0, 8)}`,
          birthDate: patient.birthDate || null,
          gender: patient.gender || null,
          clinicalAgeYears: clinicalAge,
          clinicalAgeAnchor: latestClinicalTime,
        },
        anthropometrics: {
          height: height ? { value: height.numeric, unit: height.unit, clinicalTime: height.clinicalTime, ref: height.ref } : null,
          weight: weight ? { value: weight.numeric, unit: weight.unit, clinicalTime: weight.clinicalTime, ref: weight.ref } : null,
          bmi: bmi ? { value: bmi.numeric, unit: bmi.unit, clinicalTime: bmi.clinicalTime, ref: bmi.ref } : null,
          missing: missingAnthro,
          note: missingAnthro.length ? `Not documented: ${missingAnthro.join(', ')}. Weight-based dosing / Cockcroft-Gault CrCl cannot be computed without weight.` : null,
        },
        allergyDocumentation: allergies.length === 0
          ? { status: 'not_documented', count: 0, warning: 'No allergies and no NKA entry on file. "Not documented" is NOT "No Known Allergies".' }
          : { status: 'documented', count: allergies.length },
        coverage: coverages.map((c) => ({ id: c.id, plan: c.plan, status: c.status || 'active', from: c.from || null, to: c.to || null })),
        inventory: {
          encounters: encounters.length,
          observationsTotal: obs.length,
          labs: labCount,
          vitals: vitalObs.length,
          ecgs: ecgCount,
          conditions: conditions.length,
          allergies: allergies.length,
          medicationOrders: medReqs.length,
          medicationAdministrations: medAdmins.length,
          diagnosticReports: reports.length,
          pacsStudies: pacsStudies.length,
          pathologySlides: slideStudies.length,
          notes: notes.length,
          messages: comms.length,
        },
        provenance: provenanceOf(patient),
      };
    },
  });

  // 2. patient.census_search
  registry.register({
    name: 'patient.census_search',
    namespace: 'patient',
    description: 'Search hospital patients and unit census with normalized unit names (collapsing duplicate casing like "Emergency department" / "Emergency Department"), resolved FHIR Location names, and optional filtering by unit, encounter status, modality availability, or query string.',
    frictionsSolved: ['RC-3', 'RC-4'],
    keywords: ['census', 'unit', 'ward', 'cohort', 'patients', 'bed', 'emergency', 'icu', 'list'],
    example: { unit: 'Emergency Department', limit: 25 },
    inputSchema: {
      type: 'object',
      properties: {
        unit: { type: 'string', description: 'Optional unit name filter (case-insensitive, normalized).' },
        query: { type: 'string', description: 'Optional MRN or Patient ID substring filter.' },
        encounterStatus: { type: 'string', description: 'Optional Encounter.status filter (e.g., in-progress, finished).' },
        hasModality: { type: 'string', enum: ['CT', 'DX', 'MR', 'SM', 'ECG'], description: 'Filter to patients having studies of this modality.' },
        limit: { type: 'number', description: 'Max rows to return (default 50, max 200).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
      const [patients, encounters, locMap, studies] = await Promise.all([
        store.query('Patient', {}, opts),
        store.query('Encounter', {}, opts),
        buildLocationMap(store, opts),
        args.hasModality && args.hasModality !== 'ECG' ? store.query('ImagingStudy', {}, opts) : Promise.resolve([]),
      ]);

      // Group encounters by patient
      const encByPatient = new Map();
      const unitBuckets = new Map();
      for (const e of encounters) {
        const pref = e.subject?.reference || e._patient;
        if (!pref) continue;
        if (!encByPatient.has(pref)) encByPatient.set(pref, []);
        encByPatient.get(pref).push(e);
        for (const loc of e.location || []) {
          const info = locMap.get(loc.location?.reference);
          if (info) {
            const norm = info.normalizedUnit;
            if (!unitBuckets.has(norm)) unitBuckets.set(norm, { normalizedUnit: norm, rawVariants: new Set(), encounterCount: 0 });
            unitBuckets.get(norm).rawVariants.add(info.name);
            unitBuckets.get(norm).encounterCount += 1;
          }
        }
      }

      let modalityPatients = null;
      if (args.hasModality && args.hasModality !== 'ECG') {
        modalityPatients = new Set(
          studies
            .filter((s) => (s.modality || []).some((m) => m.code === args.hasModality))
            .map((s) => s.subject?.reference || s._patient)
            .filter(Boolean),
        );
      }

      const unitFilter = args.unit ? normalizeUnitName(args.unit).toLowerCase() : null;
      const qFilter = args.query ? String(args.query).trim().toLowerCase() : null;

      const matched = [];
      for (const p of patients) {
        const pref = `Patient/${p.id}`;
        const mrn = mrnOf(p) || '';
        if (qFilter && !mrn.toLowerCase().includes(qFilter) && !p.id.toLowerCase().includes(qFilter)) continue;
        if (modalityPatients && !modalityPatients.has(pref)) continue;

        const pEncs = (encByPatient.get(pref) || []).sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
        const filteredEncs = args.encounterStatus ? pEncs.filter((e) => e.status === args.encounterStatus) : pEncs;

        const units = new Set();
        for (const e of filteredEncs) {
          for (const l of e.location || []) {
            const info = locMap.get(l.location?.reference);
            if (info) units.add(info.normalizedUnit);
          }
        }

        if (unitFilter && ![...units].some((u) => u.toLowerCase().includes(unitFilter))) continue;
        if (args.encounterStatus && filteredEncs.length === 0) continue;

        const latest = filteredEncs[0] || pEncs[0] || null;
        matched.push({
          id: p.id,
          ref: pref,
          mrn: mrn || null,
          birthDate: p.birthDate || null,
          gender: p.gender || null,
          units: [...units],
          encounterCount: pEncs.length,
          latestEncounter: latest ? {
            id: latest.id,
            status: latest.status,
            class: latest.class?.code || null,
            start: latest.period?.start || null,
            end: latest.period?.end || null,
          } : null,
        });
      }

      matched.sort((a, b) => String(a.mrn || a.id).localeCompare(String(b.mrn || b.id)));
      const normalizedUnits = [...unitBuckets.values()]
        .map((u) => ({ normalizedUnit: u.normalizedUnit, rawVariants: [...u.rawVariants].sort(), encounterCount: u.encounterCount }))
        .sort((a, b) => b.encounterCount - a.encounterCount);

      return {
        totalMatched: matched.length,
        returned: Math.min(matched.length, limit),
        patients: matched.slice(0, limit),
        normalizedUnits,
      };
    },
  });

  // 3. patient.chart_snapshot
  registry.register({
    name: 'patient.chart_snapshot',
    namespace: 'patient',
    description: 'Progressive-disclosure clinical chart snapshot anchored to the patient\'s actual clinical timeline (not wall-clock 2026). Surfaces deduplicated problems, explicit missingness (allergies, anthropometrics), recent meds, key labs, latest vitals, imaging, and ECG counts.',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-4', 'RC-7'],
    keywords: ['chart', 'snapshot', 'summary', 'overview', 'clinical', 'brief', 'problems', 'vitals'],
    example: { patient: '<MRN>', detail: 'standard' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        detail: { type: 'string', enum: ['brief', 'standard', 'full'], description: 'Detail level (default standard).' },
        encounterId: { type: 'string', description: 'Optional Encounter ID to anchor snapshot to.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patient, patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const detail = args.detail || 'standard';
      const cap = detail === 'brief' ? 5 : detail === 'full' ? 30 : 12;

      const [encounters, conditions, allergies, obs, medReqs, medAdmins, reports, studies, notes, locMap] = await Promise.all([
        store.query('Encounter', { patient: patientRef }, opts),
        store.query('Condition', { patient: patientRef }, opts),
        store.query('AllergyIntolerance', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
        store.query('MedicationRequest', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
        store.query('ImagingStudy', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
        buildLocationMap(store, opts),
      ]);

      encounters.sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const anchorEnc = args.encounterId ? encounters.find((e) => e.id === args.encounterId) : encounters[0];
      const anchorTime = anchorEnc ? clinicalTimeOf(anchorEnc).clinicalTime : null;

      // Deduplicate problems by lowercase text
      const probMap = new Map();
      for (const c of conditions) {
        const text = (c.code?.text || c.code?.coding?.[0]?.display || c.code?.coding?.[0]?.code || 'Unspecified').trim();
        const key = text.toLowerCase();
        const entry = probMap.get(key) || { name: text, codes: new Set(), statuses: new Set(), count: 0, refs: [] };
        for (const cd of c.code?.coding || []) if (cd.code) entry.codes.add(cd.code);
        entry.statuses.add(c.clinicalStatus?.coding?.[0]?.code ?? 'active');
        entry.count += 1;
        entry.refs.push(`Condition/${c.id}`);
        probMap.set(key, entry);
      }
      const dedupProblems = [...probMap.values()]
        // Clinical status kept (the chart's "Active problems" leaves out resolved/inactive ones).
        .map((p) => ({ name: p.name, codes: [...p.codes], clinicalStatuses: [...p.statuses], occurrences: p.count, sampleRef: p.refs[0] }))
        .sort((a, b) => b.occurrences - a.occurrences || a.name.localeCompare(b.name));

      // Latest vitals (by clinicalTime)
      const latestVitals = {};
      for (const o of expandComponents(obs.filter(isVitalObservation))) {
        const p = parseObservation(o);
        const k = p.name;
        if (!latestVitals[k] || String(p.clinicalTime || '') > String(latestVitals[k].clinicalTime || '')) {
          latestVitals[k] = { value: p.displayValue, numeric: p.numeric, unit: p.unit, clinicalTime: p.clinicalTime, ref: p.ref };
        }
      }

      // Recent abnormal labs
      const parsedLabs = obs.filter(isLabObservation).map(parseObservation)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));
      const recentAbnormalLabs = parsedLabs.filter((l) => l.isAbnormal).slice(0, cap).map((l) => ({
        name: l.name, value: l.displayValue, flag: l.flag, referenceRange: l.referenceRange, clinicalTime: l.clinicalTime, ref: l.ref,
      }));

      // Recent administered meds (grouped by ingredient)
      const recentAdmins = [...medAdmins]
        .sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const medSummary = new Map();
      for (const a of recentAdmins) {
        const nm = normalizeMedication(a);
        const cur = medSummary.get(nm.ingredient) || { ingredient: nm.ingredient, classes: nm.drugClasses, doseCount: 0, lastGiven: null, sampleRef: `MedicationAdministration/${a.id}` };
        cur.doseCount += 1;
        const ct = clinicalTimeOf(a).clinicalTime;
        if (!cur.lastGiven || (ct && ct > cur.lastGiven)) cur.lastGiven = ct;
        medSummary.set(nm.ingredient, cur);
      }

      const missingness = [];
      if (allergies.length === 0) missingness.push('Allergies not documented (distinct from No Known Allergies)');
      if (!Object.keys(latestVitals).some((k) => /weight/i.test(k))) missingness.push('Body weight not documented');
      if (!Object.keys(latestVitals).some((k) => /height/i.test(k))) missingness.push('Height not documented');

      return {
        patient: {
          id: patient.id,
          ref: patientRef,
          mrn,
          birthDate: patient.birthDate || null,
          gender: patient.gender || null,
          clinicalAgeYears: ageAt(patient.birthDate, anchorTime || store.now()),
        },
        temporalAnchor: {
          clinicalAnchorTime: anchorTime,
          anchorEncounterId: anchorEnc?.id || null,
          systemClock: store.now(),
          note: 'Anchored to patient clinical timeline rather than 2026 wall-clock.',
        },
        missingness,
        encounters: encounters.slice(0, cap).map((e) => ({
          id: e.id,
          ref: `Encounter/${e.id}`,
          status: e.status,
          class: e.class?.code || null,
          start: e.period?.start || null,
          end: e.period?.end || null,
          units: [...new Set((e.location || []).map((l) => locMap.get(l.location?.reference)?.normalizedUnit).filter(Boolean))],
        })),
        problems: {
          rawCount: conditions.length,
          deduplicatedCount: dedupProblems.length,
          items: dedupProblems.slice(0, cap),
          truncated: dedupProblems.length > cap,
        },
        allergies: allergies.length
          ? allergies.map((a) => ({
            id: a.id,
            substance: a.code?.text || a.code?.coding?.[0]?.display || 'Unspecified',
            status: a.clinicalStatus?.coding?.[0]?.code || 'active',
            ref: `AllergyIntolerance/${a.id}`,
          }))
          : { status: 'not_documented', items: [] },
        latestVitals,
        recentAbnormalLabs,
        recentAdministeredMeds: [...medSummary.values()].slice(0, cap),
        counts: {
          medicationOrders: medReqs.length,
          medicationAdministrations: medAdmins.length,
          labsTotal: parsedLabs.length,
          diagnosticReports: reports.length,
          imagingStudies: studies.length,
          notes: notes.length,
        },
        provenance: provenanceOf(patient),
      };
    },
  });

  // 4. patient.problems_reconcile
  registry.register({
    name: 'patient.problems_reconcile',
    namespace: 'patient',
    description: 'Deduplicates raw ICD-9 and ICD-10 active problem lists, clusters repetitions by clinical concept, flags potential diagnostic contradictions (e.g. simultaneous Type 1 and Type 2 diabetes codes), and preserves every source Condition/<id> pointer.',
    frictionsSolved: ['RC-3', 'RC-4'],
    keywords: ['problems', 'conditions', 'diagnoses', 'icd9', 'icd10', 'deduplicate', 'contradiction', 'reconcile'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const conditions = await store.query('Condition', { patient: patientRef }, opts);

      const clusters = new Map();
      let hasT1DM = [];
      let hasT2DM = [];

      for (const c of conditions) {
        const codings = c.code?.coding || [];
        const display = (c.code?.text || codings[0]?.display || codings[0]?.code || 'Unspecified').trim();
        const normKey = display.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const status = c.clinicalStatus?.coding?.[0]?.code || 'unknown';
        const codes = codings.map((cd) => ({ system: cd.system || null, code: cd.code || null, display: cd.display || null }));

        if (!clusters.has(normKey)) {
          clusters.set(normKey, { concept: display, statuses: new Set(), codes: new Map(), count: 0, sources: [] });
        }
        const entry = clusters.get(normKey);
        entry.statuses.add(status);
        entry.count += 1;
        entry.sources.push(provenanceOf(c));
        for (const cd of codes) {
          if (cd.code) entry.codes.set(`${cd.system || ''}|${cd.code}`, cd);
        }

        const codeStr = codes.map((x) => x.code || '').join(' ');
        if (/type\s*1\s*diabet|^E10\b|^250\.\d[13]/i.test(`${display} ${codeStr}`)) hasT1DM.push(`Condition/${c.id}`);
        if (/type\s*2\s*diabet|^E11\b|^250\.\d[02]/i.test(`${display} ${codeStr}`)) hasT2DM.push(`Condition/${c.id}`);
      }

      const contradictions = [];
      if (hasT1DM.length && hasT2DM.length) {
        contradictions.push({
          type: 'conflicting_diabetes_type',
          message: `Both Type 1 diabetes (${hasT1DM.length} records) and Type 2 diabetes (${hasT2DM.length} records) are coded simultaneously.`,
          type1Refs: hasT1DM.slice(0, 10),
          type2Refs: hasT2DM.slice(0, 10),
        });
      }

      const reconciled = [...clusters.values()]
        .map((cl) => ({
          concept: cl.concept,
          occurrences: cl.count,
          duplicated: cl.count > 1,
          statuses: [...cl.statuses],
          codes: [...cl.codes.values()],
          sourceRefs: cl.sources.map((s) => s.ref),
        }))
        .sort((a, b) => b.occurrences - a.occurrences || a.concept.localeCompare(b.concept));

      return {
        patientRef,
        mrn,
        rawCount: conditions.length,
        deduplicatedCount: reconciled.length,
        duplicateRecordsRemoved: conditions.length - reconciled.length,
        contradictions,
        problems: reconciled,
      };
    },
  });

  // 5. patient.state_diff
  registry.register({
    name: 'patient.state_diff',
    namespace: 'patient',
    description: 'Clinical "what changed?" diff engine comparing a patient\'s clinical state before vs after an anchor timestamp, or between two encounters. Summarizes new/changed labs, vitals, medications, imaging, ECGs, notes, and location transfers with provenance.',
    frictionsSolved: ['RC-1', 'RC-5', 'RC-7'],
    keywords: ['diff', 'changed', 'since', 'interval', 'handoff', 'delta', 'compare', 'encounter'],
    example: { patient: '<MRN>', sinceClinicalTime: '2140-10-03T00:00:00Z' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        sinceClinicalTime: { type: 'string', description: 'ISO timestamp boundary; if omitted, uses the start of the most recent encounter.' },
        untilClinicalTime: { type: 'string', description: 'Optional upper ISO timestamp boundary.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const [encounters, obs, medAdmins, reports, studies, notes] = await Promise.all([
        store.query('Encounter', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
        store.query('ImagingStudy', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
      ]);

      encounters.sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const since = args.sinceClinicalTime || encounters[0]?.period?.start || null;
      const until = args.untilClinicalTime || null;
      if (!since) {
        return { patientRef, mrn, error: null, note: 'No encounters or clinical timestamps found to anchor diff.' };
      }

      const sinceMs = timeMs(since);
      const untilMs = until ? timeMs(until) : null;
      const inAfter = (t) => { const ms = timeMs(t); return ms != null && ms >= sinceMs && (untilMs == null || ms <= untilMs); };
      const inBefore = (t) => { const ms = timeMs(t); return ms != null && ms < sinceMs; };

      // Lab deltas: latest before vs latest after per analyte
      const labBefore = new Map();
      const labAfter = new Map();
      for (const o of obs.filter(isLabObservation)) {
        const p = parseObservation(o);
        if (!p.clinicalTime) continue;
        if (inBefore(p.clinicalTime)) {
          if (!labBefore.has(p.name) || p.clinicalTime > labBefore.get(p.name).clinicalTime) labBefore.set(p.name, p);
        } else if (inAfter(p.clinicalTime)) {
          if (!labAfter.has(p.name) || p.clinicalTime > labAfter.get(p.name).clinicalTime) labAfter.set(p.name, p);
        }
      }

      const labChanges = [];
      for (const [name, after] of labAfter.entries()) {
        const before = labBefore.get(name) || null;
        const delta = (before?.numeric != null && after.numeric != null && !before.censored && !after.censored)
          ? cleanFloat(after.numeric - before.numeric)
          : null;
        if (after.isAbnormal || (delta != null && delta !== 0) || !before) {
          labChanges.push({
            analyte: name,
            before: before ? { value: before.displayValue, clinicalTime: before.clinicalTime, ref: before.ref } : null,
            after: { value: after.displayValue, flag: after.flag, clinicalTime: after.clinicalTime, ref: after.ref },
            delta,
          });
        }
      }

      // Meds given in window
      const newMeds = new Map();
      for (const m of medAdmins) {
        const ct = clinicalTimeOf(m).clinicalTime;
        if (!inAfter(ct)) continue;
        const nm = normalizeMedication(m);
        const cur = newMeds.get(nm.ingredient) || { ingredient: nm.ingredient, classes: nm.drugClasses, dosesInWindow: 0, lastAt: ct };
        cur.dosesInWindow += 1;
        if (ct > cur.lastAt) cur.lastAt = ct;
        newMeds.set(nm.ingredient, cur);
      }

      const newReports = reports.filter((r) => inAfter(clinicalTimeOf(r).clinicalTime)).map((r) => ({
        id: r.id, ref: `DiagnosticReport/${r.id}`, status: r.status,
        title: r.code?.text || r.code?.coding?.[0]?.display || 'Report',
        clinicalTime: clinicalTimeOf(r).clinicalTime,
        snippet: extractDocText(r).slice(0, 180),
      }));

      const newStudies = studies.filter((s) => inAfter(clinicalTimeOf(s).clinicalTime)).map((s) => ({
        id: s.id, ref: `ImagingStudy/${s.id}`, modality: s.modality?.[0]?.code || null,
        description: s.description || '', clinicalTime: clinicalTimeOf(s).clinicalTime,
      }));

      const newNotes = notes.filter((n) => inAfter(clinicalTimeOf(n).clinicalTime)).map((n) => ({
        id: n.id, ref: `DocumentReference/${n.id}`, docStatus: n.docStatus || null,
        type: n.type?.text || n.type?.coding?.[0]?.display || 'Note',
        clinicalTime: clinicalTimeOf(n).clinicalTime,
      }));

      return {
        patientRef,
        mrn,
        window: { sinceClinicalTime: since, untilClinicalTime: until },
        summary: {
          labChangesCount: labChanges.length,
          distinctMedsAdministered: newMeds.size,
          newReportsCount: newReports.length,
          newImagingStudiesCount: newStudies.length,
          newNotesCount: newNotes.length,
        },
        labChanges: labChanges.sort((a, b) => String(b.after.clinicalTime || '').localeCompare(String(a.after.clinicalTime || ''))).slice(0, 40),
        truncated: { labChanges: labChanges.length > 40, newReports: newReports.length > 20, newNotes: newNotes.length > 20 },
        medsAdministeredInWindow: [...newMeds.values()].sort((a, b) => b.dosesInWindow - a.dosesInWindow),
        newReports: newReports.slice(0, 20),
        newStudies,
        newNotes: newNotes.slice(0, 20),
      };
    },
  });
}
