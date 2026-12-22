// imaging_*: every study (no worklist filters), report sections with offsets, serial report diffs, comparison-prior
// selection, DICOM inspection with a calibration verdict, server-side rendering (window/level, crop, scale bar,
// overlays), comparison strips, calibrated geometry and measurement save/readback through the PACS route.
import fs from 'node:fs';
import { ToolError, ms, round, refOf, idFromRef, decodeB64, codings, conceptText, ctMs, toIso, norm, similarity, src } from '../core/util.mjs';
import { Raster, window8, windowTo8 } from '../core/raster.mjs';
import { dicomRoot, instancePath, studyUidOf, accessionOf } from '../../../lib/dicom.mjs';
import { parse, pixels } from '../../../../packages/dicom/src/dicom.js';
import { decodeJpeg } from '../../../lib/jpeg.mjs';
import { loadPatient } from './patient.mjs';

const isSlide = (s) => (s.modality || []).some((m) => m.code === 'SM') || (s.extension || []).some((e) => e.url === 'urn:hospital-desktop:slide');
export const PRESETS = { lung: { center: -600, width: 1500 }, mediastinum: { center: 40, width: 400 }, 'soft-tissue': { center: 40, width: 400 }, ctpa: { center: 100, width: 700 }, bone: { center: 300, width: 1500 }, brain: { center: 40, width: 80 }, liver: { center: 60, width: 160 } };

function viewOf(desc) {
  const d = String(desc || '').toUpperCase();
  if (/\bPA\b|POSTERO-?ANTERIOR/.test(d)) return 'PA'; if (/\bAP\b|PORTABLE|ANTERO-?POSTERIOR/.test(d)) return 'AP';
  if (/\bLAT|LATERAL|\bLL\b|\bRL\b/.test(d)) return 'lateral'; if (/AXIAL|CTPA|ANGIO|CT /.test(d)) return 'axial';
  return null;
}
export function instanceFile(study, series, inst) { return instancePath(dicomRoot(), studyUidOf(study), series.uid, inst.uid); }
export function hasPixels(study) { const s = (study.series || []).find((x) => x.instance?.length); return Boolean(s && fs.existsSync(instanceFile(study, s, s.instance[0]))); }

async function reportsFor(env, pid) {
  const reps = await env.data.forPatient('DiagnosticReport', pid);
  const byStudy = new Map();
  for (const r of reps) for (const is of r.imagingStudy || []) { const k = idFromRef(is.reference); if (!byStudy.has(k)) byStudy.set(k, []); byStudy.get(k).push(r); }
  return { reps, byStudy };
}
function mainReport(list) { return (list || []).filter((r) => !(r.extension || []).some((e) => e.url === 'urn:hospital-desktop:addendum-of')).sort((x, y) => String(x._recordedAt).localeCompare(String(y._recordedAt)))[0] || null; }
function addenda(list, main) { return (list || []).filter((r) => (r.extension || []).some((e) => e.url === 'urn:hospital-desktop:addendum-of' && idFromRef(e.valueReference?.reference || e.valueString) === main?.id)); }

export function studyRow(s, reps) {
  const rep = mainReport(reps);
  const series = (s.series || []).map((x) => ({ uid: x.uid, number: x.number ?? null, modality: x.modality?.code ?? null, description: x.description ?? null, view: viewOf(x.description), instances: x.numberOfInstances ?? x.instance?.length ?? 0, compression: (x.extension || []).find((e) => e.url === 'urn:hospital-desktop:compression')?.valueString ?? null }));
  const pix = (s.numberOfInstances ?? 0) > 0 ? hasPixels(s) : false;
  return {
    id: s.id, ref: `ImagingStudy/${s.id}`, started: s.started ?? null, accession: accessionOf(s) ?? null, modality: s.modality?.[0]?.code ?? null, description: s.description ?? null, bodySite: s.series?.[0]?.bodySite?.display ?? null,
    views: [...new Set(series.map((x) => x.view).filter(Boolean))], series, instances: s.numberOfInstances ?? 0,
    pixelsAvailable: pix, pixelNote: pix ? null : (s.numberOfInstances ? 'Instances are indexed but the files are not in this archive.' : (s.series || []).some((x) => /not in this archive/i.test(x.description || '')) ? 'Report-only study: images not in this archive.' : 'No instances indexed.'),
    report: rep ? { id: rep.id, ref: `DiagnosticReport/${rep.id}`, status: rep.status, issued: rep.issued ?? null, impression: (rep.conclusion || '').replace(/\s+/g, ' ').trim().slice(0, 400) || null, ...((rep.conclusion || '').replace(/\s+/g, ' ').trim().length > 400 ? { impressionTruncated: true } : {}) } : null,
    readStatus: !rep ? 'unread' : ['final', 'amended', 'corrected', 'appended'].includes(rep.status) ? 'read' : 'draft',
    priority: (s.extension || []).find((e) => e.url === 'urn:hospital-desktop:priority')?.valueCode ?? null, referrer: s.referrer?.display || null, versionId: s.meta?.versionId ?? null,
  };
}

