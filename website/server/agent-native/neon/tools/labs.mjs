// Namespace: labs (4 tools)
// labs.query, labs.trend_analyze, labs.panel_grid, labs.renal_hepatic_profile
import {
  resolvePatient, parseObservation, isLabObservation, isVitalObservation,
  clinicalTimeOf, ageAt, cleanFloat, MIMIC_LAB_TO_LOINC, normalizeMedication, inWindow, expandComponents,
} from '../utils.mjs';

const PANEL_DEFINITIONS = {
  BMP: ['Sodium', 'Potassium', 'Chloride', 'Bicarbonate', 'Carbon dioxide', 'Urea Nitrogen', 'BUN', 'Creatinine', 'Glucose', 'Calcium'],
  CMP: ['Sodium', 'Potassium', 'Chloride', 'Bicarbonate', 'Carbon dioxide', 'Urea Nitrogen', 'BUN', 'Creatinine', 'Glucose', 'Calcium', 'Albumin', 'Total Protein', 'Protein, Total', 'Bilirubin, Total', 'Alkaline Phosphatase', 'AST', 'ALT', 'Asparate', 'Alanine'],
  HEPATIC: ['AST', 'ALT', 'Asparate', 'Alanine', 'Alkaline Phosphatase', 'Bilirubin, Total', 'Bilirubin, Direct', 'Albumin', 'Total Protein', 'Protein, Total', 'INR', 'GGT', 'Gamma Glutamyltransferase'],
  CBC: ['White Blood Cells', 'WBC', 'Hemoglobin', 'Hematocrit', 'Platelet', 'Red Blood Cells', 'MCV'],
  CARDIAC: ['Troponin', 'BNP', 'NTproBNP', 'CK-MB', 'Creatine Kinase'],
  COAGS: ['INR', 'PT', 'PTT', 'Fibrinogen', 'D-Dimer'],
  RENAL: ['Creatinine', 'Urea Nitrogen', 'BUN', 'Estimated GFR', 'eGFR', 'Potassium', 'Bicarbonate', 'Phosphate', 'Magnesium'],
  SEPSIS: ['Lactate', 'White Blood Cells', 'Procalcitonin', 'Bilirubin, Total', 'Creatinine', 'Platelet'],
};

