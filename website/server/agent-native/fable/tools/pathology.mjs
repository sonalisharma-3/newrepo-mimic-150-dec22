// Whole-slide pathology: what slides exist and what is known about each, tissue outlines with sizes, measurements
// from named points, and any region as a PNG with a micron scale. The slide is opened through the platform's own
// route first (role check and audit entry); the pixels are then read with the platform's region reader.
import { readRegion } from '../../../lib/pathology-analysis.mjs';
import { detectTissue, polygonArea, polygonPerimeter } from '../../../lib/slide-analysis.mjs';
import { ToolError, refOf, round, uniq, completeness, intArg } from '../util.mjs';
import { Canvas, YELLOW, CYAN, GREEN, BLACK, WHITE, drawTicks } from '../raster.mjs';

const isSlide = (s) => (s.modality || []).some((m) => m.code === 'SM') || (s.series || []).some((x) => x.modality?.code === 'SM');
const slideId = (s) => String(s ?? '').replace(/^ImagingStudy\//, '').trim();

async function openSlide(ctx, input) {
  const id = slideId(input); if (!id) throw new ToolError('invalid-input', 'A slide is required: the ImagingStudy id of the slide.');
  const r = await ctx.call('GET', `/pathology/slides/${encodeURIComponent(id)}/info`);
  if (r.status === 404) throw new ToolError('not-found', `No slide image is stored for "${id}" on branch "${ctx.branch}". pathology_slides with a patient lists the slides on record.`);
  if (r.status >= 400) throw new ToolError(r.status === 403 ? 'not-permitted' : 'refused', `Opening the slide was refused (${r.status}): ${r.body?.error || ''}`, { role: ctx.role });
  return r.body;
}
function region(info, reg, maxPixels) {
  const r = reg ? { x: reg.x, y: reg.y, w: reg.width ?? reg.w, h: reg.height ?? reg.h } : null;
  try { try { return readRegion(info.id, r, { maxPixels }); } catch (err) { if (err.status !== 422 || maxPixels >= 64e6) throw err; return readRegion(info.id, r, { maxPixels: 64e6 }); } } // the coarsest level can be larger than the budget: read it anyway and shrink
  catch (err) { throw new ToolError(err.status === 404 ? 'pixels-missing' : 'invalid-input', `The slide pixels could not be read: ${err.message}`); }
}
/** Shrinks RGB by an integer factor (box average). */
function shrink(rgb, w, h, k) {
  if (k <= 1) return { rgb, w, h }; const W = Math.floor(w / k); const H = Math.floor(h / k); const out = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) { let r = 0; let g = 0; let b = 0; for (let yy = 0; yy < k; yy += 1) for (let xx = 0; xx < k; xx += 1) { const s = ((y * k + yy) * w + x * k + xx) * 3; r += rgb[s]; g += rgb[s + 1]; b += rgb[s + 2]; } const d = (y * W + x) * 3; const n = k * k; out[d] = r / n; out[d + 1] = g / n; out[d + 2] = b / n; }
  return { rgb: out, w: W, h: H };
}
/** Farthest pair of outline points (the longest straight line across a shape). */
function caliper(pts) { const step = Math.max(1, Math.floor(pts.length / 400)); let best = { d: -1, a: pts[0], b: pts[0] }; for (let i = 0; i < pts.length; i += step) for (let j = i + step; j < pts.length; j += step) { const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]); if (d > best.d) best = { d, a: pts[i], b: pts[j] }; } return best; }

