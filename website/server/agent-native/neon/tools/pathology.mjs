// Namespace: pathology (4 tools)
// pathology.inventory, pathology.inspect_pyramid, pathology.measure_annotations, pathology.tile_locator
import { slideIndex, slideSummary, isSlideStudy, SLIDE_SPECIMEN_URL } from '../../../lib/slides.mjs';
import { isCase, isPathologyOrder, isPathologyReport, levelOf, stainOfSlide, ext } from '../../../lib/pathology.mjs';
import { extensionOf } from '../../../lib/dicom.mjs';
import { mrnOf } from '../../../lib/clinical-rules.mjs';
import { HttpError } from '../../../lib/http.mjs';
import { resolvePatient, provenanceOf, cleanFloat, clinicalTimeOf } from '../utils.mjs';
import { renderPathologyOverviewSvg } from '../render.mjs';

function polylineLengthPx(pts) {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(Number(pts[i][0]) - Number(pts[i - 1][0]), Number(pts[i][1]) - Number(pts[i - 1][1]));
  }
  return sum;
}

function shoelaceAreaPx2(pts) {
  if (pts.length < 3) return 0;
  let s = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const j = (i + 1) % pts.length;
    s += Number(pts[i][0]) * Number(pts[j][1]) - Number(pts[j][0]) * Number(pts[i][1]);
  }
  return Math.abs(s) / 2;
}

function measureSlideAnnotation(ann, mpp) {
  const pts = Array.isArray(ann.points) ? ann.points : [];
  let lengthPx = null;
  let chordPx = null;
  let areaPx2 = null;
  let perimeterPx = null;

  if (pts.length >= 2) {
    chordPx = Math.hypot(Number(pts.at(-1)[0]) - Number(pts[0][0]), Number(pts.at(-1)[1]) - Number(pts[0][1]));
    if (['ruler', 'line', 'arrow'].includes(ann.kind)) {
      lengthPx = polylineLengthPx(pts);
    } else if (ann.kind === 'rect' && pts.length === 2) {
      const w = Math.abs(Number(pts[1][0]) - Number(pts[0][0]));
      const h = Math.abs(Number(pts[1][1]) - Number(pts[0][1]));
      areaPx2 = w * h;
      perimeterPx = 2 * (w + h);
    } else if (ann.kind === 'ellipse' && pts.length === 2) {
      const rx = Math.abs(Number(pts[1][0]) - Number(pts[0][0])) / 2;
      const ry = Math.abs(Number(pts[1][1]) - Number(pts[0][1])) / 2;
      areaPx2 = Math.PI * rx * ry;
      perimeterPx = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
    } else if (['area', 'polygon', 'freehand'].includes(ann.kind) && pts.length >= 3) {
      areaPx2 = shoelaceAreaPx2(pts);
      perimeterPx = polylineLengthPx([...pts, pts[0]]);
    }
  }

  return {
    ...ann,
    pointCount: pts.length,
    calibrated: Boolean(mpp && mpp > 0),
    mppUmPerPx: mpp || null,
    lengthPx: lengthPx != null ? cleanFloat(lengthPx) : null,
    lengthUm: lengthPx != null && mpp ? cleanFloat(lengthPx * mpp) : null,
    lengthMm: lengthPx != null && mpp ? cleanFloat((lengthPx * mpp) / 1000) : null,
    chordMm: chordPx != null && mpp ? cleanFloat((chordPx * mpp) / 1000) : null,
    areaPx2: areaPx2 != null ? cleanFloat(areaPx2) : null,
    areaUm2: areaPx2 != null && mpp ? cleanFloat(areaPx2 * mpp * mpp) : null,
    areaMm2: areaPx2 != null && mpp ? cleanFloat((areaPx2 * mpp * mpp) / 1e6) : null,
    perimeterMm: perimeterPx != null && mpp ? cleanFloat((perimeterPx * mpp) / 1000) : null,
  };
}

