// pathology_*: whole-slide images for agents. Slide inventory with file presence and calibration, tissue maps from
// the low-resolution level, calibrated region renders with a micron scale bar, geometric + stain measurements, and
// annotation save through the pathology route. Level-0 pixel coordinates are used everywhere, like the viewer.
import fs from 'node:fs';
import path from 'node:path';
import { ToolError, round, idFromRef, toIso } from '../core/util.mjs';
import { Raster } from '../core/raster.mjs';
import { slideIndex, slidesRoot, isSlideStudy, slideSummary, SLIDE_SPECIMEN_URL } from '../../../lib/slides.mjs';
import { readRegion } from '../../../lib/pathology-analysis.mjs';
import { detectTissue, measureRegion, polygonArea, polygonPerimeter } from '../../../lib/slide-analysis.mjs';
import { loadPatient } from './patient.mjs';

const KINDS = { ruler: 2, line: 2, area: 3, polygon: 3, freehand: 3, rect: 2, ellipse: 2, count: 1, point: 1, arrow: 2, text: 1 };
const isSlideAnnotation = (o) => (o.category || []).some((c) => (c.coding || []).some((k) => k.code === 'slide-annotation'));

function slideFiles(study) {
  const dir = path.join(slidesRoot(), study.id); const idx = slideIndex(study.id); const sum = slideSummary(study) || {};
  const files = (idx?.files || sum.files || []).map((f) => ({ file: f, present: fs.existsSync(path.join(dir, f)) }));
  return { idx, files, ok: Boolean(idx) && files.length > 0 && files.every((f) => f.present) };
}
function slideView(s, ann = []) {
  const { idx, files, ok } = slideFiles(s); const sum = slideSummary(s) || {};
  const mpp = idx?.mpp ?? sum.mpp ?? null;
  return {
    id: s.id, ref: `ImagingStudy/${s.id}`, patient: s.subject?.reference ?? null, description: s.description ?? null, started: s.started ?? null,
    specimen: (s.extension || []).find((e) => e.url === SLIDE_SPECIMEN_URL)?.valueReference?.reference ?? null,
    linkage: (s.extension || []).some((e) => e.url === SLIDE_SPECIMEN_URL) ? 'linked to a pathology case slide' : 'loose slide (not linked to a case/specimen)',
    width: idx?.width ?? sum.width ?? null, height: idx?.height ?? sum.height ?? null, levels: (idx?.levels || sum.levels || []).map((l) => ({ width: l.width, height: l.height })),
    calibration: mpp ? { status: 'calibrated', mppLevel0: mpp, source: 'slide header (MPP)' } : { status: 'absent', mppLevel0: null, note: 'No microns-per-pixel: lengths/areas only in pixels.' },
    magnification: idx?.magnification ?? sum.magnification ?? null, files, imageAvailable: ok,
    annotations: ann.length, versionId: s.meta?.versionId ?? null,
  };
}
async function getSlide(env, id) {
  const s = await env.data.get('ImagingStudy', idFromRef(id));
  if (!s || !isSlideStudy(s)) throw new ToolError(`No slide ImagingStudy ${id} on this branch. Use pathology_slides.`, { code: 'not-found', status: 404 });
  return s;
}
function needImage(s) {
  if (!slideIndex(s.id)) throw new ToolError(`Slide ${s.id} has no stored image file on this server (metadata only).`, { code: 'image-missing', status: 404, hint: 'pathology_slides shows imageAvailable per slide.' });
}
async function slideAnnotations(env, s) {
  const pid = idFromRef(s.subject?.reference);
  const obs = await env.data.forPatient('Observation', pid);
  return obs.filter((o) => isSlideAnnotation(o) && (o.derivedFrom || []).some((d) => d.reference === `ImagingStudy/${s.id}`)).map((o) => {
    let g = {}; try { g = JSON.parse((o.extension || []).find((e) => e.url === 'urn:hospital-desktop:annotation')?.valueString || '{}'); } catch { g = {}; }
    return { id: o.id, ref: `Observation/${o.id}`, kind: o.code?.coding?.[0]?.code ?? null, value: o.valueQuantity?.value ?? null, unit: o.valueQuantity?.unit ?? null, label: g.label ?? null, class: g.class ?? null, points: g.points?.length ?? 0, status: o.status, by: o.performer?.[0]?.display ?? null, at: o.effectiveDateTime ?? null };
  });
}
/** readRegion that never refuses for size: falls back to the lowest level and box-downsamples to fit maxPixels. */
function readFit(studyId, rq, maxPixels) {
  try { return readRegion(studyId, rq, { maxPixels }); } catch (e) { if (!/pixels at this resolution/.test(e.message)) throw e; }
  const idx = slideIndex(studyId); const last = idx.levels.length - 1;
  const reg = readRegion(studyId, rq, { level: last, maxPixels: 32 * 1024 * 1024 });
  const f = Math.ceil(Math.sqrt((reg.w * reg.h) / maxPixels)); const w = Math.floor(reg.w / f); const h = Math.floor(reg.h / f);
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) for (let c = 0; c < 3; c += 1) { let sum = 0; for (let j = 0; j < f; j += 1) for (let i = 0; i < f; i += 1) sum += reg.rgb[((y * f + j) * reg.w + (x * f + i)) * 3 + c]; rgb[(y * w + x) * 3 + c] = Math.round(sum / (f * f)); }
  return { ...reg, rgb, w, h, scale: reg.scale * f, mpp: reg.mpp ? reg.mpp * f : null, downsampled: f };
}
/** Region in level-0 px from {x,y,w,h} or fractions {fx,fy,fw,fh} (0..1). */
function regionOf(a, idx) {
  if (a.region) { const r = a.region; if ([r.x, r.y, r.w, r.h].every((v) => typeof v === 'number')) return r; }
  if (a.fraction) { const f = a.fraction; return { x: Math.round((f.x ?? 0) * idx.width), y: Math.round((f.y ?? 0) * idx.height), w: Math.round((f.w ?? 1) * idx.width), h: Math.round((f.h ?? 1) * idx.height) }; }
  return { x: 0, y: 0, w: idx.width, h: idx.height };
}
function scaleBar(r, umPerPx, x, y) {
  if (!umPerPx) return;
  const target = 120 * umPerPx; const nice = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].find((v) => v >= target / 2) || 10000;
  const len = nice / umPerPx; r.rect(x, y, len, 4, [0, 0, 0]); r.text(nice >= 1000 ? `${nice / 1000} MM` : `${nice} UM`, x, y - 16, [0, 0, 0], 2);
}
function toRaster(reg) { const r = new Raster(reg.w, reg.h, [255, 255, 255]); r.px = Buffer.from(reg.rgb.buffer, reg.rgb.byteOffset, reg.rgb.byteLength); return r; }