/** Length and width of an outline along and across its principal axis (from the covariance of its points). */
export function principalExtents(pts) {
  const n = pts.length; let mx = 0; let my = 0; for (const [x, y] of pts) { mx += x / n; my += y / n; }
  let sxx = 0; let syy = 0; let sxy = 0; for (const [x, y] of pts) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy); const c = Math.cos(th); const sn = Math.sin(th); let a0 = Infinity; let a1 = -Infinity; let b0 = Infinity; let b1 = -Infinity;
  for (const [x, y] of pts) { const u = (x - mx) * c + (y - my) * sn; const v = -(x - mx) * sn + (y - my) * c; if (u < a0) a0 = u; if (u > a1) a1 = u; if (v < b0) b0 = v; if (v > b1) b1 = v; }
  const l = a1 - a0; const w = b1 - b0; return l >= w ? { length: l, width: w, angle: (th * 180) / Math.PI } : { length: w, width: l, angle: (th * 180) / Math.PI + 90 };
}
/** Tissue outlines of a slide from a low-resolution read. Returns fragments in level-0 pixels, largest first. Exported for the tests. */
export function tissueFragments(rgb, w, h, { scale, origin = [0, 0], mpp = null, minAreaFraction = 0.002 }) {
  const det = detectTissue(rgb, w, h, { minAreaFraction });
  const um = mpp ? mpp : null; // microns per level-0 pixel
  const fragments = det.polygons.map((p) => {
    const pts = p.points.map(([x, y]) => [Math.round(origin[0] + x * scale), Math.round(origin[1] + y * scale)]); const area = polygonArea(pts); const per = polygonPerimeter(pts); const cal = caliper(pts);
    const xs = pts.map((q) => q[0]); const ys = pts.map((q) => q[1]); const ax = principalExtents(pts);
    return {
      outline_points: pts.length, bounding_box: { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) },
      area_mm2: um ? round((area * um * um) / 1e6, 3) : null, area_pixels: Math.round(area),
      longest_straight_line: { mm: um ? round((cal.d * um) / 1000, 2) : null, pixels: Math.round(cal.d), from: cal.a, to: cal.b },
      along_its_own_long_axis: { length_mm: um ? round((ax.length * um) / 1000, 2) : null, width_mm: um ? round((ax.width * um) / 1000, 2) : null, length_pixels: Math.round(ax.length), width_pixels: Math.round(ax.width), axis_angle_degrees: round(ax.angle, 1), method: 'extent of the outline along and across its principal axis (a straight box turned to fit the piece). A curved or folded core is longer along its curve than this.' }, perimeter_mm: um ? round((per * um) / 1000, 2) : null,
      _points: pts,
    };
  }).sort((a, b) => b.area_pixels - a.area_pixels);
  return { fragments, tissue_fraction: round(det.tissueFraction, 4), threshold: round(det.threshold, 3) };
}

async function listSlides(args, ctx) {
  const out = []; let scope;
  if (args.patient) {
    const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); scope = { patient: { ref: `Patient/${p.id}`, mrn: p.mrn } };
    for (const s of chart.of('ImagingStudy').filter(isSlide)) out.push({ ref: refOf(s), description: s.description || s.series?.[0]?.description || null, received_at: (s.extension || []).find((e) => e.url === 'urn:hospital-desktop:received')?.valueDateTime ?? null, started: s.started ?? null, patient: s.subject?.reference, specimen: (s.series || []).flatMap((x) => x.specimen || []).map((x) => x.reference)[0] ?? 'none: not attached to a case', stain: (s.extension || []).find((e) => e.url === 'urn:hospital-desktop:stain')?.valueCoding?.display ?? 'not recorded' });
    const specimens = chart.of('Specimen'); scope.specimens_in_chart = specimens.length;
  } else {
    const r = await ctx.call('GET', '/api/pathology/worklist', { params: { queue: 'all', all: 1 } }); if (r.status !== 200) throw new ToolError(r.status === 403 ? 'not-permitted' : 'refused', `The pathology worklist was refused for role "${ctx.role}" (${r.status}). Give a patient to list that patient's slides from the chart.`);
    scope = { worklist: { cases: (r.body.rows || []).length, more_cases_not_listed: r.body.more ?? 0 } };
    for (const s of r.body.looseSlides || []) out.push({ ref: `ImagingStudy/${s.id}`, description: s.description || s.name || null, received_at: s.receivedAt ?? null, patient: s.patient?.id ? `Patient/${s.patient.id}` : null, mrn: s.patient?.mrn ?? null, size_pixels: `${s.width} x ${s.height}`, levels: s.levels, specimen: 'none: a loose slide, not attached to a case' });
    scope.cases = (r.body.rows || []).slice(0, 100).map((c) => ({ case: c.id ? `Specimen/${c.id}` : null, accession: c.accession ?? null, status: c.status ?? null, patient: c.patient?.id ? `Patient/${c.patient.id}` : null, mrn: c.patient?.mrn ?? null, type: c.type ?? null, slides: c.slides ?? c.slideCount ?? null, priority: c.priority ?? null, locked_by: c.lock?.by ?? null }));
  }
  return { branch: ctx.branch, ...scope, completeness: completeness(out.length, out.length), slides: out, notes: [out.length ? 'Call again with "slide" for the scale, annotations and tissue outlines of one slide.' : 'No whole-slide image is on record in this scope. That is an absence of slides, not a negative pathology result.'] };
}