// ---------- report sections ----------
const HEAD = /(^|\n)[ \t]*(EXAMINATION|EXAM|INDICATION|CLINICAL HISTORY|CLINICAL INFORMATION|HISTORY|REASON FOR EXAM(?:INATION)?|TECHNIQUE|COMPARISON|FINDINGS|IMPRESSION|CONCLUSION|RECOMMENDATION\(?S?\)?|NOTIFICATION|ADDENDUM|NARRATIVE|WET READ|FINAL REPORT|PROCEDURE)[ \t]*:/gi;
const CANON = (h) => { const x = h.toUpperCase(); if (/HISTORY|INDICATION|REASON|CLINICAL/.test(x)) return 'indication'; if (/TECHNIQUE|PROCEDURE/.test(x)) return 'technique'; if (/COMPARISON/.test(x)) return 'comparison'; if (/FINDINGS/.test(x)) return 'findings'; if (/IMPRESSION|CONCLUSION/.test(x)) return 'impression'; if (/RECOMMEND/.test(x)) return 'recommendation'; if (/EXAM/.test(x)) return 'examination'; return x.toLowerCase(); };
export function reportText(r) {
  const parts = [];
  const form = (r.presentedForm || []).map((f) => decodeB64(f.data)).filter(Boolean).join('\n');
  if (form) parts.push(form);
  const ext = (u) => (r.extension || []).find((e) => e.url === u)?.valueString;
  const tech = ext('urn:hospital-desktop:report-technique'); const find = ext('urn:hospital-desktop:report-findings');
  if (!form) { if (tech != null) parts.push(`TECHNIQUE: ${tech}`); if (find != null) parts.push(`FINDINGS: ${find}`); if (r.conclusion) parts.push(`IMPRESSION: ${r.conclusion}`); }
  return { text: parts.join('\n'), structured: { technique: tech ?? null, findings: find ?? null, conclusion: r.conclusion ?? null } };
}
export function sections(text) {
  const out = []; let m; const heads = [];
  HEAD.lastIndex = 0; while ((m = HEAD.exec(text))) heads.push({ name: m[2], start: m.index + m[1].length, bodyStart: m.index + m[0].length });
  for (let i = 0; i < heads.length; i += 1) {
    const end = i + 1 < heads.length ? heads[i + 1].start : text.length;
    const body = text.slice(heads[i].bodyStart, end).trim();
    out.push({ heading: heads[i].name.toUpperCase(), section: CANON(heads[i].name), offset: heads[i].bodyStart, length: end - heads[i].bodyStart, text: body, empty: !body, redactions: (body.match(/_{2,}/g) || []).length });
  }
  return out;
}
const sentencesOf = (t) => String(t || '').replace(/\s+/g, ' ').split(/(?<=[.;])\s+(?=[A-Z0-9])|\n+|\s\d+\.\s+/).map((s) => s.trim().replace(/^\d+\.\s*/, '')).filter((s) => s.length > 3);
const FINDING_TERMS = ['pleural effusion', 'effusion', 'pneumothorax', 'consolidation', 'opacity', 'opacification', 'edema', 'atelectasis', 'cardiomegaly', 'nodule', 'mass', 'pneumonia', 'infiltrate', 'fracture', 'embol', 'line', 'tube', 'catheter', 'picc', 'pacemaker', 'hernia', 'emphysema', 'fibrosis', 'congestion', 'thickening', 'collapse', 'widening'];
const CHANGE_WORDS = ['new', 'increased', 'increasing', 'worse', 'worsening', 'decreased', 'decreasing', 'improved', 'improving', 'resolved', 'resolving', 'stable', 'unchanged', 'persistent', 'similar', 'interval'];
const negated = (s, term) => { const i = s.toLowerCase().indexOf(term); if (i < 0) return false; const pre = s.toLowerCase().slice(Math.max(0, i - 40), i); return /\b(no|without|negative for|free of|resolved|no evidence of|not seen|absence of)\b[^.;]*$/.test(pre); };
function termState(text) {
  const st = {}; for (const s of sentencesOf(text)) { const l = s.toLowerCase(); for (const t of FINDING_TERMS) if (l.includes(t)) { const neg = negated(s, t); const side = /\bleft\b/.test(l) && /\bright\b/.test(l) ? 'bilateral' : /\bbilateral\b/.test(l) ? 'bilateral' : /\bleft\b/.test(l) ? 'left' : /\bright\b/.test(l) ? 'right' : null; if (!st[t] || (!neg && st[t].state === 'absent')) st[t] = { state: neg ? 'absent' : 'present', side, change: CHANGE_WORDS.filter((w) => new RegExp(`\\b${w}\\b`).test(l)), sentence: s.slice(0, 200) }; } }
  return st;
}

// ---------- pixels ----------
const TS_JPEG = '1.2.840.10008.1.2.4.50';
export function loadFrame(study, { series: seriesUid, instance = 'middle', frame = 0 } = {}) {
  const ser = seriesUid ? (study.series || []).find((s) => s.uid === seriesUid) : (study.series || []).find((s) => s.instance?.length && /PA|AP|axial|CTPA|angio/i.test(`${s.description}`)) || (study.series || []).find((s) => s.instance?.length);
  if (!ser?.instance?.length) throw new ToolError(`Study ${study.id} has no indexed instances`, { code: 'no-pixels', status: 404 });
  const insts = [...ser.instance].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  const idx = instance === 'middle' ? Math.floor(insts.length / 2) : instance === 'first' ? 0 : instance === 'last' ? insts.length - 1 : Math.max(0, Math.min(insts.length - 1, Number(instance) || 0));
  const inst = insts[idx];
  const file = instanceFile(study, ser, inst);
  if (!fs.existsSync(file)) throw new ToolError('Instance file is missing from the archive (indexed but not stored)', { code: 'no-pixels', status: 404, details: { study: study.id, series: ser.uid, instance: inst.uid } });
  const f = parse(new Uint8Array(fs.readFileSync(file)));
  const meta = dicomMeta(f);
  let img;
  if (f.transferSyntax === TS_JPEG) {
    const pd = f.get('PixelData'); const frag = pd?.fragments?.[frame] ?? pd?.fragments?.[0];
    const d = decodeJpeg(frag); img = { w: d.width, h: d.height, channels: d.channels, data: d.data, kind: '8bit' };
  } else {
    const px = pixels(f); const fr = px.frame(frame);
    img = { w: px.columns, h: px.rows, channels: px.samples || 1, data: fr, kind: 'raw', slope: px.slope ?? 1, intercept: px.intercept ?? 0, windowCenter: px.windowCenter, windowWidth: px.windowWidth };
  }
  return { img, meta, series: ser, instance: inst, instanceIndex: idx, instanceCount: insts.length, file };
}
export function dicomMeta(f) {
  const num = (k) => { const v = f.nums(k); return v.length ? v : null; };
  const ps = num('PixelSpacing'); const ips = num('ImagerPixelSpacing');
  const calibration = ps ? { status: 'calibrated', spacingMm: { row: ps[0], column: ps[1] }, source: 'PixelSpacing (0028,0030)' }
    : ips ? { status: 'imager-plane-only', spacingMm: { row: ips[0], column: ips[1] }, source: 'ImagerPixelSpacing (0018,1164): detector plane, magnification not corrected (~10-20% for chest PA)' }
      : { status: 'absent', spacingMm: null, source: null, note: 'No pixel spacing: absolute mm are not trustworthy; ratios (e.g. CTR) remain valid.' };
  return {
    modality: f.str('Modality') || null, viewPosition: f.str('00185101') || null, rows: f.num('Rows') ?? null, columns: f.num('Columns') ?? null, bitsStored: f.num('BitsStored') ?? null,
    photometric: f.str('PhotometricInterpretation') || null, frames: f.num('NumberOfFrames') || 1, transferSyntax: f.transferSyntax, sliceThicknessMm: f.num('SliceThickness') ?? null,
    windowCenter: num('WindowCenter'), windowWidth: num('WindowWidth'), rescale: { slope: f.num('RescaleSlope') ?? null, intercept: f.num('RescaleIntercept') ?? null },
    imagePosition: num('ImagePositionPatient'), studyDate: f.str('StudyDate') || null, bodyPart: f.str('BodyPartExamined') || null, manufacturer: f.str('Manufacturer') || null, calibration,
  };
}
/** 8-bit gray (or RGB) ready for blitting, with the window actually applied. */
export function windowed(loaded, { preset, center, width, invert } = {}) {
  const { img, meta } = loaded;
  if (img.kind === '8bit') {
    const c = center ?? 127.5; const w = width ?? 255;
    return { w: img.w, h: img.h, channels: img.channels, data: img.channels === 1 ? window8(img.data, { center: c, width: w, invert: invert ?? false }) : img.data, window: { center: c, width: w, space: '8-bit display values (JPEG-baseline source: Hounsfield/raw values not recoverable)' } };
  }
  const p = preset ? PRESETS[preset] : null;
  if (preset && !p) throw new ToolError(`Unknown preset ${preset}`, { hint: Object.keys(PRESETS).join(', ') });
  let c = center ?? p?.center ?? img.windowCenter ?? meta.windowCenter?.[0]; let w = width ?? p?.width ?? img.windowWidth ?? meta.windowWidth?.[0];
  if (c == null || w == null) { let lo = Infinity; let hi = -Infinity; for (let i = 0; i < img.data.length; i += 7) { const v = img.data[i] * img.slope + img.intercept; if (v < lo) lo = v; if (v > hi) hi = v; } c = (lo + hi) / 2; w = Math.max(1, hi - lo); }
  return { w: img.w, h: img.h, channels: 1, data: windowTo8(img.data, { center: c, width: w, invert: invert ?? meta.photometric === 'MONOCHROME1', slope: img.slope, intercept: img.intercept }), window: { center: round(c, 1), width: round(w, 1), space: meta.modality === 'CT' ? 'Hounsfield units' : 'stored values after rescale' } };
}
function niceBar(mmPerPx, maxPx) { const target = mmPerPx * maxPx * 0.25; const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200]; let best = steps[0]; for (const s of steps) if (s <= target) best = s; return { mm: best, px: best / mmPerPx }; }

