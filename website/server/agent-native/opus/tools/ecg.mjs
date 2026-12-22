// ecg_*: the 12-lead waveforms as numbers an agent can reason about. Beat detection, rhythm regularity, median beats,
// interval and axis estimates, ST deviation per lead, signal quality, serial comparison and a standard-paper PNG.
// Everything computed here is labelled as a screening estimate next to the device's own values; nothing is a read.
import { ToolError, round, ctMs, ctIso, toIso, refOf, idFromRef, codings, conceptText } from '../core/util.mjs';
import { Raster } from '../core/raster.mjs';
import { loadPatient } from './patient.mjs';

const MDC = 'urn:oid:2.16.840.1.113883.6.24';
const LEAD_ORDER = ['I', 'II', 'III', 'aVR', 'aVL', 'aVF', 'V1', 'V2', 'V3', 'V4', 'V5', 'V6'];
const MEAS = { '8867-4': 'rate', '8625-6': 'pr', '8633-0': 'qrs', '8634-8': 'qt', '8636-3': 'qtc', '8638-9': 'axis', 'ecg-rr-interval': 'rr', 'ecg-p-duration': 'p', 'ecg-p-axis': 'pAxis', 'ecg-t-axis': 'tAxis' };
const CONTIGUOUS = { inferior: ['II', 'III', 'aVF'], lateral: ['I', 'aVL', 'V5', 'V6'], septal: ['V1', 'V2'], anterior: ['V3', 'V4'] };
const MACHINE_PREFIX = /^Machine interpretation, not a physician read:\s*/i;
const DISCLAIMER = 'Computed screening estimates from the stored samples (agent-native DSP). They are not a physician interpretation and do not replace the device values or a read.';

const isEcg = (o) => o?.resourceType === 'Observation' && codings(o.code).some((c) => c.code === '11524-6') && (o.component || []).some((c) => c.valueSampledData);
const isEcgReport = (r) => r?.resourceType === 'DiagnosticReport' && (r.category || []).some((c) => (c.coding || []).some((x) => x.code === 'ecg'));
const isMachineReport = (r) => (r.extension || []).some((x) => x.url === 'urn:hospital-desktop:ecg-machine' && x.valueBoolean === true);

/** Leads as { name -> { mv: Float64Array, periodMs, lower, upper, raw } }. */
export function leadsOf(o) {
  const out = {};
  for (const c of o.component || []) {
    const sd = c.valueSampledData; if (!sd?.data) continue;
    const coding = (c.code?.coding || []).find((x) => x.system === MDC) || c.code?.coding?.[0] || {};
    const name = coding.display || c.code?.text || coding.code;
    const raw = sd.data.trim().split(/\s+/).map(Number);
    const f = sd.factor ?? 1; const o0 = sd.origin?.value ?? 0;
    out[name] = { mv: Float64Array.from(raw, (v) => o0 + v * f), periodMs: sd.period || 2, lower: sd.lowerLimit ?? null, upper: sd.upperLimit ?? null, raw, code: coding.code };
  }
  return out;
}
export function deviceValues(o) {
  const out = {};
  for (const c of o.component || []) for (const x of c.code?.coding || []) if (MEAS[x.code] && c.valueQuantity?.value != null) out[MEAS[x.code]] = c.valueQuantity.value;
  return out;
}
const machineText = (o) => (typeof o.valueString === 'string' ? o.valueString.replace(MACHINE_PREFIX, '').trim() : null);
const statementsOf = (t) => String(t || '').split(/\.\s*|\n/).map((s) => s.trim()).filter(Boolean);

