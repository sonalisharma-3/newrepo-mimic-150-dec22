// Namespace: pacs (6 tools)
// pacs.search_studies, pacs.inspect_dicom, pacs.compare_serial,
// pacs.measure_geometry, pacs.render_composite, pacs.worklist_triage
import fs from 'node:fs';
import { parse as parseDicom } from '../../../../packages/dicom/src/dicom.js';
import { dicomRoot, instancePath, studyUidOf, accessionOf, extensionOf, PRIORITY_URL, RECEIVED_URL } from '../../../lib/dicom.mjs';
import { mrnOf } from '../../../lib/clinical-rules.mjs';
import { HttpError } from '../../../lib/http.mjs';
import {
  resolvePatient, clinicalTimeOf, provenanceOf, extractDocText, cleanFloat,
} from '../utils.mjs';
import { renderPacsCompositeSvg } from '../render.mjs';

// The PACS worklist's rules (server/lib/pacs-api.mjs): a study's report is its own non-addendum report, signed first,
// else a preliminary draft; addenda and cancelled/entered-in-error reports never stand in for it. Modality falls back to the first series.
const SIGNED_REPORT = ['final', 'amended', 'corrected', 'appended'];
const isAddendumReport = (r) => (r.extension || []).some((e) => e.url === 'urn:hospital-desktop:addendum-of');
function studyReport(reports, studyId) {
  const mine = reports.filter((r) => (r.imagingStudy || []).some((x) => x.reference === `ImagingStudy/${studyId}`) && !isAddendumReport(r));
  return mine.find((r) => SIGNED_REPORT.includes(r.status)) || mine.find((r) => r.status === 'preliminary') || null;
}
const modalityOf = (s) => s.modality?.[0]?.code || s.series?.[0]?.modality?.code || 'OT';

const WINDOW_PRESETS = {
  cta_pe: { name: 'CT Angiography / PE', width: 700, center: 150, note: 'Optimal for intraluminal pulmonary artery filling defects.' },
  mediastinum: { name: 'Mediastinum / Soft Tissue', width: 350, center: 40 },
  lung: { name: 'Lung', width: 1500, center: -600 },
  bone: { name: 'Bone', width: 2000, center: 500 },
  brain: { name: 'Brain', width: 80, center: 40 },
  liver: { name: 'Liver', width: 150, center: 60 },
};

function parseReportSections(text) {
  const sections = {};
  const headings = ['TECHNIQUE', 'COMPARISON', 'INDICATION', 'HISTORY', 'FINDINGS', 'IMPRESSION', 'ADDENDUM'];
  const re = new RegExp(`(?:^|\\n)\\s*(${headings.join('|')})\\s*:?\\s*`, 'gi');
  const matches = [...String(text || '').matchAll(re)];
  if (!matches.length) return { fullText: text || '', emptySections: [], deidBlanksCount: (String(text || '').match(/___+/g) || []).length };
  for (let i = 0; i < matches.length; i += 1) {
    const key = matches[i][1].toUpperCase();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    sections[key] = text.slice(start, end).trim();
  }
  const emptySections = Object.entries(sections).filter(([, v]) => !v).map(([k]) => k);
  return { sections, emptySections, deidBlanksCount: (String(text || '').match(/___+/g) || []).length };
}

