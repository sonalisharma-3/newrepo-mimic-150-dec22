// labs_* and vitals_*: complete series (no paging), names/abbreviations/LOINC resolved, flags, deltas, slopes, gaps,
// KDIGO staging, eGFR/CrCl with explicit missingness, panel grids and abnormal scans. Every number points to its record.
import { ToolError, ms, HOUR, DAY, round, slopePerHour, pctChange, windowOf, idFromRef, ctMs, similarity, norm } from '../core/util.mjs';
import { points, seriesByName, expandQuery, NOISE, vitalKind, ckdEpi2021, cockcroftGault, ageAt, LOINC_XWALK } from '../core/clinical.mjs';
import { loadPatient } from './patient.mjs';

/** All lab points for a patient with specimen fluid resolved and noise rows split out. */
export async function labPoints(env, pid, { includeNoise = false } = {}) {
  const obs = await env.data.labs(pid);
  const specs = new Map((await env.data.forPatient('Specimen', pid)).map((s) => [`Specimen/${s.id}`, s.type?.coding?.[0]?.code || s.type?.text || null]));
  const all = obs.flatMap((o) => points(o, specs.get(o.specimen?.reference) ?? null));
  const noise = all.filter((p) => NOISE(p.name));
  return { points: includeNoise ? all : all.filter((p) => !NOISE(p.name)), noise };
}
/** Vital-sign points exactly as the chart's Vitals view selects them (category vital-signs / MIMIC 'Routine Vital Signs').
 * MIMIC ICU items in other chart categories (Respiratory: SpO2, RR; General: weights, heights) are not shown by the chart
 * and are therefore not served here either. */
export async function vitalPoints(env, pid) {
  const out = [];
  for (const o of await env.data.vitals(pid)) out.push(...points(o));
  return out;
}

/** Choose the series that match a query: exact name, synonym, panel member, LOINC, or local item id. */
export function matchSeries(series, q) {
  const { names } = expandQuery(q);
  const qn = norm(q);
  const out = [];
  for (const [name, pts] of series) {
    const p = pts[pts.length - 1];
    const codes = [p.code?.code, p.loinc?.code].filter(Boolean).map(String);
    let score = 0;
    if (codes.includes(String(q).trim())) score = 1;
    for (const n of names) { const s = norm(name) === n ? 1 : similarity(n, name); if (s > score) score = s; }
    if (qn.length <= 3 && norm(name) !== qn && !names.slice(1).some((n) => norm(name) === n)) score = Math.min(score, 0.6); // short abbreviations need an exact synonym hit
    if (score >= 0.82) out.push({ name, score, pts });
  }
  return out.sort((a, b) => b.score - a.score);
}