// ---------- DSP ----------
function movingAverage(x, w) {
  const n = x.length; const out = new Float64Array(n); let s = 0; const h = Math.floor(w / 2);
  const pre = new Float64Array(n + 1); for (let i = 0; i < n; i += 1) pre[i + 1] = pre[i] + x[i];
  for (let i = 0; i < n; i += 1) { const a = Math.max(0, i - h); const b = Math.min(n, i + h + 1); out[i] = (pre[b] - pre[a]) / (b - a); }
  void s; return out;
}
/** Baseline wander removal: subtract a two-stage moving average (~0.2 s then ~0.6 s). */
function detrend(mv, periodMs) {
  const b = movingAverage(movingAverage(mv, Math.round(200 / periodMs)), Math.round(600 / periodMs));
  return Float64Array.from(mv, (v, i) => v - b[i]);
}
const median = (arr) => { const a = [...arr].filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

/** Pan-Tompkins-style R detection on the combined slope energy of all usable leads, refined on the chosen lead. */
export function detectBeats(leads) {
  const names = Object.keys(leads); if (!names.length) return { peaks: [], periodMs: 2 };
  const periodMs = leads[names[0]].periodMs; const n = Math.min(...names.map((k) => leads[k].mv.length));
  const clean = {}; for (const k of names) clean[k] = detrend(leads[k].mv.subarray(0, n), periodMs);
  const energy = new Float64Array(n);
  for (const k of names) { const x = clean[k]; for (let i = 2; i < n - 2; i += 1) { const d = (2 * x[i + 1] + x[i + 2] - x[i - 2] - 2 * x[i - 1]) / 8; energy[i] += d * d; } }
  const integ = movingAverage(energy, Math.round(120 / periodMs));
  const sorted = Float64Array.from(integ).sort(); const p98 = sorted[Math.floor(sorted.length * 0.98)] || 0;
  const thr = p98 * 0.3; const refractory = Math.round(250 / periodMs); const peaks = [];
  let i = 0;
  while (i < n) {
    if (integ[i] > thr) { let j = i; let best = i; while (j < n && integ[j] > thr) { if (integ[j] > integ[best]) best = j; j += 1; } if (!peaks.length || best - peaks[peaks.length - 1] > refractory) peaks.push(best); i = j + 1; } else i += 1;
  }
  // Refine to the extreme of the best lead around each energy peak.
  const ref = clean.II ? 'II' : names[0]; const w = Math.round(80 / periodMs); const x = clean[ref];
  const pol = (() => { let pos = 0; let neg = 0; for (const p of peaks) { let mx = -Infinity; let mn = Infinity; for (let k = Math.max(0, p - w); k < Math.min(n, p + w); k += 1) { mx = Math.max(mx, x[k]); mn = Math.min(mn, x[k]); } pos += mx; neg += -mn; } return pos >= neg ? 1 : -1; })();
  const refined = peaks.map((p) => { let b = p; for (let k = Math.max(0, p - w); k < Math.min(n, p + w); k += 1) if (pol * x[k] > pol * x[b]) b = k; return b; });
  // Drop beats too close to the edges for a full median-beat window.
  return { peaks: refined, edgeSafe: refined.filter((p) => p > Math.round(300 / periodMs) && p < n - Math.round(500 / periodMs)), periodMs, n, clean, refLead: ref };
}

function rhythm(peaks, periodMs) {
  const rr = []; for (let i = 1; i < peaks.length; i += 1) rr.push((peaks[i] - peaks[i - 1]) * periodMs);
  if (rr.length < 2) return { rrMs: rr, note: 'Fewer than three beats found: rhythm metrics not computed.' };
  const med = median(rr); const mean = rr.reduce((a, b) => a + b, 0) / rr.length;
  const sdnn = Math.sqrt(rr.reduce((s, v) => s + (v - mean) ** 2, 0) / rr.length);
  const diffs = rr.slice(1).map((v, i) => v - rr[i]); const rmssd = Math.sqrt(diffs.reduce((s, d) => s + d * d, 0) / Math.max(1, diffs.length));
  const cv = sdnn / mean;
  const premature = []; for (let i = 0; i < rr.length - 1; i += 1) if (rr[i] < 0.8 * med && rr[i + 1] > 1.1 * med) premature.push({ beat: i + 1, rrMs: Math.round(rr[i]), followingMs: Math.round(rr[i + 1]) });
  const successiveIrregular = diffs.filter((d) => Math.abs(d) > 0.1 * med).length / Math.max(1, diffs.length);
  let pattern = 'regular';
  if (cv > 0.12 && successiveIrregular > 0.5 && premature.length < rr.length / 3) pattern = 'irregularly irregular (screening: consider AF/flutter with variable block; needs a read)';
  else if (premature.length) pattern = 'regular with premature beats';
  else if (cv > 0.08) pattern = 'mildly irregular (e.g. sinus arrhythmia)';
  return { beats: peaks.length, rateBpm: Math.round(60000 / med), rrMedianMs: Math.round(med), rrMinMs: Math.round(Math.min(...rr)), rrMaxMs: Math.round(Math.max(...rr)), sdnnMs: Math.round(sdnn), rmssdMs: Math.round(rmssd), cv: round(cv, 3), pattern, premature };
}

/** Median beat per lead, from -300 ms to +500 ms around R. */
function medianBeats(det) {
  const { clean, edgeSafe, periodMs } = det; const pre = Math.round(300 / periodMs); const post = Math.round(500 / periodMs);
  const out = {}; if (edgeSafe.length < 2) return { beats: out, pre, len: pre + post };
  for (const [k, x] of Object.entries(clean)) {
    const m = new Float64Array(pre + post); const col = new Float64Array(edgeSafe.length);
    for (let t = 0; t < pre + post; t += 1) { for (let b = 0; b < edgeSafe.length; b += 1) col[b] = x[edgeSafe[b] - pre + t]; m[t] = median(col); }
    out[k] = m;
  }
  return { beats: out, pre, len: pre + post };
}

/** Fiducial estimates from the median beats: QRS onset/offset, T end, PR baseline, J+60 ST level per lead, axis. */
function fiducials(mb, periodMs, rrMs) {
  const names = Object.keys(mb.beats); if (!names.length) return null;
  const L = mb.len; const R = mb.pre; const slope = new Float64Array(L);
  for (const k of names) { const x = mb.beats[k]; for (let t = 1; t < L; t += 1) slope[t] += Math.abs(x[t] - x[t - 1]); }
  const sMax = Math.max(...slope.subarray(Math.max(1, R - Math.round(60 / periodMs)), R + Math.round(60 / periodMs)));
  const qrsThr = sMax * 0.12; const flat = Math.round(10 / periodMs);
  let on = R; while (on > R - Math.round(120 / periodMs)) { let quiet = true; for (let t = on - flat; t < on; t += 1) if (slope[t] > qrsThr) { quiet = false; break; } if (quiet) break; on -= 1; }
  let off = R; while (off < R + Math.round(140 / periodMs)) { let quiet = true; for (let t = off; t < off + flat; t += 1) if (slope[t] > qrsThr) { quiet = false; break; } if (quiet) break; off += 1; }
  const baseFrom = Math.max(0, on - Math.round(40 / periodMs)); const baseTo = Math.max(1, on - Math.round(10 / periodMs));
  const j60 = Math.min(L - 1, off + Math.round(60 / periodMs));
  const st = {}; const qrsNet = {}; const tAmp = {};
  const tSearchEnd = Math.min(L - 1, R + Math.round(Math.min(480, (rrMs || 800) * 0.65) / periodMs));
  let tEndVotes = [];
  for (const k of names) {
    const x = mb.beats[k]; const base = median(Array.from(x.subarray(baseFrom, baseTo)));
    st[k] = round(x[j60] - base, 3);
    let mx = -Infinity; let mn = Infinity; for (let t = on; t <= off; t += 1) { mx = Math.max(mx, x[t] - base); mn = Math.min(mn, x[t] - base); }
    qrsNet[k] = mx + mn;
    // T wave: largest deviation after J+80; T end = where the downslope from the peak returns within 10% of the peak.
    let tp = Math.min(L - 1, off + Math.round(80 / periodMs)); for (let t = tp; t < tSearchEnd; t += 1) if (Math.abs(x[t] - base) > Math.abs(x[tp] - base)) tp = t;
    const amp = x[tp] - base; tAmp[k] = round(amp, 3);
    if (Math.abs(amp) > 0.1) { let te = tp; while (te < L - 1 && Math.abs(x[te] - base) > 0.1 * Math.abs(amp)) te += 1; if (te < L - 1) tEndVotes.push(te); }
  }
  tEndVotes = tEndVotes.sort((a, b) => a - b);
  const tEnd = tEndVotes.length >= 3 ? tEndVotes[Math.floor(tEndVotes.length * 0.75)] : null; // late-ish consensus (QT is measured to the latest T end)
  const axis = qrsNet.I != null && qrsNet.aVF != null ? Math.round(Math.atan2(qrsNet.aVF, qrsNet.I) * 180 / Math.PI) : null;
  return { qrsMs: Math.round((off - on) * periodMs), qtMs: tEnd != null ? Math.round((tEnd - on) * periodMs) : null, axisDeg: axis, stMv: st, tAmplitudeMv: tAmp, jPointOffsetMs: Math.round((off - R) * periodMs), onsetIdx: on, offsetIdx: off, tEndIdx: tEnd, rIdx: R };
}
const axisLabel = (a) => (a == null ? null : a >= -30 && a <= 90 ? 'normal' : a < -30 && a >= -90 ? 'left axis deviation' : a > 90 && a <= 180 ? 'right axis deviation' : 'extreme axis');
export function qtCorrections(qt, rr) {
  if (qt == null || !rr) return null; const s = rr / 1000; const hr = 60000 / rr;
  return { bazett: Math.round(qt / Math.sqrt(s)), fridericia: Math.round(qt / Math.cbrt(s)), framingham: Math.round(qt + 154 * (1 - s)), hodges: Math.round(qt + 1.75 * (hr - 60)), note: 'Bazett over-corrects at fast rates; Fridericia/Framingham are steadier above ~90/min.' };
}
function quality(leads) {
  const out = {};
  for (const [k, l] of Object.entries(leads)) {
    const x = l.mv; const n = x.length; let mean = 0; for (const v of x) mean += v; mean /= n;
    let sd = 0; for (const v of x) sd += (v - mean) ** 2; sd = Math.sqrt(sd / n);
    let hf = 0; for (let i = 1; i < n - 1; i += 1) hf += Math.abs(x[i + 1] - 2 * x[i] + x[i - 1]); hf /= n;
    const sat = l.lower != null ? l.raw.filter((v) => v <= l.lower || v >= l.upper).length / n : 0;
    const issues = [];
    if (sd < 0.02) issues.push('flat / possible lead-off');
    if (hf > 0.05) issues.push('high-frequency noise');
    if (Math.max(...x) - Math.min(...x) > 8) issues.push('large baseline excursion');
    out[k] = { sdMv: round(sd, 3), noiseIndex: round(hf, 4), issues, saturationShare: sat > 0.02 ? round(sat, 3) : 0 };
  }
  const medNoise = median(Object.values(out).map((v) => v.noiseIndex)) || 0;
  for (const v of Object.values(out)) if (medNoise && v.noiseIndex > 1.8 * medNoise && !v.issues.includes('high-frequency noise')) v.issues.push('noisier than the other leads (relative)');
  const bad = Object.entries(out).filter(([, v]) => v.issues.length).map(([k]) => k);
  return { perLead: out, unusableLeads: bad, overall: bad.length === 0 ? 'good' : bad.length <= 2 ? 'fair' : 'poor' };
}
function stScreen(st) {
  const findings = [];
  for (const [region, ls] of Object.entries(CONTIGUOUS)) {
    const up = ls.filter((l) => st[l] != null && st[l] >= (['V2', 'V3'].includes(l) ? 0.2 : 0.1));
    const down = ls.filter((l) => st[l] != null && st[l] <= -0.05);
    if (up.length >= 2) findings.push({ region, kind: 'ST elevation >= threshold in >= 2 contiguous leads', leads: up, values: Object.fromEntries(up.map((l) => [l, st[l]])) });
    if (down.length >= 2) findings.push({ region, kind: 'ST depression >= 0.05 mV in >= 2 contiguous leads', leads: down, values: Object.fromEntries(down.map((l) => [l, st[l]])) });
  }
  return findings;
}

export function analyse(o) {
  const leads = leadsOf(o); const names = Object.keys(leads);
  if (!names.length) throw new ToolError('This ECG has no sampled waveform data.');
  const periodMs = leads[names[0]].periodMs; const n = leads[names[0]].mv.length;
  const det = detectBeats(leads); const rh = rhythm(det.peaks, periodMs);
  const mb = medianBeats(det); const fid = fiducials(mb, periodMs, rh.rrMedianMs);
  const q = quality(leads); const dev = deviceValues(o);
  const computed = { rate: rh.rateBpm ?? null, rr: rh.rrMedianMs ?? null, qrs: fid?.qrsMs ?? null, qt: fid?.qtMs ?? null, qtc: fid?.qtMs != null && rh.rrMedianMs ? qtCorrections(fid.qtMs, rh.rrMedianMs).bazett : null, axis: fid?.axisDeg ?? null };
  const agreement = Object.fromEntries(Object.entries(computed).filter(([k, v]) => v != null && dev[k] != null).map(([k, v]) => { const d = v - dev[k]; const tol = { rate: 5, rr: 60, qrs: 20, qt: 40, qtc: 40, axis: 30 }[k]; return [k, { device: dev[k], computed: v, delta: d, agrees: Math.abs(k === 'axis' ? ((d + 540) % 360) - 180 : d) <= tol }]; }));
  return {
    sampling: { hz: Math.round(1000 / periodMs), seconds: round((n * periodMs) / 1000, 2), leads: LEAD_ORDER.filter((l) => leads[l]).concat(names.filter((l) => !LEAD_ORDER.includes(l))) },
    device: { values: dev, statements: statementsOf(machineText(o)), label: 'Device (machine) values: not a physician read' },
    computed: { ...computed, qtCorrections: fid?.qtMs != null ? qtCorrections(fid.qtMs, rh.rrMedianMs) : null, deviceQtCorrections: dev.qt != null && (dev.rr || dev.rate) ? qtCorrections(dev.qt, dev.rr || 60000 / dev.rate) : null, axisLabel: axisLabel(fid?.axisDeg ?? dev.axis ?? null), stAtJ60Mv: fid?.stMv ?? {}, tAmplitudeMv: fid?.tAmplitudeMv ?? {}, stScreen: fid ? stScreen(fid.stMv) : [] },
    rhythm: rh, agreement, quality: q,
    beatsSec: det.peaks.map((p) => round((p * periodMs) / 1000, 3)),
    _det: det, _fid: fid, _mb: mb,
  };
}

async function ecgsFor(env, pid) { return (await env.data.ecgs(pid)).filter(isEcg).sort((a, b) => (ctMs(a) ?? 0) - (ctMs(b) ?? 0)); }
async function getEcg(env, id) {
  const o = await env.data.get('Observation', idFromRef(id));
  if (!o || !isEcg(o)) throw new ToolError(`No ECG Observation ${id} on this branch. Use ecg_list to find ids.`, { code: 'not-found', status: 404 });
  return o;
}
async function reportsByEcg(env, pid) {
  const m = new Map();
  for (const r of (await env.data.forPatient('DiagnosticReport', pid)).filter(isEcgReport)) for (const res of r.result || []) { const k = idFromRef(res.reference); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
}
const reportView = (r) => ({ ref: `DiagnosticReport/${r.id}`, status: r.status, kind: isMachineReport(r) ? 'machine' : 'physician', conclusion: r.conclusion ?? null, critical: (r.extension || []).find((e) => e.url === 'urn:hospital-desktop:ecg-critical')?.valueString ?? null, author: r.performer?.[0]?.display ?? null, issued: r.issued ?? null });
const strip = (r) => { const { _det, _fid, _mb, ...rest } = r; return rest; };

// ---------- rendering ----------
function renderEcg(o, a, opts = {}) {
  const leads = leadsOf(o); const names = Object.keys(leads); const periodMs = leads[names[0]].periodMs; const n = leads[names[0]].mv.length;
  const pxmm = Math.min(8, Math.max(2, opts.pxPerMm || 4)); const speed = 25; const gain = 10; // mm/s, mm/mV
  const secs = (n * periodMs) / 1000; const colSecs = secs / 4;
  const layout = opts.layout === 'rhythm' ? 'rhythm' : '12lead';
  const rowsDef = layout === 'rhythm' ? (opts.leads?.length ? opts.leads : ['II']).map((l) => [[l, 0, secs]]) : [['I', 'aVR', 'V1', 'V4'], ['II', 'aVL', 'V2', 'V5'], ['III', 'aVF', 'V3', 'V6']].map((row) => row.map((l, c) => [l, c * colSecs, (c + 1) * colSecs])).concat([[[opts.rhythmLead || 'II', 0, secs]]]);
  const rowMm = 30; const W = Math.round(secs * speed * pxmm) + 20; const H = Math.round(rowsDef.length * rowMm * pxmm) + 34;
  const r = new Raster(W, H, [255, 255, 255]);
  for (let x = 10, k = 0; x < W - 9; x += pxmm, k += 1) r.rect(x, 26, k % 5 === 0 ? 1 : 1, H - 30, k % 5 === 0 ? [240, 160, 160] : [252, 225, 225]);
  for (let y = 26, k = 0; y < H - 3; y += pxmm, k += 1) r.rect(10, y, W - 20, 1, k % 5 === 0 ? [240, 160, 160] : [252, 225, 225]);
  r.text(`${o.id}  ${toIso(o.effectiveDateTime) || ''}  25 mm/s  10 mm/mV  ${opts.title || ''}`.slice(0, Math.floor(W / 12)), 10, 6, [40, 40, 40], 2);
  const det = opts.beats ? detectBeats(leads) : null;
  rowsDef.forEach((row, ri) => {
    const mid = 26 + (ri + 0.5) * rowMm * pxmm;
    for (const [lead, t0, t1] of row) {
      const L = leads[lead]; const x0 = 10 + t0 * speed * pxmm;
      r.text(lead, x0 + 4, mid - rowMm * pxmm * 0.45, [20, 20, 120], 2);
      if (!L) { r.text('missing', x0 + 40, mid, [200, 0, 0], 2); continue; }
      const base = median(Array.from(L.mv.subarray(Math.floor(t0 * 1000 / periodMs), Math.floor(t1 * 1000 / periodMs)).filter((_, i) => i % 5 === 0))) || 0;
      let px = null; let py = null;
      for (let i = Math.floor(t0 * 1000 / periodMs); i < Math.min(n, Math.floor(t1 * 1000 / periodMs)); i += 1) {
        const x = 10 + (i * periodMs / 1000) * speed * pxmm; const y = mid - (L.mv[i] - base) * gain * pxmm;
        const yc = Math.max(26, Math.min(H - 4, y)); if (px != null) r.line(px, py, x, yc, [0, 0, 0]); px = x; py = yc;
      }
      if (t0 > 0) r.rect(x0, mid - 6 * pxmm, 1, 12 * pxmm, [0, 0, 0]);
    }
  });
  if (det) for (const p of det.peaks) { const x = 10 + (p * periodMs / 1000) * speed * pxmm; r.rect(x, H - 10, 2, 8, [0, 120, 255]); }
  return { png: r.png(), width: W, height: H, layout, pxPerMm: pxmm };
}

function textDiff(a, b) { const A = new Set(statementsOf(a).map((s) => s.toLowerCase())); const B = new Set(statementsOf(b).map((s) => s.toLowerCase())); return { added: [...B].filter((s) => !A.has(s)), removed: [...A].filter((s) => !B.has(s)), unchanged: [...B].filter((s) => A.has(s)) }; }

export default [
  {
    name: 'ecg_list', title: 'Every ECG for a patient with device values, read status and critical flags',
    description: 'Lists all 12-lead ECGs (ascending clinical time) with device measurements, the device statement (labelled machine), whether a physician interpretation exists and its status, critical flags, encounter, and the interval to the previous tracing. Unread = no physician report (machine reports do not count).',
    input: { patient: { type: 'string' }, unreadOnly: { type: 'boolean' } }, required: ['patient'], rootCauses: ['RC10', 'RC1'], frictions: ['S07 E1', 'S19 E3', 'S19 P3'],
    example: { patient: '<mrn or Patient id>' },
    async handler(a, env) {
      // Every ECG observation the chart lists (Cardiology history shows them with or without a stored waveform).
      const { pid, pref } = await loadPatient(env, a.patient); const ecgs = (await env.data.ecgs(pid)).sort((x, y) => (ctMs(x) ?? 0) - (ctMs(y) ?? 0)); const reps = await reportsByEcg(env, pid);
      let prev = null;
      const rows = ecgs.map((o) => {
        const rs = (reps.get(o.id) || []).map(reportView); const phys = rs.filter((x) => x.kind === 'physician');
        const t = ctMs(o); const row = { id: o.id, ref: `Observation/${o.id}`, at: ctIso(o), hoursSincePrevious: prev != null && t != null ? round((t - prev) / 3600000, 1) : null, encounter: o.encounter?.reference ?? null, device: deviceValues(o), deviceStatement: machineText(o), deviceCritical: (o.interpretation || []).some((i) => (i.coding || []).some((c) => c.code === 'HH')), readStatus: phys.length ? phys[0].status : 'unread', physicianReports: phys, machineReports: rs.filter((x) => x.kind === 'machine').length, leads: (o.component || []).filter((c) => c.valueSampledData).length, waveform: isEcg(o), status: o.status ?? null, versionId: o.meta?.versionId ?? null };
        prev = t ?? prev; return row;
      });
      const out = a.unreadOnly ? rows.filter((r) => r.readStatus === 'unread') : rows;
      return { patient: pref, total: rows.length, unread: rows.filter((r) => r.readStatus === 'unread').length, ecgs: out, note: rows.length ? 'Device statements are machine output, never a read.' : 'No ECG recorded for this patient on this branch (absence of a tracing, not a normal ECG).', _patientRef: pref };
    },
  },
  {
    name: 'ecg_analyze', title: 'Waveform analysis: beats, rhythm regularity, intervals, axis, ST per lead, signal quality',
    description: 'Runs beat detection over all leads, builds median beats, and estimates rate, RR variability and pattern, QRS, QT and four QTc corrections, QRS axis, ST deviation at J+60 ms per lead (with a contiguous-lead screen), T amplitude, per-lead signal quality, and agreement with the device values. All results are labelled screening estimates with explicit uncertainty; not a read.',
    input: { ecg: { type: 'string', description: 'Observation id (ecg-...) or Observation/id' }, patient: { type: 'string', description: 'Alternative: latest ECG for this patient' }, includeBeatTimes: { type: 'boolean' } },
    rootCauses: ['RC10'], frictions: ['S19 E4', 'S07 P2', 'S19 P1'], example: { ecg: '<ecg observation id>' },
    async handler(a, env) {
      let o;
      if (a.ecg) o = await getEcg(env, a.ecg); else if (a.patient) { const { pid } = await loadPatient(env, a.patient); const all = await ecgsFor(env, pid); o = all[all.length - 1]; if (!o) throw new ToolError('This patient has no ECG.', { code: 'not-found', status: 404 }); } else throw new ToolError('Give ecg or patient.');
      const res = strip(analyse(o)); if (!a.includeBeatTimes) delete res.beatsSec;
      return { ecg: `Observation/${o.id}`, at: toIso(o.effectiveDateTime), ...res, disclaimer: DISCLAIMER, _patientRef: o.subject?.reference };
    },
  },
  {
    name: 'ecg_compare', title: 'Serial ECG comparison: interval, axis, rate, ST and statement changes',
    description: 'Compares two ECGs (or the latest against its prior for a patient): device and computed deltas for rate/PR/QRS/QT/QTc/axis, per-lead ST change at J+60, new contiguous ST findings, QRS widening, QTc prolongation, axis shift, and which device statements appeared or disappeared. Flags are change prompts, not diagnoses.',
    input: { patient: { type: 'string' }, current: { type: 'string' }, prior: { type: 'string' } }, rootCauses: ['RC10', 'RC4'], frictions: ['S07 E2', 'S19 E2', 'S07 E3'],
    example: { patient: '<mrn>' },
    async handler(a, env) {
      let cur; let pri;
      if (a.current) cur = await getEcg(env, a.current);
      if (a.prior) pri = await getEcg(env, a.prior);
      if (!cur || !pri) {
        const pid = a.patient ? (await loadPatient(env, a.patient)).pid : idFromRef((cur || pri)?.subject?.reference);
        if (!pid) throw new ToolError('Give patient, or current and prior ECG ids.');
        const all = await ecgsFor(env, pid);
        if (!cur) cur = all[all.length - 1];
        if (!pri) { const ix = all.findIndex((x) => x.id === cur?.id); pri = ix > 0 ? all[ix - 1] : null; }
      }
      if (!cur) throw new ToolError('No ECG found.', { code: 'not-found', status: 404 });
      if (!pri) return { current: `Observation/${cur.id}`, prior: null, note: 'No earlier ECG for this patient: no comparison possible (first tracing).', _patientRef: cur.subject?.reference };
      if (cur.subject?.reference !== pri.subject?.reference) throw new ToolError('The two ECGs belong to different patients.');
      const A = analyse(pri); const B = analyse(cur);
      const keys = ['rate', 'pr', 'qrs', 'qt', 'qtc', 'axis'];
      const deviceDelta = Object.fromEntries(keys.filter((k) => A.device.values[k] != null && B.device.values[k] != null).map((k) => [k, { prior: A.device.values[k], current: B.device.values[k], delta: B.device.values[k] - A.device.values[k] }]));
      const computedDelta = Object.fromEntries(['rate', 'qrs', 'qt', 'qtc', 'axis'].filter((k) => A.computed[k] != null && B.computed[k] != null).map((k) => [k, { prior: A.computed[k], current: B.computed[k], delta: B.computed[k] - A.computed[k] }]));
      const stChange = Object.fromEntries(Object.keys(B.computed.stAtJ60Mv).filter((l) => A.computed.stAtJ60Mv[l] != null).map((l) => [l, round(B.computed.stAtJ60Mv[l] - A.computed.stAtJ60Mv[l], 3)]));
      const flags = [];
      const both = (k) => [['device', deviceDelta[k]?.delta], ['computed', computedDelta[k]?.delta]].filter(([, d]) => d != null);
      const flag = (k, test, text) => { const hits = both(k).filter(([, d]) => test(d)); if (hits.length) flags.push(`${text(hits[0][1])} (${hits.map(([s]) => s).join(' + ')})`); };
      flag('qrs', (d) => d >= 20, (d) => `QRS widened by ${d} ms`);
      flag('pr', (d) => Math.abs(d) >= 40, (d) => `PR changed by ${d} ms`);
      flag('qtc', (d) => d >= 30, (d) => `QTc longer by ${d} ms`);
      flag('axis', (d) => Math.abs(((d + 540) % 360) - 180) >= 30, (d) => `QRS axis shifted ${Math.abs(((d + 540) % 360) - 180)} degrees`);
      flag('rate', (d) => Math.abs(d) >= 20, (d) => `Rate changed by ${d}/min`);
      const qtcNow = B.device.values.qtc ?? B.computed.qtc; if (qtcNow != null && qtcNow >= 500) flags.push(`QTc ${qtcNow} ms (>= 500)`);
      const newSt = B.computed.stScreen.filter((f) => !A.computed.stScreen.some((g) => g.region === f.region && g.kind === f.kind));
      for (const f of newSt) flags.push(`New ${f.kind.split(' ')[0] + ' ' + f.kind.split(' ')[1]} (${f.region}: ${f.leads.join(', ')})`);
      const bigSt = Object.entries(stChange).filter(([, d]) => Math.abs(d) >= 0.1).map(([l, d]) => ({ lead: l, deltaMv: d }));
      return {
        current: { ref: `Observation/${cur.id}`, at: toIso(cur.effectiveDateTime), quality: B.quality.overall }, prior: { ref: `Observation/${pri.id}`, at: toIso(pri.effectiveDateTime), quality: A.quality.overall },
        hoursApart: round(((ctMs(cur) ?? 0) - (ctMs(pri) ?? 0)) / 3600000, 1), deviceDelta, computedDelta, stChangeMv: stChange, leadsWithStChange: bigSt,
        rhythm: { prior: A.rhythm.pattern, current: B.rhythm.pattern }, statements: textDiff(A.device.statements.join('. '), B.device.statements.join('. ')),
        changePrompts: flags, qualityCaveat: [A, B].some((x) => x.quality.overall !== 'good') ? 'At least one tracing has lead-quality issues; computed ST deltas in those leads are unreliable.' : null,
        disclaimer: DISCLAIMER, _patientRef: cur.subject?.reference,
      };
    },
  },
  {
    name: 'ecg_render', title: 'Render an ECG on standard paper (25 mm/s, 10 mm/mV) as PNG',
    description: 'Draws the standard 3x4 12-lead layout with a rhythm strip, or rhythm-only strips for chosen leads, on a calibrated grid; optional beat markers from the detector. Returns an MCP image plus a render URL.',
    input: { ecg: { type: 'string' }, layout: { type: 'string', enum: ['12lead', 'rhythm'] }, leads: { type: 'array', items: { type: 'string' } }, rhythmLead: { type: 'string' }, pxPerMm: { type: 'number' }, beats: { type: 'boolean' } },
    required: ['ecg'], rootCauses: ['RC10', 'RC9'], frictions: ['S07 E4', 'S19 E4'], example: { ecg: '<ecg observation id>', layout: '12lead' },
    async handler(a, env) {
      const o = await getEcg(env, a.ecg); const out = renderEcg(o, a, a);
      return { ecg: `Observation/${o.id}`, at: toIso(o.effectiveDateTime), layout: out.layout, size: { width: out.width, height: out.height }, paper: { speedMmPerS: 25, gainMmPerMv: 10, pxPerMm: out.pxPerMm }, renderUrl: `/agent-native/render/ecg_render?ecg=${o.id}`, _images: [{ mime: 'image/png', data: out.png }], _patientRef: o.subject?.reference };
    },
  },
  {
    name: 'ecg_interpret', title: 'Save a physician ECG interpretation through the ECG route (preview by default)', write: true,
    description: 'Previews then (commit:true) saves the interpretation text YOU supply via POST /api/ecg/{id}/interpret: a preliminary DiagnosticReport on this branch, role-checked and audited. Optional critical text raises the critical flag. The tool never writes its own diagnosis; it attaches the computed measurements to the preview only for the author to check. Signing is a separate $transition to final (see agent_discover goal sign-imaging-report pattern).',
    input: { ecg: { type: 'string' }, text: { type: 'string' }, critical: { type: 'string' }, commit: { type: 'boolean' } }, required: ['ecg', 'text'], rootCauses: ['RC10', 'RC13'], frictions: ['S07 P1', 'S07 E3'],
    example: { ecg: '<ecg observation id>', text: '<your interpretation>', commit: false },
    async handler(a, env) {
      const o = await getEcg(env, a.ecg);
      if (!String(a.text).trim()) throw new ToolError('Interpretation text is empty.');
      const body = { text: a.text, ...(a.critical ? { critical: a.critical } : {}) };
      const an = strip(analyse(o));
      const preview = { route: `POST /api/ecg/${o.id}/interpret?_branch=${env.branch}`, body, role: env.role, checkAgainst: { device: an.device.values, computed: { rate: an.computed.rate, qrs: an.computed.qrs, qtc: an.computed.qtc, axis: an.computed.axis }, quality: an.quality.overall } };
      if (!a.commit) return { committed: false, preview, next: 'Call again with commit:true to save (preliminary until signed).', _patientRef: o.subject?.reference };
      const res = await env.api('POST', `/api/ecg/${o.id}/interpret`, { body });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body };
      const pid = idFromRef(o.subject?.reference); env.data.invalidate?.();
      const reps = await reportsByEcg(env, pid);
      return { committed: true, status: res.status, report: (reps.get(o.id) || []).filter((r) => !isMachineReport(r)).map(reportView)[0] ?? res.body, next: 'Sign with write_commit ($transition to final) when ready.', _patientRef: o.subject?.reference };
    },
  },
];
export { isEcg, renderEcg };