function inspectFirstDicomHeader(study) {
  const studyUid = studyUidOf(study);
  if (!studyUid) return { availableOnDisk: false, reason: 'No StudyInstanceUID on ImagingStudy' };
  const root = dicomRoot();
  for (const s of study.series || []) {
    for (const inst of s.instance || []) {
      const file = instancePath(root, studyUid, s.uid, inst.uid);
      if (fs.existsSync(file)) {
        try {
          const parsed = parseDicom(new Uint8Array(fs.readFileSync(file)));
          const ps = parsed.values('PixelSpacing').map(Number).filter((v) => v > 0);
          const ips = parsed.values('ImagerPixelSpacing').map(Number).filter((v) => v > 0);
          const spacing = ps.length === 2 ? ps : ips.length === 2 ? ips : null;
          const isDefaultUncalibrated = !spacing || (Math.abs(spacing[0] - 1) < 1e-6 && Math.abs(spacing[1] - 1) < 1e-6 && /JPEG/i.test(parsed.transferSyntax || ''));
          return {
            availableOnDisk: true,
            sampleSeriesUid: s.uid,
            sampleSopUid: inst.uid,
            modality: parsed.str('Modality') || null,
            viewPosition: parsed.str('ViewPosition') || parsed.str('SeriesDescription') || null,
            bodyPart: parsed.str('BodyPartExamined') || null,
            rows: parsed.num('Rows') || null,
            columns: parsed.num('Columns') || null,
            sliceThicknessMm: parsed.num('SliceThickness') || null,
            pixelSpacingMm: ps.length === 2 ? ps : null,
            imagerPixelSpacingMm: ips.length === 2 ? ips : null,
            effectiveSpacingMm: spacing,
            calibrated: Boolean(spacing && !isDefaultUncalibrated),
            calibrationNote: spacing && !isDefaultUncalibrated
              ? `Calibrated: ${spacing[0]} x ${spacing[1]} mm/px`
              : 'Uncalibrated: PixelSpacing absent or default 1.00 mm/px — linear measurements are in PIXELS, not true physical mm.',
            windowCenter: parsed.num('WindowCenter') ?? null,
            windowWidth: parsed.num('WindowWidth') ?? null,
            photometricInterpretation: parsed.str('PhotometricInterpretation') || null,
            transferSyntax: parsed.transferSyntax || null,
          };
        } catch (err) {
          return { availableOnDisk: true, parseError: err.message, calibrated: false };
        }
      }
    }
  }
  return { availableOnDisk: false, calibrated: false, calibrationNote: 'DICOM pixel files not present on local disk for this study.' };
}