export function renderStudy(loaded, a = {}) {
  const win = windowed(loaded, a);
  const crop = a.crop ? { x: Math.max(0, a.crop.x | 0), y: Math.max(0, a.crop.y | 0), w: Math.min(win.w - (a.crop.x | 0), a.crop.w | 0), h: Math.min(win.h - (a.crop.y | 0), a.crop.h | 0) } : { x: 0, y: 0, w: win.w, h: win.h };
  if (crop.w <= 0 || crop.h <= 0) throw new ToolError('crop is outside the image');
  const ch = win.channels; const sub = { w: crop.w, h: crop.h, channels: ch, data: new Uint8Array(crop.w * crop.h * ch) };
  for (let y = 0; y < crop.h; y += 1) for (let x = 0; x < crop.w; x += 1) for (let c = 0; c < ch; c += 1) sub.data[(y * crop.w + x) * ch + c] = win.data[((y + crop.y) * win.w + (x + crop.x)) * ch + c];
  const maxSide = Math.min(1600, a.size ?? 640); const scale = maxSide / Math.max(crop.w, crop.h);
  const W = Math.round(crop.w * scale); const H = Math.round(crop.h * scale);
  const r = new Raster(W, H + 24, [0, 0, 0]); r.blit(sub, 0, 24, W, H);
  const label = a.label ?? '';
  r.text(label.slice(0, Math.floor(W / 12)), 4, 5, [255, 255, 0], 2);
  const cal = loaded.meta.calibration;
  if (cal.spacingMm && a.scaleBar !== false) { const bar = niceBar(cal.spacingMm.column, crop.w); const px = bar.px * scale; r.rect(W - px - 12, H + 24 - 14, px, 4, [0, 255, 0]); r.text(`${bar.mm} MM${cal.status === 'calibrated' ? '' : '*'}`, Math.max(0, W - px - 12), H + 24 - 30, [0, 255, 0], 2); }
  for (const ov of a.overlays || []) { const pts = ov.points || []; for (let i = 1; i < pts.length; i += 1) r.line((pts[i - 1][0] - crop.x) * scale, (pts[i - 1][1] - crop.y) * scale + 24, (pts[i][0] - crop.x) * scale, (pts[i][1] - crop.y) * scale + 24, [255, 64, 64], 2); if (ov.label && pts[0]) r.text(ov.label, (pts[0][0] - crop.x) * scale + 4, (pts[0][1] - crop.y) * scale + 28, [255, 64, 64], 2); }
  return { png: r.png(), width: W, height: H + 24, scale: round(scale, 4), crop, window: win.window };
}

// ---------- geometry ----------
const dist = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1]);
const distMm = (p, q, sp) => Math.hypot((q[0] - p[0]) * sp.column, (q[1] - p[1]) * sp.row);
function polyArea(pts) { let s = 0; for (let i = 0; i < pts.length; i += 1) { const [x1, y1] = pts[i]; const [x2, y2] = pts[(i + 1) % pts.length]; s += x1 * y2 - x2 * y1; } return Math.abs(s) / 2; }

