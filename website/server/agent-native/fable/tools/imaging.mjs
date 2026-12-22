// Imaging: the studies of a patient in time order, their reports as structured text, the pixels as a PNG an agent can
// read, and measurements computed from points the caller names. Pixels are fetched through the platform's WADO route.
import fs from 'node:fs';
import { parse, pixels, WINDOW_PRESETS, COMPRESSED_TS, COMPRESSED_LABEL } from '../../../../packages/dicom/src/dicom.js';
import { decodeJpeg } from '../../../lib/jpeg.mjs';
import { dicomRoot, instancePath } from '../../../lib/dicom.mjs';
import { ToolError, refOf, idOf, labelOf, codings, clinicalTime, epochOf, bound, round, clean, norm, textOf, reportSections, diffSentences, tagsOf, uniq, completeness, intArg, listArg } from '../util.mjs';
import { Canvas, YELLOW, CYAN, GREEN, BLACK, WHITE, drawTicks, montage } from '../raster.mjs';
import { encounterOf } from './record.mjs';

const uidOf = (study) => study.identifier?.find((i) => i.system === 'urn:dicom:uid')?.value?.replace('urn:oid:', '') ?? null;
const accessionOf = (study) => study.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'ACSN'))?.value || null;
const ext = (r, url) => { const e = (r?.extension || []).find((x) => x.url === url); return e ? (e.valueString ?? e.valueCode ?? e.valueDateTime ?? e.valueBoolean ?? e.valueReference?.reference ?? null) : null; };
const modalityOf = (study) => uniq([...(study.modality || []).map((m) => m.code), ...(study.series || []).map((s) => s.modality?.code)])[0] || null;
const bodyPartOf = (study) => study.series?.find((s) => s.bodySite?.display)?.bodySite.display || null;
const instancesOf = (series) => [...(series.instance || [])].map((i, k) => ({ ...i, _k: k })).sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || a._k - b._k);
const IMAGING_REPORT = (r) => r.resourceType === 'DiagnosticReport' && ((r.imagingStudy || []).length > 0 || codings(r.category).some((c) => /^(RAD|imaging|radiology)$/i.test(c.code || '')));
const ADDENDUM_URL = 'urn:hospital-desktop:addendum-of';
const REPORT_STATUS = { registered: 'registered, no content yet', partial: 'partial', preliminary: 'draft: written but not signed', final: 'signed', amended: 'changed after signing', corrected: 'corrected after signing', appended: 'signed, with an addendum', cancelled: 'cancelled', 'entered-in-error': 'entered in error', unknown: 'status not recorded' };

/** The reading worklist, when this role may see it: reading status, lock and the platform's own choice of prior. */
const worklist = (ctx) => ctx.shared('pacs-worklist', 10e3, async () => { const r = await ctx.call('GET', '/api/pacs/worklist', { params: { queue: 'all', all: 1 } }); return r.status === 200 ? { rows: new Map((r.body.rows || []).map((x) => [x.id, x])), refused: null } : { rows: new Map(), refused: `${r.status}: ${r.body?.error || 'refused'}` }; });

/** Accepts an ImagingStudy id or reference, a study UID or an accession number. Never guesses between two matches. */
export async function findStudy(ctx, input) {
  const raw = String(input ?? '').trim(); if (!raw) throw new ToolError('invalid-input', 'A study is required: the ImagingStudy id, the study UID or the accession number.');
  const id = raw.startsWith('ImagingStudy/') ? raw.slice(13) : raw;
  if (/^[A-Za-z0-9\-.]{1,64}$/.test(id)) { const r = await ctx.call('GET', `/fhir/R4/ImagingStudy/${encodeURIComponent(id)}`); if (r.status === 200) return r.body; if (r.status !== 404) throw new ToolError(r.status === 403 ? 'not-permitted' : 'refused', `Reading the study was refused (${r.status}): ${r.body?.issue?.[0]?.diagnostics || r.body?.error || ''}`); }
  const found = new Map();
  for (const value of uniq([raw, /^[\d.]+$/.test(raw) ? `urn:oid:${raw}` : null])) { const { rows } = await ctx.search('ImagingStudy', { identifier: value }); for (const s of rows) found.set(s.id, s); }
  if (found.size > 1) throw new ToolError('ambiguous-study', `${found.size} studies carry the identifier "${raw}". Use the ImagingStudy id.`, { candidates: [...found.values()].map((s) => ({ ref: refOf(s), started: s.started ?? null, patient: s.subject?.reference ?? null })) });
  if (!found.size) throw new ToolError('not-found', `No imaging study has the id, UID or accession "${raw}" on branch "${ctx.branch}". Use imaging_studies with a patient to list them.`);
  return [...found.values()][0];
}
function pickSeries(study, want) {
  const all = study.series || []; if (!all.length) throw new ToolError('no-series', `${refOf(study)} lists no series.`);
  if (want == null || want === '') { const img = all.filter((s) => !['SR', 'PR', 'SEG', 'KO'].includes(s.modality?.code)); return (img.length ? img : all).reduce((a, b) => ((b.instance || []).length > (a.instance || []).length ? b : a)); }
  const s = all.find((x) => x.uid === String(want)) || all.find((x) => String(x.number) === String(want));
  if (!s) throw new ToolError('not-found', `Series "${want}" is not in ${refOf(study)}.`, { series: all.map((x) => ({ uid: x.uid, number: x.number ?? null, description: x.description || null, images: (x.instance || []).length })) });
  return s;
}
const filesPresent = (study, series) => { const root = dicomRoot(); const uid = uidOf(study); let n = 0; for (const i of series.instance || []) if (uid && fs.existsSync(instancePath(root, uid, series.uid, i.uid))) n += 1; return n; };

function studyRow(study, wl, reports) {
  const mine = reports.filter((r) => (r.imagingStudy || []).some((x) => x.reference === refOf(study))); const main = mine.filter((r) => !ext(r, ADDENDUM_URL)); const w = wl.rows.get(study.id);
  const header = ext(study, 'urn:hospital-desktop:patient-override');
  return {
    ref: refOf(study), study_uid: uidOf(study), accession: accessionOf(study) ?? 'not recorded', started: study.started ?? null, time_basis: study.started ? 'started (acquisition time in the image headers)' : 'no acquisition time on the record', received_at: ext(study, 'urn:hospital-desktop:received'),
    modality: modalityOf(study), body_part: bodyPartOf(study) ?? 'not recorded', description: study.description || w?.description || null, priority: ext(study, 'urn:hospital-desktop:priority'), encounter: encounterOf(study) ? `Encounter/${encounterOf(study)}` : 'not linked to an encounter',
    series: (study.series || []).map((s) => { const n = (s.instance || []).length; const have = filesPresent(study, s); return { uid: s.uid, number: s.number ?? null, modality: s.modality?.code ?? null, description: s.description || 'not recorded', images: n, pixel_files: n === 0 ? 'no images listed' : have === n ? 'present' : have === 0 ? 'MISSING from the archive (the record lists the images but they cannot be opened)' : `${have} of ${n} present` }; }),
    reading: { status: w ? w.status : wl.refused ? 'not visible to this role' : mine.length ? 'reported' : 'no report on record', reports: main.map((r) => ({ ref: refOf(r), status: r.status, meaning: REPORT_STATUS[r.status] || null })), addenda: mine.filter((r) => ext(r, ADDENDUM_URL)).map(refOf), locked_by: w?.lock ? { by: w.lock.by, until: w.lock.until ?? null, note: 'Someone has this study open for reporting. This tool never takes or breaks a lock.' } : null },
    ...(header ? { identity_note: header } : {}),
  };
}