async function pathologySlides(args, ctx) {
  if (!args.slide) return listSlides(args, ctx);
  const info = await openSlide(ctx, args.slide); const mpp = info.mpp || null;
  const ann = await ctx.call('GET', `/api/pathology/slides/${encodeURIComponent(info.id)}/annotations`);
  const annotations = ann.status === 200 ? (ann.body.annotations || []).map((a) => ({ ref: `Observation/${a.id}`, kind: a.kind, value: a.value, unit: a.unit, label: a.label ?? a.class ?? null, text: a.text ?? null, by: a.by ?? 'not recorded', saved_at: a.at, made_by_method: a.method ?? null, points: (a.points || []).length > 12 ? { count: a.points.length, first: a.points.slice(0, 3), note: 'record_get with this ref returns every point' } : a.points, inside: a.parent ? `Observation/${a.parent}` : null })) : `not readable by this role (${ann.status})`;
  const out = {
    branch: ctx.branch,
    slide: { ref: `ImagingStudy/${info.id}`, description: info.description ?? null, patient: info.patient ?? null, width_pixels: info.width, height_pixels: info.height, microns_per_pixel: mpp ?? 'not recorded: sizes can be given in pixels only', objective_magnification: info.magnification ?? 'not recorded', size_mm: mpp ? { width: round((info.width * mpp) / 1000, 2), height: round((info.height * mpp) / 1000, 2) } : null, stain: info.stain ?? 'not recorded', specimen: info.specimen ?? 'none: this slide is not attached to a case, so it has no accession, part or block', levels: (info.levels || []).map((l) => ({ level: l.level, width: l.width, height: l.height, level0_pixels_per_pixel: round(1 / l.scale, 2) })), coordinates: 'All points are level-0 (full resolution) pixels, x to the right and y down from the top-left corner.' },
    saved_annotations: annotations,
  };
  if (args.detect_tissue === true) {
    const lowest = (info.levels || []).at(-1); const r = region(info, null, 64e6); const k = Math.max(1, Math.ceil(Math.sqrt((r.w * r.h) / 2.5e6))); const small = shrink(r.rgb, r.w, r.h, k);
    const t = tissueFragments(small.rgb, small.w, small.h, { scale: r.scale * k, origin: r.origin, mpp, minAreaFraction: Number(args.min_fragment_fraction) > 0 ? Number(args.min_fragment_fraction) : 0.002 });
    const limit = intArg(args.limit, 20, 1, 200);
    out.tissue = {
      label: 'DETECTED by an automatic threshold on stain density, not confirmed by anyone. Outlines can merge touching pieces, split one faint piece, or include pen marks, folds and debris.',
      method: `Otsu threshold on optical density at level ${r.level}${k > 1 ? ` shrunk ${k}x` : ''} (${round(r.scale * k, 1)} level-0 pixels per analysed pixel), holes closed; pieces under ${round((Number(args.min_fragment_fraction) || 0.002) * 100, 2)}% of the slide are dropped`,
      resolution_limit_mm: mpp ? round((r.scale * k * mpp) / 1000, 3) : null, tissue_fraction_of_slide: t.tissue_fraction, fragments_found: t.fragments.length,
      fragments: t.fragments.slice(0, limit).map(({ _points, ...f }, i) => ({ number: i + 1, ...f, ...(args.include_outlines === true ? { outline: _points } : {}) })),
      ...(t.fragments.length > limit ? { truncated: `${t.fragments.length - limit} smaller fragment(s) not listed; raise "limit"` } : {}),
      total_area_mm2: mpp ? round(t.fragments.reduce((s, f) => s + (f.area_mm2 || 0), 0), 3) : null,
      next: 'pathology_render with a fragment\'s bounding_box shows it at higher resolution; overlay_tissue draws these outlines.',
    };
    if (lowest && !t.fragments.length) out.tissue.note = 'No tissue was detected. The slide may be blank, very faint, or stained in a way this threshold does not separate; look at pathology_render before concluding.';
  }
  if (Array.isArray(args.measurements) && args.measurements.length) {
    out.measurements = args.measurements.slice(0, 20).map((m) => {
      const pts = (m.points || []).map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.x), Number(p.y)])); const kind = String(m.kind || '').toLowerCase();
      if (pts.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) throw new ToolError('invalid-input', 'Every measurement point needs numeric x and y in level-0 pixels.');
      const outside = pts.filter((p) => p[0] < 0 || p[1] < 0 || p[0] > info.width || p[1] > info.height).length; const warn = outside ? { warning: `${outside} point(s) lie outside the slide.` } : {};
      if (kind === 'length' || kind === 'line') { if (pts.length < 2) throw new ToolError('invalid-input', 'A length takes 2 or more points (a path).'); let px = 0; for (let i = 0; i + 1 < pts.length; i += 1) px += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); const um = mpp ? px * mpp : null; return { kind: 'length', label: m.label ?? null, points: pts, length_mm: um != null ? round(um / 1000, 3) : 'not available: microns per pixel is not recorded', length_microns: um != null ? round(um, 1) : null, length_pixels: round(px, 1), path: pts.length > 2 ? `${pts.length - 1} segments added` : 'straight line', ...warn, ...(um != null ? { to_save: { tool: 'write_preview', arguments: { action: 'slide_annotation_save', slide: `ImagingStudy/${info.id}`, annotation: pts.length === 2 ? { kind: 'ruler', points: pts, microns: round(um, 1), label: m.label ?? null } : { kind: 'line', points: pts, microns: round(um, 1), label: m.label ?? null } } } } : {}) }; }
      if (kind === 'area' || kind === 'polygon') { if (pts.length < 3) throw new ToolError('invalid-input', 'An area takes 3 or more points.'); const a = polygonArea(pts); const um2 = mpp ? a * mpp * mpp : null; return { kind: 'area', label: m.label ?? null, points: pts.length, area_mm2: um2 != null ? round(um2 / 1e6, 4) : 'not available: microns per pixel is not recorded', area_um2: um2 != null ? Math.round(um2) : null, area_pixels: Math.round(a), perimeter_mm: mpp ? round((polygonPerimeter(pts) * mpp) / 1000, 3) : null, ...warn, ...(um2 != null ? { to_save: { tool: 'write_preview', arguments: { action: 'slide_annotation_save', slide: `ImagingStudy/${info.id}`, annotation: { kind: 'polygon', points: pts, areaUm2: Math.round(um2), label: m.label ?? null } } } } : {}) }; }
      throw new ToolError('invalid-input', `Unknown measurement kind "${m.kind}".`, { kinds: { length: '2 or more points (a path), level-0 pixels', area: '3 or more points' } });
    });
    out.measurement_note = 'Computed exactly from the points given and the scanner\'s microns per pixel. Tissue shrinks in processing; a length on glass is not a length in the patient. Nothing was saved.';
  }
  return out;
}

