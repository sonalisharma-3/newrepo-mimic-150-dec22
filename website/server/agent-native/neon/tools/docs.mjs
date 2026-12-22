// Namespace: docs (3 tools)
// docs.search_chart, docs.parse_and_diff_reports, docs.portal_communications
import { HttpError } from '../../../lib/http.mjs';
import {
  resolvePatient, extractDocText, clinicalTimeOf, provenanceOf,
} from '../utils.mjs';

function extractSections(text) {
  const sections = {};
  const headings = ['TECHNIQUE', 'COMPARISON', 'INDICATION', 'CLINICAL HISTORY', 'HISTORY', 'FINDINGS', 'IMPRESSION', 'CONCLUSION', 'ADDENDUM', 'ASSESSMENT', 'PLAN'];
  const re = new RegExp(`(?:^|\\n)\\s*(${headings.join('|')})\\s*:?\\s*`, 'gi');
  const matches = [...String(text || '').matchAll(re)];
  for (let i = 0; i < matches.length; i += 1) {
    const key = matches[i][1].toUpperCase();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    sections[key] = { text: text.slice(start, end).trim(), startOffset: start, endOffset: end };
  }
  const deidBlanks = [...String(text || '').matchAll(/___+/g)].map((m) => ({
    offset: m.index,
    context: text.slice(Math.max(0, m.index - 35), Math.min(text.length, m.index + 35)).replace(/\s+/g, ' '),
  }));
  return {
    sections,
    emptySections: Object.entries(sections).filter(([, v]) => !v.text).map(([k]) => k),
    deidBlanksCount: deidBlanks.length,
    deidBlanks: deidBlanks.slice(0, 15),
  };
}