async function imagingStudies(args, ctx) {
  if (!args.patient && !args.study) throw new ToolError('invalid-input', 'Give a patient (id or MRN) or a study.');
  const anchor = args.study ? await findStudy(ctx, args.study) : null;
  const p = await ctx.patient(args.patient || anchor.subject?.reference); const chart = await ctx.chart(p.id); const wl = await worklist(ctx);
  const reports = chart.of('DiagnosticReport'); const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const mod = args.modality ? String(args.modality).toUpperCase() : null;
  const family = (m) => (['CR', 'DX', 'XR', 'RF'].includes(m) ? 'XR' : m);
  const all = [...chart.of('ImagingStudy')].sort((a, b) => (epochOf(a.started) ?? 0) - (epochOf(b.started) ?? 0));
  const kept = all.filter((s) => (!mod || family(modalityOf(s)) === family(mod)) && (from == null || (epochOf(s.started) ?? -Infinity) >= from) && (to == null || (epochOf(s.started) ?? Infinity) <= to));
  const limit = intArg(args.limit, 100, 1, 500); const shown = anchor ? kept.filter((s) => s.id === anchor.id) : kept.slice(-limit);
  const rows = shown.map((s) => {
    const row = studyRow(s, wl, reports); const t = epochOf(s.started);
    const earlier = all.filter((o) => o.id !== s.id && t != null && epochOf(o.started) != null && epochOf(o.started) < t).map((o) => {
      const reasons = []; let score = 0; if (family(modalityOf(o)) === family(modalityOf(s))) { score += 4; reasons.push('same modality family'); } if (bodyPartOf(o) && bodyPartOf(o) === bodyPartOf(s)) { score += 2; reasons.push('same body part'); }
      const days = round((t - epochOf(o.started)) / 864e5, 1); const hasPixels = (o.series || []).some((x) => filesPresent(o, x) > 0); if (!hasPixels) reasons.push('pixel files missing');
      return { ref: refOf(o), started: o.started, days_before: days, modality: modalityOf(o), accession: accessionOf(o), score, reasons };
    }).filter((c) => c.score >= 4).sort((a, b) => b.score - a.score || a.days_before - b.days_before).slice(0, 3).map(({ score, ...c }) => c);
    const w = wl.rows.get(s.id);
    return { ...row, position_in_patient_history: `${all.indexOf(s) + 1} of ${all.length} (oldest first)`, prior_candidates: earlier.length ? earlier : 'no earlier study of the same modality family is on record for this patient', prior_chosen_by_the_viewer: w ? (w.priorId ? `ImagingStudy/${w.priorId}` : 'none') : 'not visible to this role' };
  });
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch,
    completeness: completeness(kept.length, rows.length, { studies_in_chart: all.length, order: 'oldest first by acquisition time', ...(kept.length > rows.length && !anchor ? { shown: `the ${rows.length} most recent` } : {}) }),
    studies: rows,
    notes: ['prior_candidates are ranked by modality, body part and closeness in time. Which study is the right comparison is the reader\'s decision.', 'Acquisition times of imported studies are date-shifted; received_at is the wall-clock time the archive took the study in. Do not compare the two.', ...(wl.refused ? [`The reading worklist was refused for role "${ctx.role}" (${wl.refused}); reading status and locks are not shown.`] : [])],
  };
}

// ---------- reports ----------
function reportView(r, chart, wantText) {
  const t = textOf(r); const technique = ext(r, 'urn:hospital-desktop:report-technique'); const findings = ext(r, 'urn:hospital-desktop:report-findings');
  let sections; let whole;
  if (t.text && t.from === 'presentedForm') { const s = reportSections(t.text); sections = s.sections; whole = t.text; }
  else { sections = [technique ? { heading: 'Technique', key: 'technique', text: technique } : null, findings ? { heading: 'Findings', key: 'findings', text: findings } : null, r.conclusion ? { heading: 'Impression', key: 'impression', text: r.conclusion } : null].filter(Boolean); whole = sections.map((s) => `${s.heading}: ${s.text}`).join('\n'); }
  const by = {}; for (const s of sections) if (s.key) by[s.key] = by[s.key] ? `${by[s.key]}\n${s.text}` : s.text;
  const study = (r.imagingStudy || []).map((x) => chart.byRef.get(x.reference)).find(Boolean) || null; const tm = clinicalTime(r);
  const blanks = (whole.match(/_{3,}/g) || []).length; const placeholders = (whole.match(/\[[^\]\n]{1,80}\]/g) || []);
  const said = uniq([/\bPA\b/.test(whole) ? 'PA' : null, /\bAP\b/.test(whole) ? 'AP' : null, /\blateral\b/i.test(whole) ? 'lateral' : null, /\bportable\b/i.test(whole) ? 'portable' : null, /\bsupine\b/i.test(whole) ? 'supine' : null, /\bupright|erect\b/i.test(whole) ? 'upright' : null]);
  const images = study ? (study.series || []).reduce((n, s) => n + (s.instance || []).length, 0) : null;
  const gaps = [];
  if (!whole.trim()) gaps.push('The report has no text.');
  if (!by.impression && !r.conclusion) gaps.push('No impression or conclusion section was found. The findings may still contain the answer; the absence of an impression is not a normal result.');
  if (!by.findings) gaps.push('No findings section was found under a recognised heading.');
  if (blanks) gaps.push(`${blanks} blank(s) "___" left by de-identification: the original words (often dates, names or numbers) are not in the record.`);
  if (placeholders.length && r.status === 'preliminary') gaps.push(`${placeholders.length} template placeholder(s) in square brackets are still in this draft (for example ${placeholders.slice(0, 2).join(' ')}). A draft template is not a finding.`);
  if (/\bnull\b|\bundefined\b/.test(whole)) gaps.push('The text contains the literal word "null" or "undefined": a field failed to fill when the report was stored.');
  if (!study) gaps.push('The report is not linked to an imaging study on record.');
  return {
    ref: refOf(r), study: study ? refOf(study) : (r.imagingStudy?.[0]?.reference ?? null), accession: study ? accessionOf(study) : null, title: labelOf(r.code), status: r.status, status_meaning: REPORT_STATUS[r.status] || null,
    time: tm.at, time_basis: tm.basis, issued: r.issued ?? null, study_started: study?.started ?? null, recorded_at: r.meta?.lastUpdated ?? null, version: r.meta?.versionId ?? null,
    edited_after_first_save: Number(r.meta?.versionId) > 1 ? `version ${r.meta.versionId}: record_get with this ref lists every version` : false,
    addendum_to: ext(r, ADDENDUM_URL), released_to_patient_portal: tagsOf(r).includes('released'), flagged_critical: Boolean(ext(r, 'urn:hospital-desktop:report-critical')) || tagsOf(r).includes('critical'), author: r.resultsInterpreter?.[0]?.display ?? r.performer?.[0]?.display ?? 'not recorded',
    other_sections: sections.filter((s) => !['impression', 'findings', 'indication', 'comparison'].includes(s.key) && !(s.key === 'preamble' && s.text.length < 40)).map((s) => ({ heading: s.heading, standard_name: s.key, text: s.text })), headings_found: sections.map((s) => s.heading), impression: by.impression ?? r.conclusion ?? null, findings: by.findings ?? null, comparison_stated: by.comparison ?? null, indication: by.indication ?? null,
    views_named_in_text: said, images_in_study: images, what_is_missing: gaps, ...(wantText ? { full_text: whole } : {}), _t: tm.epoch ?? epochOf(study?.started), _study: study,
  };
}