export function registerLabTools(registry) {
  // 10. labs.query
  registry.register({
    name: 'labs.query',
    namespace: 'labs',
    description: 'Zero-truncation full-chart laboratory search by analyte name/regex, LOINC, or MIMIC item ID, date range, or abnormal flag. Preserves exact HH:MM:SS timestamps, reference ranges, units, and qualitative/censored string values (e.g. "<0.01", MDRD text — never "undefined"), distinguishing MIMIC item IDs from true LOINC codes.',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-3', 'RC-4'],
    keywords: ['labs', 'laboratory', 'analyte', 'troponin', 'creatinine', 'ast', 'alt', 'egfr', 'search', 'censored'],
    example: { patient: '<MRN>', analyte: 'Creatinine', limit: 50 },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        analyte: { type: 'string', description: 'Case-insensitive substring or regex matching analyte name, LOINC, or MIMIC item ID.' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
        abnormalOnly: { type: 'boolean', description: 'Only return abnormal/critical results.' },
        limit: { type: 'number', description: 'Max rows (default 100, max 500).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
      const obs = await store.query('Observation', { patient: patientRef }, opts);

      let regex = null;
      if (args.analyte) {
        try { regex = new RegExp(args.analyte, 'i'); } catch { regex = null; }
      }
      const qLower = args.analyte ? String(args.analyte).toLowerCase() : null;

      let labs = obs.filter(isLabObservation).map((o) => {
        const p = parseObservation(o);
        const mapped = p.mimicItemId ? MIMIC_LAB_TO_LOINC[p.mimicItemId] : null;
        return {
          ...p,
          mappedLoinc: p.loincCode || mapped?.loinc || null,
          codeNote: p.isMimicItemId
            ? `Code "${p.mimicItemId}" is a MIMIC item ID${mapped ? ` (crosswalk LOINC ${mapped.loinc})` : ' (not a valid LOINC code)'}`
            : null,
        };
      });

      if (qLower) {
        labs = labs.filter((l) => {
          const hay = `${l.name} ${l.rawCode || ''} ${l.mappedLoinc || ''}`;
          return regex ? regex.test(hay) : hay.toLowerCase().includes(qLower);
        });
      }
      if (args.from || args.to) labs = labs.filter((l) => inWindow(l.clinicalTime, args.from, args.to));
      if (args.abnormalOnly) labs = labs.filter((l) => l.isAbnormal);

      labs.sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));

      return {
        patientRef,
        mrn,
        totalMatched: labs.length,
        returned: Math.min(labs.length, limit),
        truncated: labs.length > limit,
        results: labs.slice(0, limit),
      };
    },
  });

  // 11. labs.trend_analyze
  registry.register({
    name: 'labs.trend_analyze',
    namespace: 'labs',
    description: 'Smart serial lab trend engine: computes min/max/nadir/peak with timestamps, absolute & percent deltas, velocity (change per hour/day), reference-range excursions, KDIGO AKI creatinine criteria (delta >=0.3 mg/dL in 48h or >=1.5x baseline), and sampling-gap detection.',
    frictionsSolved: ['RC-1', 'RC-5'],
    keywords: ['trend', 'velocity', 'delta', 'kdigo', 'aki', 'creatinine', 'troponin', 'lactate', 'serial'],
    example: { patient: '<MRN>', analyte: 'Creatinine' },
    inputSchema: {
      type: 'object',
      required: ['patient', 'analyte'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        analyte: { type: 'string', description: 'Analyte name substring or LOINC/MIMIC code.' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const q = String(args.analyte).toLowerCase();
      const obs = await store.query('Observation', { patient: patientRef }, opts);

      let series = obs.filter(isLabObservation).map(parseObservation)
        .filter((l) => `${l.name} ${l.rawCode || ''}`.toLowerCase().includes(q));
      if (args.from || args.to) series = series.filter((l) => inWindow(l.clinicalTime, args.from, args.to));
      series.sort((a, b) => String(a.clinicalTime || '').localeCompare(String(b.clinicalTime || '')));

      if (!series.length) {
        return { patientRef, mrn, analyte: args.analyte, count: 0, note: 'No matching lab results documented in chart.' };
      }

      const numericPts = series.filter((s) => s.numeric != null && !s.censored);
      const censoredPts = series.filter((s) => Boolean(s.censored));
      const first = numericPts[0] || null;
      const last = numericPts.at(-1) || null;
      const nadir = numericPts.length ? numericPts.reduce((a, b) => (b.numeric < a.numeric ? b : a)) : null;
      const peak = numericPts.length ? numericPts.reduce((a, b) => (b.numeric > a.numeric ? b : a)) : null;

      let absoluteDelta = null;
      let percentDelta = null;
      let hoursElapsed = null;
      let velocityPer24h = null;
      if (first && last && numericPts.length >= 2) {
        absoluteDelta = cleanFloat(last.numeric - first.numeric);
        percentDelta = first.numeric !== 0 ? cleanFloat(((last.numeric - first.numeric) / Math.abs(first.numeric)) * 100) : null;
        if (first.clinicalTime && last.clinicalTime) {
          hoursElapsed = cleanFloat((Date.parse(last.clinicalTime) - Date.parse(first.clinicalTime)) / 3600000);
          if (hoursElapsed > 0) velocityPer24h = cleanFloat((absoluteDelta / hoursElapsed) * 24);
        }
      }

      // Sampling gaps (> 48h between consecutive draws)
      const gaps = [];
      for (let i = 1; i < series.length; i += 1) {
        const t1 = Date.parse(series[i - 1].clinicalTime || '');
        const t2 = Date.parse(series[i].clinicalTime || '');
        if (!Number.isNaN(t1) && !Number.isNaN(t2)) {
          const h = (t2 - t1) / 3600000;
          if (h > 48) gaps.push({ from: series[i - 1].clinicalTime, to: series[i].clinicalTime, gapHours: cleanFloat(h) });
        }
      }

      // KDIGO AKI heuristic when analyte is Creatinine
      let kdigoCheck = null;
      if (/creatinine/i.test(args.analyte) && numericPts.length >= 2) {
        let rise48h = false;
        let max48hDelta = 0;
        for (let i = 0; i < numericPts.length; i += 1) {
          for (let j = i + 1; j < numericPts.length; j += 1) {
            const dh = (Date.parse(numericPts[j].clinicalTime) - Date.parse(numericPts[i].clinicalTime)) / 3600000;
            if (dh >= 0 && dh <= 48) {
              const delta = numericPts[j].numeric - numericPts[i].numeric;
              if (delta > max48hDelta) max48hDelta = delta;
              if (delta >= 0.3) rise48h = true;
            }
          }
        }
        const ratioPeakToNadir = nadir && nadir.numeric > 0 ? cleanFloat(peak.numeric / nadir.numeric) : null;
        kdigoCheck = {
          riseGe03In48h: rise48h,
          max48hDeltaMgDl: cleanFloat(max48hDelta),
          peakToNadirRatio: ratioPeakToNadir,
          meetsKdigoStage1Threshold: rise48h || (ratioPeakToNadir != null && ratioPeakToNadir >= 1.5),
          note: 'Mathematical KDIGO creatinine threshold check only (urine output not included).',
        };
      }

      return {
        patientRef,
        mrn,
        analyte: series[0].name,
        unit: series.find((s) => s.unit)?.unit || null,
        referenceRange: series.find((s) => s.referenceRange)?.referenceRange || null,
        totalPoints: series.length,
        numericPoints: numericPts.length,
        censoredPoints: censoredPts.length,
        summary: {
          first: first ? { value: first.numeric, clinicalTime: first.clinicalTime, ref: first.ref } : null,
          latest: last ? { value: last.numeric, clinicalTime: last.clinicalTime, flag: last.flag, ref: last.ref } : null,
          nadir: nadir ? { value: nadir.numeric, clinicalTime: nadir.clinicalTime, ref: nadir.ref } : null,
          peak: peak ? { value: peak.numeric, clinicalTime: peak.clinicalTime, ref: peak.ref } : null,
          absoluteDelta,
          percentDelta,
          hoursElapsed,
          velocityPer24h,
          abnormalCount: series.filter((s) => s.isAbnormal).length,
        },
        kdigoCheck,
        samplingGapsOver48h: gaps,
        points: series.map((s) => ({
          clinicalTime: s.clinicalTime,
          displayValue: s.displayValue,
          numeric: s.numeric,
          censored: s.censored,
          flag: s.flag,
          ref: s.ref,
        })),
      };
    },
  });

  // 12. labs.panel_grid
  registry.register({
    name: 'labs.panel_grid',
    namespace: 'labs',
    description: 'Reconstructs a clean, date-navigable clinical lab panel matrix (BMP, CMP, HEPATIC, CBC, CARDIAC, COAGS, RENAL, SEPSIS, or custom list) for ANY historical admission or date window (breaking the UI 14-column cap), with units, reference ranges, H/L/HH/LL flags, and qualitative strings intact.',
    frictionsSolved: ['RC-2', 'RC-3', 'RC-4'],
    keywords: ['panel', 'grid', 'bmp', 'cmp', 'cbc', 'hepatic', 'lft', 'coags', 'cardiac', 'matrix'],
    example: { patient: '<MRN>', panel: 'HEPATIC' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        panel: { type: 'string', enum: ['BMP', 'CMP', 'HEPATIC', 'CBC', 'CARDIAC', 'COAGS', 'RENAL', 'SEPSIS'], description: 'Standard clinical panel (default CMP).' },
        analytes: { type: 'array', items: { type: 'string' }, description: 'Optional custom analyte list overriding panel.' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
        maxColumns: { type: 'number', description: 'Max timestamp columns (default 25, max 60).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const panelName = args.panel || 'CMP';
      const targets = args.analytes?.length ? args.analytes : (PANEL_DEFINITIONS[panelName] || PANEL_DEFINITIONS.CMP);
      const maxCols = Math.min(60, Math.max(1, Number(args.maxColumns) || 25));

      const obs = await store.query('Observation', { patient: patientRef }, opts);
      let matched = obs.filter(isLabObservation).map(parseObservation).filter((l) => {
        const nl = l.name.toLowerCase();
        return targets.some((t) => nl.includes(t.toLowerCase()));
      });
      if (args.from || args.to) matched = matched.filter((l) => inWindow(l.clinicalTime, args.from, args.to));

      // Unique timestamps (bucketed to minute)
      const colSet = new Set(matched.map((l) => (l.clinicalTime || '').slice(0, 16)).filter(Boolean));
      const allCols = [...colSet].sort();
      const cols = allCols.slice(-maxCols);

      const byAnalyte = new Map();
      for (const l of matched) {
        const col = (l.clinicalTime || '').slice(0, 16);
        if (!cols.includes(col)) continue;
        if (!byAnalyte.has(l.name)) {
          byAnalyte.set(l.name, { analyte: l.name, unit: l.unit, referenceRange: l.referenceRange, valuesByTime: {} });
        }
        const row = byAnalyte.get(l.name);
        if (!row.unit && l.unit) row.unit = l.unit;
        if (!row.referenceRange && l.referenceRange) row.referenceRange = l.referenceRange;
        const cell = { value: l.displayValue, flag: l.flag, ref: l.ref };
        // Two results of one analyte in the same minute: keep both instead of silently overwriting one.
        if (row.valuesByTime[col]) row.valuesByTime[col] = [].concat(row.valuesByTime[col], cell);
        else row.valuesByTime[col] = cell;
      }

      return {
        patientRef,
        mrn,
        panel: args.analytes?.length ? 'CUSTOM' : panelName,
        totalTimestampsInWindow: allCols.length,
        columnsShown: cols,
        truncated: allCols.length > cols.length,
        truncationNote: allCols.length > cols.length ? `Only the latest ${cols.length} of ${allCols.length} timestamps are shown; pass from/to or a larger maxColumns (max 60) for earlier results.` : null,
        rows: [...byAnalyte.values()].sort((a, b) => a.analyte.localeCompare(b.analyte)),
      };
    },
  });

  // 13. labs.renal_hepatic_profile
  registry.register({
    name: 'labs.renal_hepatic_profile',
    namespace: 'labs',
    description: 'Organ-function & dosing-readiness profiler: compiles Cr/BUN/eGFR (computing race-free CKD-EPI 2021 when Cr+age+sex exist, and Cockcroft-Gault CrCl ONLY when weight is documented — explicitly flagging missing weight), LFTs + R-factor ratio (hepatocellular vs cholestatic pattern), and flags renally/hepatically sensitive active/recent medications.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['renal', 'hepatic', 'liver', 'kidney', 'egfr', 'crcl', 'cockcroft', 'lft', 'r-factor', 'dili', 'dosing'],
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
      const { patient, patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const [obs, medReqs, medAdmins] = await Promise.all([
        store.query('Observation', { patient: patientRef }, opts),
        store.query('MedicationRequest', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
      ]);

      const labs = obs.filter(isLabObservation).map(parseObservation)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));
      const vitals = expandComponents(obs.filter(isVitalObservation)).map(parseObservation)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));

      const latestLab = (re) => labs.find((l) => re.test(l.name)) || null;
      const cr = latestLab(/^creatinine$/i) || latestLab(/creatinine/i);
      const bun = latestLab(/urea nitrogen|\bbun\b/i);
      const egfrLab = latestLab(/estimated gfr|\begfr\b/i);
      const ast = latestLab(/\bast\b|aspartate|asparate/i);
      const alt = latestLab(/\balt\b|alanine/i);
      const alp = latestLab(/alkaline phosphatase/i);
      const tbili = latestLab(/bilirubin,?\s*total/i);
      const alb = latestLab(/^albumin$/i);
      const inr = latestLab(/\binr\b/i);
      const weight = vitals.find((v) => /weight|29463-7|3141-9/i.test(`${v.name} ${v.rawCode || ''}`) && v.numeric != null) || null;

      const refTime = cr?.clinicalTime || labs[0]?.clinicalTime || store.now();
      const age = ageAt(patient.birthDate, refTime);
      const sex = (patient.gender || '').toLowerCase();

      // CKD-EPI 2021 (race-free)
      let ckdEpi2021 = null;
      const ckdMissing = [];
      if (!cr || cr.numeric == null || cr.numeric <= 0) ckdMissing.push('serum_creatinine');
      if (age == null) ckdMissing.push('age');
      if (!['male', 'female'].includes(sex)) ckdMissing.push('sex');
      if (ckdMissing.length === 0) {
        const k = sex === 'female' ? 0.7 : 0.9;
        const a = sex === 'female' ? -0.241 : -0.302;
        const sFactor = sex === 'female' ? 1.012 : 1.0;
        const ratio = cr.numeric / k;
        const val = 142 * (Math.min(ratio, 1) ** a) * (Math.max(ratio, 1) ** -1.2) * (0.9938 ** age) * sFactor;
        ckdEpi2021 = { valueMlMin173m2: cleanFloat(val), inputs: { cr: cr.numeric, age, sex }, formula: 'CKD-EPI 2021 (race-free)' };
      }

      // Cockcroft-Gault CrCl (requires weight)
      let cockcroftGault = null;
      const cgMissing = [...ckdMissing];
      if (!weight) cgMissing.push('body_weight');
      if (cgMissing.length === 0) {
        let wtKg = weight.numeric;
        if (/lb|pound/i.test(weight.unit || '')) wtKg *= 0.453592;
        const raw = ((140 - age) * wtKg) / (72 * cr.numeric) * (sex === 'female' ? 0.85 : 1.0);
        cockcroftGault = { valueMlMin: cleanFloat(raw), weightKg: cleanFloat(wtKg), formula: 'Cockcroft-Gault (actual body weight)' };
      }

      // R-factor for liver injury pattern: (ALT / ULN_ALT) / (ALP / ULN_ALP)
      let rFactor = null;
      if (alt?.numeric != null && alp?.numeric != null && alt.refHigh && alp.refHigh && alp.numeric > 0) {
        const altRatio = alt.numeric / alt.refHigh;
        const alpRatio = alp.numeric / alp.refHigh;
        const r = alpRatio > 0 ? cleanFloat(altRatio / alpRatio) : null;
        rFactor = {
          value: r,
          altMultipleOfUln: cleanFloat(altRatio),
          alpMultipleOfUln: cleanFloat(alpRatio),
          patternHint: r == null ? null : r >= 5 ? 'hepatocellular (>=5)' : r <= 2 ? 'cholestatic (<=2)' : 'mixed (2-5)',
        };
      }

      // Flag renally/hepatically sensitive meds seen in recent orders or administrations
      const sensitive = new Map();
      const renalSens = /\b(metformin|vancomycin|enoxaparin|gabapentin|lisinopril|morphine|oxycodone|ibuprofen|ketorolac|naproxen|amoxicillin|potassium|furosemide|gentamicin)\b/i;
      const hepaticSens = /\b(acetaminophen|simvastatin|atorvastatin|rosuvastatin|amiodarone|isoniazid|valpro|methotrexate|fluconazole|voriconazole)\b/i;
      for (const m of [...medReqs, ...medAdmins]) {
        const nm = normalizeMedication(m);
        const hitRenal = renalSens.test(nm.displayName);
        const hitHepatic = hepaticSens.test(nm.displayName);
        if (hitRenal || hitHepatic) {
          const cur = sensitive.get(nm.ingredient) || { ingredient: nm.ingredient, renalCaution: false, hepaticCaution: false, lastSeen: null };
          cur.renalCaution ||= hitRenal;
          cur.hepaticCaution ||= hitHepatic;
          const ct = clinicalTimeOf(m).clinicalTime;
          if (!cur.lastSeen || (ct && ct > cur.lastSeen)) cur.lastSeen = ct;
          sensitive.set(nm.ingredient, cur);
        }
      }

      const pick = (x) => (x ? { value: x.displayValue, numeric: x.numeric, unit: x.unit, referenceRange: x.referenceRange, flag: x.flag, clinicalTime: x.clinicalTime, ref: x.ref } : null);

      return {
        patientRef,
        mrn,
        renal: {
          creatinine: pick(cr),
          bun: pick(bun),
          reportedEgfr: pick(egfrLab),
          ckdEpi2021: ckdEpi2021 || { status: 'cannot_compute', missing: ckdMissing },
          cockcroftGault: cockcroftGault || { status: 'cannot_compute', missing: cgMissing },
        },
        hepatic: {
          ast: pick(ast),
          alt: pick(alt),
          alkalinePhosphatase: pick(alp),
          totalBilirubin: pick(tbili),
          albumin: pick(alb),
          inr: pick(inr),
          rFactor,
        },
        organSensitiveMedsInChart: [...sensitive.values()],
        clinicalDisclaimer: 'Calculated estimates and pattern hints support pharmacist/physician review; verify weight, baseline organ function, and clinical context before dosing decisions.',
      };
    },
  });
}