function summarize(pts, { gapHours = 72 } = {}) {
  const num = pts.filter((p) => typeof p.value === 'number');
  const units = [...new Set(num.map((p) => p.unit).filter(Boolean))];
  const first = pts[0]; const last = pts[pts.length - 1];
  let min = null; let max = null;
  for (const p of num) { if (!min || p.value < min.value) min = p; if (!max || p.value > max.value) max = p; }
  const t = (p) => ms(p.clinicalTime);
  // Largest rise and fall within any 48 h window (KDIGO-style delta math), and gaps between draws.
  let rise48 = null; let fall48 = null;
  for (let i = 0; i < num.length; i += 1) for (let j = i + 1; j < num.length && t(num[j]) - t(num[i]) <= 48 * HOUR; j += 1) {
    const d = num[j].value - num[i].value;
    if (!rise48 || d > rise48.delta) rise48 = { delta: round(d, 3), from: num[i].clinicalTime, to: num[j].clinicalTime, fromValue: num[i].value, toValue: num[j].value, sources: [num[i].source, num[j].source] };
    if (!fall48 || d < fall48.delta) fall48 = { delta: round(d, 3), from: num[i].clinicalTime, to: num[j].clinicalTime, fromValue: num[i].value, toValue: num[j].value, sources: [num[i].source, num[j].source] };
  }
  const gaps = [];
  for (let i = 1; i < pts.length; i += 1) { const h = (t(pts[i]) - t(pts[i - 1])) / HOUR; if (h > gapHours) gaps.push({ from: pts[i - 1].clinicalTime, to: pts[i].clinicalTime, hours: round(h, 1) }); }
  const slope = slopePerHour(num.map((p) => ({ t: t(p), v: p.value })));
  const flags = pts.reduce((m, p) => (p.flag ? { ...m, [p.flag]: (m[p.flag] || 0) + 1 } : m), {});
  return {
    n: pts.length, numeric: num.length, units, unitConflict: units.length > 1, range: last.range, rangeMissing: !last.range,
    first: { at: first.clinicalTime, value: first.value ?? first.text, source: first.source }, last: { at: last.clinicalTime, value: last.value ?? last.text, flag: last.flag, source: last.source },
    min: min && { value: min.value, at: min.clinicalTime, source: min.source }, max: max && { value: max.value, at: max.clinicalTime, source: max.source },
    delta: num.length > 1 ? { absolute: round(num[num.length - 1].value - num[0].value, 3), percent: pctChange(num[0].value, num[num.length - 1].value) } : null,
    slopePer24h: slope != null ? round(slope * 24, 4) : null, maxRiseWithin48h: rise48 && rise48.delta > 0 ? rise48 : null, maxFallWithin48h: fall48 && fall48.delta < 0 ? fall48 : null,
    gapsOverHours: gapHours, gaps, flags, censored: pts.filter((p) => p.censored).length,
  };
}

function sparkline(pts, w = 240, h = 48) {
  const num = pts.filter((p) => typeof p.value === 'number'); if (num.length < 2) return null;
  const xs = num.map((p) => ms(p.clinicalTime)); const ys = num.map((p) => p.value);
  const x0 = Math.min(...xs); const x1 = Math.max(...xs); const y0 = Math.min(...ys); const y1 = Math.max(...ys);
  const X = (x) => 4 + ((x - x0) / Math.max(1, x1 - x0)) * (w - 8); const Y = (y) => h - 4 - ((y - y0) / Math.max(1e-9, y1 - y0)) * (h - 8);
  const r = num[num.length - 1].range;
  const band = r && r.low != null && r.high != null ? `<rect x="0" y="${round(Y(Math.min(r.high, y1)), 1)}" width="${w}" height="${round(Math.max(0, Y(Math.max(r.low, y0)) - Y(Math.min(r.high, y1))), 1)}" fill="#e8f5e9"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${band}<polyline fill="none" stroke="#1565c0" stroke-width="1.5" points="${num.map((p) => `${round(X(ms(p.clinicalTime)), 1)},${round(Y(p.value), 1)}`).join(' ')}"/>${num.filter((p) => p.flag && p.flag !== 'N').map((p) => `<circle cx="${round(X(ms(p.clinicalTime)), 1)}" cy="${round(Y(p.value), 1)}" r="2" fill="#c62828"/>`).join('')}</svg>`;
}

function inWindow(pts, a, encWindow) {
  const w = windowOf({ from: a.from ?? encWindow?.from, to: a.to ?? encWindow?.to, around: a.around, hoursBefore: a.hoursBefore, hoursAfter: a.hoursAfter });
  return pts.filter((p) => (w.lo == null && w.hi == null) || w.contains(ms(p.clinicalTime)));
}
async function encounterWindow(env, encId) {
  if (!encId) return null;
  const e = await env.data.get('Encounter', idFromRef(encId));
  if (!e) throw new ToolError(`Encounter ${encId} not found`, { status: 404 });
  return { from: e.period?.start, to: e.period?.end ?? new Date(ms(e.period?.start) + DAY).toISOString(), ref: `Encounter/${e.id}` };
}
const WINDOW_INPUT = {
  from: { type: 'string', description: 'ISO start (clinical time)' }, to: { type: 'string', description: 'ISO end (clinical time)' },
  around: { type: 'string', description: 'Anchor time; use with hoursBefore/hoursAfter' }, hoursBefore: { type: 'number' }, hoursAfter: { type: 'number' },
  encounter: { type: 'string', description: 'Encounter id: restrict to its period' },
};