async function imagingReports(args, ctx) {
  const wanted = listArg(args.studies).concat(args.study ? [String(args.study)] : []);
  if (!args.patient && !wanted.length) throw new ToolError('invalid-input', 'Give a patient (id or MRN) or one or more studies.');
  const studies = []; for (const s of wanted) studies.push(await findStudy(ctx, s));
  const p = await ctx.patient(args.patient || studies[0].subject?.reference); const chart = await ctx.chart(p.id);
  for (const s of studies) if (s.subject?.reference !== `Patient/${p.id}`) throw new ToolError('invalid-input', `${refOf(s)} belongs to ${s.subject?.reference}, not to Patient/${p.id}. Reports of different patients are not compared.`);
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const mod = args.modality ? String(args.modality).toUpperCase() : null; const q = args.text ? norm(args.text) : null;
  let views = chart.of('DiagnosticReport').filter(IMAGING_REPORT).map((r) => reportView(r, chart, args.full_text === true));
  const totalReports = views.length;
  if (studies.length) { const ids = new Set(studies.map(refOf)); views = views.filter((v) => ids.has(v.study)); }
  views = views.filter((v) => (!mod || (v._study && modalityOf(v._study) === mod)) && (from == null || (v._t ?? -Infinity) >= from) && (to == null || (v._t ?? Infinity) <= to) && (!q || norm([v.impression, v.findings, v.indication, v.comparison_stated, ...v.other_sections.map((s) => s.text)].filter(Boolean).join(' ')).includes(q)));
  views.sort((a, b) => (a._t ?? 0) - (b._t ?? 0));
  const limit = intArg(args.limit, 20, 1, 200); const shown = views.slice(-limit);
  const allStudies = chart.of('ImagingStudy');
  if (args.read_image_headers === true) for (const v of shown.slice(-6)) if (v._study) { const hv = []; for (const s of v._study.series || []) for (const i of instancesOf(s).slice(0, 4)) { try { const im = await loadInstance(ctx, v._study, s, i.uid); hv.push(im.viewPosition || 'not recorded'); } catch (err) { hv.push(`unreadable (${err.code || 'error'})`); } } v.views_in_image_headers = hv; const named = v.views_named_in_text.filter((x) => ['PA', 'AP', 'lateral'].includes(x)); const inHeader = hv.map((x) => (/^LAT|^LL|^RL/i.test(x) ? 'lateral' : x.toUpperCase())); const absent = named.filter((x) => !inHeader.some((h) => h.toUpperCase() === x.toUpperCase())); if (absent.length && hv.some((x) => !/unreadable|not recorded/.test(x))) v.what_is_missing.push(`The text names the view(s) ${absent.join(', ')} but the image headers of this study say ${uniq(hv).join(', ')}. The report and the images may not match.`); }
  const out = shown.map((v, i) => {
    const prev = i > 0 ? shown[i - 1] : null; const { _t, _study, ...rest } = v;
    const earlierSame = _study && v._t != null ? allStudies.filter((o) => o.id !== _study.id && modalityOf(o) === modalityOf(_study) && (epochOf(o.started) ?? Infinity) < epochOf(_study.started)).length : null;
    if (earlierSame != null && rest.comparison_stated && /^\s*(none|no comparison|not available)/i.test(rest.comparison_stated) && earlierSame > 0) rest.what_is_missing.push(`The report states no comparison, but ${earlierSame} earlier ${modalityOf(_study)} study(ies) of this patient are on record (imaging_studies lists them).`);
    if (args.compare !== false && prev) { const d = diffSentences([prev.findings, prev.impression].filter(Boolean).join(' '), [v.findings, v.impression].filter(Boolean).join(' ')); rest.change_from_previous_listed_report = { previous: prev.ref, hours_between: prev._t != null && v._t != null ? round((v._t - prev._t) / 36e5, 1) : null, sentences_only_in_this_report: d.only_in_second, sentences_only_in_previous_report: d.only_in_first, sentences_in_both: d.in_both.length, note: 'A sentence-level text difference. A sentence that disappeared is not proof that the finding resolved; a reworded sentence shows as changed.' }; }
    return rest;
  });
  const unreported = allStudies.filter((s) => !chart.of('DiagnosticReport').some((r) => (r.imagingStudy || []).some((x) => x.reference === refOf(s))));
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch,
    completeness: completeness(views.length, out.length, { imaging_reports_in_chart: totalReports, order: 'oldest first', ...(views.length > out.length ? { shown: `the ${out.length} most recent` } : {}) }),
    reports: out,
    studies_with_no_report: { count: unreported.length, refs: unreported.slice(0, 30).map(refOf), note: unreported.length ? 'These studies have images on record but no report. No report is not a normal report.' : null },
  };
}

// ---------- pixels ----------
const decoded = new Map(); // a few decoded images, so several regions of one large radiograph do not fetch it again
const rawStr = (file, tag) => { const v = file.get(tag); if (v == null) return ''; if (typeof v === 'string') return v.trim(); try { return Buffer.from(v).toString('latin1').replace(/\0/g, '').trim(); } catch { return ''; } };
const OPP = { L: 'R', R: 'L', A: 'P', P: 'A', H: 'F', F: 'H', S: 'I', I: 'S' }; const WORD = { L: 'left', R: 'right', A: 'front (anterior)', P: 'back (posterior)', H: 'head', F: 'feet', S: 'head', I: 'feet' };
const flip = (s) => String(s).split('').map((c) => OPP[c] || c).join('');
const axisLetter = (v) => { const a = v.map(Math.abs); const k = a.indexOf(Math.max(...a)); return [['R', 'L'], ['A', 'P'], ['F', 'H']][k][v[k] > 0 ? 1 : 0]; };
function orientationOf(file) {
  const po = rawStr(file, '00200020').split('\\').map((s) => s.trim()).filter(Boolean); let right; let bottom; let from;
  if (po.length === 2) { [right, bottom] = po; from = 'PatientOrientation (0020,0020) in the image header'; }
  else { const iop = file.nums('ImageOrientationPatient'); if (iop.length === 6) { right = axisLetter(iop.slice(0, 3)); bottom = axisLetter(iop.slice(3)); from = 'ImageOrientationPatient (0020,0037) in the image header'; } }
  if (!right) return null;
  const say = (s) => WORD[s[0]] || s;
  return { image_right_edge: right, image_left_edge: flip(right), image_bottom_edge: bottom, image_top_edge: flip(bottom), in_words: `The right edge of the image is toward the patient's ${say(right)}; the left edge toward the patient's ${say(flip(right))}; the bottom toward the ${say(bottom)}.`, source: from, caution: 'Read from the header as stored. Headers of projection radiographs are sometimes wrong or the image was flipped after acquisition: confirm the side against a burned-in marker or the anatomy before relying on left and right.' };
}

