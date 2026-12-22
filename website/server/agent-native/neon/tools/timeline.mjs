// Namespace: timeline (4 tools)
// timeline.compile, timeline.med_response, timeline.encounter_movements, timeline.shift_handoff
import { scoreNews2 } from '../../../lib/news2.mjs';
import { isEcgObservation, measurementsOf } from '../../../lib/ecg.mjs';
import {
  resolvePatient, buildLocationMap, clinicalTimeOf, provenanceOf,
  parseObservation, isLabObservation, isVitalObservation, normalizeMedication,
  extractDose, extractDocText, cleanFloat, expandComponents, lifecycleOf, OPEN_ORDER,
} from '../utils.mjs';

export function registerTimelineTools(registry) {
  // 6. timeline.compile
  registry.register({
    name: 'timeline.compile',
    namespace: 'timeline',
    description: 'Unified multi-source clinical timeline compiler merging encounters, labs, vitals, meds ordered, MAR administrations, imaging, ECGs, procedures, notes, and messages with explicit dual clocks (clinicalTime vs recordedAt) and optional anchor-event windowing (±hours around any resource or timestamp).',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-5'],
    keywords: ['timeline', 'chronology', 'events', 'window', 'anchor', 'dual-clock', 'history', 'sequence'],
    example: { patient: '<MRN>', windowHours: 24, limit: 80 },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        anchorTime: { type: 'string', description: 'Optional ISO clinicalTime to center window around.' },
        anchorRef: { type: 'string', description: 'Optional FHIR reference (e.g. ImagingStudy/<id>, Observation/<id>) to center window around.' },
        windowHours: { type: 'number', description: '± hours around anchor (default 48 when anchor is provided).' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
        domains: {
          type: 'array',
          items: { type: 'string', enum: ['encounters', 'labs', 'vitals', 'meds_ordered', 'meds_given', 'imaging', 'ecg', 'procedures', 'notes', 'reports', 'messages'] },
          description: 'Subset of domains to include (default all).',
        },
        limit: { type: 'number', description: 'Max events returned (default 100, max 400).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const want = new Set(args.domains?.length ? args.domains : ['encounters', 'labs', 'vitals', 'meds_ordered', 'meds_given', 'imaging', 'ecg', 'procedures', 'notes', 'reports', 'messages']);
      const limit = Math.min(400, Math.max(1, Number(args.limit) || 100));

      let anchorTime = args.anchorTime || null;
      if (!anchorTime && args.anchorRef) {
        const [rt, id] = String(args.anchorRef).split('/');
        if (rt && id) {
          const target = await store.get(rt, id, opts);
          if (target) anchorTime = clinicalTimeOf(target).clinicalTime;
        }
      }

      let fromMs = args.from ? Date.parse(args.from) : null;
      let toMs = args.to ? Date.parse(args.to) : null;
      if (anchorTime && !Number.isNaN(Date.parse(anchorTime))) {
        const h = Number(args.windowHours) || 48;
        const aMs = Date.parse(anchorTime);
        if (fromMs == null) fromMs = aMs - h * 3600 * 1000;
        if (toMs == null) toMs = aMs + h * 3600 * 1000;
      }

      const inRange = (iso) => {
        if (!iso) return fromMs == null && toMs == null;
        const ms = Date.parse(iso);
        if (Number.isNaN(ms)) return false;
        if (fromMs != null && ms < fromMs) return false;
        if (toMs != null && ms > toMs) return false;
        return true;
      };

      const needObs = want.has('labs') || want.has('vitals') || want.has('ecg');
      const [encounters, obs, medReqs, medAdmins, studies, procs, notes, reports, comms] = await Promise.all([
        want.has('encounters') ? store.query('Encounter', { patient: patientRef }, opts) : [],
        needObs ? store.query('Observation', { patient: patientRef }, opts) : [],
        want.has('meds_ordered') ? store.query('MedicationRequest', { patient: patientRef }, opts) : [],
        want.has('meds_given') ? store.query('MedicationAdministration', { patient: patientRef }, opts) : [],
        want.has('imaging') ? store.query('ImagingStudy', { patient: patientRef }, opts) : [],
        want.has('procedures') ? store.query('Procedure', { patient: patientRef }, opts) : [],
        want.has('notes') ? store.query('DocumentReference', { patient: patientRef }, opts) : [],
        want.has('reports') ? store.query('DiagnosticReport', { patient: patientRef }, opts) : [],
        want.has('messages') ? store.query('Communication', { patient: patientRef }, opts) : [],
      ]);

      const events = [];
      const push = (domain, doc, summary, extra = {}) => {
        const clocks = clinicalTimeOf(doc);
        if (!inRange(clocks.clinicalTime)) return;
        events.push({
          clinicalTime: clocks.clinicalTime,
          recordedAt: clocks.recordedAt,
          domain,
          summary,
          ...extra,
          provenance: provenanceOf(doc),
        });
      };

      for (const e of encounters) push('encounters', e, `${e.class?.code || 'Encounter'} (${e.status})`, { end: e.period?.end || null });
      for (const o of obs) {
        if (want.has('ecg') && isEcgObservation(o)) {
          const m = measurementsOf(o);
          push('ecg', o, `12-lead ECG (HR ${m.rate ?? '—'}, QTc ${m.qtc ?? '—'})`, { measurements: m });
        } else if (want.has('vitals') && isVitalObservation(o)) {
          const p = parseObservation(o);
          push('vitals', o, `${p.name}: ${p.displayValue}`, { flag: p.flag });
        } else if (want.has('labs') && isLabObservation(o)) {
          const p = parseObservation(o);
          push('labs', o, `${p.name}: ${p.displayValue}${p.flag ? ` [${p.flag}]` : ''}`, { flag: p.flag, referenceRange: p.referenceRange });
        }
      }
      for (const m of medReqs) {
        const nm = normalizeMedication(m);
        push('meds_ordered', m, `Order: ${nm.displayName} (${m.status})`, { ingredient: nm.ingredient });
      }
      for (const a of medAdmins) {
        const nm = normalizeMedication(a);
        const d = extractDose(a);
        push('meds_given', a, `Given: ${nm.displayName}${d.value != null ? ` ${d.value} ${d.unit || ''}` : ''}`.trim(), { ingredient: nm.ingredient, route: d.route || 'not_documented' });
      }
      for (const s of studies) push('imaging', s, `${s.modality?.[0]?.code || 'IMG'}: ${s.description || s.id}`, { instances: s.numberOfInstances ?? 0 });
      for (const p of procs) push('procedures', p, `Procedure: ${p.code?.text || p.code?.coding?.[0]?.display || 'Unnamed'} (${p.status})`);
      for (const n of notes) push('notes', n, `Note: ${n.type?.text || n.type?.coding?.[0]?.display || 'Clinical note'} (${n.docStatus || n.status})`);
      for (const r of reports) push('reports', r, `Report: ${r.code?.text || r.code?.coding?.[0]?.display || 'Report'} (${r.status})`, { snippet: extractDocText(r).slice(0, 120) });
      for (const c of comms) push('messages', c, `Message: ${c.topic?.text || 'Portal message'}`, { sender: c.sender?.reference || null });

      events.sort((a, b) => String(a.clinicalTime || '').localeCompare(String(b.clinicalTime || '')));
      const truncated = events.length > limit;
      return {
        patientRef,
        mrn,
        anchor: anchorTime ? { anchorTime, anchorRef: args.anchorRef || null, windowHours: Number(args.windowHours) || 48 } : null,
        totalMatched: events.length,
        returned: Math.min(events.length, limit),
        truncated,
        events: events.slice(0, limit),
      };
    },
  });

  // 7. timeline.med_response
  registry.register({
    name: 'timeline.med_response',
    namespace: 'timeline',
    description: 'Pharmacodynamic / physiologic response correlator: pairs every administered dose of a medication or drug class with pre-dose baseline and post-dose vitals or lab measurements within configurable windows, computing deltas and flagging missing monitoring.',
    frictionsSolved: ['RC-1', 'RC-5'],
    keywords: ['response', 'correlate', 'pharmacodynamic', 'med', 'vital', 'lab', 'before', 'after', 'delta', 'dose'],
    example: { patient: '<MRN>', medication: 'Metoprolol', targetMetric: 'Heart rate', postWindowHours: 6 },
    inputSchema: {
      type: 'object',
      required: ['patient', 'medication', 'targetMetric'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        medication: { type: 'string', description: 'Medication name, local code, or drug class (e.g. Metoprolol, opioid, Heparin, Insulin).' },
        targetMetric: { type: 'string', description: 'Vital sign or lab name substring (e.g. Heart rate, Systolic, Creatinine, Glucose, Potassium).' },
        preWindowHours: { type: 'number', description: 'Hours before dose to search for baseline (default 4).' },
        postWindowHours: { type: 'number', description: 'Hours after dose to search for response (default 6).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const medQuery = String(args.medication).toLowerCase();
      const metricQuery = String(args.targetMetric).toLowerCase();
      const preMs = (Number(args.preWindowHours) || 4) * 3600 * 1000;
      const postMs = (Number(args.postWindowHours) || 6) * 3600 * 1000;

      const [admins, obs] = await Promise.all([
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
      ]);

      const matchingDoses = admins
        .map((a) => ({ doc: a, norm: normalizeMedication(a), dose: extractDose(a), clocks: clinicalTimeOf(a) }))
        .filter((x) => {
          const hay = `${x.norm.rawName} ${x.norm.displayName} ${x.norm.ingredient} ${x.norm.drugClasses.join(' ')}`.toLowerCase();
          return hay.includes(medQuery) && x.clocks.clinicalTime;
        })
        .sort((a, b) => a.clocks.clinicalTime.localeCompare(b.clocks.clinicalTime));

      const metrics = expandComponents(obs)
        .map(parseObservation)
        .filter((p) => p.clinicalTime && p.numeric != null && !p.censored && `${p.name} ${p.rawCode || ''}`.toLowerCase().includes(metricQuery))
        .sort((a, b) => a.clinicalTime.localeCompare(b.clinicalTime));

      const pairs = matchingDoses.map((d) => {
        const t0 = Date.parse(d.clocks.clinicalTime);
        const pre = metrics.filter((m) => { const t = Date.parse(m.clinicalTime); return t <= t0 && t >= t0 - preMs; }).at(-1) || null;
        const postList = metrics.filter((m) => { const t = Date.parse(m.clinicalTime); return t > t0 && t <= t0 + postMs; });
        const postMin = postList.length ? postList.reduce((a, b) => (b.numeric < a.numeric ? b : a)) : null;
        const postMax = postList.length ? postList.reduce((a, b) => (b.numeric > a.numeric ? b : a)) : null;
        const postFirst = postList[0] || null;
        return {
          doseTime: d.clocks.clinicalTime,
          medication: d.norm.displayName,
          dose: d.dose.value != null ? `${d.dose.value} ${d.dose.unit || ''}`.trim() : 'not_documented',
          route: d.dose.route || 'not_documented',
          doseRef: `MedicationAdministration/${d.doc.id}`,
          preBaseline: pre ? { value: pre.numeric, unit: pre.unit, clinicalTime: pre.clinicalTime, minutesBefore: Math.round((t0 - Date.parse(pre.clinicalTime)) / 60000), ref: pre.ref } : null,
          postObservationsCount: postList.length,
          postFirst: postFirst ? { value: postFirst.numeric, unit: postFirst.unit, clinicalTime: postFirst.clinicalTime, minutesAfter: Math.round((Date.parse(postFirst.clinicalTime) - t0) / 60000), deltaFromPre: pre ? cleanFloat(postFirst.numeric - pre.numeric) : null, ref: postFirst.ref } : null,
          postNadir: postMin ? { value: postMin.numeric, unit: postMin.unit, clinicalTime: postMin.clinicalTime, deltaFromPre: pre ? cleanFloat(postMin.numeric - pre.numeric) : null, ref: postMin.ref } : null,
          postPeak: postMax ? { value: postMax.numeric, unit: postMax.unit, clinicalTime: postMax.clinicalTime, deltaFromPre: pre ? cleanFloat(postMax.numeric - pre.numeric) : null, ref: postMax.ref } : null,
          monitoringGap: !pre || !postList.length ? [!pre ? 'no_pre_dose_baseline' : null, !postList.length ? 'no_post_dose_measurement' : null].filter(Boolean) : [],
        };
      });

      return {
        patientRef,
        mrn,
        medicationQuery: args.medication,
        targetMetricQuery: args.targetMetric,
        windows: { preWindowHours: preMs / 3600000, postWindowHours: postMs / 3600000 },
        dosesFound: pairs.length,
        totalMetricPointsInChart: metrics.length,
        pairs,
        clinicalDisclaimer: 'Temporal correlation only; clinical causality requires physician/pharmacist judgment.',
      };
    },
  });

  // 8. timeline.encounter_movements
  registry.register({
    name: 'timeline.encounter_movements',
    namespace: 'timeline',
    description: 'Resolves raw FHIR Location/<uuid> encounter movements into human-readable unit/room/bed hierarchies, calculates exact length of stay (hours and midnights) per stay/unit, and flags overlapping or anomalous encounter windows.',
    frictionsSolved: ['RC-1', 'RC-4'],
    keywords: ['encounter', 'movements', 'location', 'transfer', 'bed', 'unit', 'los', 'midnight', 'admission', 'ed'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        encounterId: { type: 'string', description: 'Optional Encounter ID to inspect specifically.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const [encounters, locMap] = await Promise.all([
        store.query('Encounter', { patient: patientRef }, opts),
        buildLocationMap(store, opts),
      ]);

      const filtered = args.encounterId ? encounters.filter((e) => e.id === args.encounterId) : encounters;
      filtered.sort((a, b) => String(a.period?.start || '').localeCompare(String(b.period?.start || '')));

      const midnightsBetween = (s, e) => {
        if (!s || !e) return null;
        const d1 = new Date(s.slice(0, 10) + 'T00:00:00Z');
        const d2 = new Date(e.slice(0, 10) + 'T00:00:00Z');
        return Math.max(0, Math.round((d2 - d1) / 86400000));
      };

      const rows = filtered.map((e) => {
        const start = e.period?.start || null;
        const end = e.period?.end || null;
        const hours = start && end ? cleanFloat((Date.parse(end) - Date.parse(start)) / 3600000) : null;
        const movements = (e.location || []).map((l) => {
          const ref = l.location?.reference || null;
          const resolved = ref ? locMap.get(ref) : null;
          const ms = l.period?.start || null;
          const me = l.period?.end || null;
          const mHours = ms && me ? cleanFloat((Date.parse(me) - Date.parse(ms)) / 3600000) : null;
          const anomaly = [];
          if (start && ms && ms < start) anomaly.push('movement_starts_before_encounter');
          if (end && me && me > end) anomaly.push('movement_ends_after_encounter');
          return {
            locationRef: ref,
            unitName: resolved?.normalizedUnit || l.location?.display || 'Unresolved location',
            fullPath: resolved?.fullPath || l.location?.display || ref,
            physicalType: resolved?.physicalType || null,
            status: l.status || null,
            start: ms,
            end: me,
            durationHours: mHours,
            anomalies: anomaly,
          };
        });
        const hadEd = e.class?.code === 'EMER'
          || movements.some((m) => /emergency|\bed\b/i.test(`${m.unitName} ${m.fullPath}`))
          || (e.hospitalization?.admitSource?.text || '').toLowerCase().includes('emergency');

        return {
          id: e.id,
          ref: `Encounter/${e.id}`,
          status: e.status,
          class: e.class?.code || null,
          type: e.type?.[0]?.text || e.type?.[0]?.coding?.[0]?.display || null,
          admitSource: e.hospitalization?.admitSource?.text || e.hospitalization?.admitSource?.coding?.[0]?.display || null,
          emergencyPathwayDetected: hadEd,
          start,
          end,
          durationHours: hours,
          midnights: midnightsBetween(start, end),
          movements,
          provenance: provenanceOf(e),
        };
      });

      // Detect overlapping encounters
      const overlaps = [];
      for (let i = 0; i < rows.length; i += 1) {
        for (let j = i + 1; j < rows.length; j += 1) {
          const a = rows[i]; const b = rows[j];
          if (a.start && a.end && b.start && b.end && a.start < b.end && b.start < a.end) {
            overlaps.push({ encounterA: a.id, classA: a.class, encounterB: b.id, classB: b.class, note: 'Overlapping encounter periods detected.' });
          }
        }
      }

      return { patientRef, mrn, encounterCount: rows.length, overlaps, encounters: rows };
    },
  });

  // 9. timeline.shift_handoff
  registry.register({
    name: 'timeline.shift_handoff',
    namespace: 'timeline',
    description: 'Compiles a structured clinical shift handoff for a patient (latest vitals + RCP NEWS2 with explicit incompleteness reporting, recent abnormal labs, high-alert medications given, pending orders, unsigned draft notes, and unacknowledged critical results).',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-4'],
    keywords: ['handoff', 'signout', 'shift', 'news2', 'vitals', 'critical', 'unsigned', 'pending'],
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
      const [obs, medAdmins, serviceReqs, notes] = await Promise.all([
        store.query('Observation', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('ServiceRequest', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
      ]);

      // Latest vitals for NEWS2
      // Vitals as the chart lists them: MIMIC "Routine Vital Signs" included and BP panels split into SBP/DBP.
      const vitals = expandComponents(obs.filter(isVitalObservation)).map(parseObservation)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));
      // Alarm-limit items (MIMIC "Heart rate Alarm - High") are settings, not measurements.
      const latestMatch = (re) => vitals.find((v) => re.test(`${v.name} ${v.rawCode || ''}`) && !/alarm/i.test(v.name) && v.numeric != null) || null;
      const rr = latestMatch(/respirat|9279-1/i);
      // MIMIC names SpO2 "O2 saturation pulseoxymetry".
      const spo2 = latestMatch(/spo2|o2 sat|oxygen saturation|59408-5|2708-6/i);
      const sbp = latestMatch(/systolic|8480-6/i);
      // \bpulse\b: a bare /pulse/ matched "O2 saturation pulseoxymetry" and reported SpO2 as heart rate.
      const hr = latestMatch(/heart rate|\bpulse\b|8867-4/i);
      const temp = latestMatch(/temperature|8310-5/i);
      // NEWS2 scores temperature in Celsius; MIMIC also charts "Temperature Fahrenheit".
      const isF = temp && (/fahrenheit/i.test(temp.name) || /^(°?F|degF|\[degF\])$/i.test(String(temp.unit || '').trim()) || temp.numeric > 50);
      const tempC = temp ? (isF ? cleanFloat(((temp.numeric - 32) * 5) / 9) : temp.numeric) : undefined;
      const news2 = scoreNews2({
        respirationRate: rr?.numeric,
        spo2: spo2?.numeric,
        supplementalOxygen: undefined,
        systolic: sbp?.numeric,
        pulse: hr?.numeric,
        consciousness: undefined,
        temperature: tempC,
      });

      const unackCriticals = obs.map(parseObservation).filter((p) => p.isCritical && !p.acknowledged).slice(0, 20);
      const abnormalLabs = obs.filter(isLabObservation).map(parseObservation)
        .filter((p) => p.isAbnormal)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')))
        .slice(0, 15);

      const highAlertAdmins = medAdmins
        .map((a) => ({ norm: normalizeMedication(a), dose: extractDose(a), ct: clinicalTimeOf(a).clinicalTime, id: a.id }))
        .filter((x) => x.norm.drugClasses.some((c) => ['opioids', 'anticoagulants', 'insulins', 'electrolytes'].includes(c)))
        .sort((a, b) => String(b.ct || '').localeCompare(String(a.ct || '')))
        .slice(0, 15);

      // Open orders by the chart's rule (lifecycle in draft / active / results-received / report-signed), not status === 'active' only.
      const activeOrders = serviceReqs.filter((s) => OPEN_ORDER.includes(lifecycleOf(s))).map((s) => ({
        id: s.id, code: s.code?.text || s.code?.coding?.[0]?.display || 'Order', status: lifecycleOf(s), priority: s.priority || 'routine', authoredOn: s.authoredOn || null,
      }));
      const unsignedNotes = notes.filter((n) => lifecycleOf(n) === 'preliminary' && n.status !== 'entered-in-error').map((n) => ({
        id: n.id, type: n.type?.text || n.type?.coding?.[0]?.display || 'Note', date: n.date || n._recordedAt,
      }));

      return {
        patientRef,
        mrn,
        latestVitals: {
          respirationRate: rr ? { value: rr.numeric, unit: rr.unit, clinicalTime: rr.clinicalTime } : null,
          spo2: spo2 ? { value: spo2.numeric, unit: spo2.unit, clinicalTime: spo2.clinicalTime } : null,
          systolicBP: sbp ? { value: sbp.numeric, unit: sbp.unit, clinicalTime: sbp.clinicalTime } : null,
          heartRate: hr ? { value: hr.numeric, unit: hr.unit, clinicalTime: hr.clinicalTime } : null,
          temperature: temp ? { value: temp.numeric, unit: temp.unit, celsiusUsedForNews2: tempC, clinicalTime: temp.clinicalTime } : null,
        },
        news2,
        unacknowledgedCriticals: unackCriticals,
        recentAbnormalLabs: abnormalLabs,
        recentHighAlertMeds: highAlertAdmins,
        activePendingOrders: activeOrders,
        unsignedDraftNotes: unsignedNotes,
      };
    },
  });
}