export default [
  {
    name: 'labs_search', title: 'Which analytes does this patient have?',
    description: 'Matches analytes by name, abbreviation (Cr, K, Hgb, trop...), panel (bmp, lft, cbc...), LOINC or local item id, and lists each with count, first/last time, units, specimen fluid and LOINC crosswalk. With no query lists every analyte. Admin rows (Hold tubes, single-letter indices) are excluded and counted.',
    input: { patient: { type: 'string' }, query: { type: 'string', description: 'Name, abbreviation, panel, LOINC or item id; omit to list all analytes' } },
    required: ['patient'], rootCauses: ['RC1', 'RC5'], frictions: ['S06 F1', 'S13 P3', 'S11 F7', 'S06 F7', 'S10 F8'], example: { patient: '<MRN>', query: 'trop' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const { points: pts, noise } = await labPoints(env, pid);
      const series = seriesByName(pts);
      let chosen = [...series.entries()].map(([name, p]) => ({ name, pts: p, score: null }));
      if (a.query) {
        const { panel, names } = expandQuery(a.query);
        chosen = panel ? names.flatMap((n) => matchSeries(series, n).slice(0, 1)) : matchSeries(series, a.query);
      }
      const analytes = chosen.map(({ name, pts: p, score }) => {
        const last = p[p.length - 1];
        const fluids = [...new Set(p.map((x) => x.specimen).filter(Boolean))];
        return { name, n: p.length, first: p[0].clinicalTime, last: last.clinicalTime, lastValue: last.value ?? last.text, unit: last.unit, flag: last.flag, localCode: last.code, loinc: last.loinc, specimenFluids: fluids, ...(score != null ? { matchScore: round(score, 2) } : {}) };
      }).sort((x, y) => y.n - x.n);
      return { patient: pref, query: a.query ?? null, analytes, totalAnalytes: series.size, totalResults: pts.length, excludedNoise: { rows: noise.length, names: [...new Set(noise.map((n) => n.name))], note: 'Shown in the chart\'s Labs view; reachable by name in labs_trend / labs_panel_grid.' }, ...(a.query && !analytes.length ? { hint: 'No analyte matched; try labs_search without query to list everything, or terminology_resolve.' } : {}), _patientRef: pref };
    },
  },
  {
    name: 'labs_trend', title: 'Trend engine for labs and vitals',
    description: 'Full series for one or more analytes (labs, and vitals with includeVitals) in a window, each with units, reference range, flags (derived from the range when the record has none, labelled), min/max with times, first/last, absolute and % delta, slope per 24 h, largest rise/fall within 48 h, gaps, censored values (<0.01) and an optional SVG sparkline. Points are compact [clinicalTime, value, flag, sourceId].',
    input: { patient: { type: 'string' }, analytes: { type: 'array', items: { type: 'string' }, description: 'Names, abbreviations, panels, LOINC or item ids' }, includeVitals: { type: 'boolean' }, gapHours: { type: 'number' }, sparkline: { type: 'boolean' }, maxPoints: { type: 'integer' }, ...WINDOW_INPUT },
    required: ['patient', 'analytes'], rootCauses: ['RC4', 'RC5', 'RC1', 'RC2'], frictions: ['S10 F5', 'S06 F3', 'S06 F4', 'S10 F3', 'S12 F5', 'S13 F5', 'S11 F6'],
    example: { patient: '<MRN>', analytes: ['creatinine', 'K'], sparkline: true },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const enc = await encounterWindow(env, a.encounter);
      let pts = (await labPoints(env, pid, { includeNoise: true })).points; // analytes are named explicitly: admin rows stay findable
      if (a.includeVitals) pts = pts.concat(await vitalPoints(env, pid));
      const series = seriesByName(inWindow(pts, a, enc));
      const out = []; const unmatched = [];
      for (const q of a.analytes) {
        const { panel, names } = expandQuery(q);
        const hits = panel ? names.flatMap((n) => matchSeries(series, n).slice(0, 1)) : matchSeries(series, q).slice(0, 4);
        if (!hits.length) { unmatched.push(q); continue; }
        for (const h of hits) {
          if (out.some((x) => x.name === h.name)) continue;
          const s = summarize(h.pts, { gapHours: a.gapHours ?? 72 });
          const maxP = a.maxPoints ?? 400;
          const shown = h.pts.length > maxP ? h.pts.slice(-maxP) : h.pts;
          out.push({ query: q, name: h.name, loinc: h.pts[h.pts.length - 1].loinc, specimenFluids: [...new Set(h.pts.map((p) => p.specimen).filter(Boolean))], ...s,
            pointFormat: ['clinicalTime', 'value', 'flag', 'source'], points: shown.map((p) => [p.clinicalTime, p.value ?? p.text, p.flag, p.source]), ...(shown.length < h.pts.length ? { pointsTruncated: { total: h.pts.length, shown: shown.length } } : {}),
            ...(a.sparkline ? { sparklineSvg: sparkline(h.pts) } : {}) });
        }
      }
      return { patient: pref, window: { from: a.from ?? enc?.from ?? null, to: a.to ?? enc?.to ?? null, around: a.around ?? null, encounter: enc?.ref ?? null }, series: out, unmatched, ...(unmatched.length ? { hint: 'Use labs_search to see the analyte names this patient has.' } : {}), _patientRef: pref };
    },
  },
  {
    name: 'labs_kidney', title: 'KDIGO AKI staging, eGFR and Cockcroft-Gault with explicit missingness',
    description: 'Serum creatinine series with KDIGO creatinine criteria at each draw (rise >=0.3 mg/dL within 48 h; >=1.5x/2x/3x the lowest value in the prior 7 days; >=4.0 mg/dL), worst stage and when, baseline choice shown, CKD-EPI 2021 eGFR and Cockcroft-Gault CrCl (needs a documented weight; otherwise reported missing). Urine-output criteria are reported as not evaluated.',
    input: { patient: { type: 'string' }, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC4', 'RC6'], frictions: ['S11 F8', 'S10 F5', 'S13 F5'], example: { patient: '<MRN>' },
    leaves: 'Diagnosis of AKI/CKD and any dosing decision.',
    async handler(a, env) {
      const { patient, pid, pref } = await loadPatient(env, a.patient);
      const enc = await encounterWindow(env, a.encounter);
      const all = (await labPoints(env, pid)).points.filter((p) => /^creatinine$/i.test(p.name) && typeof p.value === 'number' && !/urine/i.test(p.specimen || ''));
      all.sort((x, y) => ms(x.clinicalTime) - ms(y.clinicalTime));
      const pts = inWindow(all, a, enc);
      if (!pts.length) return { patient: pref, status: 'no-serum-creatinine', note: 'No serum creatinine in the window: AKI staging and eGFR cannot be computed (missing, not normal).', _patientRef: pref };
      const evals = pts.map((p) => {
        const t = ms(p.clinicalTime);
        const prior48 = all.filter((q) => ms(q.clinicalTime) < t && t - ms(q.clinicalTime) <= 48 * HOUR);
        const prior7d = all.filter((q) => ms(q.clinicalTime) < t && t - ms(q.clinicalTime) <= 7 * DAY);
        const min48 = prior48.length ? prior48.reduce((m, q) => (q.value < m.value ? q : m)) : null;
        const base = prior7d.length ? prior7d.reduce((m, q) => (q.value < m.value ? q : m)) : null;
        const ratio = base ? p.value / base.value : null;
        let stage = 0; const why = [];
        if (min48 && p.value - min48.value >= 0.3) { stage = 1; why.push(`+${round(p.value - min48.value, 2)} mg/dL vs ${min48.value} within 48 h`); }
        if (ratio >= 1.5) { stage = Math.max(stage, 1); why.push(`${round(ratio, 2)}x 7-day baseline ${base.value}`); }
        if (ratio >= 2) stage = Math.max(stage, 2);
        if (ratio >= 3 || (p.value >= 4 && ((min48 && p.value - min48.value >= 0.3) || ratio >= 1.5))) stage = 3;
        return { at: p.clinicalTime, value: p.value, unit: p.unit, stage, why, baseline: base ? { value: base.value, at: base.clinicalTime, source: base.source } : null, comparator48h: min48 ? { value: min48.value, at: min48.clinicalTime, source: min48.source } : null, source: p.source };
      });
      const worst = evals.reduce((m, e) => (e.stage > m.stage ? e : m), evals[0]);
      const last = pts[pts.length - 1];
      const age = ageAt(patient.birthDate, last.clinicalTime); const female = patient.gender === 'female';
      const vit = await vitalPoints(env, pid);
      const weights = vit.filter((p) => ['weightKg', 'weightLb'].includes(vitalKind(p.name)) && typeof p.value === 'number' && ms(p.clinicalTime) <= ms(last.clinicalTime) + DAY)
        .map((p) => ({ kg: vitalKind(p.name) === 'weightLb' ? round(p.value * 0.4536, 1) : p.value, at: p.clinicalTime, source: p.source, name: p.name })).sort((x, y) => ms(y.at) - ms(x.at));
      const wt = weights[0] || null;
      const egfr = ckdEpi2021(last.value, age, female); const crcl = wt ? cockcroftGault(last.value, age, wt.kg, female) : null;
      return {
        patient: pref, analyte: 'Creatinine (serum)', unit: last.unit, n: pts.length,
        kdigo: { worstStage: worst.stage, worstAt: worst.stage ? worst.at : null, latestStage: evals[evals.length - 1].stage, criteria: 'KDIGO 2012 creatinine criteria; urine-output criteria not evaluated (hourly urine output not assessed here)', perDraw: evals },
        baselineNote: 'Baseline at each draw = lowest serum creatinine in the preceding 7 days of this record (shown per draw). Values before the record starts are unknown.',
        latest: { value: last.value, at: last.clinicalTime, source: last.source },
        egfr: egfr != null ? { value: egfr, unit: 'mL/min/1.73m2', formula: 'CKD-EPI 2021 (race-free)', inputs: { creatinine: last.value, age, sex: patient.gender } } : { value: null, missing: ['age or sex'] },
        crcl: crcl != null ? { value: crcl, unit: 'mL/min', formula: 'Cockcroft-Gault (actual body weight)', inputs: { creatinine: last.value, age, weightKg: wt.kg, weightAt: wt.at, weightSource: wt.source, sex: patient.gender } } : { value: null, missing: ['documented body weight'], note: 'No weight on file at or before the latest creatinine: CrCl not computed.' },
        _patientRef: pref,
      };
    },
  },
  {
    name: 'labs_panel_grid', title: 'Analyte x draw-time grid (complete, compact)',
    description: 'A matrix of chosen analytes (or a panel: bmp, cmp, renal, lft, cbc, coags, cardiac, iron, abg, lipid) across draw times in the window, every cell with value and flag; columns are draw times (oldest first) with source ids. Pages columns with offset/limit.',
    input: { patient: { type: 'string' }, analytes: { type: 'array', items: { type: 'string' } }, panel: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer', description: 'Max columns (default 40, newest kept when trimming)' }, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC1', 'RC5', 'RC8'], frictions: ['S12 F5', 'S10 F4', 'S11 F5', 'S10 F7', 'S12 F4'], example: { patient: '<MRN>', panel: 'bmp' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      if (!a.panel && !a.analytes?.length) throw new ToolError('Give a panel (e.g. bmp, lft, cbc) or analytes[]');
      const enc = await encounterWindow(env, a.encounter);
      const series = seriesByName(inWindow((await labPoints(env, pid, { includeNoise: true })).points, a, enc));
      const wanted = a.panel ? expandQuery(a.panel).names : a.analytes;
      const rows = []; const missing = [];
      for (const q of wanted) { const h = matchSeries(series, q)[0]; if (h && !rows.some((r) => r.name === h.name)) rows.push(h); else if (!h) missing.push(q); }
      const times = [...new Set(rows.flatMap((r) => r.pts.map((p) => p.clinicalTime)))].sort((x, y) => ms(x) - ms(y));
      const limit = a.limit ?? 40; const offset = a.offset ?? Math.max(0, times.length - limit);
      const cols = times.slice(offset, offset + limit);
      return {
        patient: pref, panel: a.panel ?? null, columns: cols, totalColumns: times.length, offset, nextOffset: offset + limit < times.length ? offset + limit : null, previousOffset: offset > 0 ? Math.max(0, offset - limit) : null,
        rows: rows.map((r) => { const last = r.pts[r.pts.length - 1]; const by = new Map(r.pts.map((p) => [p.clinicalTime, p])); return { name: r.name, unit: last.unit, range: last.range, cells: cols.map((c) => { const p = by.get(c); return p ? [p.value ?? p.text, p.flag, p.source] : null; }) }; }),
        cellFormat: ['value', 'flag', 'source'], notFound: missing, _patientRef: pref,
      };
    },
  },
  {
    name: 'labs_abnormal_scan', title: 'Every abnormal and critical result in a window',
    description: 'Out-of-range and critical (LL/HH) results grouped by analyte with count, worst value (furthest from range), latest value and unacknowledged critical flags, in a clinical-time window (default: the last 72 h of this patient\'s own record).',
    input: { patient: { type: 'string' }, criticalOnly: { type: 'boolean' }, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC13', 'RC6'], frictions: ['S19 P3', 'S06 F8'], example: { patient: '<MRN>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const enc = await encounterWindow(env, a.encounter);
      const all = (await labPoints(env, pid, { includeNoise: true })).points;
      let win = a;
      if (!a.from && !a.to && !a.around && !enc) { const last = Math.max(...all.map((p) => ms(p.clinicalTime) || 0)); win = { from: new Date(last - 72 * HOUR).toISOString(), to: new Date(last).toISOString() }; }
      const pts = inWindow(all, win, enc).filter((p) => p.flag && !['N', 'normal'].includes(p.flag) && (!a.criticalOnly || ['LL', 'HH', 'AA'].includes(p.flag)));
      const groups = seriesByName(pts);
      const raw = await env.data.labs(pid); const byId = new Map(raw.map((o) => [`Observation/${o.id}`, o]));
      const out = [...groups.entries()].map(([name, p]) => {
        const dist = (x) => (typeof x.value !== 'number' || !x.range ? 0 : x.range.high != null && x.value > x.range.high ? (x.value - x.range.high) / Math.max(1e-9, x.range.high) : x.range.low != null && x.value < x.range.low ? (x.range.low - x.value) / Math.max(1e-9, x.range.low) : 0);
        const worst = p.reduce((m, x) => (dist(x) > dist(m) ? x : m), p[0]); const last = p[p.length - 1];
        const crit = p.filter((x) => ['LL', 'HH'].includes(x.flag));
        return { name, abnormalCount: p.length, unit: last.unit, range: last.range, worst: { value: worst.value ?? worst.text, flag: worst.flag, at: worst.clinicalTime, source: worst.source }, latest: { value: last.value ?? last.text, flag: last.flag, at: last.clinicalTime, source: last.source }, critical: crit.length, criticalUnacknowledged: crit.filter((x) => !byId.get(x.source)?._ack).map((x) => x.source) };
      }).sort((x, y) => y.critical - x.critical || y.abnormalCount - x.abnormalCount);
      return { patient: pref, window: { from: win.from ?? enc?.from ?? null, to: win.to ?? enc?.to ?? null }, analytesAbnormal: out.length, results: out, _patientRef: pref };
    },
  },
  {
    name: 'vitals_summary', title: 'Latest vitals, ranges, weight/height and dosing-weight availability',
    description: 'Heart rate, blood pressure (cuff and arterial), respiratory rate, SpO2, temperature (C and F unified), weight and height from the chart\'s vital-sign records (the same selection as the chart\'s Vitals view; items the chart does not show are not included): latest with time, min/max in the window, time since last set, BMI when both exist, and what is missing for weight-based dosing.',
    input: { patient: { type: 'string' }, ...WINDOW_INPUT },
    required: ['patient'], rootCauses: ['RC6', 'RC5'], frictions: ['S11 F8', 'S07 P3'], example: { patient: '<MRN>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const enc = await encounterWindow(env, a.encounter);
      const pts = inWindow(await vitalPoints(env, pid), a, enc);
      const by = {};
      for (const p of pts) {
        let k = vitalKind(p.name); if (!k || typeof p.value !== 'number') continue;
        let v = p.value; let unit = p.unit;
        if (k === 'temperatureC' && /(^|°|deg)\s*f\]?$/i.test(String(unit || '').trim())) k = 'temperatureF'; // unit wins over the name (F, °F, [degF])
        if (k === 'weightKg' && /^lbs?\.?$/i.test(String(unit || '').trim())) k = 'weightLb';
        if (k === 'temperatureF') { k = 'temperatureC'; v = round((v - 32) * 5 / 9, 1); unit = '°C (converted from °F)'; }
        if (k === 'weightLb') { k = 'weightKg'; v = round(v * 0.4536, 1); unit = 'kg (converted from lb)'; }
        if (k === 'heightIn') { k = 'heightCm'; v = round(v * 2.54, 1); unit = 'cm (converted from in)'; }
        (by[k] ||= []).push({ v, unit, at: p.clinicalTime, name: p.name, source: p.source });
      }
      const out = {};
      for (const [k, arr] of Object.entries(by)) {
        arr.sort((x, y) => ms(x.at) - ms(y.at)); const last = arr[arr.length - 1]; const vals = arr.map((x) => x.v);
        out[k] = { latest: { value: last.v, unit: last.unit, at: last.at, name: last.name, source: last.source }, n: arr.length, min: Math.min(...vals), max: Math.max(...vals) };
      }
      const lastAny = Math.max(0, ...pts.map((p) => ms(p.clinicalTime) || 0));
      const bmi = out.weightKg && out.heightCm ? round(out.weightKg.latest.value / (out.heightCm.latest.value / 100) ** 2, 1) : null;
      const missing = ['heartRate', 'systolic', 'respiratoryRate', 'spo2', 'temperatureC', 'weightKg', 'heightCm'].filter((k) => !out[k]);
      return { patient: pref, vitals: out, lastVitalSetAt: lastAny ? new Date(lastAny).toISOString() : null, bmi, dosingWeight: out.weightKg ? { available: true, ...out.weightKg.latest } : { available: false, note: 'No weight documented: weight-based dosing and Cockcroft-Gault need one.' }, missing, _patientRef: pref };
    },
  },
];
export { summarize, inWindow, encounterWindow, WINDOW_INPUT, LOINC_XWALK };