/** One image of a study, decoded: stored values, geometry and header facts. */
export async function loadInstance(ctx, study, series, sopUid) {
  const key = `${ctx.branch}|${ctx.role}|${sopUid}`; const hit = decoded.get(key); if (hit) { decoded.delete(key); decoded.set(key, hit); return hit; }
  const bytes = await ctx.need('GET', '/dicom-web/wado', { params: { studyUID: uidOf(study), seriesUID: series.uid, objectUID: sopUid }, binary: true });
  let file; try { file = parse(bytes); } catch (err) { throw new ToolError('pixels-not-decodable', `The stored file of image ${sopUid} is not readable DICOM: ${err.message}`); }
  const pd = file.get('PixelData'); let im;
  if (pd && pd.encapsulated && [COMPRESSED_TS.JPEG_BASELINE].includes(file.transferSyntax)) {
    const frag = pd.fragments.length === 1 ? pd.fragments[0] : new Uint8Array(Buffer.concat(pd.fragments.map((f) => Buffer.from(f))));
    let j; try { j = decodeJpeg(frag); } catch (err) { throw new ToolError('pixels-not-decodable', `JPEG pixel data of image ${sopUid} could not be decoded here: ${err.message}`); }
    im = { rows: j.height, columns: j.width, samples: j.channels, data: j.data, slope: 1, intercept: 0, photometric: j.channels === 3 ? 'RGB' : 'MONOCHROME2', frames: 1, lossy: true, bitsStored: 8 };
  } else {
    let px; try { px = pixels(file); } catch (err) { throw new ToolError('pixels-not-decodable', `Pixel data of image ${sopUid} cannot be decoded by this layer (${COMPRESSED_LABEL[file.transferSyntax] || file.transferSyntax}): ${err.message}. The human viewer may still display it.`); }
    im = { rows: px.rows, columns: px.columns, samples: px.samples, data: px.frame(0), slope: px.slope, intercept: px.intercept, photometric: px.photometric, frames: px.frames, lossy: false, bitsStored: px.bitsStored, headerWindow: px.windowCenter != null && px.windowWidth ? { center: px.windowCenter, width: px.windowWidth } : null };
  }
  const ps = file.nums('PixelSpacing'); const ips = file.nums('ImagerPixelSpacing'); const modality = file.str('Modality') || series.modality?.code || null;
  Object.assign(im, {
    sopUid, modality, spacing: ps.length === 2 ? { row: ps[0], column: ps[1], source: 'PixelSpacing (0028,0030)', note: modality === 'CT' || modality === 'MR' ? 'In the patient: distances are true sizes in the slice plane.' : 'For a projection radiograph this is the spacing the device reported; structures away from the detector are magnified, so lengths are approximate sizes.' } : ips.length === 2 ? { row: ips[0], column: ips[1], source: 'ImagerPixelSpacing (0018,1164)', note: 'Measured at the detector, not in the patient: lengths overstate true size by the (unrecorded) magnification.' } : null,
    orientation: orientationOf(file), viewPosition: rawStr(file, '00185101') || null, position: file.nums('ImagePositionPatient').length === 3 ? file.nums('ImagePositionPatient') : null, sliceThickness: file.num('SliceThickness'), unit: modality === 'CT' ? 'HU' : 'stored value', seriesDescription: file.str('SeriesDescription') || null, instanceNumber: file.num('InstanceNumber'), transferSyntax: file.transferSyntax,
  });
  decoded.set(key, im); while (decoded.size > 4) decoded.delete(decoded.keys().next().value);
  return im;
}
const valueAt = (im, x, y) => { const i = (y * im.columns + x) * im.samples; return im.samples === 1 ? im.data[i] * im.slope + im.intercept : (im.data[i] + im.data[i + 1] + im.data[i + 2]) / 3; };
const PRESETS = Object.fromEntries([...Object.entries(WINDOW_PRESETS), ['Angiography', { center: 100, width: 700 }]].map(([k, v]) => [norm(k), { ...v, name: k }]));

function windowFor(im, want, region) {
  if (im.samples === 3) return { applied: 'none (colour image)' };
  if (want && typeof want === 'object') { const c = Number(want.center); const w = Number(want.width); if (!Number.isFinite(c) || !(w > 0)) throw new ToolError('invalid-input', 'window as an object needs a numeric center and a width above 0.'); return { center: c, width: w, applied: 'as requested' }; }
  const name = norm(want || 'auto');
  if (PRESETS[name]) return { center: PRESETS[name].center, width: PRESETS[name].width, applied: `preset "${PRESETS[name].name}"${im.modality === 'CT' ? '' : ' (presets are in Hounsfield units and are meant for CT; this image is not CT)'}` };
  if (name === 'header') { if (!im.headerWindow) throw new ToolError('invalid-input', 'The image header carries no window.'); return { ...im.headerWindow, applied: 'window in the image header' }; }
  if (name !== 'auto' && name !== 'percentile' && name !== 'full') throw new ToolError('invalid-input', `Unknown window "${want}".`, { accepted: ['auto', 'percentile', 'full', 'header', ...Object.values(PRESETS).map((p) => p.name), '{ "center": n, "width": n }'] });
  if (name === 'auto' && im.modality === 'CT') return im.headerWindow ? { ...im.headerWindow, applied: 'window in the image header (auto)' } : { center: 40, width: 400, applied: 'preset "Soft Tissue" (auto: the header has no window)' };
  // The range of the values actually in view: the 0.5th to 99.5th percentile (or the full range).
  const step = Math.max(1, Math.floor(Math.sqrt((region.width * region.height) / 200000))); const vals = [];
  for (let y = region.y; y < region.y + region.height; y += step) for (let x = region.x; x < region.x + region.width; x += step) vals.push(valueAt(im, x, y));
  vals.sort((a, b) => a - b); const lo = name === 'full' ? vals[0] : vals[Math.floor(vals.length * 0.005)]; const hi = name === 'full' ? vals.at(-1) : vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.995))];
  return { center: (lo + hi) / 2, width: Math.max(hi - lo, 1), applied: name === 'full' ? 'full range of the values in view' : '0.5th to 99.5th percentile of the values in view (auto)' };
}
function clampRegion(im, r) {
  if (!r) return { x: 0, y: 0, width: im.columns, height: im.rows, whole: true };
  const x = Math.max(0, Math.min(im.columns - 1, Math.floor(Number(r.x) || 0))); const y = Math.max(0, Math.min(im.rows - 1, Math.floor(Number(r.y) || 0)));
  const width = Math.max(1, Math.min(im.columns - x, Math.floor(Number(r.width) || im.columns - x))); const height = Math.max(1, Math.min(im.rows - y, Math.floor(Number(r.height) || im.rows - y)));
  return { x, y, width, height, whole: x === 0 && y === 0 && width === im.columns && height === im.rows };
}
const enlarge = (c, k) => { const out = new Canvas(c.width * k, c.height * k); for (let y = 0; y < out.height; y += 1) for (let x = 0; x < out.width; x += 1) { const s = (Math.floor(y / k) * c.width + Math.floor(x / k)) * 3; const d = (y * out.width + x) * 3; out.data[d] = c.data[s]; out.data[d + 1] = c.data[s + 1]; out.data[d + 2] = c.data[s + 2]; } return out; };