export function registerDocTools(registry) {
  // 33. docs.search_chart
  registry.register({
    name: 'docs.search_chart',
    namespace: 'docs',
    description: 'Chart-wide full-text and regex search across base64-decoded DocumentReference notes, DiagnosticReport radiology/pathology/ECG reports, ServiceRequest orders, Condition problems, AllergyIntolerance, and Communication portal messages with exact match snippets and character offsets.',
    frictionsSolved: ['RC-2', 'RC-3', 'RC-7'],
    keywords: ['search', 'text', 'regex', 'notes', 'reports', 'find', 'chart', 'snippet', 'mention'],
    example: { patient: '<MRN>', query: 'pleural effusion|pneumothorax|catheter' },
    inputSchema: {
      type: 'object',
      required: ['patient', 'query'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        query: { type: 'string', description: 'Case-insensitive substring or regex pattern.' },
        limit: { type: 'number', description: 'Max matching resources (default 40).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 40));

      let re;
      try { re = new RegExp(args.query, 'gi'); } catch { re = new RegExp(String(args.query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'); }

      const [notes, reports, orders, conditions, allergies, comms] = await Promise.all([
        store.query('DocumentReference', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
        store.query('ServiceRequest', { patient: patientRef }, opts),
        store.query('Condition', { patient: patientRef }, opts),
        store.query('AllergyIntolerance', { patient: patientRef }, opts),
        store.query('Communication', { patient: patientRef }, opts),
      ]);

      const hits = [];
      const scan = (doc, title, text) => {
        if (!text) return;
        re.lastIndex = 0;
        const m = re.exec(text);
        if (!m) return;
        const idx = m.index;
        const snippet = text.slice(Math.max(0, idx - 80), Math.min(text.length, idx + m[0].length + 120)).replace(/\s+/g, ' ');
        hits.push({
          ref: `${doc.resourceType}/${doc.id}`,
          resourceType: doc.resourceType,
          title,
          clinicalTime: clinicalTimeOf(doc).clinicalTime,
          matchedText: m[0],
          charOffset: idx,
          snippet,
          provenance: provenanceOf(doc),
        });
      };

      for (const n of notes) scan(n, n.type?.text || n.type?.coding?.[0]?.display || 'Note', extractDocText(n));
      for (const r of reports) scan(r, r.code?.text || r.code?.coding?.[0]?.display || 'DiagnosticReport', extractDocText(r));
      for (const o of orders) scan(o, o.code?.text || o.code?.coding?.[0]?.display || 'Order', `${o.code?.text || ''} ${o.reasonCode?.[0]?.text || ''} ${(o.note || []).map((x) => x.text).join(' ')}`);
      for (const c of conditions) scan(c, 'Condition', `${c.code?.text || ''} ${(c.code?.coding || []).map((x) => `${x.code} ${x.display}`).join(' ')}`);
      for (const a of allergies) scan(a, 'AllergyIntolerance', `${a.code?.text || ''} ${(a.code?.coding || []).map((x) => x.display).join(' ')}`);
      for (const c of comms) scan(c, c.topic?.text || 'Portal Message', `${c.topic?.text || ''} ${(c.payload || []).map((p) => p.contentString || '').join(' ')}`);

      hits.sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));
      return { patientRef, mrn, query: args.query, totalHits: hits.length, returned: Math.min(hits.length, limit), truncated: hits.length > limit, hits: hits.slice(0, limit) };
    },
  });

  // 34. docs.parse_and_diff_reports
  registry.register({
    name: 'docs.parse_and_diff_reports',
    namespace: 'docs',
    description: 'Structured clinical report parser & section-by-section diff engine: extracts Technique/Comparison/Findings/Impression/Addendum sections with character offsets, flags de-identification blanks ("___") and empty sections, and diffs two serial reports or a report against its addenda.',
    frictionsSolved: ['RC-4', 'RC-5'],
    keywords: ['report', 'parse', 'diff', 'sections', 'impression', 'findings', 'addendum', 'amendment', 'deid'],
    example: { reportId: '<DiagnosticReport ID>', compareToReportId: '<Prior DiagnosticReport ID>' },
    inputSchema: {
      type: 'object',
      required: ['reportId'],
      properties: {
        reportId: { type: 'string', description: 'Primary DiagnosticReport or DocumentReference ID (e.g. DiagnosticReport/<id> or raw id).' },
        compareToReportId: { type: 'string', description: 'Optional second report ID to diff against.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const loadDoc = async (rawId) => {
        const s = String(rawId);
        if (s.includes('/')) {
          const [rt, id] = s.split('/');
          return store.get(rt, id, opts);
        }
        return (await store.get('DiagnosticReport', s, opts)) || (await store.get('DocumentReference', s, opts));
      };

      const docA = await loadDoc(args.reportId);
      if (!docA) throw new HttpError(404, `Report "${args.reportId}" not found`);
      const textA = extractDocText(docA);
      const parsedA = extractSections(textA);

      let comparison = null;
      if (args.compareToReportId) {
        const docB = await loadDoc(args.compareToReportId);
        if (!docB) throw new HttpError(404, `Comparison report "${args.compareToReportId}" not found`);
        const textB = extractDocText(docB);
        const parsedB = extractSections(textB);

        const allKeys = [...new Set([...Object.keys(parsedA.sections), ...Object.keys(parsedB.sections)])];
        const sectionDiffs = allKeys.map((k) => {
          const aTxt = parsedA.sections[k]?.text || '';
          const bTxt = parsedB.sections[k]?.text || '';
          return {
            section: k,
            changed: aTxt !== bTxt,
            primaryText: aTxt || null,
            comparisonText: bTxt || null,
          };
        });

        comparison = {
          report: {
            ref: `${docB.resourceType}/${docB.id}`,
            status: docB.status || docB.docStatus || null,
            clinicalTime: clinicalTimeOf(docB).clinicalTime,
            ...parsedB,
          },
          sectionDiffs,
        };
      }

      return {
        primary: {
          ref: `${docA.resourceType}/${docA.id}`,
          status: docA.status || docA.docStatus || null,
          signedBy: docA.performer?.[0]?.display || docA.author?.[0]?.display || 'not_documented',
          clinicalTime: clinicalTimeOf(docA).clinicalTime,
          fullText: textA,
          ...parsedA,
          provenance: provenanceOf(docA),
        },
        comparison,
      };
    },
  });

  // 35. docs.portal_communications
  registry.register({
    name: 'docs.portal_communications',
    namespace: 'docs',
    description: 'Unified patient portal communication & result-release inspector: lists all Communication messages for a patient on the active branch, shows which lab/imaging/ECG reports have been released (_released=true) vs unreleased, and warns about decoupled result-release gaps.',
    frictionsSolved: ['RC-2', 'RC-6'],
    keywords: ['portal', 'messages', 'communication', 'release', 'patient', 'inbox'],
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
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const [comms, reports] = await Promise.all([
        store.query('Communication', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
      ]);

      comms.sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const releasedReports = reports.filter((r) => Boolean(r._released));
      const unreleasedFinalReports = reports.filter((r) => !r._released && ['final', 'amended', 'corrected'].includes(r.status));

      return {
        patientRef,
        mrn,
        branch: ctx.branch,
        portalBranchUrl: `/portal/?branch=${encodeURIComponent(ctx.branch)}#/messages`,
        messageCount: comms.length,
        messages: comms.map((c) => ({
          id: c.id,
          ref: `Communication/${c.id}`,
          direction: c.sender?.reference?.startsWith('Patient/') ? 'patient_to_clinic' : 'clinic_to_patient',
          sender: c.sender?.display || c.sender?.reference || null,
          subject: c.topic?.text || null,
          body: (c.payload || []).map((p) => p.contentString).filter(Boolean).join('\n'),
          sentAt: c.sent || c._recordedAt || null,
          receivedAt: c.received || null,
          branch: c._branch || null,
        })),
        reportReleaseSummary: {
          releasedCount: releasedReports.length,
          unreleasedFinalCount: unreleasedFinalReports.length,
          unreleasedRecentReports: unreleasedFinalReports.slice(0, 10).map((r) => ({
            id: r.id, ref: `DiagnosticReport/${r.id}`, title: r.code?.text || r.code?.coding?.[0]?.display || 'Report',
            status: r.status, clinicalTime: clinicalTimeOf(r).clinicalTime,
          })),
          coordinationNote: unreleasedFinalReports.length && comms.length
            ? 'Messaging a patient does NOT automatically release DiagnosticReports to the Patient Portal. Use agent.safe_write (action=release_to_portal) if release is clinically appropriate.'
            : null,
        },
      };
    },
  });
}