export default [
  {
    name: 'pathology_slides', title: 'Every whole-slide image for a patient (or the branch) with file presence and calibration',
    description: 'Lists slide ImagingStudies with dimensions, pyramid levels, microns-per-pixel calibration, magnification, linkage to a pathology case slide (or "loose"), whether the image files exist on this server, and annotation counts. Without patient, lists all slides on the branch.',
    input: { patient: { type: 'string' } }, rootCauses: ['RC9', 'RC1'], frictions: ['S18 E1', 'S18 P2'], example: { patient: '<mrn or Patient id>' },
    async handler(a, env) {
      let studies; let pref = null;
      if (a.patient) { const p = await loadPatient(env, a.patient); pref = p.pref; studies = await env.data.forPatient('ImagingStudy', p.pid); } else studies = await env.data.query('ImagingStudy');
      const slides = studies.filter(isSlideStudy);
      const rows = []; for (const s of slides) rows.push(slideView(s, a.patient ? await slideAnnotations(env, s) : []));
      return { patient: pref, total: rows.length, withImage: rows.filter((r) => r.imageAvailable).length, slides: rows, note: rows.length ? null : 'No slide images on this branch for this scope (absence of images, not of pathology).', ...(pref ? { _patientRef: pref } : {}) };
    },
  },
  {
    name: 'pathology_tissue_map', title: 'Tissue detection on the slide overview: fraction, areas, pieces, bounding boxes',
    description: 'Reads a low-resolution level, detects tissue (optical density + Otsu), and returns the tissue fraction, each tissue piece with area (mm2 when calibrated), perimeter and level-0 bounding box (ready for pathology_render_region), plus a thumbnail PNG with outlines. Use it to navigate a gigapixel slide without guessing coordinates.',
    input: { slide: { type: 'string' }, maxPieces: { type: 'integer' }, thumbnail: { type: 'boolean' } }, required: ['slide'], rootCauses: ['RC9'], frictions: ['S18 P1'],
    example: { slide: '<slide ImagingStudy id>' },
    async handler(a, env) {
      const s = await getSlide(env, a.slide); needImage(s); const idx = slideIndex(s.id);
      const reg = readFit(s.id, { x: 0, y: 0, w: idx.width, h: idx.height }, 1200 * 1200);
      const t = detectTissue(reg.rgb, reg.w, reg.h);
      const mpp = idx.mpp ?? null; const toL0 = (p) => [Math.round(p[0] * reg.scale), Math.round(p[1] * reg.scale)];
      const pieces = t.polygons.map((p) => { const pts = p.points.map(toL0); const xs = pts.map((q) => q[0]); const ys = pts.map((q) => q[1]); const areaPx = polygonArea(pts); let dmax = 0; const step = Math.max(1, Math.floor(pts.length / 400)); for (let i = 0; i < pts.length; i += step) for (let j = i + 1; j < pts.length; j += step) { const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]); if (d > dmax) dmax = d; }
        return { areaLevel0Px: Math.round(areaPx), areaMm2: mpp ? round(areaPx * mpp * mpp / 1e6, 3) : null, perimeterMm: mpp ? round(polygonPerimeter(pts) * mpp / 1000, 2) : null, longestDiameterMm: mpp ? round(dmax * mpp / 1000, 2) : null, longestDiameterLevel0Px: Math.round(dmax), bbox: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }, centroid: [Math.round(xs.reduce((q, v) => q + v, 0) / xs.length), Math.round(ys.reduce((q, v) => q + v, 0) / ys.length)] }; })
        .sort((x, y) => y.areaLevel0Px - x.areaLevel0Px);
      const out = { slide: `ImagingStudy/${s.id}`, analysedLevel: reg.level, analysedSize: { width: reg.w, height: reg.h }, level0PerAnalysedPx: round(reg.scale, 3), tissueFraction: round(t.tissueFraction, 4), threshold: round(t.threshold, 3), pieces: pieces.slice(0, a.maxPieces ?? 20), diameterNote: 'Longest diameter is the caliper maximum over the low-resolution outline (accuracy about one analysed pixel = level0PerAnalysedPx x MPP).', totalPieces: pieces.length, totalTissueMm2: mpp ? round(pieces.reduce((q, p) => q + (p.areaMm2 || 0), 0), 3) : null, calibration: mpp ? { mppLevel0: mpp } : { status: 'absent' }, method: 'Optical-density threshold (Otsu) with closing, on the lowest level that fits 1.44 MP; coordinates are level-0 pixels.', _patientRef: s.subject?.reference };
      if (a.thumbnail !== false) {
        const W = Math.min(640, reg.w); const sc = W / reg.w; const H = Math.round(reg.h * sc);
        const r = new Raster(W, H + 24, [255, 255, 255]); r.blit({ w: reg.w, h: reg.h, channels: 3, data: reg.rgb }, 0, 24, W, H);
        for (const p of t.polygons) for (let i = 0; i < p.points.length; i += 1) { const q = p.points[i]; const n = p.points[(i + 1) % p.points.length]; r.line(q[0] * sc, 24 + q[1] * sc, n[0] * sc, 24 + n[1] * sc, [0, 160, 0]); }
        r.text(`TISSUE ${Math.round(t.tissueFraction * 100)}%  ${pieces.length} PIECES`, 4, 4, [0, 0, 0], 2);
        scaleBar(r, mpp ? (mpp * reg.scale) / sc : null, 10, H + 10);
        out._images = [{ mime: 'image/png', data: r.png() }];
      }
      return out;
    },
  },
  {
    name: 'pathology_render_region', title: 'Render any slide region at the right pyramid level with a micron scale bar',
    description: 'Renders a level-0 region {x,y,w,h} (or fractional {x,y,w,h} in 0..1, or a tissue piece bbox) at the pyramid level that fits maxPixels, as PNG with a calibrated scale bar and optional overlay points/polygons in level-0 coordinates. Returns the effective microns-per-pixel of the image you see.',
    input: { slide: { type: 'string' }, region: { type: 'object', description: '{x,y,w,h} level-0 pixels' }, fraction: { type: 'object', description: '{x,y,w,h} as 0..1 of the slide' }, maxPixels: { type: 'integer', description: 'Default 640000 (800x800)' }, overlays: { type: 'array', items: { type: 'object' }, description: '[{points:[[x,y],...], closed?:bool, label?}] level-0 px' } },
    required: ['slide'], rootCauses: ['RC9'], frictions: ['S18 P1', 'S18 E4'], example: { slide: '<slide id>', fraction: { x: 0.4, y: 0.4, w: 0.1, h: 0.1 } },
    async handler(a, env) {
      const s = await getSlide(env, a.slide); needImage(s); const idx = slideIndex(s.id);
      const rq = regionOf(a, idx); const max = Math.min(4000000, Math.max(10000, a.maxPixels ?? 640000));
      let reg; try { reg = readFit(s.id, rq, max); } catch (e) { throw new ToolError(e.message, { code: 'invalid-region', status: e.status || 422 }); }
      const r = toRaster(reg);
      for (const ov of a.overlays || []) { const pts = (ov.points || []).map((p) => [(p[0] - reg.origin[0]) / reg.scale, (p[1] - reg.origin[1]) / reg.scale]); for (let i = 0; i + 1 < pts.length; i += 1) r.line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], [0, 90, 255], 2); if (ov.closed && pts.length > 2) r.line(pts.at(-1)[0], pts.at(-1)[1], pts[0][0], pts[0][1], [0, 90, 255], 2); if (ov.label && pts[0]) r.text(ov.label, pts[0][0] + 4, pts[0][1] + 4, [0, 60, 200], 2); }
      const umPerPx = reg.mpp ?? null; scaleBar(r, umPerPx, 10, reg.h - 12);
      return { slide: `ImagingStudy/${s.id}`, requested: rq, rendered: { level: reg.level, width: reg.w, height: reg.h, origin: reg.origin.map(Math.round), level0PerPixel: round(reg.scale, 3), umPerPixel: umPerPx ? round(umPerPx, 4) : null }, _images: [{ mime: 'image/png', data: r.png() }], _patientRef: s.subject?.reference };
    },
  },
  {
    name: 'pathology_measure', title: 'Calibrated slide measurements with stain quantities',
    description: 'For level-0 point sets: rulers/lines give microns; polygons give area (um2 and mm2) and perimeter, and (when the image exists) mean haematoxylin/eosin optical density and RGB inside the shape via colour deconvolution. Read-only: use pathology_save_annotation to store.',
    input: { slide: { type: 'string' }, rulers: { type: 'array', items: { type: 'object' }, description: '[{points:[[x,y],[x,y]], label?}]' }, polygons: { type: 'array', items: { type: 'object' }, description: '[{points:[[x,y],...], label?}]' }, stains: { type: 'string', enum: ['HE', 'HDAB'] } },
    required: ['slide'], rootCauses: ['RC9'], frictions: ['S18 E2', 'S18 E4', 'S18 P1'], example: { slide: '<slide id>', rulers: [{ points: [[1000, 1000], [2000, 1000]] }] },
    async handler(a, env) {
      const s = await getSlide(env, a.slide); const idx = slideIndex(s.id); const sum = slideSummary(s) || {}; const mpp = idx?.mpp ?? sum.mpp ?? null;
      const W = idx?.width ?? sum.width; const H = idx?.height ?? sum.height; const warnings = [];
      const inside = (p) => p[0] >= 0 && p[1] >= 0 && (!W || p[0] <= W) && (!H || p[1] <= H);
      const rulers = (a.rulers || []).map((r, i) => { const [p, q] = r.points || []; if (!p || !q) throw new ToolError(`rulers[${i}] needs two points`); if (![p, q].every(inside)) warnings.push(`rulers[${i}] extends outside the slide`); const px = Math.hypot(q[0] - p[0], q[1] - p[1]); return { label: r.label ?? null, lengthPx: round(px, 1), microns: mpp ? round(px * mpp, 2) : null, zeroLength: px === 0 }; });
      const polygons = []; for (const [i, pg] of (a.polygons || []).entries()) {
        const pts = pg.points || []; if (pts.length < 3) throw new ToolError(`polygons[${i}] needs >= 3 points`); if (!pts.every(inside)) warnings.push(`polygons[${i}] extends outside the slide`);
        const row = { label: pg.label ?? null, areaPx: Math.round(polygonArea(pts)), areaUm2: mpp ? round(polygonArea(pts) * mpp * mpp, 1) : null, areaMm2: mpp ? round(polygonArea(pts) * mpp * mpp / 1e6, 5) : null, perimeterUm: mpp ? round(polygonPerimeter(pts) * mpp, 1) : null, stain: null };
        if (idx) { const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]); try { const reg = readFit(s.id, { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1 }, 1024 * 1024); const m = measureRegion(reg.rgb, reg.w, reg.h, pts.map((p) => [(p[0] - reg.origin[0]) / reg.scale, (p[1] - reg.origin[1]) / reg.scale]), { stains: a.stains || 'HE' }); row.stain = { level: reg.level, pixelsMeasured: m.pixelsMeasured, mean: m.mean }; } catch (e) { row.stain = { error: e.message }; } }
        polygons.push(row);
      }
      if (!mpp) warnings.push('Slide has no MPP calibration: only pixel values are reported.');
      return { slide: `ImagingStudy/${s.id}`, calibration: mpp ? { mppLevel0: mpp } : { status: 'absent' }, rulers, polygons, warnings, imageAvailable: Boolean(idx), _patientRef: s.subject?.reference };
    },
  },
  {
    name: 'pathology_annotations', title: 'Annotations stored on a slide (read-back)',
    description: 'Lists slide annotations (rulers, areas, counts, notes) saved on this branch with value, unit, label/class, author and time, each linked to its Observation.',
    input: { slide: { type: 'string' } }, required: ['slide'], rootCauses: ['RC9', 'RC13'], frictions: ['S18 E3', 'S18 P2'], example: { slide: '<slide id>' },
    async handler(a, env) { const s = await getSlide(env, a.slide); const list = await slideAnnotations(env, s); return { slide: `ImagingStudy/${s.id}`, total: list.length, annotations: list, _patientRef: s.subject?.reference }; },
  },
  {
    name: 'pathology_save_annotation', title: 'Save a slide annotation through the pathology route (preview by default)', write: true,
    description: 'Computes microns/area from level-0 points with the slide calibration, previews the exact POST /api/pathology/slides/{id}/annotations request, and with commit:true saves it (preliminary Observation on this branch, role-checked, audited), then reads it back.',
    input: { slide: { type: 'string' }, kind: { type: 'string', enum: Object.keys(KINDS) }, points: { type: 'array', items: { type: 'array' } }, label: { type: 'string' }, text: { type: 'string' }, commit: { type: 'boolean' } },
    required: ['slide', 'kind', 'points'], rootCauses: ['RC9', 'RC13'], frictions: ['S18 E2', 'S18 E3'], example: { slide: '<slide id>', kind: 'ruler', points: [[100, 100], [600, 100]], label: 'depth', commit: false },
    async handler(a, env) {
      const s = await getSlide(env, a.slide); const idx = slideIndex(s.id); const mpp = idx?.mpp ?? slideSummary(s)?.mpp ?? null;
      if (a.points.length < KINDS[a.kind]) throw new ToolError(`${a.kind} needs at least ${KINDS[a.kind]} point(s)`);
      const body = { kind: a.kind, points: a.points, ...(a.label ? { label: a.label } : {}), ...(a.text ? { text: a.text } : {}) };
      const warnings = [];
      if (['ruler', 'line'].includes(a.kind)) { let px = 0; for (let i = 1; i < a.points.length; i += 1) px += Math.hypot(a.points[i][0] - a.points[i - 1][0], a.points[i][1] - a.points[i - 1][1]); if (px === 0) throw new ToolError('Zero-length measurement refused.'); body.microns = mpp ? round(px * mpp, 2) : null; }
      if (['area', 'polygon', 'freehand'].includes(a.kind)) body.areaUm2 = mpp ? round(polygonArea(a.points) * mpp * mpp, 1) : null;
      if (a.kind === 'rect') body.areaUm2 = mpp ? round(Math.abs((a.points[1][0] - a.points[0][0]) * (a.points[1][1] - a.points[0][1])) * mpp * mpp, 1) : null;
      if (a.kind === 'ellipse') body.areaUm2 = mpp ? round(Math.PI * Math.abs(a.points[1][0] - a.points[0][0]) / 2 * Math.abs(a.points[1][1] - a.points[0][1]) / 2 * mpp * mpp, 1) : null;
      if (a.kind === 'count') body.count = a.points.length;
      if (!mpp && ['ruler', 'line', 'area', 'polygon', 'freehand', 'rect', 'ellipse'].includes(a.kind)) warnings.push('No MPP calibration: the value is left empty rather than guessed.');
      const preview = { route: `POST /api/pathology/slides/${s.id}/annotations?_branch=${env.branch}`, body, role: env.role, calibration: mpp ? { mppLevel0: mpp } : { status: 'absent' }, warnings };
      if (!a.commit) return { committed: false, preview, next: 'Call again with commit:true to save.', _patientRef: s.subject?.reference };
      const res = await env.api('POST', `/api/pathology/slides/${s.id}/annotations`, { body });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body };
      const back = await slideAnnotations(env, s);
      return { committed: true, status: res.status, saved: res.body, readBack: back.find((x) => x.id === res.body?.id) ?? null, _patientRef: s.subject?.reference };
    },
  },
];