/** Renders one decoded image (or a region of it) to a canvas. Returns { canvas, scale, region, window }. scale = output pixels per image pixel. */
export function renderImage(im, { window, invert = false, region, maxSize = 1024, grid = false, markers = [], lines = [], scaleBar = true, labels = true } = {}) {
  const reg = clampRegion(im, region); const win = windowFor(im, window, reg);
  let c = new Canvas(reg.width, reg.height);
  if (im.samples === 3) { for (let y = 0; y < reg.height; y += 1) for (let x = 0; x < reg.width; x += 1) { const s = ((reg.y + y) * im.columns + reg.x + x) * 3; const d = (y * reg.width + x) * 3; c.data[d] = im.data[s]; c.data[d + 1] = im.data[s + 1]; c.data[d + 2] = im.data[s + 2]; } }
  else { const low = win.center - win.width / 2; const inv = (im.photometric === 'MONOCHROME1') !== Boolean(invert); for (let y = 0; y < reg.height; y += 1) for (let x = 0; x < reg.width; x += 1) { let g = ((im.data[(reg.y + y) * im.columns + reg.x + x] * im.slope + im.intercept - low) / win.width) * 255; g = g < 0 ? 0 : g > 255 ? 255 : g; if (inv) g = 255 - g; const d = (y * reg.width + x) * 3; c.data[d] = g; c.data[d + 1] = g; c.data[d + 2] = g; } }
  let scale = 1; const longest = Math.max(reg.width, reg.height);
  if (longest > maxSize) { const f = c.fit(maxSize); c = f.canvas; scale = f.scale; } else if (longest * 2 <= maxSize) { const k = Math.min(8, Math.floor(maxSize / longest)); if (k > 1) { c = enlarge(c, k); scale = k; } }
  const toOut = (pt) => [(Number(pt[0] ?? pt.x) - reg.x) * scale, (Number(pt[1] ?? pt.y) - reg.y) * scale];
  if (grid) drawTicks(c, { originX: reg.x, originY: reg.y, unitsPerPixel: 1 / scale });
  for (const l of lines || []) { const pts = (l.points || []).map(toOut); c.polyline(pts, l.color || CYAN, { close: Boolean(l.close), thickness: 2 }); if (l.label && pts.length) c.text(pts[0][0] + 4, pts[0][1] + 4, l.label, l.color || CYAN); }
  for (const m of markers || []) { const [x, y] = toOut([m.x ?? m[0], m.y ?? m[1]]); c.line(x - 8, y, x + 8, y, GREEN, 1); c.line(x, y - 8, x, y + 8, GREEN, 1); if (m.label) c.text(x + 6, y + 6, m.label, GREEN); }
  if (labels && im.orientation && c.width > 120 && c.height > 120) { const o = im.orientation; c.text(c.width - 8 - o.image_right_edge.length * 6, c.height / 2, o.image_right_edge, YELLOW); c.text(grid ? 40 : 3, c.height / 2, o.image_left_edge, YELLOW); c.text(c.width / 2, grid ? 20 : 3, o.image_top_edge, YELLOW); c.text(c.width / 2, c.height - 10, o.image_bottom_edge, YELLOW); }
  let bar = null;
  if (scaleBar && im.spacing && c.width > 160) { const mmPerOut = im.spacing.column / scale; const target = c.width * 0.25 * mmPerOut; const mm = [1, 2, 5, 10, 20, 50, 100, 200].reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a)); const len = mm / mmPerOut; const x0 = c.width - len - 12; const y0 = c.height - 24; c.fillRect(x0 - 2, y0 - 2, len + 4, 5, BLACK); c.line(x0, y0, x0 + len, y0, WHITE, 2); c.text(x0, y0 + 5, `${mm} MM`, WHITE); bar = { mm, output_pixels: round(len, 1) }; }
  return { canvas: c, scale, region: reg, window: win, bar };
}

async function locate(ctx, args) {
  const study = await findStudy(ctx, args.study); const series = pickSeries(study, args.series); const list = instancesOf(series);
  if (!list.length) throw new ToolError('no-images', `Series ${series.uid} of ${refOf(study)} lists no images.`);
  const present = filesPresent(study, series);
  if (!present) throw new ToolError('pixels-missing', `The record lists ${list.length} image(s) for this series, but none of the image files is in the archive. Nothing can be rendered or measured. The report text (imaging_reports) may still be available; missing pixels are not a normal study.`, { study: refOf(study), series: series.uid });
  return { study, series, list, present };
}
function pickIndex(list, args, dflt) {
  if (args.instance != null && args.instance !== '') { const s = String(args.instance); const k = list.findIndex((i) => i.uid === s); if (k >= 0) return k; const n = Number(s); if (Number.isInteger(n) && n >= 1 && n <= list.length) return n - 1; throw new ToolError('invalid-input', `"instance" must be an image UID of this series or a position from 1 to ${list.length}; got "${s}".`); }
  return dflt;
}
const imageFacts = (im, k, n) => ({ image_uid: im.sopUid, position_in_series: `${k + 1} of ${n}`, frame_index_for_saved_measurements: k, columns: im.columns, rows: im.rows, modality: im.modality, view_position: im.viewPosition ?? 'not recorded in the header', orientation: im.orientation ?? 'not recorded in the header: left and right cannot be told from the header', pixel_spacing_mm: im.spacing ? { row: im.spacing.row, column: im.spacing.column, source: im.spacing.source, note: im.spacing.note } : 'not recorded: lengths can be given in pixels only', value_unit: im.unit, ...(im.position ? { slice_position_mm: im.position.map((v) => round(v, 2)), slice_thickness_mm: im.sliceThickness ?? 'not recorded' } : {}), ...(im.lossy ? { compression: 'lossy JPEG: values are approximate' } : {}), ...(im.frames > 1 ? { frames_in_file: im.frames, frame_shown: 1 } : {}) });