async function getStudy(env, id) {
  const s = await env.data.get('ImagingStudy', String(id).replace(/^ImagingStudy\//, ''));
  if (!s) throw new ToolError(`ImagingStudy ${id} not found on branch ${env.branch}`, { status: 404, hint: 'imaging_studies lists every study for a patient.' });
  return s;
}

function selectPrior(cur, all, repsByStudy) {
  const t = ms(cur.started);
  const cands = all.filter((s) => s.id !== cur.id && ms(s.started) != null && ms(s.started) < t && !isSlide(s));
  const body = (s) => (s.series?.[0]?.bodySite?.display || s.description || '').toUpperCase();
  const scored = cands.map((s) => {
    const rep = mainReport(repsByStudy.get(s.id)); const reasons = []; let score = 0;
    if (s.modality?.[0]?.code === cur.modality?.[0]?.code) { score += 40; reasons.push('same modality'); } else reasons.push('different modality');
    if (body(s) && body(s) === body(cur)) { score += 20; reasons.push('same body part'); }
    if (rep && ['final', 'amended', 'corrected', 'appended'].includes(rep.status)) { score += 30; reasons.push('has a final report'); } else reasons.push(rep ? `report ${rep.status}` : 'no report (unread)');
    const cv = new Set((cur.series || []).map((x) => viewOf(x.description)).filter(Boolean)); const sv = (s.series || []).map((x) => viewOf(x.description)).filter(Boolean);
    if (sv.some((v) => cv.has(v))) { score += 10; reasons.push('shares a view'); } else if (sv.includes('lateral') && !sv.some((v) => ['PA', 'AP'].includes(v))) { score -= 10; reasons.push('lateral only'); }
    const days = (t - ms(s.started)) / 86400e3; score -= Math.min(15, days / 30); reasons.push(`${round(days, 1)} days earlier`);
    return { id: s.id, started: s.started, accession: accessionOf(s) ?? null, description: s.description, views: sv, score: round(score, 1), reasons, report: rep ? { id: rep.id, status: rep.status } : null, pixelsAvailable: hasPixels(s) };
  }).sort((a, b) => b.score - a.score);
  const naive = cands.filter((s) => s.modality?.[0]?.code === cur.modality?.[0]?.code).sort((a, b) => ms(b.started) - ms(a.started))[0];
  return { best: scored[0] || null, alternatives: scored.slice(1, 6), naiveMostRecentSameModality: naive ? { id: naive.id, started: naive.started, hasFinalReport: ['final', 'amended', 'corrected', 'appended'].includes(mainReport(repsByStudy.get(naive.id))?.status) } : null };
}

export default [
  {
    name: 'imaging_studies', title: 'Every imaging study for a patient (no worklist filters)',
    description: 'All studies with exact time, accession, modality, body site, series views (PA/AP/lateral/axial), instance counts, whether pixels are actually in the archive, report status (unread/draft/read) and impression, priority and the best comparison prior. Ordered oldest first; same-day studies are distinguished by time and accession.',
    input: { patient: { type: 'string' }, modality: { type: 'string', description: 'e.g. DX, CR, CT, MR' }, includeSlides: { type: 'boolean' }, withPriors: { type: 'boolean' } },
    required: ['patient'], rootCauses: ['RC7', 'RC2', 'RC15', 'RC1'], frictions: ['S01 F1', 'S01 F2', 'S01 F6', 'S01 F7', 'S01 F9', 'S03 E1', 'S02 F8', 'S20 E3', 'S02 P2'],
    example: { patient: '<MRN>', modality: 'DX' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      let studies = (await env.data.forPatient('ImagingStudy', pid)).filter((s) => a.includeSlides || !isSlide(s));
      if (a.modality) studies = studies.filter((s) => (s.modality || []).some((m) => m.code === a.modality.toUpperCase()));
      studies.sort((x, y) => (ms(x.started) ?? 0) - (ms(y.started) ?? 0));
      const { byStudy } = await reportsFor(env, pid);
      const all = await env.data.forPatient('ImagingStudy', pid);
      const rows = studies.map((s) => { const row = studyRow(s, byStudy.get(s.id)); if (a.withPriors !== false) { const p = selectPrior(s, all, byStudy).best; row.suggestedPrior = p ? { id: p.id, started: p.started, score: p.score, reasons: p.reasons } : null; } return row; });
      const sameDay = {}; for (const r of rows) { const d = String(r.started).slice(0, 10); (sameDay[d] ||= []).push(r.id); }
      return { patient: pref, total: rows.length, withPixels: rows.filter((r) => r.pixelsAvailable).length, unread: rows.filter((r) => r.readStatus === 'unread').length, sameDayGroups: Object.fromEntries(Object.entries(sameDay).filter(([, v]) => v.length > 1)), studies: rows, dateNote: 'Dates are de-identified (shifted years); these are past studies, not upcoming ones.', _patientRef: pref };
    },
  },
  {
    name: 'imaging_report', title: 'Structured radiology report with offsets, empty sections and redactions',
    description: 'For a study or report id: the verbatim report text, sections (indication, technique, comparison, findings, impression, ...) with character offsets, empty-section flags, redaction markers (___) located, structured platform fields, addenda, signer and status, and finding terms with negation/laterality.',
    input: { study: { type: 'string', description: 'ImagingStudy id' }, report: { type: 'string', description: 'DiagnosticReport id (alternative)' }, includeText: { type: 'boolean' } },
    rootCauses: ['RC6', 'RC5', 'RC3'], frictions: ['S01 F8', 'S02 F6', 'S03 E7', 'S02 F3', 'S04 E5'], example: { study: 'st-xxxxxxxx' },
    async handler(a, env) {
      let rep; let study = null;
      if (a.report) { rep = await env.data.get('DiagnosticReport', idFromRef(a.report)); if (!rep) throw new ToolError(`DiagnosticReport ${a.report} not found`, { status: 404 }); }
      else if (a.study) { study = await getStudy(env, a.study); const { byStudy } = await reportsFor(env, idFromRef(study.subject?.reference)); const list = byStudy.get(study.id); rep = mainReport(list); if (!rep) return { study: `ImagingStudy/${study.id}`, report: null, status: 'unread', note: 'No report is linked to this study.' }; }
      else throw new ToolError('Give study or report');
      const { text, structured } = reportText(rep);
      const secs = sections(text);
      const pid = idFromRef(rep.subject?.reference);
      const { byStudy } = await reportsFor(env, pid);
      const add = addenda(byStudy.get(idFromRef(rep.imagingStudy?.[0]?.reference)), rep);
      const redactions = []; const re = /_{2,}/g; let m; while ((m = re.exec(text))) redactions.push({ offset: m.index, context: text.slice(Math.max(0, m.index - 30), m.index + 30).replace(/\s+/g, ' ') });
      const present = new Set(secs.map((s) => s.section));
      return {
        report: `DiagnosticReport/${rep.id}`, versionId: rep.meta?.versionId, status: rep.status, issued: rep.issued ?? null, study: rep.imagingStudy?.[0]?.reference ?? null, code: conceptText(rep.code),
        interpreter: (rep.resultsInterpreter || []).map((x) => x.display).filter(Boolean), sections: secs.map((s) => (s.text.length > 1500 ? { ...s, text: `${s.text.slice(0, 1500)}…`, textTruncated: true } : s)), ...(secs.some((s) => s.text.length > 1500) && !a.includeText ? { sectionNote: 'Some section text is cut at 1500 chars: pass includeText:true for the full verbatim report.' } : {}),
        missingSections: ['indication', 'technique', 'comparison', 'findings', 'impression'].filter((s) => !present.has(s) && !(s === 'impression' && rep.conclusion)),
        emptySections: secs.filter((s) => s.empty).map((s) => s.heading), redactions: { count: redactions.length, items: redactions.slice(0, 30), note: redactions.length ? 'De-identification blanks (___): the original value is unrecoverable; do not guess it.' : null },
        structured, conclusion: rep.conclusion ?? null, findingTerms: termState(`${secs.filter((s) => ['findings', 'impression'].includes(s.section)).map((s) => s.text).join('\n') || text}`),
        addenda: add.map((x) => ({ id: x.id, status: x.status, issued: x.issued, text: reportText(x).text, chars: reportText(x).text.length })), ...(a.includeText ? { text } : { textLength: text.length }),
        _patientRef: `Patient/${pid}`,
      };
    },
  },
  {
    name: 'imaging_report_diff', title: 'Serial report diff: new, resolved and persistent findings',
    description: 'Orders two or more reports (by study ids, report ids, or all reports of a patient with optional modality) by time and diffs consecutive findings+impression at sentence level (new / resolved / persistent with similarity) and tracks finding terms (effusion, pneumothorax, opacity, lines/tubes...) across all reports with presence, negation, laterality and change words.',
    input: { patient: { type: 'string' }, studies: { type: 'array', items: { type: 'string' } }, reports: { type: 'array', items: { type: 'string' } }, modality: { type: 'string' }, last: { type: 'integer', description: 'Only the last N reports' } },
    rootCauses: ['RC4', 'RC3'], frictions: ['S01 F5', 'S02 F3', 'S02 F2'], example: { patient: '<MRN>', modality: 'DX' }, leaves: 'Clinical significance of any change.',
    async handler(a, env) {
      let reps = [];
      if (a.reports?.length) for (const r of a.reports) { const x = await env.data.get('DiagnosticReport', idFromRef(r)); if (x) reps.push(x); }
      else if (a.studies?.length) { for (const s of a.studies) { const st = await getStudy(env, s); const { byStudy } = await reportsFor(env, idFromRef(st.subject?.reference)); const r = mainReport(byStudy.get(st.id)); if (r) reps.push(r); } }
      else if (a.patient) {
        const { pid } = await loadPatient(env, a.patient); const studies = await env.data.forPatient('ImagingStudy', pid); const { byStudy } = await reportsFor(env, pid);
        for (const s of studies) { if (isSlide(s) || (a.modality && !(s.modality || []).some((m) => m.code === a.modality.toUpperCase()))) continue; const r = mainReport(byStudy.get(s.id)); if (r) reps.push({ ...r, _studyStarted: s.started }); }
      } else throw new ToolError('Give patient, studies or reports');
      const when = (r) => ms(r._studyStarted) ?? ms(r.effectiveDateTime) ?? ms(r.issued) ?? 0;
      reps.sort((x, y) => when(x) - when(y)); if (a.last) reps = reps.slice(-a.last);
      if (reps.length < 2) return { reports: reps.map((r) => `DiagnosticReport/${r.id}`), note: 'Need at least two reports to diff.' };
      const body = (r) => { const { text } = reportText(r); const secs = sections(text); const keep = secs.filter((s) => ['findings', 'impression'].includes(s.section)).map((s) => s.text).join(' '); return keep || r.conclusion || text; };
      const series = reps.map((r) => ({ id: r.id, at: new Date(when(r)).toISOString(), sentences: sentencesOf(body(r)), terms: termState(body(r)) }));
      const diffs = [];
      for (let i = 1; i < series.length; i += 1) {
        const prev = series[i - 1]; const cur = series[i];
        const match = (s, list) => list.reduce((b, x) => Math.max(b, similarity(s, x)), 0);
        diffs.push({ from: `DiagnosticReport/${prev.id}`, to: `DiagnosticReport/${cur.id}`, fromAt: prev.at, toAt: cur.at,
          new: cur.sentences.filter((s) => match(s, prev.sentences) < 0.72), resolvedOrNotRepeated: prev.sentences.filter((s) => match(s, cur.sentences) < 0.72), persistent: cur.sentences.filter((s) => match(s, prev.sentences) >= 0.72).length });
      }
      const terms = [...new Set(series.flatMap((s) => Object.keys(s.terms)))];
      const tracking = terms.map((t) => ({ term: t, byReport: series.map((s) => (s.terms[t] ? { state: s.terms[t].state, side: s.terms[t].side, change: s.terms[t].change } : { state: 'not-mentioned' })) }));
      return { reports: series.map((s) => ({ ref: `DiagnosticReport/${s.id}`, at: s.at })), diffs, termTracking: tracking, note: '"not-mentioned" is not "absent": the report simply does not say.', ...(a.patient ? { _patientRef: `Patient/${idFromRef(reps[0].subject?.reference)}` } : {}) };
    },
  },
  {
    name: 'imaging_select_prior', title: 'Choose the right comparison prior',
    description: 'Ranks earlier studies for a study: same modality and body part, has a final report (a reported comparable, not an unread lateral), shared view, recency. Returns the best, alternatives with reasons, and what a naive "most recent same modality" rule would have picked.',
    input: { study: { type: 'string' } }, required: ['study'], rootCauses: ['RC7'], frictions: ['S02 F1', 'S02 F2', 'S02 P3', 'S02 P2'], example: { study: 'st-xxxxxxxx' },
    async handler(a, env) {
      const s = await getStudy(env, a.study); const pid = idFromRef(s.subject?.reference);
      const all = await env.data.forPatient('ImagingStudy', pid); const { byStudy } = await reportsFor(env, pid);
      const out = selectPrior(s, all, byStudy);
      return { study: `ImagingStudy/${s.id}`, started: s.started, ...out, differsFromNaive: Boolean(out.best && out.naiveMostRecentSameModality && out.best.id !== out.naiveMostRecentSameModality.id), _patientRef: `Patient/${pid}` };
    },
  },
  {
    name: 'imaging_dicom_inspect', title: 'DICOM inventory, tags and calibration verdict',
    description: 'Series/instance inventory with file presence, and decoded tags of a sample instance per series (modality, view position, rows/cols, bits, photometric, pixel spacing / imager pixel spacing, slice thickness, window, rescale, transfer syntax) with a calibration verdict: calibrated, imager-plane-only or absent (ratios only).',
    input: { study: { type: 'string' }, maxSeries: { type: 'integer' } }, required: ['study'], rootCauses: ['RC6', 'RC14', 'RC15'], frictions: ['S03 P1', 'S03 E4', 'S02 F7', 'S04 E2'], example: { study: 'st-xxxxxxxx' },
    async handler(a, env) {
      const s = await getStudy(env, a.study);
      const series = [];
      for (const ser of (s.series || []).slice(0, a.maxSeries ?? 12)) {
        const insts = ser.instance || []; let present = 0; for (const i of insts.slice(0, 400)) if (fs.existsSync(instanceFile(s, ser, i))) present += 1;
        let meta = null; let err = null;
        if (insts.length && present) { try { const mid = insts[Math.floor(insts.length / 2)]; const file = fs.existsSync(instanceFile(s, ser, mid)) ? instanceFile(s, ser, mid) : instanceFile(s, ser, insts.find((i) => fs.existsSync(instanceFile(s, ser, i)))); meta = dicomMeta(parse(new Uint8Array(fs.readFileSync(file)))); } catch (e) { err = e.message; } }
        series.push({ uid: ser.uid, number: ser.number ?? null, description: ser.description ?? null, view: viewOf(ser.description), instancesIndexed: insts.length, instancesOnDisk: insts.length > 400 ? `${present} of first 400 checked` : present, meta, error: err });
      }
      const cal = series.find((x) => x.meta)?.meta?.calibration ?? null;
      return { study: `ImagingStudy/${s.id}`, started: s.started, accession: accessionOf(s) ?? null, modality: s.modality?.[0]?.code ?? null, series, calibration: cal, pixelsAvailable: series.some((x) => (typeof x.instancesOnDisk === 'number' ? x.instancesOnDisk : 1) > 0 && x.meta), _patientRef: s.subject?.reference };
    },
  },
  {
    name: 'imaging_render', title: 'Server-rendered image with window/level, crop, scale bar and overlays',
    description: 'Renders one frame of a study to PNG (returned as MCP image content and at /agent-native/render/imaging_render?study=...): choose series and instance (index, first, middle, last), window preset (lung, mediastinum, ctpa, bone, brain, liver, soft-tissue) or center/width, crop {x,y,w,h} in image pixels for a zoomed ROI, output size, a calibrated scale bar (only when spacing exists; * = imager plane) and line overlays [{points:[[x,y],...],label}].',
    input: { study: { type: 'string' }, series: { type: 'string' }, instance: { type: ['string', 'integer'] }, preset: { type: 'string', enum: Object.keys(PRESETS) }, center: { type: 'number' }, width: { type: 'number' }, invert: { type: 'boolean' }, crop: { type: 'object' }, size: { type: 'integer' }, overlays: { type: 'array', items: { type: 'object' } }, scaleBar: { type: 'boolean' } },
    required: ['study'], rootCauses: ['RC14', 'RC8'], frictions: ['S02 F7', 'S04 E2', 'S04 E1', 'S04 E3', 'S03 P3'], example: { study: 'st-xxxxxxxx', preset: 'ctpa', instance: 'middle' }, leaves: 'Reading the image.',
    async handler(a, env) {
      const s = await getStudy(env, a.study);
      const loaded = loadFrame(s, { series: a.series, instance: a.instance ?? 'middle' });
      const out = renderStudy(loaded, { ...a, label: `${String(s.started || '').slice(0, 16)} ${viewOf(loaded.series.description) || loaded.meta.modality || ''} ${loaded.instanceIndex + 1}/${loaded.instanceCount}` });
      return { study: `ImagingStudy/${s.id}`, series: loaded.series.uid, instance: { index: loaded.instanceIndex, of: loaded.instanceCount, uid: loaded.instance.uid }, image: { width: loaded.img.w, height: loaded.img.h }, rendered: { width: out.width, height: out.height, scale: out.scale, crop: out.crop }, window: out.window, calibration: loaded.meta.calibration, renderUrl: `/agent-native/render/imaging_render?study=${s.id}${a.preset ? `&preset=${a.preset}` : ''}`, _images: [{ mime: 'image/png', data: out.png }], _patientRef: s.subject?.reference };
    },
  },
  {
    name: 'imaging_compare_strip', title: 'Side-by-side serial comparison image',
    description: 'One PNG with N studies side by side (time-ordered, same window, equal height, labelled with date/time, view and accession). Give study ids, or a patient (+modality, last N) to use every study whose pixels are in the archive (frontal views preferred).',
    input: { studies: { type: 'array', items: { type: 'string' } }, patient: { type: 'string' }, modality: { type: 'string' }, last: { type: 'integer' }, height: { type: 'integer' }, preset: { type: 'string', enum: Object.keys(PRESETS) } },
    rootCauses: ['RC4', 'RC14'], frictions: ['S01 F5', 'S02 F2', 'S02 F7'], example: { patient: '<MRN>', modality: 'DX', last: 3 },
    async handler(a, env) {
      let studies = [];
      if (a.studies?.length) for (const id of a.studies) studies.push(await getStudy(env, id));
      else if (a.patient) { const { pid } = await loadPatient(env, a.patient); studies = (await env.data.forPatient('ImagingStudy', pid)).filter((s) => !isSlide(s) && (!a.modality || (s.modality || []).some((m) => m.code === a.modality.toUpperCase())) && hasPixels(s)); }
      else throw new ToolError('Give studies or patient');
      studies.sort((x, y) => (ms(x.started) ?? 0) - (ms(y.started) ?? 0)); studies = studies.slice(-(a.last ?? 4));
      const H = Math.min(900, a.height ?? 420); const tiles = []; const skipped = [];
      for (const s of studies) {
        try {
          const ser = (s.series || []).find((x) => x.instance?.length && ['PA', 'AP'].includes(viewOf(x.description))) || (s.series || []).find((x) => x.instance?.length);
          const loaded = loadFrame(s, { series: ser?.uid, instance: 'middle' }); const win = windowed(loaded, { preset: a.preset });
          tiles.push({ s, win, w: Math.round((win.w * H) / win.h), view: viewOf(loaded.series.description), cal: loaded.meta.calibration.status });
        } catch (e) { skipped.push({ study: s.id, reason: e.message }); }
      }
      if (!tiles.length) return { rendered: false, skipped, note: 'No study in the selection has pixels in the archive.' };
      const W = tiles.reduce((s, t) => s + t.w + 6, 0); const r = new Raster(W, H + 28, [20, 20, 20]); let x = 0;
      for (const t of tiles) { r.blit(t.win, x, 28, t.w, H); r.text(`${String(t.s.started).slice(0, 16).replace('T', ' ')} ${t.view || ''}`, x + 4, 6, [255, 255, 0], 2); x += t.w + 6; }
      return { studies: tiles.map((t) => ({ id: t.s.id, started: t.s.started, accession: accessionOf(t.s) ?? null, view: t.view, calibration: t.cal })), skipped, size: { width: W, height: H + 28 }, order: 'oldest left, newest right', _images: [{ mime: 'image/png', data: r.png() }] };
    },
  },
  {
    name: 'imaging_measure', title: 'Calibrated geometry engine (distance, area, angle, ratios like CTR)',
    description: 'Given points in image pixel coordinates: named segments (distance), polylines, polygons (area/perimeter by shoelace), angles (3 points), ellipse area and ellipsoid volume from diameters, and ratios between segments (e.g. CTR = cardiac width / thoracic width; RV/LV). Converts px to mm with the study\'s DICOM spacing (or a given spacing) and states the calibration trust; ratios stay valid without calibration. Optional overlay render.',
    input: {
      study: { type: 'string', description: 'For spacing and optional overlay render' }, spacingMm: { type: 'number', description: 'Override spacing (mm/px) when the study has none' },
      segments: { type: 'array', items: { type: 'object' }, description: '[{"name":"cardiac","points":[[x1,y1],[x2,y2]]}]' }, polygons: { type: 'array', items: { type: 'object' } }, angles: { type: 'array', items: { type: 'object' } },
      ratios: { type: 'array', items: { type: 'array' }, description: '[["cardiac","thoracic"]]' }, diametersMm: { type: 'array', items: { type: 'number' }, description: '2 diameters -> ellipse area, 3 -> ellipsoid volume' }, render: { type: 'boolean' },
    },
    rootCauses: ['RC4', 'RC6'], frictions: ['S03 E2', 'S03 E3', 'S03 E4', 'S03 P1', 'S04 P1', 'S18 P1'], example: { study: 'st-xxxxxxxx', segments: [{ name: 'cardiac', points: [[100, 200], [235, 200]] }, { name: 'thoracic', points: [[40, 210], [320, 210]] }], ratios: [['cardiac', 'thoracic']] },
    leaves: 'Where the endpoints go.',
    async handler(a, env) {
      let cal = { status: 'absent', spacingMm: null }; let s = null; let loaded = null;
      if (a.study) { s = await getStudy(env, a.study); try { loaded = loadFrame(s, {}); cal = loaded.meta.calibration; } catch (e) { cal = { status: 'unknown', spacingMm: null, note: e.message }; } }
      if (a.spacingMm) cal = { status: 'user-supplied', spacingMm: { row: a.spacingMm, column: a.spacingMm }, source: 'argument spacingMm' };
      const sp = cal.spacingMm;
      const seg = (a.segments || []).map((x) => { if (!Array.isArray(x.points) || x.points.length < 2) throw new ToolError(`segment ${x.name} needs >= 2 points`); let px = 0; let mm = 0; for (let i = 1; i < x.points.length; i += 1) { px += dist(x.points[i - 1], x.points[i]); if (sp) mm += distMm(x.points[i - 1], x.points[i], sp); } return { name: x.name, points: x.points, lengthPx: round(px, 2), lengthMm: sp ? round(mm, 2) : null, zeroLength: px === 0 }; });
      const polys = (a.polygons || []).map((x) => { const A = polyArea(x.points); let per = 0; for (let i = 0; i < x.points.length; i += 1) per += dist(x.points[i], x.points[(i + 1) % x.points.length]); return { name: x.name, areaPx2: round(A, 2), areaMm2: sp ? round(A * sp.row * sp.column, 2) : null, perimeterPx: round(per, 2), perimeterMm: sp ? round(per * sp.column, 2) : null }; });
      const angles = (a.angles || []).map((x) => { const [p, v, q] = x.points; const a1 = Math.atan2(p[1] - v[1], p[0] - v[0]); const a2 = Math.atan2(q[1] - v[1], q[0] - v[0]); let d = Math.abs((a1 - a2) * 180 / Math.PI); if (d > 180) d = 360 - d; return { name: x.name, degrees: round(d, 2) }; });
      const ratios = (a.ratios || []).map(([n, dname]) => { const A = seg.find((x) => x.name === n); const B = seg.find((x) => x.name === dname); if (!A || !B) throw new ToolError(`ratio needs segments named ${n} and ${dname}`); return { numerator: n, denominator: dname, ratio: B.lengthPx ? round(A.lengthPx / B.lengthPx, 3) : null, note: 'Unitless: valid with or without calibration.' }; });
      const d = a.diametersMm || []; const solid = d.length === 2 ? { ellipseAreaMm2: round(Math.PI / 4 * d[0] * d[1], 2) } : d.length === 3 ? { ellipsoidVolumeMm3: round(Math.PI / 6 * d[0] * d[1] * d[2], 2), ellipsoidVolumeMl: round(Math.PI / 6 * d[0] * d[1] * d[2] / 1000, 3) } : null;
      const out = { study: s ? `ImagingStudy/${s.id}` : null, calibration: cal, segments: seg, polygons: polys, angles, ratios, solid, warnings: [...(!sp ? ['No trusted pixel spacing: mm values withheld; use ratios or supply spacingMm with its source.'] : []), ...(cal.status === 'imager-plane-only' ? ['Imager-plane spacing overstates anatomy by the projection magnification.'] : []), ...seg.filter((x) => x.zeroLength).map((x) => `Segment ${x.name} has zero length.`)] };
      if (a.render && loaded) { const r = renderStudy(loaded, { overlays: [...seg.map((x) => ({ points: x.points, label: x.name })), ...(a.polygons || []).map((x) => ({ points: [...x.points, x.points[0]], label: x.name }))], label: 'measurement check' }); out._images = [{ mime: 'image/png', data: r.png }]; }
      if (s) out._patientRef = s.subject?.reference;
      return out;
    },
  },
  {
    name: 'imaging_annotations', title: 'Read back saved image measurements with consistency checks',
    description: 'Saved PACS measurements for a study (preliminary Observations derived from it) with geometry, unit, author and time; checks: mm values on an image without pixel spacing, zero-length, cancelled; whether each value appears in the report text; DICOM SR/presentation objects stored for the study; free annotations.',
    input: { study: { type: 'string' } }, required: ['study'], rootCauses: ['RC9', 'RC6'], frictions: ['S03 E4', 'S03 E6', 'S04 E4', 'S04 P3', 'S03 P2'], example: { study: 'st-xxxxxxxx' },
    async handler(a, env) {
      const s = await getStudy(env, a.study); const pid = idFromRef(s.subject?.reference);
      const obs = (await env.data.forPatient('Observation', pid, [{ category: [{ coding: [{ code: 'image-measurement' }] }] }])).filter((o) => (o.derivedFrom || []).some((d) => d.reference === `ImagingStudy/${s.id}`));
      let cal = null; try { cal = loadFrame(s, {}).meta.calibration; } catch { cal = { status: 'unknown' }; }
      const { byStudy } = await reportsFor(env, pid); const rep = mainReport(byStudy.get(s.id)); const rtext = rep ? reportText(rep).text : '';
      const items = obs.map((o) => {
        let geo = null; try { geo = JSON.parse((o.extension || []).find((e) => e.url === 'urn:hospital-desktop:annotation')?.valueString || 'null'); } catch { geo = null; }
        const v = o.valueQuantity?.value; const unit = o.valueQuantity?.unit;
        const issues = [];
        if (o.status === 'cancelled') issues.push('cancelled (deleted)'); if (v === 0) issues.push('zero value');
        if (unit === 'mm' && cal && cal.status === 'absent') issues.push('mm value on an image without pixel spacing: treat as pixels-scaled, not anatomical mm');
        const inReport = v != null && rtext ? [String(round(v, 1)), String(round(v / 10, 1))].some((x) => rtext.includes(x)) : false;
        return { id: o.id, ref: `Observation/${o.id}`, kind: codings(o.code)[0]?.code ?? null, value: v != null ? round(v, 2) : null, unit, status: o.status, by: o.performer?.[0]?.display ?? null, at: o.effectiveDateTime ?? o._recordedAt, label: geo?.label ?? null, geometry: geo, inReportText: inReport, issues };
      });
      const objects = (await env.data.query('DicomObject', { groupKey: s.id })).filter((o) => !o.removed).map((o) => ({ id: o.id, kind: o.kind ?? null, at: o._recordedAt }));
      const notes = (await env.data.query('AppAnnotation')).filter((x) => x.target === `ImagingStudy/${s.id}` && !x.removed).map((x) => ({ id: x.id, kind: x.kind, label: x.label, where: x.where, by: x.by, at: x.at }));
      return { study: `ImagingStudy/${s.id}`, calibration: cal, measurements: items, active: items.filter((i) => i.status !== 'cancelled').length, storedObjects: objects, freeAnnotations: notes, report: rep ? { ref: `DiagnosticReport/${rep.id}`, status: rep.status } : null, savedSemantics: 'A saved measurement is a preliminary Observation (durable on this branch). "Save as DICOM SR" adds a separate object; neither puts the value into the report text: inReportText shows whether it is there.', _patientRef: s.subject?.reference };
    },
  },
  {
    name: 'imaging_save_measurement', title: 'Save a measurement through the PACS route (preview by default)', write: true,
    description: 'Computes the value from points with the calibration engine, previews the exact PACS annotation request, and with commit:true saves it through POST /api/pacs/studies/{id}/annotations (role-checked, audited, on this branch), then reads it back. Kinds: length (mm), angle (degrees), roi (area mm2).',
    input: { study: { type: 'string' }, kind: { type: 'string', enum: ['length', 'angle', 'roi'] }, points: { type: 'array', items: { type: 'array' } }, series: { type: 'string' }, frame: { type: 'integer' }, label: { type: 'string' }, spacingMm: { type: 'number' }, commit: { type: 'boolean' } },
    required: ['study', 'kind', 'points'], rootCauses: ['RC9'], frictions: ['S03 E6', 'S04 E4', 'S18 E2'], example: { study: 'st-xxxxxxxx', kind: 'length', points: [[10, 10], [110, 10]], label: 'nodule', commit: false },
    async handler(a, env) {
      const s = await getStudy(env, a.study); let loaded = null; try { loaded = loadFrame(s, { series: a.series }); } catch { loaded = null; }
      const cal = a.spacingMm ? { status: 'user-supplied', spacingMm: { row: a.spacingMm, column: a.spacingMm } } : loaded?.meta.calibration ?? { status: 'unknown', spacingMm: null };
      const sp = cal.spacingMm || { row: 1, column: 1 };
      const body = { kind: a.kind, points: a.points, series: a.series || loaded?.series.uid || s.series?.[0]?.uid, plane: 'stack', frame: a.frame ?? loaded?.instanceIndex ?? 0, space: 'image', engine: 'agent-native', label: a.label ?? null };
      if (a.kind === 'length') { if (a.points.length < 2) throw new ToolError('length needs 2 points'); body.mm = round(distMm(a.points[0], a.points[1], sp), 2); if (body.mm === 0) throw new ToolError('Zero-length measurement refused (endpoints coincide).'); }
      if (a.kind === 'angle') { if (a.points.length < 3) throw new ToolError('angle needs 3 points'); const [p, v, q] = a.points; let d = Math.abs((Math.atan2(p[1] - v[1], p[0] - v[0]) - Math.atan2(q[1] - v[1], q[0] - v[0])) * 180 / Math.PI); if (d > 180) d = 360 - d; body.degrees = round(d, 2); }
      if (a.kind === 'roi') { if (a.points.length < 3) throw new ToolError('roi needs >= 3 points'); body.areaMm2 = round(polyArea(a.points) * sp.row * sp.column, 2); }
      const warnings = cal.status === 'absent' || cal.status === 'unknown' ? ['Image has no trusted pixel spacing: the stored mm value equals pixels x 1.0 and is not anatomical.'] : [];
      const preview = { route: `POST /api/pacs/studies/${s.id}/annotations?_branch=${env.branch}`, body, role: env.role, calibration: cal, warnings };
      if (!a.commit) return { committed: false, preview, next: 'Call again with commit:true to save.' };
      const res = await env.api('POST', `/api/pacs/studies/${s.id}/annotations`, { body });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body };
      const back = await env.callTool('imaging_annotations', { study: s.id });
      const savedId = res.body?.id || res.body?.annotation?.id || res.body?.observation?.id;
      return { committed: true, status: res.status, response: res.body, readBack: back.result.measurements.find((m) => m.id === savedId) || back.result.measurements.slice(-1)[0] || null, warnings };
    },
  },
];
export { getStudy, reportsFor, mainReport, selectPrior, viewOf, isSlide };
