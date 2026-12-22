// Namespace: ecg (4 tools)
// ecg.list_and_triage, ecg.analyze_intervals, ecg.compare_serial, ecg.render_strip
import {
  isEcgObservation, isEcgReport, isEcgMachineReport, measurementsOf,
  machineExtraOf, leadComponents, leadMillivolts, detectRate,
} from '../../../lib/ecg.mjs';
import { HttpError } from '../../../lib/http.mjs';
import {
  resolvePatient, clinicalTimeOf, provenanceOf, cleanFloat,
  parseObservation, isLabObservation,
} from '../utils.mjs';
import { renderEcgStripSvg } from '../render.mjs';

function computeMultiFormulaQtc(qtMs, hrBpm, rrMs) {
  if (qtMs == null || qtMs <= 0) return { available: false, reason: 'QT interval not documented' };
  const rrSec = rrMs && rrMs > 0 ? rrMs / 1000 : (hrBpm && hrBpm > 0 ? 60 / hrBpm : null);
  const hr = hrBpm && hrBpm > 0 ? hrBpm : (rrSec ? 60 / rrSec : null);
  if (!rrSec || !hr) return { available: false, reason: 'Neither RR interval nor Heart Rate documented' };
  return {
    available: true,
    inputs: { qtMs: cleanFloat(qtMs), hrBpm: cleanFloat(hr), rrSec: cleanFloat(rrSec) },
    bazettMs: Math.round(qtMs / Math.sqrt(rrSec)),
    fridericiaMs: Math.round(qtMs / Math.cbrt(rrSec)),
    framinghamMs: Math.round(qtMs + 154 * (1 - rrSec)),
    hodgesMs: Math.round(qtMs + 1.75 * (hr - 60)),
    tachycardiaNote: hr > 100 ? 'HR > 100 bpm: Bazett overcorrects QTc; Fridericia/Framingham are generally preferred.' : null,
  };
}