async function imagingRender(args, ctx) {
  const { study, series, list, present } = await locate(ctx, args); const maxSize = intArg(args.max_size, 1024, 128, 2048);
  const volume = list.length > 12; const wantMontage = args.view === 'montage' || (args.view !== 'single' && args.instance == null && !volume && list.length > 1 && !args.region);
  const common = { study: refOf(study), accession: accessionOf(study), study_started: study.started ?? null, series_uid: series.uid, series_description: series.description || 'not recorded', images_in_series: list.length, ...(present < list.length ? { warning: `${list.length - present} of ${list.length} image files are missing from the archive.` } : {}) };
  if (wantMontage) {
    const count = intArg(args.count, volume ? 12 : Math.min(list.length, 12), 1, 25); const a = intArg(args.from_position, 1, 1, list.length) - 1; const b = intArg(args.to_position, list.length, 1, list.length) - 1;
    const picks = uniq(Array.from({ length: Math.min(count, b - a + 1) }, (_, i) => Math.round(a + (count === 1 ? 0 : (i * (b - a)) / (Math.min(count, b - a + 1) - 1 || 1)))));
    const tiles = []; const facts = []; const tile = Math.max(128, Math.floor(maxSize / Math.ceil(Math.sqrt(picks.length))) - 8);
    for (const k of picks) { try { const im = await loadInstance(ctx, study, series, list[k].uid); const r = renderImage(im, { window: args.window, invert: args.invert, maxSize: tile, scaleBar: false, labels: true }); tiles.push({ canvas: r.canvas.width > tile || r.canvas.height > tile ? r.canvas.fit(tile).canvas : r.canvas, caption: `${k + 1}/${list.length}${im.viewPosition ? ` ${im.viewPosition}` : ''}` }); facts.push({ ...imageFacts(im, k, list.length), window_applied: r.window }); } catch (err) { facts.push({ position_in_series: `${k + 1} of ${list.length}`, image_uid: list[k].uid, error: err.message }); } }
    if (!tiles.length) throw new ToolError('pixels-missing', 'None of the chosen images could be read.', { tiles: facts });
    const sheet = montage(tiles, { columns: Math.ceil(Math.sqrt(tiles.length)) });
    return { ...common, view: 'montage', tiles: facts, picture: { width: sheet.width, height: sheet.height, tiles: tiles.length, note: 'An overview: each tile is captioned position/total. Tiles are shrunk; render one image with "instance" (and "region") before reading detail or measuring.' }, _images: [{ png: sheet.png(), caption: `Overview of ${tiles.length} image(s)` }] };
  }
  const k = pickIndex(list, args, Math.floor((list.length - 1) / 2)); const im = await loadInstance(ctx, study, series, list[k].uid);
  const r = renderImage(im, { window: args.window, invert: args.invert, region: args.region, maxSize, grid: args.grid !== false, markers: args.markers, lines: args.lines });
  return {
    ...common, view: 'single', image: imageFacts(im, k, list.length), ...(args.instance == null && list.length > 1 ? { chosen: `No instance was named: the middle image (${k + 1} of ${list.length}) is shown. Use view "montage" for an overview.` } : {}),
    window_applied: { ...r.window, center: clean(r.window.center), width: clean(r.window.width), inverted: Boolean(args.invert) },
    region_shown: { x: r.region.x, y: r.region.y, width: r.region.width, height: r.region.height, whole_image: r.region.whole },
    picture: { width: r.canvas.width, height: r.canvas.height, output_pixels_per_image_pixel: round(r.scale, 4), to_image_coordinates: `image_x = ${r.region.x} + picture_x / ${round(r.scale, 4)}; image_y = ${r.region.y} + picture_y / ${round(r.scale, 4)}`, grid: args.grid !== false ? 'Yellow ticks on the top and left edges are labelled in image pixels.' : 'off', scale_bar: r.bar ?? 'none: pixel spacing is not recorded' },
    notes: ['A rendering for reading, not stored anywhere. What the image shows is for the reader to judge; this tool detects nothing.', 'To measure, pass image-pixel points to imaging_measure (the ticks give image pixels).'],
    _images: [{ png: r.canvas.png(), caption: `Image ${k + 1} of ${list.length}` }],
  };
}

// ---------- measurements ----------
const dist = (a, b, sp) => Math.hypot((b[0] - a[0]) * (sp ? sp.column : 1), (b[1] - a[1]) * (sp ? sp.row : 1));
const angleBetween = (u, v) => { const d = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v)); return (Math.acos(Math.max(-1, Math.min(1, d))) * 180) / Math.PI; };
function regionStats(im, inside, box) {
  let n = 0; let s = 0; let s2 = 0; let min = Infinity; let max = -Infinity;
  for (let y = Math.max(0, Math.floor(box.y0)); y <= Math.min(im.rows - 1, Math.ceil(box.y1)); y += 1) for (let x = Math.max(0, Math.floor(box.x0)); x <= Math.min(im.columns - 1, Math.ceil(box.x1)); x += 1) { if (!inside(x, y)) continue; const v = valueAt(im, x, y); n += 1; s += v; s2 += v * v; if (v < min) min = v; if (v > max) max = v; }
  if (!n) return null; const mean = s / n; return { pixels: n, mean: round(mean, 2), sd: round(Math.sqrt(Math.max(0, s2 / n - mean * mean)), 2), min: round(min, 2), max: round(max, 2) };
}
const inPolygon = (pts) => (x, y) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) { const [xi, yi] = pts[i]; const [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };

/** One measurement from caller-named points (image pixels). Pure: used by the tool and by the tests. */
export function measure(im, m) {
  const kind = String(m.kind || '').toLowerCase(); const pts = (m.points || []).map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.x), Number(p.y)]));
  if (pts.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) throw new ToolError('invalid-input', `Measurement "${m.label || kind}": every point needs numeric x and y in image pixels.`);
  const outside = pts.filter((p) => p[0] < 0 || p[1] < 0 || p[0] > im.columns - 1 || p[1] > im.rows - 1).length;
  const need = (n, how) => { if (how === 'min' ? pts.length < n : pts.length !== n) throw new ToolError('invalid-input', `A ${kind} measurement takes ${how === 'min' ? 'at least ' : ''}${n} point(s); got ${pts.length}.`); };
  const sp = im.spacing; const pxUnc = sp ? round(Math.SQRT2 * Math.max(sp.row, sp.column), 2) : null;
  const base = { kind, label: m.label ?? null, points: pts, ...(outside ? { warning: `${outside} point(s) lie outside the image (${im.columns} x ${im.rows}).` } : {}) };
  const lengthOut = (a, b) => ({ pixels: round(dist(a, b, null), 2), mm: sp ? round(dist(a, b, sp), 2) : null });
  if (kind === 'length') { need(2); const l = lengthOut(pts[0], pts[1]); return { ...base, length_mm: l.mm ?? 'not available: pixel spacing is not recorded', length_pixels: l.pixels, uncertainty_mm: pxUnc != null ? `about ±${pxUnc} from placing two end points to the nearest pixel; more if the edges are indistinct` : null, spacing_source: sp?.source ?? null, save: sp ? { kind: 'length', points: pts, mm: l.mm } : null }; }
  if (kind === 'angle') {
    if (pts.length === 3) { const deg = angleBetween([pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]], [pts[2][0] - pts[1][0], pts[2][1] - pts[1][1]]); return { ...base, degrees: round(deg, 1), definition: 'angle at the second point between the lines to the first and third', save: { kind: 'angle', points: pts, degrees: round(deg, 1) } }; }
    need(4); const sx = sp ? sp.column : 1; const sy = sp ? sp.row : 1; let deg = angleBetween([(pts[1][0] - pts[0][0]) * sx, (pts[1][1] - pts[0][1]) * sy], [(pts[3][0] - pts[2][0]) * sx, (pts[3][1] - pts[2][1]) * sy]); if (deg > 90) deg = 180 - deg;
    return { ...base, degrees: round(deg, 1), definition: 'acute angle between the line through points 1-2 and the line through points 3-4', save: { kind: 'cobb', points: pts, degrees: round(deg, 1) } };
  }
  if (kind === 'ratio') { need(4); const a = dist(pts[0], pts[1], sp); const b = dist(pts[2], pts[3], sp); if (!b) throw new ToolError('invalid-input', 'The second length of a ratio is zero.'); return { ...base, ratio: round(a / b, 3), numerator: lengthOut(pts[0], pts[1]), denominator: lengthOut(pts[2], pts[3]), definition: 'length of points 1-2 divided by length of points 3-4', uncertainty: `about ±${round((Math.SQRT2 / dist(pts[2], pts[3], null)) * (1 + a / b), 3)} from pixel placement alone`, save: null, save_note: 'The viewer has no stored kind for a ratio. Save the two lengths, and state the ratio in the report or note.' }; }
  if (kind === 'probe') { need(1); const [x, y] = pts[0].map(Math.round); if (outside) throw new ToolError('invalid-input', 'The probe point lies outside the image.'); const v = valueAt(im, x, y); return { ...base, value: round(v, 1), unit: im.unit, save: { kind: 'probe', points: pts, hu: round(v, 1) } }; }
  if (kind === 'roi' || kind === 'rectangle' || kind === 'ellipse') {
    need(2); const x0 = Math.min(pts[0][0], pts[1][0]); const x1 = Math.max(pts[0][0], pts[1][0]); const y0 = Math.min(pts[0][1], pts[1][1]); const y1 = Math.max(pts[0][1], pts[1][1]); const w = x1 - x0; const h = y1 - y0; const ell = kind === 'ellipse';
    const cx = (x0 + x1) / 2; const cy = (y0 + y1) / 2; const inside = ell ? (x, y) => ((x - cx) / (w / 2 || 1)) ** 2 + ((y - cy) / (h / 2 || 1)) ** 2 <= 1 : () => true;
    const areaPx = ell ? (Math.PI * w * h) / 4 : w * h; const area = sp ? round(areaPx * sp.row * sp.column, 2) : null; const st = regionStats(im, inside, { x0, x1, y0, y1 });
    return { ...base, shape: ell ? 'ellipse inside the box of the two points' : 'rectangle with the two points as opposite corners', area_mm2: area ?? 'not available: pixel spacing is not recorded', area_pixels: round(areaPx, 1), width_mm: sp ? round(w * sp.column, 2) : null, height_mm: sp ? round(h * sp.row, 2) : null, values: st ? { ...st, unit: im.unit } : 'no pixel inside the region', save: area != null ? { kind: ell ? 'ellipse' : 'roi', points: pts, areaMm2: area, mean: st?.mean ?? null, sd: st?.sd ?? null } : null };
  }
  if (kind === 'polygon' || kind === 'freehand') {
    need(3, 'min'); let a2 = 0; for (let i = 0; i < pts.length; i += 1) { const [xa, ya] = pts[i]; const [xb, yb] = pts[(i + 1) % pts.length]; a2 += xa * yb - xb * ya; } const areaPx = Math.abs(a2) / 2; const area = sp ? round(areaPx * sp.row * sp.column, 2) : null;
    const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]); const st = regionStats(im, inPolygon(pts), { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
    let far = { d: -1 }; for (let i = 0; i < pts.length; i += 1) for (let j = i + 1; j < pts.length; j += 1) { const d = dist(pts[i], pts[j], sp); if (d > far.d) far = { d, a: pts[i], b: pts[j] }; }
    return { ...base, area_mm2: area ?? 'not available: pixel spacing is not recorded', area_pixels: round(areaPx, 1), longest_diameter: { [sp ? 'mm' : 'pixels']: round(far.d, 2), between: [far.a, far.b] }, values: st ? { ...st, unit: im.unit } : 'no pixel inside the region', save: area != null ? { kind: 'freehand', points: pts, areaMm2: area, mean: st?.mean ?? null, sd: st?.sd ?? null } : null };
  }
  throw new ToolError('invalid-input', `Unknown measurement kind "${m.kind}".`, { kinds: { length: '2 points', angle: '3 points (vertex second) or 4 points (two lines)', ratio: '4 points: length 1-2 over length 3-4', roi: '2 points: opposite corners of a rectangle', ellipse: '2 points: corners of its bounding box', polygon: '3 or more points', probe: '1 point' } });
}