async function pathologyRender(args, ctx) {
  const info = await openSlide(ctx, args.slide); const maxSize = intArg(args.max_size, 1024, 128, 2048); const mpp = info.mpp || null;
  const reg = args.region ? { x: Number(args.region.x) || 0, y: Number(args.region.y) || 0, width: Number(args.region.width) || info.width, height: Number(args.region.height) || info.height } : null;
  const r = region(info, reg, Math.max(1e6, (maxSize * 2) ** 2)); const k = Math.max(1, Math.ceil(Math.max(r.w, r.h) / maxSize)); const small = shrink(r.rgb, r.w, r.h, k); const scale = r.scale * k; // level-0 pixels per picture pixel
  const c = Canvas.fromRGB(small.rgb, small.w, small.h); const toOut = (p) => [(Number(p[0] ?? p.x) - r.origin[0]) / scale, (Number(p[1] ?? p.y) - r.origin[1]) / scale]; const drawn = {};
  if (args.overlay_tissue === true) { const whole = region(info, null, 64e6); const kk = Math.max(1, Math.ceil(Math.sqrt((whole.w * whole.h) / 2.5e6))); const sm = shrink(whole.rgb, whole.w, whole.h, kk); const t = tissueFragments(sm.rgb, sm.w, sm.h, { scale: whole.scale * kk, origin: whole.origin, mpp }); t.fragments.forEach((f, i) => { const pts = f._points.map(toOut); c.polyline(pts, GREEN, { close: true }); const b = toOut([f.bounding_box.x + f.bounding_box.width / 2, f.bounding_box.y + f.bounding_box.height / 2]); if (b[0] >= 0 && b[1] >= 0 && b[0] < c.width && b[1] < c.height) c.text(b[0], b[1], `${i + 1}`, WHITE, { scale: 2, background: BLACK }); }); drawn.tissue_outlines = `${t.fragments.length} detected fragment(s) in green, numbered as in pathology_slides (largest first). Detected, not confirmed.`; }
  if (args.overlay_annotations === true) { const ann = await ctx.call('GET', `/api/pathology/slides/${encodeURIComponent(info.id)}/annotations`); const list = ann.status === 200 ? ann.body.annotations || [] : []; for (const a of list) { const pts = (a.points || []).map(toOut); if (!pts.length) continue; if (a.kind === 'rect' && pts.length === 2) c.rect(pts[0][0], pts[0][1], pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], YELLOW); else c.polyline(pts, YELLOW, { close: ['area', 'polygon', 'freehand'].includes(a.kind), thickness: 2 }); } drawn.saved_annotations = ann.status === 200 ? `${list.length} saved annotation(s) in yellow` : `not readable by this role (${ann.status})`; }
  for (const l of Array.isArray(args.lines) ? args.lines : []) { const pts = (l.points || []).map(toOut); c.polyline(pts, CYAN, { close: Boolean(l.close), thickness: 2 }); if (l.label && pts.length) c.text(pts[0][0] + 4, pts[0][1] + 4, l.label, CYAN); }
  for (const m of Array.isArray(args.markers) ? args.markers : []) { const [x, y] = toOut([m.x, m.y]); c.line(x - 8, y, x + 8, y, CYAN); c.line(x, y - 8, x, y + 8, CYAN); if (m.label) c.text(x + 6, y + 6, m.label, CYAN); }
  if (args.grid !== false) drawTicks(c, { originX: r.origin[0], originY: r.origin[1], unitsPerPixel: scale, color: BLACK, background: WHITE });
  let bar = null;
  if (mpp && c.width > 160) { const umPerPx = mpp * scale; const target = c.width * 0.25 * umPerPx; const um = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a)); const len = um / umPerPx; const x0 = c.width - len - 12; const y0 = c.height - 24; c.fillRect(x0 - 3, y0 - 3, len + 6, 18, WHITE); c.line(x0, y0, x0 + len, y0, BLACK, 2); c.text(x0, y0 + 5, um >= 1000 ? `${um / 1000} MM` : `${um} UM`, BLACK, { background: WHITE }); bar = { microns: um, picture_pixels: round(len, 1) }; }
  return {
    slide: `ImagingStudy/${info.id}`, region_shown: { x: Math.round(r.origin[0]), y: Math.round(r.origin[1]), width: Math.round(small.w * scale), height: Math.round(small.h * scale), whole_slide: !reg }, read_from_level: r.level,
    picture: { width: c.width, height: c.height, level0_pixels_per_picture_pixel: round(scale, 3), microns_per_picture_pixel: mpp ? round(mpp * scale, 3) : 'not recorded', equivalent_magnification: info.magnification ? `about ${round(info.magnification / scale, 2)}x` : 'not recorded', to_slide_coordinates: `slide_x = ${Math.round(r.origin[0])} + picture_x * ${round(scale, 3)}; slide_y = ${Math.round(r.origin[1])} + picture_y * ${round(scale, 3)}`, grid: args.grid !== false ? 'Black ticks on the top and left edges are labelled in level-0 pixels.' : 'off', scale_bar: bar ?? 'none: microns per pixel is not recorded' },
    overlays: drawn,
    notes: ['A rendering for reading; nothing is stored. What the tissue shows is for the reader to judge: this tool classifies nothing.', 'For detail, call again with a smaller "region" (level-0 pixels): the picture is read from the sharpest level that fits.'],
    _images: [{ png: c.png(), caption: reg ? 'Slide region' : 'Whole slide overview' }],
  };
}