export function registerPathologyTools(registry) {
  // 29. pathology.inventory
  registry.register({
    name: 'pathology.inventory',
    namespace: 'pathology',
    description: 'Complete pathology worklist & orphan-slide ("Slides without a case") discoverer. Lists accessioned cases, pending pathology orders, and unlinked whole-slide images enriched with patient MRN, dimensions, MPP calibration, pyramid levels, and saved annotation counts.',
    frictionsSolved: ['RC-2', 'RC-4'],
    keywords: ['pathology', 'slide', 'wsi', 'svs', 'biopsy', 'case', 'orphan', 'histology', 'worklist'],
    example: {},
    inputSchema: {
      type: 'object',
      properties: {
        patient: { type: 'string', description: 'Optional Patient MRN or UUID filter.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      let patientRef = null;
      if (args.patient) patientRef = (await resolvePatient(store, args.patient, opts)).patientRef;

      const [studies, specimens, orders, reports, patients] = await Promise.all([
        patientRef ? store.query('ImagingStudy', { patient: patientRef, where: isSlideStudy }, opts) : store.query('ImagingStudy', { where: isSlideStudy }, opts),
        patientRef ? store.query('Specimen', { patient: patientRef, where: (s) => Boolean(levelOf(s)) }, opts) : store.query('Specimen', { where: (s) => Boolean(levelOf(s)) }, opts),
        patientRef ? store.query('ServiceRequest', { patient: patientRef, where: isPathologyOrder }, opts) : store.query('ServiceRequest', { where: isPathologyOrder }, opts),
        patientRef ? store.query('DiagnosticReport', { patient: patientRef, where: isPathologyReport }, opts) : store.query('DiagnosticReport', { where: isPathologyReport }, opts),
        store.query('Patient', {}, opts),
      ]);
      const pMap = new Map(patients.map((p) => [`Patient/${p.id}`, p]));
      const cases = specimens.filter(isCase);

      const slidesWithoutCase = [];
      const allSlides = [];
      for (const st of studies) {
        const sum = slideSummary(st) || {};
        const specRef = ext(st, SLIDE_SPECIMEN_URL)?.valueReference?.reference || null;
        const pt = pMap.get(st.subject?.reference);
        const item = {
          studyId: st.id,
          ref: `ImagingStudy/${st.id}`,
          patientRef: st.subject?.reference || null,
          mrn: pt ? mrnOf(pt) : null,
          description: st.description || '',
          filename: sum.files?.[0] || null,
          widthPx: sum.width || null,
          heightPx: sum.height || null,
          mppUmPerPx: sum.mpp || null,
          physicalMm: sum.width && sum.height && sum.mpp ? {
            widthMm: cleanFloat((sum.width * sum.mpp) / 1000),
            heightMm: cleanFloat((sum.height * sum.mpp) / 1000),
          } : null,
          levels: sum.levels?.length ?? 0,
          linkedSpecimenRef: specRef,
          receivedAt: st.started || st._recordedAt || null,
        };
        allSlides.push(item);
        if (!specRef) slidesWithoutCase.push(item);
      }

      return {
        caseCount: cases.length,
        pendingOrderCount: orders.filter((o) => o.status === 'active').length,
        reportCount: reports.length,
        totalSlideCount: allSlides.length,
        slidesWithoutCaseCount: slidesWithoutCase.length,
        cases: cases.map((c) => ({
          id: c.id,
          accession: c.accessionIdentifier?.value || null,
          patientRef: c.subject?.reference || null,
          mrn: pMap.get(c.subject?.reference) ? mrnOf(pMap.get(c.subject?.reference)) : null,
          type: c.type?.text || null,
          receivedAt: c.receivedTime || c._recordedAt || null,
        })),
        slidesWithoutCase,
        allSlides,
      };
    },
  });

  // 30. pathology.inspect_pyramid
  registry.register({
    name: 'pathology.inspect_pyramid',
    namespace: 'pathology',
    description: 'Whole-slide pathology pyramid & calibration inspector: reads stored index.json and slide metadata to return exact width/height, MPP (um/px), physical dimensions in mm, magnification, pyramid levels, tile grid geometry, and label/macro availability.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['pathology', 'pyramid', 'mpp', 'tile', 'magnification', 'wsi', 'calibration', 'levels'],
    example: { slideStudyId: '<ImagingStudy ID>' },
    inputSchema: {
      type: 'object',
      required: ['slideStudyId'],
      properties: {
        slideStudyId: { type: 'string', description: 'Whole-slide ImagingStudy ID (e.g. st-...).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.slideStudyId).replace(/^ImagingStudy\//, '');
      const st = await store.get('ImagingStudy', id, opts);
      if (!st || !isSlideStudy(st)) throw new HttpError(404, `Whole-slide ImagingStudy/${id} not found`);

      const sum = slideSummary(st) || {};
      const idx = slideIndex(id);
      const width = idx?.width || sum.width || null;
      const height = idx?.height || sum.height || null;
      const mpp = idx?.mpp ?? sum.mpp ?? null;
      const levels = (idx?.levels || sum.levels || []).map((lv, i) => ({
        level: i,
        width: lv.width,
        height: lv.height,
        tileWidth: lv.tileWidth || idx?.tileWidth || sum.tileWidth || null,
        tileLength: lv.tileLength || idx?.tileLength || sum.tileLength || null,
        tilesAcross: lv.tilesAcross,
        tilesDown: lv.tilesDown,
        downsampleFromLevel0: width && lv.width ? cleanFloat(width / lv.width) : null,
        effectiveMppUmPerPx: mpp && width && lv.width ? cleanFloat(mpp * (width / lv.width)) : null,
      }));

      return {
        slideStudyId: st.id,
        ref: `ImagingStudy/${st.id}`,
        patientRef: st.subject?.reference || null,
        description: st.description || '',
        format: idx?.format || sum.format || null,
        files: idx?.files || sum.files || [],
        widthPx: width,
        heightPx: height,
        mppUmPerPx: mpp,
        calibrated: Boolean(mpp && mpp > 0),
        physicalSizeMm: width && height && mpp ? {
          widthMm: cleanFloat((width * mpp) / 1000),
          heightMm: cleanFloat((height * mpp) / 1000),
        } : null,
        magnification: idx?.magnification ?? sum.magnification ?? null,
        hasLabel: Boolean(idx?.label || sum.label),
        hasMacro: Boolean(idx?.macro || sum.macro),
        tileIndexAvailableOnDisk: Boolean(idx),
        levels,
        provenance: provenanceOf(st),
      };
    },
  });

  // 31. pathology.measure_annotations
  registry.register({
    name: 'pathology.measure_annotations',
    namespace: 'pathology',
    description: 'Calibrated micron/mm whole-slide annotation analyzer (fixes the UI bug where "Measure the shapes" omits ruler/line lengths!). Computes exact chord length, curved polyline centerline length (for curved needle core biopsies), polygon area (um2/mm2), and perimeter for all saved annotations on a slide, plus optional ad-hoc polyline measurement.',
    frictionsSolved: ['RC-4', 'RC-5', 'RC-6'],
    keywords: ['pathology', 'measure', 'ruler', 'polyline', 'curved', 'core', 'biopsy', 'microns', 'mm', 'annotation'],
    example: { slideStudyId: '<ImagingStudy ID>' },
    inputSchema: {
      type: 'object',
      required: ['slideStudyId'],
      properties: {
        slideStudyId: { type: 'string', description: 'Whole-slide ImagingStudy ID.' },
        adHocPolylines: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              kind: { type: 'string', enum: ['ruler', 'line', 'polygon', 'rect'] },
              points: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
            },
          },
          description: 'Optional ad-hoc polylines/polygons in level-0 slide pixels to measure using this slide\'s MPP calibration.',
        },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.slideStudyId).replace(/^ImagingStudy\//, '');
      const st = await store.get('ImagingStudy', id, opts);
      if (!st || !isSlideStudy(st)) throw new HttpError(404, `Whole-slide ImagingStudy/${id} not found`);

      const sum = slideSummary(st) || {};
      const idx = slideIndex(id);
      const mpp = idx?.mpp ?? sum.mpp ?? null;

      const obs = await store.query('Observation', { patient: st.subject?.reference || st._patient }, opts);
      const saved = obs
        .filter((o) => o.category?.some((c) => c.coding?.some((k) => k.code === 'slide-annotation' || k.code === 'image-measurement'))
          && o.status !== 'cancelled' && o.status !== 'entered-in-error'
          && o.derivedFrom?.some((d) => d.reference === `ImagingStudy/${id}`))
        .map((o) => {
          let geom = {};
          try { geom = JSON.parse(extensionOf(o, 'urn:hospital-desktop:annotation') || '{}'); } catch { /* ignore */ }
          return measureSlideAnnotation({
            id: o.id,
            ref: `Observation/${o.id}`,
            kind: geom.kind || o.code?.coding?.[0]?.code || 'ruler',
            label: geom.label || geom.text || o.code?.text || null,
            points: geom.points || [],
            storedValue: o.valueQuantity?.value ?? null,
            storedUnit: o.valueQuantity?.unit ?? null,
            at: clinicalTimeOf(o).clinicalTime,
          }, mpp);
        });

      const adHoc = (args.adHocPolylines || []).map((p, i) => measureSlideAnnotation({
        label: p.label || `Ad-hoc ${i + 1}`,
        kind: p.kind || 'line',
        points: p.points || [],
      }, mpp));

      return {
        slideStudyId: st.id,
        mppUmPerPx: mpp,
        calibrated: Boolean(mpp && mpp > 0),
        savedAnnotationCount: saved.length,
        savedAnnotations: saved,
        adHocMeasurements: adHoc,
      };
    },
  });

  // 32. pathology.tile_locator
  registry.register({
    name: 'pathology.tile_locator',
    namespace: 'pathology',
    description: 'Maps any level-0 pixel bounding box (or full-slide overview) to exact pyramid tile URLs (/pathology/slides/:id/tile/:level/:x/:y) and renders a calibrated SVG slide overview map with scale bar and annotation overlays.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['pathology', 'tile', 'locator', 'roi', 'overview', 'svg', 'map', 'wsi'],
    example: { slideStudyId: '<ImagingStudy ID>', level: 2 },
    inputSchema: {
      type: 'object',
      required: ['slideStudyId'],
      properties: {
        slideStudyId: { type: 'string', description: 'Whole-slide ImagingStudy ID.' },
        level: { type: 'number', description: 'Pyramid level index (default coarsest level).' },
        roiBox: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
          description: 'Optional level-0 pixel bounding box to compute intersecting tile coordinates.',
        },
        includeSvg: { type: 'boolean', description: 'Include SVG overview map (default true).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.slideStudyId).replace(/^ImagingStudy\//, '');
      const st = await store.get('ImagingStudy', id, opts);
      if (!st || !isSlideStudy(st)) throw new HttpError(404, `Whole-slide ImagingStudy/${id} not found`);

      const sum = slideSummary(st) || {};
      const idx = slideIndex(id);
      const levels = idx?.levels || sum.levels || [];
      const lvlIdx = args.level != null ? Math.min(Math.max(0, Number(args.level)), Math.max(0, levels.length - 1)) : Math.max(0, levels.length - 1);
      const lv = levels[lvlIdx] || null;
      const mpp = idx?.mpp ?? sum.mpp ?? null;

      let tileUrls = [];
      if (lv) {
        const w0 = idx?.width || sum.width || lv.width;
        const ds = w0 / Math.max(1, lv.width);
        const tw = lv.tileWidth || idx?.tileWidth || sum.tileWidth || 256;
        const th = lv.tileLength || idx?.tileLength || sum.tileLength || 256;
        const x0 = args.roiBox ? Math.max(0, Math.floor((args.roiBox.x / ds) / tw)) : 0;
        const y0 = args.roiBox ? Math.max(0, Math.floor((args.roiBox.y / ds) / th)) : 0;
        const x1 = args.roiBox ? Math.min(lv.tilesAcross - 1, Math.floor(((args.roiBox.x + args.roiBox.width) / ds) / tw)) : Math.min(lv.tilesAcross - 1, 5);
        const y1 = args.roiBox ? Math.min(lv.tilesDown - 1, Math.floor(((args.roiBox.y + args.roiBox.height) / ds) / th)) : Math.min(lv.tilesDown - 1, 5);
        for (let ty = y0; ty <= y1 && tileUrls.length < 36; ty += 1) {
          for (let tx = x0; tx <= x1 && tileUrls.length < 36; tx += 1) {
            tileUrls.push({ level: lvlIdx, x: tx, y: ty, url: `/pathology/slides/${id}/tile/${lvlIdx}/${tx}/${ty}?branch=${encodeURIComponent(ctx.branch)}` });
          }
        }
      }

      const obs = await store.query('Observation', { patient: st.subject?.reference || st._patient }, opts);
      const anns = obs
        .filter((o) => o.category?.some((c) => c.coding?.some((k) => k.code === 'slide-annotation' || k.code === 'image-measurement')) && o.status !== 'cancelled' && o.derivedFrom?.some((d) => d.reference === `ImagingStudy/${id}`))
        .map((o) => {
          let geom = {};
          try { geom = JSON.parse(extensionOf(o, 'urn:hospital-desktop:annotation') || '{}'); } catch { /* ignore */ }
          return measureSlideAnnotation({ kind: geom.kind || o.code?.coding?.[0]?.code, label: geom.label, points: geom.points || [] }, mpp);
        });

      const svg = renderPathologyOverviewSvg({ slide: { id: st.id, description: st.description, ...sum }, index: idx, annotations: anns });
      return {
        slideStudyId: st.id,
        levelUsed: lvlIdx,
        totalLevels: levels.length,
        tileCountReturned: tileUrls.length,
        tiles: tileUrls,
        renderUrl: `/agent-native/render/pathology/${st.id}?branch=${encodeURIComponent(ctx.branch)}`,
        svg: args.includeSvg !== false ? svg : undefined,
      };
    },
  });
}