async function imagingMeasure(args, ctx) {
  const { study, series, list } = await locate(ctx, args); const k = pickIndex(list, args, list.length > 1 ? null : 0);
  const existing = await ctx.call('GET', `/api/pacs/studies/${encodeURIComponent(study.id)}/annotations`);
  const saved = existing.status === 200 ? (existing.body.annotations || []) : null;
  const savedOut = saved ? saved.filter((a) => !a.series || a.series === series.uid).map((a) => ({ ref: `Observation/${a.id}`, kind: a.kind, value: a.value, unit: a.unit, label: a.label ?? null, by: a.by ?? 'not recorded', saved_at: a.at, position_in_series: Number.isFinite(a.frame) ? a.frame + 1 : null, plane: a.plane ?? null, points: a.imagePoints || a.points, point_space: a.imagePoints ? 'image pixels' : a.space === 'world' ? 'patient millimetres' : 'image pixels' })) : `not readable by this role (${existing.status})`;
  const wanted = Array.isArray(args.measurements) ? args.measurements : [];
  if (!wanted.length) return { study: refOf(study), series_uid: series.uid, measurements: [], saved_measurements_on_this_series: savedOut, notes: ['No measurement was asked for: only the measurements already saved on this series are listed. They were placed by the author shown; this tool has not checked them.'] };
  if (k == null) throw new ToolError('invalid-input', `This series has ${list.length} images: name the one to measure on with "instance" (a position from 1 to ${list.length}, or the image UID).`);
  const im = await loadInstance(ctx, study, series, list[k].uid); const out = []; const lines = [];
  for (const m of wanted.slice(0, 20)) {
    const r = measure(im, m); const { save, ...shown } = r;
    out.push({ ...shown, ...(save ? { to_save: { tool: 'write_preview', arguments: { action: 'measurement_save', study: refOf(study), measurement: { ...save, series: series.uid, frame: k, plane: 'axial', label: m.label ?? null } } } } : { cannot_be_saved: 'The viewer stores this kind of measurement only with a physical size, and this one has none (see the value and spacing fields above). Report it in words, in pixels, instead.' }) });
    const pts = r.points; if (['roi', 'rectangle'].includes(r.kind)) lines.push({ points: [pts[0], [pts[1][0], pts[0][1]], pts[1], [pts[0][0], pts[1][1]]], close: true, label: m.label }); else if (r.kind === 'ellipse') { const cx = (pts[0][0] + pts[1][0]) / 2; const cy = (pts[0][1] + pts[1][1]) / 2; const rx = Math.abs(pts[1][0] - pts[0][0]) / 2; const ry = Math.abs(pts[1][1] - pts[0][1]) / 2; lines.push({ points: Array.from({ length: 36 }, (_, i) => [cx + rx * Math.cos((i * Math.PI) / 18), cy + ry * Math.sin((i * Math.PI) / 18)]), close: true, label: m.label }); } else if (r.kind === 'angle' && pts.length === 4) { lines.push({ points: [pts[0], pts[1]], label: m.label }); lines.push({ points: [pts[2], pts[3]] }); } else if (r.kind === 'ratio') { lines.push({ points: [pts[0], pts[1]], label: m.label }); lines.push({ points: [pts[2], pts[3]] }); } else if (r.kind === 'probe') lines.push({ points: [[pts[0][0] - 6, pts[0][1]], [pts[0][0] + 6, pts[0][1]]], label: m.label }); else lines.push({ points: pts, close: ['polygon', 'freehand'].includes(r.kind), label: m.label });
  }
  const images = [];
  if (args.picture !== false) { const xs = lines.flatMap((l) => l.points.map((p) => p[0])); const ys = lines.flatMap((l) => l.points.map((p) => p[1])); const pad = Math.max(40, 0.35 * Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))); const region = args.picture === 'whole' ? null : { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, width: Math.max(...xs) - Math.min(...xs) + 2 * pad, height: Math.max(...ys) - Math.min(...ys) + 2 * pad }; const r = renderImage(im, { window: args.window, region, maxSize: 768, grid: true, lines }); images.push({ png: r.canvas.png(), caption: 'The measurements as placed (cyan), for checking the points' }); }
  return {
    study: refOf(study), series_uid: series.uid, image: imageFacts(im, k, list.length), measurements: out, ...(wanted.length > 20 ? { warning: `Only the first 20 of ${wanted.length} measurements were computed.` } : {}),
    saved_measurements_on_this_series: savedOut,
    notes: ['Computed from the points given, exactly: this tool does not find edges or anatomy. Whether the points are in the right place is for the caller to check on the picture.', 'Nothing was saved. To store a measurement with the study, pass its "to_save" arguments to write_preview and then write_commit.'],
    _images: images,
  };
}

