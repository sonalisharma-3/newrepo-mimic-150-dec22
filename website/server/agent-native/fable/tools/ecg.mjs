// Electrocardiograms: the tracings of a patient in time order with the device's numbers labelled as unverified, a
// comparison between two tracings, and the waveform drawn on standard paper as a PNG.
import { ToolError, epochOf, round, norm, uniq, completeness, intArg, listArg, bound } from '../util.mjs';
import { Canvas, BLACK, RED } from '../raster.mjs';

const ATTENTION = /\b(acute|stemi|st[- ]elevation|infarct|ischemi|injury|critical|ventricular tachycardia|ventricular fibrillation|\bv-?tach|\bvt\b|\bvf\b|complete heart block|third[- ]degree|high[- ]grade|mobitz|av block|long qt|prolonged qt|pre-?excitation|wpw|hyperkal|pacemaker fail|asystole|torsade)/i;
const MEASURES = [['rate', 'Heart rate', '/min'], ['pr', 'PR interval', 'ms'], ['qrs', 'QRS duration', 'ms'], ['qt', 'QT interval', 'ms'], ['qtc', 'QTc', 'ms'], ['axis', 'QRS axis', 'degrees']];
const idOfEcg = (s) => String(s).replace(/^Observation\//, '');

/** Stored samples of one lead in millivolts. */
export function leadSignal(lead) {
  const raw = String(lead.data || '').trim().split(/\s+/).map(Number); const f = Number(lead.factor) || 1; const o = Number(lead.origin) || 0;
  const mv = new Float64Array(raw.length); for (let i = 0; i < raw.length; i += 1) mv[i] = Number.isFinite(raw[i]) ? raw[i] * f + o : NaN;
  return { name: lead.name || lead.code || '?', periodMs: Number(lead.period) || null, mv };
}
/** A plain-words quality label per lead, from the samples alone. Heuristic: it flags, it does not diagnose. */
export function leadQuality(sig) {
  const v = sig.mv; const n = v.length; if (!n) return { lead: sig.name, quality: 'no samples' };
  let min = Infinity; let max = -Infinity; let gaps = 0; let d2 = 0; for (let i = 0; i < n; i += 1) { const x = v[i]; if (Number.isNaN(x)) { gaps += 1; continue; } if (x < min) min = x; if (x > max) max = x; if (i > 1 && !Number.isNaN(v[i - 1]) && !Number.isNaN(v[i - 2])) d2 += Math.abs(x - 2 * v[i - 1] + v[i - 2]); }
  const perSec = sig.periodMs ? Math.round(1000 / sig.periodMs) : 500; const means = []; for (let s = 0; s + perSec <= n; s += perSec) { let a = 0; let c = 0; for (let i = s; i < s + perSec; i += 1) if (!Number.isNaN(v[i])) { a += v[i]; c += 1; } if (c) means.push(a / c); }
  const wander = means.length ? Math.max(...means) - Math.min(...means) : 0; const range = max - min; const noise = d2 / Math.max(1, n - 2);
  const problems = []; if (gaps === n || range < 0.05) problems.push('flat or absent signal'); if (gaps && gaps < n) problems.push(`${gaps} missing sample(s)`); if (wander > 0.5) problems.push('baseline wander'); if (noise > 0.03) problems.push('high-frequency noise'); if (range > 8) problems.push('very large excursions (artifact or saturation)');
  return { lead: sig.name, quality: problems.length ? problems.join('; ') : 'no problem detected', range_mv: round(range, 2), baseline_shift_mv: round(wander, 2), seconds: sig.periodMs ? round((n * sig.periodMs) / 1000, 1) : null };
}
/** R-peak times in ms from one lead: slope-energy threshold with a 250 ms refractory period. A screening estimate only. */
export function detectBeats(sig) {
  const v = sig.mv; const n = v.length; const dt = sig.periodMs || 2; if (n < 10) return [];
  const w = Math.max(1, Math.round(80 / dt)); const e = new Float64Array(n); for (let i = 1; i < n; i += 1) { const d = (v[i] - v[i - 1]) || 0; e[i] = d * d; }
  const m = new Float64Array(n); let acc = 0; for (let i = 0; i < n; i += 1) { acc += e[i]; if (i >= w) acc -= e[i - w]; m[i] = acc / w; }
  const sorted = Array.from(m).sort((a, b) => a - b); const thr = 0.35 * sorted[Math.floor(n * 0.98)]; if (!(thr > 0)) return [];
  const beats = []; const refr = Math.round(250 / dt); let i = 0;
  while (i < n) { if (m[i] > thr) { let end = i; while (end < n && m[end] > thr) end += 1; let pk = i; for (let k = Math.max(0, i - w); k < end; k += 1) if (Math.abs(v[k]) > Math.abs(v[pk])) pk = k; beats.push(Math.round(pk * dt)); i = end + refr; } else i += 1; }
  return beats;
}
function rhythmEstimate(signals) {
  const order = ['II', 'V5', 'I', 'V2', 'V1']; const usable = signals.filter((s) => /no problem/.test(leadQuality(s).quality)); const pick = order.map((nm) => usable.find((s) => s.name === nm)).find(Boolean) || usable[0] || signals[0]; if (!pick) return null;
  const beats = detectBeats(pick); if (beats.length < 3) return { lead_used: pick.name, beats_found: beats.length, note: 'Too few beats found to estimate a rate.' };
  const rr = beats.slice(1).map((b, i) => b - beats[i]); const mean = rr.reduce((a, b) => a + b, 0) / rr.length; const sd = Math.sqrt(rr.reduce((a, b) => a + (b - mean) ** 2, 0) / rr.length);
  return { lead_used: pick.name, beats_found: beats.length, beat_times_ms: beats, rr_intervals_ms: rr, mean_rr_ms: round(mean, 0), rate_per_min: round(60000 / mean, 0), rr_variation_percent: round((sd / mean) * 100, 1), method: 'slope-energy peak detector in the agent-native layer: a screening estimate, not validated. Compare with the device rate and the tracing itself.' };
}

function describeEcg(d, { withSignals = true } = {}) {
  const m = d.measurements || {}; const machine = d.machine || null; const statements = machine?.statements || [];
  const signals = withSignals && Array.isArray(d.leads) ? d.leads.map(leadSignal) : null; const est = signals ? rhythmEstimate(signals) : null;
  const measurements = Object.fromEntries(MEASURES.map(([k, label, unit]) => [k, m[k] == null ? { name: label, value: null, note: 'not recorded by the device' } : { name: label, value: m[k], unit }]));
  for (const x of machine?.extra || []) measurements[x.key] = { name: x.name, value: x.value, unit: x.unit };
  const gaps = [];
  if (d.status !== 'final' && !d.confirmedBy) gaps.push('No clinician has interpreted this tracing: the numbers and statements are the device\'s own.');
  if (!statements.length) gaps.push('No device interpretation statements are stored with this tracing. That is not a normal reading.');
  for (const [k, label] of MEASURES) if (m[k] == null) gaps.push(`${label} is not recorded (for example PR is absent when the device finds no P waves). It is missing, not normal.`);
  if (est?.rate_per_min != null && m.rate != null && Math.abs(est.rate_per_min - m.rate) > Math.max(10, 0.15 * m.rate)) gaps.push(`The device rate (${m.rate}/min) and the rate estimated from the waveform (${est.rate_per_min}/min, lead ${est.lead_used}) differ. Look at the tracing before using either.`);
  return {
    ref: `Observation/${d.id}`, recorded: d.at, time_basis: 'effective time on the ECG record', source: d.source ?? null, leads: Array.isArray(d.leads) ? d.leads.length : d.leads,
    reading: { status: d.status, meaning: d.status === 'unread' ? 'not yet interpreted by a clinician' : d.status === 'final' ? 'interpreted and signed' : d.status, interpreted_by: d.confirmedBy ?? null, clinician_interpretation: d.report ? { ref: d.report.id ? `DiagnosticReport/${d.report.id}` : (d.reportId ? `DiagnosticReport/${d.reportId}` : null), status: d.report.status ?? null, text: d.report.conclusion ?? d.report.text ?? d.note ?? null } : (d.reportId ? { ref: `DiagnosticReport/${d.reportId}` } : null), critical: Boolean(d.critical), acknowledged: Boolean(d.acknowledged), released_to_patient_portal: Boolean(d.released), linked_order: d.order ?? 'none' },
    device_measurements: { verified: !(d.measurementsUnverified ?? true) || Boolean(d.confirmedBy), label: d.confirmedBy ? 'confirmed or edited by the interpreting clinician' : 'from the ECG machine, not verified by a clinician', values: measurements },
    device_statements: { label: machine?.label ?? 'none stored', source: machine?.source ?? null, statements, needing_attention: statements.filter((s) => ATTENTION.test(s)), attention_note: 'Statements matching a list of urgent phrases are repeated here so they are not lost in the list. The list is a text match, not a diagnosis; a statement outside it can still matter.' },
    ...(signals ? { signal_quality: signals.map(leadQuality), waveform_estimate: est } : {}),
    platform_prior: d.prior ? { ref: `Observation/${d.prior.id}`, recorded: d.prior.at } : 'none on record before this tracing',
    what_is_missing: gaps,
  };
}

async function ecgStudies(args, ctx) {
  if (!args.patient && !args.ecg) throw new ToolError('invalid-input', 'Give a patient (id or MRN) or an ECG (Observation id).');
  if (!args.ecg) {
    const p = await ctx.patient(args.patient); const b = await ctx.get('/api/ecg', { patient: p.id }); const from = bound(args.from, 'from'); const to = bound(args.to, 'to');
    const all = [...(b.ecgs || [])].sort((x, y) => (epochOf(x.at) ?? 0) - (epochOf(y.at) ?? 0)); const kept = all.filter((e) => (from == null || epochOf(e.at) >= from) && (to == null || epochOf(e.at) <= to));
    const limit = intArg(args.limit, 50, 1, 500); const shown = kept.slice(-limit); const detail = intArg(args.statements_for_latest, 3, 0, 20);
    const rows = []; for (const [i, e] of shown.entries()) {
      const row = { ref: `Observation/${e.id}`, recorded: e.at, status: e.status, interpreted_by: e.confirmedBy ?? null, critical: Boolean(e.critical), acknowledged: Boolean(e.acknowledged), device_measurements_unverified: !e.confirmedBy, measurements: Object.fromEntries(MEASURES.map(([k]) => [k, e.measurements?.[k] ?? null])), linked_order: e.order ?? null, source: e.source ?? null };
      if (i >= shown.length - detail) { const d = await ctx.call('GET', `/api/ecg/${encodeURIComponent(e.id)}`); if (d.status === 200) { const st = d.body.machine?.statements || []; row.device_statements = st; row.needing_attention = st.filter((s) => ATTENTION.test(s)); } }
      rows.push(row);
    }
    return {
      patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch, completeness: completeness(kept.length, rows.length, { ecgs_in_chart: all.length, order: 'oldest first', ...(kept.length > rows.length ? { shown: `the ${rows.length} most recent` } : {}), device_statements_included_for: `the latest ${Math.min(detail, rows.length)}` }),
      ecgs: rows, open_ecg_orders: b.openOrders ?? [],
      notes: ['Measurements are the ECG machine\'s unless interpreted_by names a clinician. null means the device recorded no value, not a normal one.', 'Call again with "ecg" for one tracing in full, and "compare_to" for the change from an earlier one.', ...(all.length === 0 ? ['No ECG is on record for this patient. That is an absence of tracings, not a normal ECG.'] : [])],
    };
  }
  const d = await ctx.get(`/api/ecg/${encodeURIComponent(idOfEcg(args.ecg))}`); const out = { branch: ctx.branch, ecg: describeEcg(d) };
  if (args.compare_to) {
    let otherId = null; const want = String(args.compare_to);
    if (want === 'prior') otherId = d.prior?.id || null;
    else if (want === 'first') { if (!args.patient) throw new ToolError('invalid-input', 'compare_to "first" needs the patient as well.'); const p = await ctx.patient(args.patient); const b = await ctx.get('/api/ecg', { patient: p.id }); const all = [...(b.ecgs || [])].sort((x, y) => (epochOf(x.at) ?? 0) - (epochOf(y.at) ?? 0)); otherId = all[0] && all[0].id !== d.id ? all[0].id : null; }
    else otherId = idOfEcg(want);
    if (!otherId) out.comparison = { with: null, note: `No ${want === 'first' ? 'earlier' : 'prior'} tracing is on record to compare with. "No change" cannot be concluded.` };
    else {
      const o = await ctx.get(`/api/ecg/${encodeURIComponent(otherId)}`); const a = o.measurements || {}; const b = d.measurements || {};
      const sa = (o.machine?.statements || []); const sb = (d.machine?.statements || []); const na = new Set(sa.map(norm)); const nb = new Set(sb.map(norm));
      out.comparison = {
        with: describeEcg(o, { withSignals: false }), hours_between: epochOf(o.at) != null && epochOf(d.at) != null ? round((epochOf(d.at) - epochOf(o.at)) / 36e5, 1) : null,
        measurement_changes: MEASURES.map(([k, label, unit]) => ({ measurement: label, unit, earlier: a[k] ?? null, this: b[k] ?? null, change: a[k] != null && b[k] != null ? round(b[k] - a[k], 1) : 'cannot be computed: a value is missing' })),
        device_statements_only_in_this: sb.filter((s) => !na.has(norm(s))), device_statements_only_in_earlier: sa.filter((s) => !nb.has(norm(s))), device_statements_in_both: sb.filter((s) => na.has(norm(s))),
        note: 'Differences between two device readings. Both sets are unverified unless a clinician interpreted the tracing; a statement that is absent may be a wording difference between devices. ecg_render with compare_to draws the two tracings together.',
      };
    }
  }
  return out;
}

// ---------- drawing ----------
const MINOR = [255, 214, 214]; const MAJOR = [240, 150, 150]; const PAPER = [255, 250, 248];
/** Draws leads on ECG paper. Returns { canvas, layout } where layout says how to convert picture pixels to time and voltage. */
export function drawEcg(signals, { fromMs = 0, toMs = null, pxPerMm = 4, speed = 25, gain = 10, title = '', markersMs = [] } = {}) {
  const period = signals[0]?.periodMs || 2; const total = Math.max(...signals.map((s) => s.mv.length)) * period; const end = Math.min(toMs ?? total, total); const start = Math.max(0, Math.min(fromMs, end - 200));
  const pxPerMs = (speed * pxPerMm) / 1000; const pxPerMv = gain * pxPerMm; const left = 46; const top = 22; const rowMm = 25; const rowH = rowMm * pxPerMm;
  const width = Math.ceil(left + (end - start) * pxPerMs + 8); const height = top + signals.length * rowH + 18; const c = new Canvas(width, height, PAPER);
  for (let x = left; x < width; x += pxPerMm) c.line(x, top, x, height - 18, MINOR); for (let y = top; y < height - 18; y += pxPerMm) c.line(left, y, width, y, MINOR);
  for (let x = left; x < width; x += 5 * pxPerMm) c.line(x, top, x, height - 18, MAJOR); for (let y = top; y <= height - 18; y += 5 * pxPerMm) c.line(left, y, width, y, MAJOR);
  const rows = [];
  signals.forEach((s, r) => {
    const base = top + r * rowH + rowH / 2; rows.push({ lead: s.name, baseline_y: Math.round(base) });
    c.text(2, base - 12, s.name, BLACK, { background: PAPER }); c.polyline([[30, base], [32, base], [32, base - pxPerMv], [40, base - pxPerMv], [40, base], [42, base]], BLACK); // 1 mV calibration step
    const i0 = Math.floor(start / s.periodMs); const i1 = Math.min(s.mv.length - 1, Math.ceil(end / s.periodMs)); let px = null; let py = null;
    for (let i = i0; i <= i1; i += 1) { const v = s.mv[i]; if (Number.isNaN(v)) { px = null; continue; } const x = left + (i * s.periodMs - start) * pxPerMs; const y = Math.max(top, Math.min(height - 19, base - v * pxPerMv)); if (px != null) c.line(px, py, x, y, BLACK); px = x; py = y; }
  });
  const tick = (end - start) > 4000 ? 1000 : 200; for (let t = Math.ceil(start / tick) * tick; t <= end; t += tick) { const x = left + (t - start) * pxPerMs; c.line(x, height - 18, x, height - 12, BLACK); c.text(x - 8, height - 9, tick === 1000 ? `${t / 1000}S` : `${t}`, BLACK, { background: PAPER }); }
  for (const t of markersMs || []) { const x = left + (Number(t) - start) * pxPerMs; if (x >= left && x < width) { c.line(x, top, x, height - 18, RED); c.text(x + 2, top + 2, `${Math.round(t)}`, RED, { background: PAPER }); } }
  c.text(left, 4, `${title} ${speed} MM/S ${gain} MM/MV`.trim(), BLACK, { background: PAPER });
  return { canvas: c, layout: { from_ms: start, to_ms: end, time_ms_at_x: `${start} + (x - ${left}) / ${round(pxPerMs, 4)}`, millivolts_at_y: `(baseline_y - y) / ${pxPerMv}`, pixels_per_second: round(pxPerMs * 1000, 1), pixels_per_millivolt: pxPerMv, small_square: '1 mm = 40 ms across, 0.1 mV up (at 25 mm/s, 10 mm/mV)', rows } };
}

async function ecgRender(args, ctx) {
  const d = await ctx.get(`/api/ecg/${encodeURIComponent(idOfEcg(args.ecg))}`); if (!Array.isArray(d.leads) || !d.leads.length) throw new ToolError('no-waveform', 'This ECG record carries no waveform samples. Only its measurements and statements exist (ecg_studies).');
  const want = listArg(args.leads).map((s) => s.toUpperCase()); const pick = (leads) => { const sigs = leads.map(leadSignal); if (!want.length) return sigs; const out = want.map((w) => sigs.find((s) => String(s.name).toUpperCase() === w)).filter(Boolean); if (!out.length) throw new ToolError('invalid-input', `None of the leads ${want.join(', ')} is in this ECG.`, { leads: sigs.map((s) => s.name) }); return out; };
  const sigs = pick(d.leads); const fromMs = args.from_seconds != null ? Number(args.from_seconds) * 1000 : 0; const toMs = args.to_seconds != null ? Number(args.to_seconds) * 1000 : null;
  const zoom = toMs != null && toMs - fromMs <= 3000; const opts = { fromMs, toMs, pxPerMm: intArg(args.pixels_per_mm, zoom ? 8 : 4, 2, 12), speed: [25, 50].includes(Number(args.speed_mm_per_s)) ? Number(args.speed_mm_per_s) : 25, gain: [5, 10, 20].includes(Number(args.gain_mm_per_mv)) ? Number(args.gain_mm_per_mv) : 10, markersMs: Array.isArray(args.markers_ms) ? args.markers_ms.map(Number).filter(Number.isFinite) : [] };
  const main = drawEcg(sigs, { ...opts, title: String(d.at || '').slice(0, 16) }); const images = [{ png: main.canvas.png(), caption: `ECG ${d.id} recorded ${d.at}` }];
  const out = { ecg: `Observation/${d.id}`, recorded: d.at, leads_drawn: sigs.map((s) => s.name), sampling: { period_ms: sigs[0].periodMs, samples_per_second: sigs[0].periodMs ? round(1000 / sigs[0].periodMs, 0) : null, seconds: sigs[0].periodMs ? round((sigs[0].mv.length * sigs[0].periodMs) / 1000, 1) : null }, picture: { width: main.canvas.width, height: main.canvas.height, ...main.layout }, signal_quality: sigs.map(leadQuality), waveform_estimate: rhythmEstimate(d.leads.map(leadSignal)) };
  if (args.interval_ms && Array.isArray(args.interval_ms) && args.interval_ms.length === 2) { const [a, b] = args.interval_ms.map(Number); out.interval = { from_ms: a, to_ms: b, duration_ms: round(Math.abs(b - a), 0), as_rate_per_min: Math.abs(b - a) > 0 ? round(60000 / Math.abs(b - a), 0) : null, note: 'Arithmetic on the two times given. Where the waves begin and end is the caller\'s reading of the tracing.' }; }
  if (args.compare_to) {
    const otherId = String(args.compare_to) === 'prior' ? d.prior?.id : idOfEcg(args.compare_to);
    if (!otherId) out.comparison = { note: 'No prior tracing is on record: nothing to draw beside this one.' };
    else { const o = await ctx.get(`/api/ecg/${encodeURIComponent(otherId)}`); if (Array.isArray(o.leads) && o.leads.length) { const other = drawEcg(pick(o.leads), { ...opts, markersMs: [], title: String(o.at || '').slice(0, 16) }); images.push({ png: other.canvas.png(), caption: `Earlier ECG ${o.id} recorded ${o.at}` }); out.comparison = { with: `Observation/${o.id}`, recorded: o.at, picture: 'second image, same leads, same scale' }; } else out.comparison = { with: `Observation/${otherId}`, note: 'The earlier ECG carries no waveform samples.' }; }
  }
  out.notes = ['Drawn from the stored samples on standard paper. Reading the rhythm and morphology is for the caller; this tool interprets nothing.', 'Use from_seconds and to_seconds (3 s or less doubles the magnification) and markers_ms to read intervals; interval_ms: [a, b] returns the duration between two times.'];
  return { ...out, _images: images };
}

export const tools = [
  {
    name: 'ecg_studies', namespace: 'ecg', readOnly: true,
    title: 'ECGs in time order, one in full, or two compared',
    description: 'With a patient: every ECG oldest first with the device measurements (rate, PR, QRS, QT, QTc, axis), reading status and who interpreted it. With an ECG id: that tracing in full, with device measurements labelled verified or unverified, device statements (urgent phrases repeated first), any clinician interpretation, per-lead signal quality, and a rate estimated from the waveform to cross-check the device. With compare_to ("prior", "first" or an id): the change in each measurement and the statements that appeared or disappeared. A value the device did not record is reported as missing, not as normal.',
    input: { type: 'object', properties: { patient: { type: 'string', description: 'Patient id or MRN.' }, ecg: { type: 'string', description: 'ECG Observation id (as listed).' }, compare_to: { type: 'string', description: '"prior" (the tracing before it), "first" (needs patient), or another ECG id.' }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'integer' }, statements_for_latest: { type: 'integer', description: 'List mode: include device statements for the latest N tracings. Default 3.' } } },
    removes: 'RC6, RC7, RC10. Practice frictions: S07 F1, S19 F1 (no prior numbers or deltas), S07 F4, S19 F6 (device values unlabelled), S19 F5 (critical machine statement below the fold), S07 F5 (no signal quality), S07 F8, S19 F10 (same-day recordings), S19 F8 (fixed comparator), S07 F11.',
    example: { patient: '<MRN>' },
    handler: ecgStudies,
  },
  {
    name: 'ecg_render', namespace: 'ecg', readOnly: true,
    title: 'An ECG tracing on standard paper as a PNG',
    description: 'Draws the stored waveform of an ECG on a 1 mm grid at 25 mm/s and 10 mm/mV (or 50 mm/s, 5 or 20 mm/mV), all leads or chosen ones, the whole recording or a time window at higher magnification, with a 1 mV calibration step, time ticks, optional marker lines at given times and an optional second picture of an earlier tracing at the same scale. Returns how to convert picture pixels to milliseconds and millivolts, per-lead signal quality and a waveform rate estimate.',
    input: { type: 'object', required: ['ecg'], properties: { ecg: { type: 'string', description: 'ECG Observation id.' }, leads: { type: 'array', items: { type: 'string' }, description: 'For example ["II", "V1"]. Default all.' }, from_seconds: { type: 'number' }, to_seconds: { type: 'number' }, speed_mm_per_s: { type: 'number', description: '25 (default) or 50.' }, gain_mm_per_mv: { type: 'number', description: '10 (default), 5 or 20.' }, pixels_per_mm: { type: 'integer', description: '2 to 12. Default 4 (8 for a window of 3 s or less).' }, markers_ms: { type: 'array', items: { type: 'number' }, description: 'Times in ms to mark with a vertical line.' }, interval_ms: { type: 'array', items: { type: 'number' }, description: '[a, b]: returns the duration between two times.' }, compare_to: { type: 'string', description: '"prior" or another ECG id: drawn as a second image.' } } },
    output: 'JSON (layout, quality, estimate) and one or two PNG images.',
    removes: 'RC8. Practice frictions: S07 F3, S19 F2 (trace clipped or off-screen), S07 F2 (dialog covers the trace), S07 F7, S19 F3.',
    example: { ecg: '<ECG Observation id>', leads: ['II'], from_seconds: 0, to_seconds: 3 },
    handler: ecgRender,
  },
];