export function registerPacsTools(registry) {
  // 19. pacs.search_studies
  registry.register({
    name: 'pacs.search_studies',
    namespace: 'pacs',
    description: 'Complete cross-status PACS imaging search across unread, draft, and read studies (eliminates the empty-worklist bug and default unread-only trap). Reconciles accurate unread counts and links each ImagingStudy to its DiagnosticReport(s).',
    frictionsSolved: ['RC-2', 'RC-3', 'RC-4'],
    keywords: ['pacs', 'imaging', 'xray', 'cxr', 'ct', 'mri', 'radiology', 'worklist', 'studies', 'accession'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      properties: {
        patient: { type: 'string', description: 'Optional Patient MRN or UUID.' },
        modality: { type: 'string', description: 'Optional modality filter (DX, CT, MR, US, CR).' },
        status: { type: 'string', enum: ['all', 'unread', 'draft', 'read'], description: 'Report status filter (default all).' },
        accession: { type: 'string', description: 'Optional accession number substring.' },
        limit: { type: 'number', description: 'Max studies returned (default 50).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
      let patientRef = null;
      if (args.patient) patientRef = (await resolvePatient(store, args.patient, opts)).patientRef;

      const [studies, reports, patients] = await Promise.all([
        patientRef ? store.query('ImagingStudy', { patient: patientRef }, opts) : store.query('ImagingStudy', {}, opts),
        patientRef ? store.query('DiagnosticReport', { patient: patientRef }, opts) : store.query('DiagnosticReport', {}, opts),
        patientRef ? [] : store.query('Patient', {}, opts),
      ]);
      const pMap = new Map(patients.map((p) => [`Patient/${p.id}`, p]));
      const signed = new Set(['final', 'amended', 'corrected', 'appended']);

      // Exclude WSI pathology slides (SM)
      let items = studies.filter((s) => !(s.modality || []).some((m) => m.code === 'SM')).map((s) => {
        const rep = studyReport(reports, s.id);
        const status = !rep ? 'unread' : signed.has(rep.status) ? 'read' : 'draft';
        const pt = pMap.get(s.subject?.reference);
        return {
          id: s.id,
          ref: `ImagingStudy/${s.id}`,
          studyUid: studyUidOf(s),
          accession: accessionOf(s) || null,
          patientRef: s.subject?.reference || null,
          mrn: pt ? mrnOf(pt) : null,
          modality: modalityOf(s),
          description: s.description || '',
          started: s.started || null,
          receivedAt: extensionOf(s, RECEIVED_URL) || s._recordedAt || null,
          priority: extensionOf(s, PRIORITY_URL) || 'routine',
          reason: s.reasonCode?.[0]?.text || null,
          seriesCount: s.series?.length ?? 0,
          instanceCount: s.numberOfInstances ?? 0,
          reportStatus: status,
          reportId: rep?.id || null,
          signedBy: rep?.performer?.[0]?.display || null,
          signedAt: rep?.issued || null,
          branchSafePacsUrl: `/pacs/?branch=${encodeURIComponent(ctx.branch)}#/study/${s.id}`,
        };
      });

      const counts = {
        total: items.length,
        unread: items.filter((x) => x.reportStatus === 'unread').length,
        draft: items.filter((x) => x.reportStatus === 'draft').length,
        read: items.filter((x) => x.reportStatus === 'read').length,
      };

      if (args.modality) items = items.filter((x) => x.modality.toUpperCase() === args.modality.toUpperCase());
      if (args.status && args.status !== 'all') items = items.filter((x) => x.reportStatus === args.status);
      if (args.accession) items = items.filter((x) => String(x.accession || '').toLowerCase().includes(args.accession.toLowerCase()));

      items.sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')));
      return { counts, matched: items.length, returned: Math.min(items.length, limit), truncated: items.length > limit, studies: items.slice(0, limit) };
    },
  });

  // 20. pacs.inspect_dicom
  registry.register({
    name: 'pacs.inspect_dicom',
    namespace: 'pacs',
    description: 'Deep DICOM header, calibration, and series/slice inventory inspector. Parses stored Part 10 .dcm files to extract ViewPosition (PA/AP/LL), PixelSpacing/ImagerPixelSpacing (explicitly flagging uncalibrated 1.00 mm/px), SliceThickness, Window/Level, Rows/Columns, and recommended CTA/PE window presets.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['dicom', 'metadata', 'spacing', 'calibration', 'projection', 'pa', 'ap', 'lateral', 'ct', 'slice', 'window'],
    example: { studyId: '<ImagingStudy ID>' },
    inputSchema: {
      type: 'object',
      required: ['studyId'],
      properties: {
        studyId: { type: 'string', description: 'ImagingStudy ID (e.g. st-...).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.studyId).replace(/^ImagingStudy\//, '');
      const study = await store.get('ImagingStudy', id, opts);
      if (!study) throw new HttpError(404, `ImagingStudy/${id} not found`);

      const header = inspectFirstDicomHeader(study);
      const series = (study.series || []).map((s) => ({
        uid: s.uid,
        number: s.number,
        modality: s.modality?.code || null,
        description: s.description || '',
        bodySite: s.bodySite?.display || null,
        instanceCount: s.instance?.length ?? 0,
        middleSliceIndex: Math.floor(((s.instance?.length ?? 1) - 1) / 2) + 1,
        transferSyntax: extensionOf(s, 'urn:hospital-desktop:transfer-syntax'),
        compression: extensionOf(s, 'urn:hospital-desktop:compression'),
      }));

      return {
        studyId: study.id,
        ref: `ImagingStudy/${study.id}`,
        studyUid: studyUidOf(study),
        accession: accessionOf(study) || null,
        started: study.started || null,
        description: study.description || '',
        dicomHeader: header,
        recommendedWindowPresets: WINDOW_PRESETS,
        series,
        provenance: provenanceOf(study),
      };
    },
  });

  // 21. pacs.compare_serial
  registry.register({
    name: 'pacs.compare_serial',
    namespace: 'pacs',
    description: 'Arbitrary-prior multi-study longitudinal imaging comparison engine. Compares any chosen set of studies for a patient (e.g. matching AP-to-AP while skipping intervening lateral views), aligns structured radiology report sections (Technique/Comparison/Findings/Impression), and flags de-identification blanks ("___") and missing sections.',
    frictionsSolved: ['RC-1', 'RC-5'],
    keywords: ['compare', 'serial', 'prior', 'longitudinal', 'cxr', 'ct', 'interval', 'report', 'diff'],
    example: { patient: '<MRN>', modality: 'DX' },
    inputSchema: {
      type: 'object',
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID (required unless studyIds provided).' },
        studyIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of ImagingStudy IDs to compare.' },
        modality: { type: 'string', description: 'Optional modality filter (e.g. DX, CT).' },
        maxStudies: { type: 'number', description: 'Max serial studies to include (default 6).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const maxStudies = Math.min(12, Math.max(2, Number(args.maxStudies) || 6));
      let studies = [];
      let patientRef = null;

      if (args.studyIds?.length) {
        for (const sid of args.studyIds) {
          const st = await store.get('ImagingStudy', String(sid).replace(/^ImagingStudy\//, ''), opts);
          if (st) studies.push(st);
        }
        patientRef = studies[0]?.subject?.reference || null;
      } else if (args.patient) {
        patientRef = (await resolvePatient(store, args.patient, opts)).patientRef;
        studies = (await store.query('ImagingStudy', { patient: patientRef }, opts))
          .filter((s) => !(s.modality || []).some((m) => m.code === 'SM'));
        if (args.modality) studies = studies.filter((s) => modalityOf(s).toUpperCase() === args.modality.toUpperCase());
      } else {
        throw new HttpError(400, 'Provide patient or studyIds');
      }

      const reports = patientRef ? await store.query('DiagnosticReport', { patient: patientRef }, opts) : [];
      studies.sort((a, b) => String(a.started || '').localeCompare(String(b.started || '')));
      const selected = studies.slice(-maxStudies);

      const timeline = selected.map((s) => {
        const rep = studyReport(reports, s.id);
        const text = rep ? extractDocText(rep) : '';
        const parsed = parseReportSections(text);
        const header = inspectFirstDicomHeader(s);
        return {
          studyId: s.id,
          ref: `ImagingStudy/${s.id}`,
          accession: accessionOf(s) || null,
          started: s.started || null,
          modality: modalityOf(s),
          description: s.description || '',
          viewPosition: header.viewPosition || s.series?.[0]?.description || null,
          calibrated: header.calibrated,
          report: rep ? {
            id: rep.id,
            ref: `DiagnosticReport/${rep.id}`,
            status: rep.status,
            issued: rep.issued || null,
            signedBy: rep.performer?.[0]?.display || 'not_documented',
            ...parsed,
          } : { status: 'unread', note: 'No radiology report on file.' },
        };
      });

      const intervals = [];
      for (let i = 1; i < timeline.length; i += 1) {
        const prev = timeline[i - 1];
        const curr = timeline[i];
        const hours = prev.started && curr.started ? cleanFloat((Date.parse(curr.started) - Date.parse(prev.started)) / 3600000) : null;
        intervals.push({
          fromStudy: prev.studyId,
          toStudy: curr.studyId,
          elapsedHours: hours,
          projectionMatch: prev.viewPosition && curr.viewPosition ? prev.viewPosition === curr.viewPosition : 'unknown',
          fromImpression: prev.report?.sections?.IMPRESSION || prev.report?.fullText?.slice(0, 200) || null,
          toImpression: curr.report?.sections?.IMPRESSION || curr.report?.fullText?.slice(0, 200) || null,
        });
      }

      return { patientRef, studiesCompared: timeline.length, studiesAvailable: studies.length, truncated: studies.length > selected.length, studies: timeline, serialIntervals: intervals };
    },
  });

  // 22. pacs.measure_geometry
  registry.register({
    name: 'pacs.measure_geometry',
    namespace: 'pacs',
    description: 'Calibrated geometric measurement calculator & verifier: computes Euclidean distances, ratios (e.g. Cardiothoracic Ratio / CTR from cardiac & thoracic endpoints), angles, and 2D areas. Strictly separates calibrated mm from uncalibrated pixels (never calling pixels "mm"). Reads existing annotations on the study.',
    frictionsSolved: ['RC-4', 'RC-5', 'RC-6'],
    keywords: ['measure', 'ctr', 'cardiothoracic', 'ratio', 'length', 'distance', 'angle', 'area', 'pixels', 'mm'],
    example: { studyId: '<ImagingStudy ID>', segments: [{ label: 'Cardiac width', points: [[180, 300], [312, 300]] }, { label: 'Thoracic width', points: [[110, 310], [373, 310]] }], computeRatio: { numeratorIndex: 0, denominatorIndex: 1, name: 'CTR' } },
    inputSchema: {
      type: 'object',
      required: ['studyId'],
      properties: {
        studyId: { type: 'string', description: 'ImagingStudy ID.' },
        segments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              points: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
            },
          },
          description: 'Optional list of segments (each with 2+ [x, y] image pixel points) to measure.',
        },
        computeRatio: {
          type: 'object',
          properties: {
            numeratorIndex: { type: 'number' },
            denominatorIndex: { type: 'number' },
            name: { type: 'string' },
          },
          description: 'Optional ratio to compute between two segments (dimensionless — valid even on uncalibrated radiographs!).',
        },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.studyId).replace(/^ImagingStudy\//, '');
      const study = await store.get('ImagingStudy', id, opts);
      if (!study) throw new HttpError(404, `ImagingStudy/${id} not found`);

      const header = inspectFirstDicomHeader(study);
      const spacing = header.calibrated ? header.effectiveSpacingMm : null;

      // Read existing annotations on this study
      const obs = await store.query('Observation', { patient: study._patient || study.subject?.reference }, opts);
      const existingAnnotations = obs
        .filter((o) => o.category?.some((c) => c.coding?.some((k) => k.code === 'image-measurement')) && o.status === 'preliminary' && o.derivedFrom?.some((d) => d.reference === `ImagingStudy/${id}`))
        .map((o) => {
          let geom = {};
          try { geom = JSON.parse(extensionOf(o, 'urn:hospital-desktop:annotation') || '{}'); } catch { /* ignore */ }
          return {
            id: o.id,
            ref: `Observation/${o.id}`,
            kind: o.code?.coding?.[0]?.code || null,
            label: geom.label || o.code?.text || null,
            storedValue: o.valueQuantity?.value ?? null,
            storedUnit: o.valueQuantity?.unit ?? null,
            calibrationWarning: !header.calibrated && o.valueQuantity?.unit === 'mm'
              ? 'Stored unit is "mm" from default 1.00 mm/px spacing, but DICOM PixelSpacing is uncalibrated — treat value as pixels.'
              : null,
            points: geom.points || [],
          };
        });

      const computed = (args.segments || []).map((seg, idx) => {
        const pts = seg.points || [];
        let distPx = 0;
        let distMm = spacing ? 0 : null;
        for (let i = 1; i < pts.length; i += 1) {
          const dx = Number(pts[i][0]) - Number(pts[i - 1][0]);
          const dy = Number(pts[i][1]) - Number(pts[i - 1][1]);
          distPx += Math.hypot(dx, dy);
          if (spacing) distMm += Math.hypot(dx * spacing[1], dy * spacing[0]);
        }
        return {
          index: idx,
          label: seg.label || `Segment ${idx + 1}`,
          lengthPx: cleanFloat(distPx),
          lengthMm: distMm != null ? cleanFloat(distMm) : null,
          display: distMm != null ? `${cleanFloat(distMm)} mm (${cleanFloat(distPx)} px)` : `${cleanFloat(distPx)} px (uncalibrated)`,
          points: pts,
        };
      });

      let ratio = null;
      if (args.computeRatio && computed.length >= 2) {
        const num = computed[args.computeRatio.numeratorIndex ?? 0];
        const den = computed[args.computeRatio.denominatorIndex ?? 1];
        if (num && den && den.lengthPx > 0) {
          const val = (num.lengthMm != null && den.lengthMm != null) ? (num.lengthMm / den.lengthMm) : (num.lengthPx / den.lengthPx);
          ratio = {
            name: args.computeRatio.name || 'Ratio',
            value: cleanFloat(val),
            percent: cleanFloat(val * 100),
            numerator: num.label,
            denominator: den.label,
            scaleInvariantNote: 'Dimensionless ratios are valid even when absolute mm pixel spacing is uncalibrated (assuming isotropic pixels).',
          };
        }
      }

      return {
        studyId: study.id,
        calibrated: header.calibrated,
        calibrationNote: header.calibrationNote,
        existingAnnotations,
        computedSegments: computed,
        computedRatio: ratio,
      };
    },
  });

  // 23. pacs.render_composite
  registry.register({
    name: 'pacs.render_composite',
    namespace: 'pacs',
    description: 'Agent-native visual compositor: generates a clean, non-overlapping SVG comparison & measurement-verification render for one or more PACS studies (returned as inline SVG + /agent-native/render/pacs/... URL), including calibrated scale bars and CTA/PE window preset references.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['render', 'svg', 'visual', 'composite', 'overlay', 'scale', 'comparison'],
    example: { studyIds: ['<ImagingStudy ID>'], windowPreset: 'cta_pe' },
    inputSchema: {
      type: 'object',
      required: ['studyIds'],
      properties: {
        studyIds: { type: 'array', items: { type: 'string' }, description: 'One or more ImagingStudy IDs to compose side-by-side.' },
        windowPreset: { type: 'string', enum: ['cta_pe', 'mediastinum', 'lung', 'bone', 'brain', 'liver'], description: 'Optional window/level preset reference.' },
        includeSvg: { type: 'boolean', description: 'Include raw SVG string in response (default true).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const studiesData = [];
      const allAnnotations = [];

      for (const sidRaw of (args.studyIds || []).slice(0, 4)) {
        const sid = String(sidRaw).replace(/^ImagingStudy\//, '');
        const st = await store.get('ImagingStudy', sid, opts);
        if (!st) continue;
        const header = inspectFirstDicomHeader(st);
        const reports = await store.query('DiagnosticReport', { patient: st.subject?.reference || st._patient }, opts);
        const rep = studyReport(reports, sid);
        const obs = await store.query('Observation', { patient: st.subject?.reference || st._patient }, opts);
        for (const o of obs) {
          if (o.category?.some((c) => c.coding?.some((k) => k.code === 'image-measurement')) && o.status === 'preliminary' && o.derivedFrom?.some((d) => d.reference === `ImagingStudy/${sid}`)) {
            let geom = {};
            try { geom = JSON.parse(extensionOf(o, 'urn:hospital-desktop:annotation') || '{}'); } catch { /* ignore */ }
            allAnnotations.push({ studyId: sid, kind: o.code?.coding?.[0]?.code, label: geom.label, value: o.valueQuantity?.value, unit: header.calibrated ? o.valueQuantity?.unit : 'px', points: geom.points || [] });
          }
        }
        studiesData.push({
          id: sid,
          modality: modalityOf(st),
          started: st.started || null,
          description: st.description || '',
          accession: accessionOf(st) || null,
          seriesCount: st.series?.length ?? 0,
          instanceCount: st.numberOfInstances ?? 0,
          rows: header.rows || 512,
          columns: header.columns || 512,
          calibrated: header.calibrated,
          calibrationNote: header.calibrationNote,
          reportStatus: rep?.status || 'unread',
          impressionSnippet: rep ? extractDocText(rep).slice(0, 80) : '',
        });
      }

      if (!studiesData.length) throw new HttpError(404, 'No valid ImagingStudy IDs found');
      const preset = args.windowPreset ? WINDOW_PRESETS[args.windowPreset] : null;
      const svg = renderPacsCompositeSvg({ studies: studiesData, annotations: allAnnotations, windowPreset: preset });
      const renderUrl = `/agent-native/render/pacs/${studiesData[0].id}?branch=${encodeURIComponent(ctx.branch)}`;

      return {
        renderUrl,
        studyCount: studiesData.length,
        annotationCount: allAnnotations.length,
        windowPreset: preset,
        svg: args.includeSvg !== false ? svg : undefined,
      };
    },
  });

  // 24. pacs.worklist_triage
  registry.register({
    name: 'pacs.worklist_triage',
    namespace: 'pacs',
    description: 'Radiology worklist triage & clinical-context enricher: separates acquisition date from import receivedAt timestamp, reports reading locks and SLA status, and enriches studies whose PACS Reason is "Not given" with contemporaneous EHR context (problems, recent labs, notes).',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-4'],
    keywords: ['triage', 'worklist', 'context', 'indication', 'reason', 'lock', 'sla', 'unread'],
    example: { studyId: '<ImagingStudy ID>' },
    inputSchema: {
      type: 'object',
      required: ['studyId'],
      properties: {
        studyId: { type: 'string', description: 'ImagingStudy ID to enrich with EHR clinical context.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const id = String(args.studyId).replace(/^ImagingStudy\//, '');
      const study = await store.get('ImagingStudy', id, opts);
      if (!study) throw new HttpError(404, `ImagingStudy/${id} not found`);

      const patientRef = study.subject?.reference || study._patient;
      const [patient, conditions, obs, notes] = patientRef ? await Promise.all([
        store.get('Patient', patientRef.replace(/^Patient\//, ''), opts),
        store.query('Condition', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
      ]) : [null, [], [], []];

      const studyMs = study.started ? Date.parse(study.started) : null;
      const within72h = obs
        .filter((o) => {
          const ct = clinicalTimeOf(o).clinicalTime;
          if (!ct || !studyMs) return false;
          return Math.abs(Date.parse(ct) - studyMs) <= 72 * 3600 * 1000;
        })
        // Closest to the study first (the old cut kept 20 in storage order).
        .sort((a, b) => Math.abs(Date.parse(clinicalTimeOf(a).clinicalTime) - studyMs) - Math.abs(Date.parse(clinicalTimeOf(b).clinicalTime) - studyMs));
      const nearObs = within72h
        .slice(0, 20)
        .map((o) => ({ name: o.code?.text || o.code?.coding?.[0]?.display, value: o.valueQuantity?.value ?? o.valueString ?? null, unit: o.valueQuantity?.unit || null, clinicalTime: clinicalTimeOf(o).clinicalTime, ref: `Observation/${o.id}` }));

      const uniqueProbs = [...new Set(conditions.map((c) => c.code?.text || c.code?.coding?.[0]?.display).filter(Boolean))].slice(0, 15);
      const recentNotes = notes
        .sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')))
        .slice(0, 5)
        .map((n) => ({ id: n.id, type: n.type?.text || n.type?.coding?.[0]?.display || 'Note', clinicalTime: clinicalTimeOf(n).clinicalTime, snippet: extractDocText(n).slice(0, 200) }));

      return {
        study: {
          id: study.id,
          accession: accessionOf(study) || null,
          modality: study.modality?.[0]?.code || null,
          description: study.description || '',
          priority: extensionOf(study, PRIORITY_URL) || 'routine',
          acquisitionTime: study.started || null,
          importReceivedAt: extensionOf(study, RECEIVED_URL) || study._recordedAt || null,
          pacsReason: study.reasonCode?.[0]?.text || 'not_documented',
          pacsReferrer: study.referrer?.display || 'not_documented',
          activeLock: study._lock || null,
        },
        ehrClinicalContext: {
          patientRef,
          mrn: patient ? mrnOf(patient) : null,
          birthDate: patient?.birthDate || null,
          gender: patient?.gender || null,
          activeProblems: uniqueProbs,
          contemporaneousObservationsWithin72h: nearObs,
          observationsWithin72hTotal: within72h.length,
          recentNotes,
        },
      };
    },
  });
}