const STUDY_IN = { type: 'string', description: 'ImagingStudy id or reference, study UID, or accession number.' };
const PICK = { series: { type: 'string', description: 'Series UID or series number. Default: the image series with the most images.' }, instance: { type: ['string', 'integer'], description: 'Image UID, or its position in the series starting at 1.' } };
const WINDOW = { type: ['string', 'object'], description: 'auto (default), percentile, full, header, a CT preset (Soft Tissue, Lung, Bone, Brain, Liver, Mediastinum, Angiography), or { "center": n, "width": n }.' };
export const tools = [
  {
    name: 'imaging_studies', namespace: 'imaging', readOnly: true,
    title: 'Imaging studies in time order, with priors and pixel availability',
    description: 'Lists a patient\'s imaging studies oldest first with accession, acquisition time, modality, series, whether the pixel files are actually present in the archive, reading status, report references and any reporting lock (shown, never taken). For each study it ranks earlier studies as candidate priors with the reasons, and shows the prior the viewer itself chose. Accepts a patient, or one study (id, UID or accession).',
    input: { type: 'object', properties: { patient: { type: 'string', description: 'Patient id or MRN.' }, study: STUDY_IN, modality: { type: 'string', description: 'For example DX, CT, MR. CR, DX and XR are treated as one family.' }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'integer', description: 'Most recent N studies. Default 100.' } } },
    removes: 'RC1, RC2, RC7, RC10. Practice frictions: S01 F2 (no pixel data shown as a normal study), S01 F3 (opening sets a lock), S01 F4, S01 F5, S20 F2 (order and same-day studies), S01 F13, S02 F2, S03 F11 (prior choice unexplained or wrong), S03 F1.',
    example: { patient: '<MRN>', modality: 'DX' },
    handler: imagingStudies,
  },
  {
    name: 'imaging_reports', namespace: 'imaging', readOnly: true,
    title: 'Imaging reports as sections, with what changed between them',
    description: 'Returns imaging reports of a patient (or of named studies) oldest first, split into indication, comparison, technique, findings and impression, with status in plain words, addenda, portal release and critical flags, and a list of what is missing (no impression, de-identification blanks, unfilled draft placeholders, no linked study, a stated "no comparison" when earlier studies exist). Consecutive reports get a sentence-level difference. Optionally reads the image headers to check the views the text names.',
    input: { type: 'object', properties: { patient: { type: 'string' }, study: STUDY_IN, studies: { type: 'array', items: { type: 'string' }, description: 'Several studies to compare.' }, modality: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, text: { type: 'string', description: 'Keep only reports whose text contains this phrase.' }, compare: { type: 'boolean', description: 'Default true: add the difference from the previous listed report.' }, read_image_headers: { type: 'boolean', description: 'Also read view positions from the image headers of the last 6 reports\' studies (slower).' }, full_text: { type: 'boolean' }, limit: { type: 'integer', description: 'Most recent N. Default 20.' } } },
    removes: 'RC3, RC6, RC7. Practice frictions: S01 F6, S02 F4 (impression only), S01 F12, S02 F7, S04 F7 (blank indication), S03 F8, S02 F7 (literal `null`, report text contradicting the image set), S20 F3, S20 F5.',
    example: { patient: '<MRN>', modality: 'DX', limit: 5 },
    handler: imagingReports,
  },
  {
    name: 'imaging_render', namespace: 'imaging', readOnly: true,
    title: 'An image, or a region of it, as a PNG with coordinates',
    description: 'Renders a radiograph, a CT slice or an overview montage of a series as a PNG the caller can look at, with the window that was applied, patient orientation letters from the header, a millimetre scale bar when pixel spacing is recorded, and coordinate ticks in image pixels so points can be read off and passed to imaging_measure. Supports a region at full resolution, CT window presets, inversion, and caller markers and lines. States plainly when pixels are missing from the archive or cannot be decoded.',
    input: { type: 'object', required: ['study'], properties: { study: STUDY_IN, ...PICK, view: { type: 'string', enum: ['single', 'montage'], description: 'Default: montage for a few images, the middle image for a volume.' }, count: { type: 'integer', description: 'Montage: number of evenly spaced images (up to 25).' }, from_position: { type: 'integer' }, to_position: { type: 'integer' }, window: WINDOW, invert: { type: 'boolean' }, region: { type: 'object', description: '{ "x", "y", "width", "height" } in image pixels: rendered at up to full resolution.' }, max_size: { type: 'integer', description: 'Longest side of the picture in pixels (128 to 2048). Default 1024.' }, grid: { type: 'boolean', description: 'Coordinate ticks. Default true.' }, markers: { type: 'array', items: { type: 'object' }, description: '[{ "x", "y", "label" }] in image pixels.' }, lines: { type: 'array', items: { type: 'object' }, description: '[{ "points": [[x, y], ...], "label", "close" }] in image pixels.' } } },
    output: 'A JSON description (image facts, window applied, region, how to convert picture pixels to image pixels) and one PNG image.',
    removes: 'RC8. Pixels as an image an agent can look at, with the geometry stated. Practice frictions: S01 F1, S04 F1 (viewer crash, black pane), S04 F2 (no orientation markers), S04 F3 (358 slices by wheel), S04 F4 (no angiography window), S02 F11, S03 F9, S04 F8 (overlapping overlays), S03 F5 (pixels or millimetres).',
    example: { study: '<ImagingStudy id or accession>', window: 'Lung', instance: 120 },
    handler: imagingRender,
  },
  {
    name: 'imaging_measure', namespace: 'imaging', readOnly: true,
    title: 'Lengths, angles, ratios and region statistics from named points',
    description: 'Computes measurements on one image from points the caller gives in image pixels: length, angle (3 or 4 points), ratio of two lengths, rectangle, ellipse or polygon region (area, mean, SD, min, max), and the value at a point. Results are in millimetres when the header records pixel spacing, with the spacing source and the uncertainty from pixel placement; otherwise in pixels and it says so. Returns a picture of the placed measurement for checking, the measurements already saved on the series with their authors, and ready arguments for write_preview to save one. It never finds anatomy and never saves.',
    input: { type: 'object', required: ['study'], properties: { study: STUDY_IN, ...PICK, measurements: { type: 'array', items: { type: 'object' }, description: '[{ "kind": "length|angle|ratio|roi|ellipse|polygon|probe", "points": [[x, y], ...], "label" }]. Omit to list saved measurements only.' }, window: WINDOW, picture: { type: ['boolean', 'string'], description: 'Default true: a picture of the measured area. "whole" for the whole image, false for none.' } } },
    output: 'JSON with one entry per measurement (value, unit, definition, uncertainty, spacing source, to_save arguments) and a PNG showing the placement.',
    removes: 'RC5, RC8, RC10. Practice frictions: S03 F2, S03 F3 (ratio from two lines by hand), S03 F5 (px or mm), S03 F7 (free-hand endpoints), S04 F12 (no provenance on a caliper), S03 F4, S04 F5 (which save counts), S04 F11.',
    example: { study: '<ImagingStudy id>', instance: 1, measurements: [{ kind: 'length', points: [[100, 200], [340, 200]], label: 'A' }] },
    handler: imagingMeasure,
  },
];