export const tools = [
  {
    name: 'pathology_slides', namespace: 'pathology', readOnly: true,
    title: 'Slides on record, one slide in full, tissue outlines and measurements',
    description: 'Without a slide: lists the whole-slide images of a patient (or the pathology worklist with its cases and loose slides). With a slide: its size, microns per pixel, magnification, stain and case link (or says it has none), and every saved annotation with author and time. With detect_tissue: outlines each piece of tissue and gives its area, bounding box, longest straight line, and length and width along its own long axis, labelled as detected and unconfirmed. With measurements: length of a path or area of a polygon from points in level-0 pixels, with ready arguments to save it. It never classifies tissue.',
    input: { type: 'object', properties: { patient: { type: 'string', description: 'Patient id or MRN (list mode).' }, slide: { type: 'string', description: 'ImagingStudy id of the slide.' }, detect_tissue: { type: 'boolean' }, min_fragment_fraction: { type: 'number', description: 'Smallest piece to keep, as a fraction of the slide. Default 0.002.' }, include_outlines: { type: 'boolean', description: 'Return the outline points of each fragment.' }, measurements: { type: 'array', items: { type: 'object' }, description: '[{ "kind": "length|area", "points": [[x, y], ...], "label" }] in level-0 pixels.' }, limit: { type: 'integer', description: 'Fragments listed. Default 20.' } } },
    removes: 'RC5, RC8, RC10. Practice frictions: S18 F7 (largest fragment by eye), S18 F8 (chord of a curved core), S18 F10 (slide without a case), S18 F11, S18 F5 (annotation author, time, saved state).',
    example: { slide: '<slide ImagingStudy id>', detect_tissue: true },
    handler: pathologySlides,
  },
  {
    name: 'pathology_render', namespace: 'pathology', readOnly: true,
    title: 'A slide, or a region of it, as a PNG with a micron scale',
    description: 'Renders the whole slide or a region (in level-0 pixels) as a PNG read from the sharpest pyramid level that fits, with coordinate ticks in level-0 pixels, a scale bar in microns, and optional overlays: detected tissue outlines, saved annotations, and the caller\'s own lines and markers. Returns the conversion from picture pixels to slide coordinates and the equivalent magnification.',
    input: { type: 'object', required: ['slide'], properties: { slide: { type: 'string' }, region: { type: 'object', description: '{ "x", "y", "width", "height" } in level-0 pixels. Omit for the whole slide.' }, max_size: { type: 'integer', description: 'Longest side in pixels (128 to 2048). Default 1024.' }, grid: { type: 'boolean' }, overlay_tissue: { type: 'boolean' }, overlay_annotations: { type: 'boolean' }, lines: { type: 'array', items: { type: 'object' }, description: '[{ "points": [[x, y], ...], "label", "close" }]' }, markers: { type: 'array', items: { type: 'object' }, description: '[{ "x", "y", "label" }]' } } },
    output: 'JSON (region, scale, conversion) and one PNG image.',
    removes: 'RC8. Practice frictions: S18 F1, S18 F2 (full screen loses tools), S18 F3 (clipped first render), S18 F4 (396-pixel pane).',
    example: { slide: '<slide ImagingStudy id>', region: { x: 12000, y: 8000, width: 4000, height: 4000 }, overlay_annotations: true },
    handler: pathologyRender,
  },
];