export function registerEcgTools(registry) {
  // 25. ecg.list_and_triage
  registry.register({
    name: 'ecg.list_and_triage',
    namespace: 'ecg',
    description: 'Complete patient ECG inventory combining ECG recordings, machine statements, and physician reads. Resolves the Unread vs "final" contradiction, surfaces critical machine alerts (e.g. STEMI warnings) directly in the list, and pairs contemporaneous Troponin labs.',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-4', 'RC-6'],
    keywords: ['ecg', 'ekg', 'stemi', 'rhythm', 'triage', 'unread', 'troponin', 'cardiology'],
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

      const [obs, reports] = await Promise.all([
        store.query('Observation', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
      ]);

      const ecgObs = obs.filter((o) => isEcgObservation(o) && o.status !== 'cancelled' && o.status !== 'entered-in-error')
        .sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const physReports = reports.filter(isEcgReport);
      const machReports = reports.filter(isEcgMachineReport);
      const troponins = obs.filter(isLabObservation).map(parseObservation).filter((l) => /troponin/i.test(l.name));

      const ecgs = ecgObs.map((o) => {
        const ct = clinicalTimeOf(o).clinicalTime;
        const phys = physReports.find((r) => (r.result || []).some((x) => x.reference === `Observation/${o.id}`)) || null;
        const mach = machReports.find((r) => (r.result || []).some((x) => x.reference === `Observation/${o.id}`)) || null;
        const statements = mach ? String(mach.conclusion || '').split('\n').filter(Boolean) : [];
        const criticalMachineAlert = statements.some((s) => /\*\*\*|st elevation|stemi|acute mi|ventricular tachycardia|vfib|complete heart block/i.test(s));
        const meas = measurementsOf(o);
        const extra = machineExtraOf(o);
        const nearTrop = ct ? troponins.filter((t) => t.clinicalTime && Math.abs(Date.parse(t.clinicalTime) - Date.parse(ct)) <= 24 * 3600 * 1000) : [];

        return {
          id: o.id,
          ref: `Observation/${o.id}`,
          clinicalTime: ct,
          measurements: meas,
          extraMetrics: extra,
          qtcMultiFormula: computeMultiFormulaQtc(meas.qt, meas.rate, extra.rr),
          physicianReadStatus: phys ? phys.status : 'unread',
          physicianReportId: phys?.id || null,
          physicianInterpretation: phys?.conclusion || null,
          machineStatements: statements,
          criticalMachineAlert,
          statusClarification: !phys && mach
            ? 'Machine report exists (status=final), but NO physician over-read exists yet (physicianReadStatus=unread).'
            : null,
          nearbyTroponinsWithin24h: nearTrop.map((t) => ({ value: t.displayValue, flag: t.flag, clinicalTime: t.clinicalTime, ref: t.ref })),
          provenance: provenanceOf(o),
        };
      });

      return {
        patientRef,
        mrn,
        totalEcgs: ecgs.length,
        unreadCount: ecgs.filter((e) => e.physicianReadStatus === 'unread').length,
        criticalAlertCount: ecgs.filter((e) => e.criticalMachineAlert).length,
        ecgs,
      };
    },
  });

  // 26. ecg.analyze_intervals
  registry.register({
    name: 'ecg.analyze_intervals',
    namespace: 'ecg',
    description: 'Deep 12-lead ECG waveform & interval analyzer: computes multi-formula QTc (Bazett, Fridericia, Framingham, Hodges), R-peak rate verification from raw lead II samples, per-lead voltage/amplitude stats, preserves RR/P-axis/T-axis, and flags interval thresholds.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['ecg', 'qtc', 'bazett', 'fridericia', 'framingham', 'hodges', 'waveform', 'interval', 'axis', 'lead'],
    example: { ecgId: '<Observation ID>' },
    inputSchema: {
      type: 'object',
      required: ['ecgId'],
      properties: {
        ecgId: { type: 'string', description: 'ECG Observation ID.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.ecgId).replace(/^Observation\//, '');
      const o = await store.get('Observation', id, opts);
      if (!o || !isEcgObservation(o)) throw new HttpError(404, `ECG Observation/${id} not found`);

      const meas = measurementsOf(o);
      const extra = machineExtraOf(o);
      const qtc = computeMultiFormulaQtc(meas.qt, meas.rate, extra.rr);
      const rPeakRate = detectRate(o);

      const leadStats = leadComponents(o).map((c) => {
        const mv = leadMillivolts(c);
        const min = mv.length ? Math.min(...mv) : null;
        const max = mv.length ? Math.max(...mv) : null;
        const rms = mv.length ? Math.sqrt(mv.reduce((s, v) => s + v * v, 0) / mv.length) : null;
        return {
          lead: c.code?.coding?.[0]?.display || c.code?.coding?.[0]?.code || 'Lead',
          samples: mv.length,
          periodMs: c.valueSampledData?.period || null,
          durationSec: mv.length && c.valueSampledData?.period ? cleanFloat((mv.length * c.valueSampledData.period) / 1000) : null,
          minMv: min != null ? cleanFloat(min) : null,
          maxMv: max != null ? cleanFloat(max) : null,
          peakToPeakMv: min != null && max != null ? cleanFloat(max - min) : null,
          rmsMv: rms != null ? cleanFloat(rms) : null,
        };
      });

      const flags = [];
      if (meas.rate != null && meas.rate > 100) flags.push(`Tachycardia (HR ${meas.rate} bpm)`);
      if (meas.rate != null && meas.rate < 50) flags.push(`Bradycardia (HR ${meas.rate} bpm)`);
      if (meas.qrs != null && meas.qrs >= 120) flags.push(`Wide QRS (${meas.qrs} ms >= 120 ms)`);
      if (meas.pr != null && meas.pr > 200) flags.push(`Prolonged PR (${meas.pr} ms > 200 ms)`);
      if (qtc.available && qtc.fridericiaMs >= 470) flags.push(`Prolonged QTcF (${qtc.fridericiaMs} ms)`);
      if (qtc.available && qtc.bazettMs >= 500) flags.push(`Marked QTcB prolongation (${qtc.bazettMs} ms >= 500 ms)`);

      const reports = await store.query('DiagnosticReport', { patient: o._patient || o.subject?.reference }, opts);
      const mach = reports.find((r) => isEcgMachineReport(r) && (r.result || []).some((x) => x.reference === `Observation/${o.id}`)) || null;
      const phys = reports.find((r) => isEcgReport(r) && (r.result || []).some((x) => x.reference === `Observation/${o.id}`)) || null;

      return {
        id: o.id,
        ref: `Observation/${o.id}`,
        clinicalTime: clinicalTimeOf(o).clinicalTime,
        measurements: meas,
        extraMetrics: extra,
        waveformDetectedRateBpm: rPeakRate,
        qtcMultiFormula: qtc,
        thresholdFlags: flags,
        machineStatements: mach ? String(mach.conclusion || '').split('\n').filter(Boolean) : [],
        physicianReport: phys ? { id: phys.id, status: phys.status, conclusion: phys.conclusion || '', issued: phys.issued || null } : null,
        leadStats,
        provenance: provenanceOf(o),
      };
    },
  });

  // 27. ecg.compare_serial
  registry.register({
    name: 'ecg.compare_serial',
    namespace: 'ecg',
    description: 'Arbitrary-baseline serial ECG diff engine: compares ANY two ECGs (not just immediately preceding), computes numeric deltas (HR, PR, QRS, QT, QTc across all 4 formulas, Axis), and diffs machine statements into new, resolved, and persistent findings.',
    frictionsSolved: ['RC-5'],
    keywords: ['ecg', 'compare', 'serial', 'prior', 'baseline', 'delta', 'diff', 'qtc'],
    example: { currentEcgId: '<Observation ID>', baselineEcgId: '<Prior Observation ID>' },
    inputSchema: {
      type: 'object',
      required: ['currentEcgId'],
      properties: {
        currentEcgId: { type: 'string', description: 'Target/current ECG Observation ID.' },
        baselineEcgId: { type: 'string', description: 'Optional arbitrary baseline ECG Observation ID (if omitted, selects immediately preceding ECG).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const currId = String(args.currentEcgId).replace(/^Observation\//, '');
      const curr = await store.get('Observation', currId, opts);
      if (!curr || !isEcgObservation(curr)) throw new HttpError(404, `ECG Observation/${currId} not found`);

      let base = null;
      if (args.baselineEcgId) {
        const bId = String(args.baselineEcgId).replace(/^Observation\//, '');
        base = await store.get('Observation', bId, opts);
        if (!base || !isEcgObservation(base)) throw new HttpError(404, `Baseline ECG Observation/${bId} not found`);
      } else {
        const all = (await store.query('Observation', { patient: curr._patient || curr.subject?.reference }, opts))
          .filter((o) => isEcgObservation(o) && o.id !== curr.id && String(clinicalTimeOf(o).clinicalTime || '') < String(clinicalTimeOf(curr).clinicalTime || ''))
          .sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
        base = all[0] || null;
      }

      if (!base) {
        return { currentEcgId: curr.id, baselineEcgId: null, note: 'No prior ECG exists for this patient.' };
      }

      const mCurr = measurementsOf(curr);
      const mBase = measurementsOf(base);
      const eCurr = machineExtraOf(curr);
      const eBase = machineExtraOf(base);
      const qCurr = computeMultiFormulaQtc(mCurr.qt, mCurr.rate, eCurr.rr);
      const qBase = computeMultiFormulaQtc(mBase.qt, mBase.rate, eBase.rr);

      const diffNum = (a, b) => (a != null && b != null ? cleanFloat(a - b) : null);
      const deltas = {
        rateBpm: diffNum(mCurr.rate, mBase.rate),
        prMs: diffNum(mCurr.pr, mBase.pr),
        qrsMs: diffNum(mCurr.qrs, mBase.qrs),
        qtMs: diffNum(mCurr.qt, mBase.qt),
        qtcReportedMs: diffNum(mCurr.qtc, mBase.qtc),
        qtcBazettMs: qCurr.available && qBase.available ? diffNum(qCurr.bazettMs, qBase.bazettMs) : null,
        qtcFridericiaMs: qCurr.available && qBase.available ? diffNum(qCurr.fridericiaMs, qBase.fridericiaMs) : null,
        qtcFraminghamMs: qCurr.available && qBase.available ? diffNum(qCurr.framinghamMs, qBase.framinghamMs) : null,
        qtcHodgesMs: qCurr.available && qBase.available ? diffNum(qCurr.hodgesMs, qBase.hodgesMs) : null,
        axisDeg: diffNum(mCurr.axis, mBase.axis),
      };

      const reports = await store.query('DiagnosticReport', { patient: curr._patient || curr.subject?.reference }, opts);
      const stmtOf = (id) => {
        const m = reports.find((r) => isEcgMachineReport(r) && (r.result || []).some((x) => x.reference === `Observation/${id}`));
        return m ? String(m.conclusion || '').split('\n').map((s) => s.trim()).filter(Boolean) : [];
      };
      const sCurr = stmtOf(curr.id);
      const sBase = stmtOf(base.id);
      const baseSet = new Set(sBase.map((s) => s.toLowerCase()));
      const currSet = new Set(sCurr.map((s) => s.toLowerCase()));

      const tCurr = clinicalTimeOf(curr).clinicalTime;
      const tBase = clinicalTimeOf(base).clinicalTime;
      const elapsedHours = tCurr && tBase ? cleanFloat((Date.parse(tCurr) - Date.parse(tBase)) / 3600000) : null;

      return {
        baseline: { id: base.id, ref: `Observation/${base.id}`, clinicalTime: tBase, measurements: mBase, extra: eBase, qtc: qBase },
        current: { id: curr.id, ref: `Observation/${curr.id}`, clinicalTime: tCurr, measurements: mCurr, extra: eCurr, qtc: qCurr },
        elapsedHours,
        deltas,
        statementDiff: {
          newInCurrent: sCurr.filter((s) => !baseSet.has(s.toLowerCase())),
          resolvedFromBaseline: sBase.filter((s) => !currSet.has(s.toLowerCase())),
          persistent: sCurr.filter((s) => baseSet.has(s.toLowerCase())),
        },
      };
    },
  });

  // 28. ecg.render_strip
  registry.register({
    name: 'ecg.render_strip',
    namespace: 'ecg',
    description: 'Server-rendered calibrated 12-lead (or selected-lead) ECG SVG strip on standard 25 mm/s, 10 mm/mV paper, with optional prior-ECG overlay and measurement header. Returns inline SVG + /agent-native/render/ecg/:id URL.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['ecg', 'render', 'svg', 'strip', 'waveform', 'visual', 'trace'],
    example: { ecgId: '<Observation ID>', leads: ['I', 'II', 'V1', 'V2', 'V5'] },
    inputSchema: {
      type: 'object',
      required: ['ecgId'],
      properties: {
        ecgId: { type: 'string', description: 'ECG Observation ID.' },
        priorEcgId: { type: 'string', description: 'Optional prior ECG Observation ID to overlay in translucent blue.' },
        leads: { type: 'array', items: { type: 'string' }, description: 'Optional subset of lead names (default all 12 leads).' },
        includeSvg: { type: 'boolean', description: 'Include raw SVG string (default true).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.ecgId).replace(/^Observation\//, '');
      const o = await store.get('Observation', id, opts);
      if (!o || !isEcgObservation(o)) throw new HttpError(404, `ECG Observation/${id} not found`);
      const prior = args.priorEcgId ? await store.get('Observation', String(args.priorEcgId).replace(/^Observation\//, ''), opts) : null;

      const svg = renderEcgStripSvg(o, { priorObs: prior && isEcgObservation(prior) ? prior : null, leads: args.leads });
      const renderUrl = `/agent-native/render/ecg/${o.id}?branch=${encodeURIComponent(ctx.branch)}${prior ? `&prior=${encodeURIComponent(prior.id)}` : ''}`;
      return {
        ecgId: o.id,
        priorEcgId: prior?.id || null,
        renderUrl,
        measurements: measurementsOf(o),
        svg: args.includeSvg !== false ? svg : undefined,
      };
    },
  });
}
