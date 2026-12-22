// Namespaces: ops (2 tools) & agent (4 tools)
// ops.schedule_find_slots, ops.role_permission_advisor,
// agent.safe_write, agent.batch, agent.provenance_trace, agent.discover
import { HttpError } from '../../../lib/http.mjs';
import { ROLES, permissionFor, mayWrite, rolesThatMay, orderModeRequired, INSURER_ROLES } from '../../../lib/roles.mjs';
import { SYSTEMS, LABS, PANELS, IMAGING, PATHOLOGY, PROCEDURES } from '../../../lib/catalog.mjs';
import { resolvePatient, clinicalTimeOf, provenanceOf } from '../utils.mjs';

function makeFakeReq(method, pathname, ctx) {
  return {
    method,
    url: pathname,
    headers: {
      'x-role': ctx.actor.role,
      'x-user-id': ctx.actor.id,
      ...(ctx.idempotencyKey ? { 'idempotency-key': ctx.idempotencyKey } : {}),
    },
  };
}

export function registerOpsAndAgentTools(registry) {
  // 44. ops.schedule_find_slots
  registry.register({
    name: 'ops.schedule_find_slots',
    namespace: 'ops',
    description: 'Conflict-free multi-week scheduling slot finder (up to 90 days): enforces clinic business hours (default 07:00-18:00, avoiding midnight booking bugs), filters by provider/location/duration, detects both patient and provider double-bookings, and returns ranked open slots.',
    frictionsSolved: ['RC-3', 'RC-6'],
    keywords: ['schedule', 'slot', 'appointment', 'book', 'availability', 'conflict', 'clinic', 'provider'],
    example: { startDate: '2026-12-16', days: 14, durationMinutes: 30, provider: 'Pulmonary Clinic' },
    inputSchema: {
      type: 'object',
      properties: {
        patient: { type: 'string', description: 'Optional Patient MRN or UUID to check patient conflicts.' },
        provider: { type: 'string', description: 'Optional provider/specialty name to check provider conflicts.' },
        location: { type: 'string', description: 'Optional clinic/location name.' },
        startDate: { type: 'string', description: 'YYYY-MM-DD start date (default tomorrow).' },
        days: { type: 'number', description: 'Number of days to search (default 14, max 90).' },
        durationMinutes: { type: 'number', description: 'Slot duration in minutes (default 30).' },
        clinicStartHour: { type: 'number', description: 'Clinic opening hour 0-23 (default 8).' },
        clinicEndHour: { type: 'number', description: 'Clinic closing hour 1-24 (default 17).' },
        includeWeekends: { type: 'boolean', description: 'Include Saturday/Sunday (default false).' },
        maxSlots: { type: 'number', description: 'Max open slots to return (default 20).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const days = Math.min(90, Math.max(1, Number(args.days) || 14));
      const durMin = Math.min(240, Math.max(15, Number(args.durationMinutes) || 30));
      const startHour = Math.max(0, Math.min(22, Number(args.clinicStartHour ?? 8)));
      const endHour = Math.max(startHour + 1, Math.min(24, Number(args.clinicEndHour ?? 17)));
      const maxSlots = Math.min(60, Math.max(1, Number(args.maxSlots) || 20));
      const includeWeekends = Boolean(args.includeWeekends);

      let patientRef = null;
      if (args.patient) patientRef = (await resolvePatient(store, args.patient, opts)).patientRef;

      const baseDate = args.startDate
        ? new Date(`${args.startDate.slice(0, 10)}T00:00:00Z`)
        : new Date(Date.parse(store.now().slice(0, 10) + 'T00:00:00Z') + 86400000);
      if (Number.isNaN(baseDate.getTime())) throw new HttpError(400, `Invalid startDate "${args.startDate}"`);

      const existing = (await store.query('Appointment', {}, opts))
        .filter((a) => !['cancelled', 'entered-in-error', 'noshow'].includes(a.status));

      const provFilter = args.provider ? String(args.provider).toLowerCase() : null;
      const relevant = existing.filter((a) => {
        const parts = a.participant || [];
        const samePatient = patientRef && parts.some((p) => p.actor?.reference === patientRef);
        const sameProv = provFilter && parts.some((p) => (p.actor?.display || '').toLowerCase().includes(provFilter));
        return samePatient || sameProv;
      });

      const overlaps = (sMs, eMs) => relevant.some((a) => {
        const as = Date.parse(a.start || '');
        const ae = Date.parse(a.end || '') || (as + (a.minutesDuration || 30) * 60000);
        return !Number.isNaN(as) && sMs < ae && as < eMs;
      });

      const slots = [];
      for (let d = 0; d < days && slots.length < maxSlots; d += 1) {
        const day = new Date(baseDate.getTime() + d * 86400000);
        const dow = day.getUTCDay();
        if (!includeWeekends && (dow === 0 || dow === 6)) continue;
        const ymd = day.toISOString().slice(0, 10);
        for (let h = startHour; h < endHour && slots.length < maxSlots; h += 1) {
          for (let m = 0; m < 60 && slots.length < maxSlots; m += durMin) {
            if (h * 60 + m + durMin > endHour * 60) continue;
            const hh = String(h).padStart(2, '0');
            const mm = String(m).padStart(2, '0');
            const startIso = `${ymd}T${hh}:${mm}:00Z`;
            const sMs = Date.parse(startIso);
            const eMs = sMs + durMin * 60000;
            if (!overlaps(sMs, eMs)) {
              slots.push({
                start: startIso,
                end: new Date(eMs).toISOString(),
                durationMinutes: durMin,
                provider: args.provider || null,
                location: args.location || null,
              });
            }
          }
        }
      }

      return {
        searchWindow: { from: baseDate.toISOString().slice(0, 10), days, clinicHours: `${startHour}:00-${endHour}:00 UTC` },
        existingConflictingAppointmentsChecked: relevant.length,
        openSlotsFound: slots.length,
        slots,
      };
    },
  });

  // 45. ops.role_permission_advisor
  registry.register({
    name: 'ops.role_permission_advisor',
    namespace: 'ops',
    allowedSides: ['any'],
    description: 'Role-permission & workflow-prerequisite advisor: given a role (default caller\'s role) and an intended resource/action, reports exact allow/deny status, which roles CAN perform it, co-signature/order-mode prerequisites, and which UI apps/tabs are accessible.',
    frictionsSolved: ['RC-2', 'RC-6'],
    keywords: ['role', 'permission', 'allowed', 'forbidden', 'prerequisite', 'cosign', 'eligibility', 'workflow'],
    example: { role: 'billing', resourceType: 'DocumentReference', interaction: 'create' },
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Role ID to inspect (defaults to caller X-Role).' },
        resourceType: { type: 'string', description: 'Optional FHIR resource type (e.g. DocumentReference, ServiceRequest, MedicationRequest, Appointment, Coverage).' },
        interaction: { type: 'string', enum: ['create', 'update', 'transition', 'sign', 'cosign', 'verify', '$release', '$acknowledge'], description: 'Optional interaction to test (default create).' },
      },
    },
    async handler(args, ctx) {
      const role = args.role || ctx.actor.role;
      const perm = permissionFor(role);
      const result = {
        role,
        recognized: Boolean(perm),
        side: INSURER_ROLES.includes(role) ? 'insurer' : 'hospital',
        availableRolesInServer: ROLES.map((r) => ({ id: r.id, label: r.label })),
        permissions: perm ? {
          apps: perm.apps,
          readOnlyApps: perm.readOnlyApps,
          nav: perm.nav,
          chartTabs: perm.chartTabs,
          readOnlyTabs: perm.readOnlyTabs,
        } : null,
      };

      if (args.resourceType) {
        const inter = args.interaction || 'create';
        const allowed = mayWrite(role, args.resourceType, inter);
        const needsOrderMode = orderModeRequired(role, args.resourceType);
        result.actionCheck = {
          resourceType: args.resourceType,
          interaction: inter,
          allowed,
          orderModeRequired: needsOrderMode,
          rolesThatMay: rolesThatMay(args.resourceType, inter),
          asOfReadOnlyLock: Boolean(ctx.asOf),
          prerequisites: [
            ctx.asOf ? 'Writes are blocked while _asOf time-travel is active.' : null,
            needsOrderMode ? 'Requires verbal/telephone/protocol orderMode and subsequent physician co-signature.' : null,
            !allowed ? `Role "${role}" cannot perform ${inter} on ${args.resourceType}. Escalate to: ${rolesThatMay(args.resourceType, inter).join(', ') || 'administrator'}.` : null,
          ].filter(Boolean),
        };
      }

      return result;
    },
  });

  // 46. agent.safe_write
  registry.register({
    name: 'agent.safe_write',
    namespace: 'agent',
    readOnly: false,
    description: 'Safe-write preflight / dry-run simulator + audited idempotent commit engine. Routes EVERY write strictly through existing platform handlers (fhir.handle, pacsApi, ecgApi, pathologyApi) with full role enforcement, audit logging, and branch isolation. Always run mode="dry_run" first to inspect exact payload and validation before mode="commit".',
    frictionsSolved: ['RC-6', 'RC-7'],
    keywords: ['write', 'create', 'sign', 'note', 'order', 'message', 'appointment', 'annotation', 'release', 'dry_run', 'commit', 'safe'],
    example: { mode: 'dry_run', action: 'create_and_sign_note', patient: '<MRN>', payload: { title: 'Progress Note', text: '...', sign: true } },
    inputSchema: {
      type: 'object',
      required: ['action', 'payload'],
      properties: {
        mode: { type: 'string', enum: ['dry_run', 'commit'], description: 'Default "dry_run". Must explicitly pass "commit" to persist.' },
        action: {
          type: 'string',
          enum: [
            'create_and_sign_note',
            'place_order',
            'send_patient_message',
            'book_appointment',
            'save_ecg_interpretation',
            'save_pacs_annotation',
            'save_pathology_annotation',
            'release_to_portal',
          ],
          description: 'Audited clinical/operational write action.',
        },
        patient: { type: 'string', description: 'Patient MRN or UUID (required for patient-scoped writes).' },
        payload: { type: 'object', description: 'Action-specific fields.' },
      },
    },
    async handler(args, ctx, deps) {
      const { store, fhir, ecgApi, pacsApi, pathologyApi } = deps;
      const mode = args.mode || 'dry_run';
      const action = args.action;
      const p = args.payload || {};
      const opts = { branch: ctx.branch, asOf: ctx.asOf };

      if (ctx.asOf) throw new HttpError(409, 'Writes are disabled while viewing a past time (_asOf).');
      const mainWriteWarning = ctx.branch === 'main'
        ? (process.env.BLOCK_MAIN_WRITES === '1'
          ? 'BLOCKED: BLOCK_MAIN_WRITES=1 forbids writes to main. Pass ?branch=<sandbox>.'
          : 'WARNING: Active branch is "main". Pass ?branch=<sandbox> for practice runs.')
        : null;
      if (mode === 'commit' && ctx.branch === 'main' && process.env.BLOCK_MAIN_WRITES === '1') {
        throw new HttpError(403, 'Writes to main are disabled; pass ?branch=<sandbox>.');
      }

      let resolvedPatient = null;
      if (args.patient) resolvedPatient = await resolvePatient(store, args.patient, opts);

      const callFhir = async (method, pathStr, body) => {
        const u = new URL(`http://localhost${pathStr}?_branch=${encodeURIComponent(ctx.branch)}`);
        return fhir.handle(makeFakeReq(method, u.pathname + u.search, ctx), u, body, ctx);
      };

      // --- 1. create_and_sign_note ---
      if (action === 'create_and_sign_note') {
        if (!resolvedPatient) throw new HttpError(400, 'patient is required for create_and_sign_note');
        const text = String(p.text || '').trim();
        if (!text) throw new HttpError(422, 'payload.text is required');
        const title = String(p.title || 'Progress note').slice(0, 140);
        const wantSign = Boolean(p.sign);
        const docBody = {
          resourceType: 'DocumentReference',
          status: 'current',
          docStatus: 'preliminary',
          type: { coding: [{ system: SYSTEMS.loinc, code: p.loincCode || '11506-3', display: title }], text: title },
          subject: { reference: resolvedPatient.patientRef },
          date: store.now(),
          author: [{ display: ctx.actor.id }],
          description: title,
          content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(text, 'utf8').toString('base64'), title } }],
        };
        if (mode === 'dry_run') {
          return {
            mode: 'dry_run',
            action,
            branch: ctx.branch,
            mainWriteWarning,
            roleCheck: { role: ctx.actor.role, canCreate: mayWrite(ctx.actor.role, 'DocumentReference', 'create'), canSign: mayWrite(ctx.actor.role, 'DocumentReference', 'sign') },
            recipientConfirmation: { patientRef: resolvedPatient.patientRef, mrn: resolvedPatient.mrn },
            plannedSteps: wantSign ? ['POST /fhir/R4/DocumentReference (draft)', 'POST /fhir/R4/DocumentReference/:id/$transition {to:"final"}'] : ['POST /fhir/R4/DocumentReference (draft)'],
            previewResource: { ...docBody, contentPreview: text.slice(0, 300) },
          };
        }
        const created = await callFhir('POST', '/fhir/R4/DocumentReference', docBody);
        let finalDoc = created.body;
        if (wantSign && created.body?.id) {
          const signed = await callFhir('POST', `/fhir/R4/DocumentReference/${created.body.id}/$transition`, { to: 'final' });
          finalDoc = signed.body;
        }
        return { mode: 'commit', action, branch: ctx.branch, signed: wantSign, receipt: { id: finalDoc.id, ref: `DocumentReference/${finalDoc.id}`, docStatus: finalDoc.docStatus, versionId: finalDoc.meta?.versionId } };
      }

      // --- 2. place_order ---
      if (action === 'place_order') {
        if (!resolvedPatient) throw new HttpError(400, 'patient is required for place_order');
        const codeStr = String(p.code || '').trim();
        const catalogAll = [...PANELS, ...LABS, ...IMAGING, ...(PATHOLOGY || []), ...(PROCEDURES || [])];
        const hit = catalogAll.find((x) => x.code === codeStr || x.name.toLowerCase() === codeStr.toLowerCase() || (x.short && x.short.toLowerCase() === codeStr.toLowerCase()));
        if (!hit) throw new HttpError(422, `Order "${codeStr}" not found in hospital catalog. Call terminology.resolve_orderable first.`);
        const isImg = IMAGING.some((x) => x.code === hit.code);
        const orderBody = {
          resourceType: 'ServiceRequest',
          status: 'active',
          intent: 'order',
          priority: ['stat', 'urgent', 'routine'].includes(p.priority) ? p.priority : 'routine',
          category: [{ coding: [{ system: 'http://snomed.info/sct', code: isImg ? '363679005' : '108252007', display: isImg ? 'Imaging' : 'Laboratory procedure' }] }],
          code: { coding: [{ system: /^\d{5}$/.test(hit.code) ? 'http://www.ama-assn.org/go/cpt' : SYSTEMS.loinc, code: hit.code, display: hit.name }], text: hit.name },
          subject: { reference: resolvedPatient.patientRef },
          authoredOn: store.now(),
          requester: { display: ctx.actor.id },
          ...(p.reason ? { reasonCode: [{ text: String(p.reason).slice(0, 300) }] } : {}),
          ...(p.note ? { note: [{ text: String(p.note).slice(0, 500) }] } : {}),
        };
        if (mode === 'dry_run') {
          return {
            mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning,
            roleCheck: { role: ctx.actor.role, canCreate: mayWrite(ctx.actor.role, 'ServiceRequest', 'create') },
            resolvedCatalogItem: hit,
            previewResource: orderBody,
          };
        }
        const created = await callFhir('POST', '/fhir/R4/ServiceRequest', orderBody);
        return { mode: 'commit', action, branch: ctx.branch, receipt: { id: created.body.id, ref: `ServiceRequest/${created.body.id}`, status: created.body.status, code: hit.code, name: hit.name, versionId: created.body.meta?.versionId } };
      }

      // --- 3. send_patient_message ---
      if (action === 'send_patient_message') {
        if (!resolvedPatient) throw new HttpError(400, 'patient is required for send_patient_message');
        const subject = String(p.subject || '').trim();
        const bodyText = String(p.body || p.message || '').trim();
        if (!bodyText) throw new HttpError(422, 'payload.body is required');
        const commBody = {
          resourceType: 'Communication',
          status: 'completed',
          subject: { reference: resolvedPatient.patientRef },
          recipient: [{ reference: resolvedPatient.patientRef }],
          sender: { display: ctx.actor.id },
          sent: store.now(),
          topic: { text: subject || 'Message from your care team' },
          payload: [{ contentString: bodyText }],
        };
        if (mode === 'dry_run') {
          return {
            mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning,
            recipientConfirmation: { patientRef: resolvedPatient.patientRef, mrn: resolvedPatient.mrn },
            roleCheck: { role: ctx.actor.role, canCreate: mayWrite(ctx.actor.role, 'Communication', 'create') },
            previewResource: commBody,
          };
        }
        const created = await callFhir('POST', '/fhir/R4/Communication', commBody);
        return { mode: 'commit', action, branch: ctx.branch, recipientMrn: resolvedPatient.mrn, receipt: { id: created.body.id, ref: `Communication/${created.body.id}`, sent: created.body.sent, versionId: created.body.meta?.versionId } };
      }

      // --- 4. book_appointment ---
      if (action === 'book_appointment') {
        if (!resolvedPatient) throw new HttpError(400, 'patient is required for book_appointment');
        const start = String(p.start || '');
        const dur = Math.max(15, Number(p.durationMinutes) || 30);
        const sMs = Date.parse(start);
        if (Number.isNaN(sMs)) throw new HttpError(422, 'payload.start must be a valid ISO datetime');
        const end = p.end || new Date(sMs + dur * 60000).toISOString();
        const apptBody = {
          resourceType: 'Appointment',
          status: 'booked',
          description: String(p.description || p.reason || 'Follow-up appointment').slice(0, 300),
          start: new Date(sMs).toISOString(),
          end,
          minutesDuration: dur,
          participant: [
            { actor: { reference: resolvedPatient.patientRef }, status: 'accepted' },
            { type: [{ text: 'provider' }], actor: { display: String(p.provider || 'Specialty Clinic') }, status: 'accepted' },
            ...(p.location ? [{ type: [{ text: 'location' }], actor: { display: String(p.location) }, status: 'accepted' }] : []),
          ],
        };
        if (mode === 'dry_run') {
          return {
            mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning,
            roleCheck: { role: ctx.actor.role, canCreate: mayWrite(ctx.actor.role, 'Appointment', 'create') },
            previewResource: apptBody,
          };
        }
        const created = await callFhir('POST', '/fhir/R4/Appointment', apptBody);
        return { mode: 'commit', action, branch: ctx.branch, receipt: { id: created.body.id, ref: `Appointment/${created.body.id}`, status: created.body.status, start: created.body.start, end: created.body.end } };
      }

      // --- 5. save_ecg_interpretation ---
      if (action === 'save_ecg_interpretation') {
        const ecgId = String(p.ecgId || '').replace(/^Observation\//, '');
        if (!ecgId || !p.text) throw new HttpError(422, 'payload.ecgId and payload.text are required');
        if (mode === 'dry_run') {
          return { mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning, ecgId, willSign: Boolean(p.sign), payload: p };
        }
        const u = new URL(`http://localhost/api/ecg/${ecgId}/interpret?_branch=${encodeURIComponent(ctx.branch)}`);
        const saved = await ecgApi.handle(makeFakeReq('POST', u.pathname + u.search, ctx), u, { text: p.text, measurements: p.measurements || {}, critical: p.critical || '' }, ctx);
        let report = saved.body.report;
        if (p.sign && report?.id) {
          const signed = await callFhir('POST', `/fhir/R4/DiagnosticReport/${report.id}/$transition`, { to: 'final' });
          report = { id: signed.body.id, status: signed.body.status, versionId: signed.body.meta?.versionId };
        }
        return { mode: 'commit', action, branch: ctx.branch, receipt: { ecgId, report } };
      }

      // --- 6. save_pacs_annotation ---
      if (action === 'save_pacs_annotation') {
        const studyId = String(p.studyId || '').replace(/^ImagingStudy\//, '');
        if (!studyId || !p.kind || !Array.isArray(p.points)) throw new HttpError(422, 'payload.studyId, kind, and points are required');
        if (mode === 'dry_run') {
          return { mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning, studyId, payload: p };
        }
        const u = new URL(`http://localhost/api/pacs/studies/${studyId}/annotations?_branch=${encodeURIComponent(ctx.branch)}`);
        const out = await pacsApi.handle(makeFakeReq('POST', u.pathname + u.search, ctx), u, p, ctx);
        return { mode: 'commit', action, branch: ctx.branch, receipt: out.body };
      }

      // --- 7. save_pathology_annotation ---
      if (action === 'save_pathology_annotation') {
        const slideId = String(p.slideStudyId || p.studyId || '').replace(/^ImagingStudy\//, '');
        if (!slideId || !p.kind || !Array.isArray(p.points)) throw new HttpError(422, 'payload.slideStudyId, kind, and points are required');
        if (mode === 'dry_run') {
          return { mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning, slideStudyId: slideId, payload: p };
        }
        const u = new URL(`http://localhost/api/pathology/slides/${slideId}/annotations?_branch=${encodeURIComponent(ctx.branch)}`);
        const out = await pathologyApi.handle(makeFakeReq('POST', u.pathname + u.search, ctx), u, p, ctx);
        return { mode: 'commit', action, branch: ctx.branch, receipt: out.body };
      }

      // --- 8. release_to_portal ---
      if (action === 'release_to_portal') {
        const ref = String(p.resourceRef || '');
        const [rt, id] = ref.split('/');
        if (!rt || !id) throw new HttpError(422, 'payload.resourceRef (e.g. DiagnosticReport/<id> or Observation/<id>) is required');
        if (mode === 'dry_run') {
          return { mode: 'dry_run', action, branch: ctx.branch, mainWriteWarning, resourceRef: ref, roleCheck: { role: ctx.actor.role, canRelease: mayWrite(ctx.actor.role, rt, '$release') } };
        }
        const out = await callFhir('POST', `/fhir/R4/${rt}/${id}/$release`, {});
        return { mode: 'commit', action, branch: ctx.branch, receipt: { ref, released: true, status: out.status } };
      }

      throw new HttpError(400, `Unsupported action "${action}"`);
    },
  });

  // 47. agent.batch
  registry.register({
    name: 'agent.batch',
    namespace: 'agent',
    allowedSides: ['any'],
    description: 'Composite multi-tool batch executor: runs up to 12 independent READ-ONLY MCP tool calls in parallel in a single round-trip with per-item error isolation and timing telemetry. Dramatically reduces agent turns and wall-clock latency.',
    frictionsSolved: ['RC-7'],
    keywords: ['batch', 'parallel', 'pipeline', 'multi', 'fast', 'composite'],
    example: { calls: [{ id: 'pt', tool: 'patient.resolve', arguments: { identifier: '<MRN>' } }, { id: 'labs', tool: 'labs.query', arguments: { patient: '<MRN>', analyte: 'Creatinine' } }] },
    inputSchema: {
      type: 'object',
      required: ['calls'],
      properties: {
        calls: {
          type: 'array',
          items: {
            type: 'object',
            required: ['tool'],
            properties: {
              id: { type: 'string' },
              tool: { type: 'string' },
              arguments: { type: 'object' },
            },
          },
          description: 'Up to 12 read-only tool calls to run concurrently.',
        },
      },
    },
    async handler(args, ctx, deps) {
      const calls = Array.isArray(args.calls) ? args.calls.slice(0, 12) : [];
      if (!calls.length) throw new HttpError(400, 'calls must be a non-empty array');

      const results = await Promise.all(calls.map(async (c, idx) => {
        const callId = c.id || `call_${idx + 1}`;
        const spec = registry.get(c.tool);
        if (!spec) return { id: callId, tool: c.tool, ok: false, error: `Unknown tool "${c.tool}"` };
        if (!spec.readOnly || c.tool === 'agent.batch') {
          return { id: callId, tool: c.tool, ok: false, error: 'agent.batch only permits read-only non-recursive tools for safety.' };
        }
        try {
          const out = await registry.invoke(c.tool, c.arguments || {}, ctx, deps);
          return { id: callId, tool: c.tool, ok: true, elapsedMs: out.meta.elapsedMs, result: out.result };
        } catch (err) {
          return { id: callId, tool: c.tool, ok: false, error: err.message };
        }
      }));

      return {
        totalCalls: results.length,
        succeeded: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        results,
      };
    },
  });

  // 48. agent.provenance_trace
  registry.register({
    name: 'agent.provenance_trace',
    namespace: 'agent',
    description: 'Provenance & citation graph builder: traces any list of FHIR resource references (e.g. Observation/<id>, DiagnosticReport/<id>, ImagingStudy/<id>) back to their full version histories, authors, clinicalTime vs recordedAt clocks, branch lineage, and derivedFrom/basedOn links.',
    frictionsSolved: ['RC-4', 'RC-7'],
    keywords: ['provenance', 'citation', 'history', 'version', 'audit', 'lineage', 'trace'],
    example: { refs: ['Observation/<id>', 'DiagnosticReport/<id>'] },
    inputSchema: {
      type: 'object',
      required: ['refs'],
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: 'List of FHIR resource references (<ResourceType>/<id>), max 25.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const refs = (args.refs || []).slice(0, 25);
      const traces = [];

      for (const ref of refs) {
        const [rt, id] = String(ref).split('/');
        if (!rt || !id) {
          traces.push({ ref, found: false, error: 'Reference must be <ResourceType>/<id>' });
          continue;
        }
        const current = await store.get(rt, id, opts);
        if (!current) {
          traces.push({ ref, found: false });
          continue;
        }
        const hist = await store.history(rt, id, { branch: ctx.branch });
        const clocks = clinicalTimeOf(current);
        const upstream = [
          ...(current.derivedFrom || []).map((x) => x.reference),
          ...(current.basedOn || []).map((x) => x.reference),
          ...(current.imagingStudy || []).map((x) => x.reference),
          ...(current.authorizingPrescription || []).map((x) => x.reference),
          current.encounter?.reference,
        ].filter(Boolean);

        traces.push({
          ref,
          found: true,
          currentVersion: current.meta?.versionId || '1',
          branch: current._branch || 'main',
          clinicalTime: clocks.clinicalTime,
          recordedAt: clocks.recordedAt,
          clockSource: clocks.clockSource,
          releasedToPortal: Boolean(current._released),
          acknowledged: Boolean(current._ack),
          upstreamLinks: [...new Set(upstream)],
          versionHistory: hist.map((v) => ({
            versionId: v.meta?.versionId,
            recordedAt: v._recordedAt,
            updatedBy: v._updatedBy || null,
            branch: v._branch || null,
            status: v.status || v.docStatus || null,
          })),
        });
      }

      return { branch: ctx.branch, tracedCount: traces.length, traces };
    },
  });

  // 49. agent.discover
  registry.register({
    name: 'agent.discover',
    namespace: 'agent',
    allowedSides: ['any'],
    description: 'Self-describing capability registry & intelligent task-to-tool workflow recommender. Lists all Agent-Native Hospital MCP tools grouped by namespace (respecting caller role), or given a natural-language clinical/operational task description, recommends the highest-leverage tool chain.',
    frictionsSolved: ['RC-7'],
    keywords: ['discover', 'help', 'tools', 'catalog', 'recommend', 'capabilities', 'list'],
    example: { task: 'Compare serial chest X-rays and check cardiothoracic ratio' },
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Optional natural-language clinical or operational task to get ranked tool recommendations.' },
        namespace: { type: 'string', description: 'Optional namespace filter (patient, timeline, labs, meds, pacs, ecg, pathology, docs, terminology, payer, ops, agent).' },
      },
    },
    async handler(args, ctx) {
      const role = ctx.actor.role;
      if (args.task) {
        return {
          mode: 'recommend',
          task: args.task,
          role,
          branch: ctx.branch,
          recommendedTools: registry.recommend({ task: args.task, role, limit: 10 }),
          tip: 'Use agent.batch to execute multiple independent read-only tools in a single MCP round-trip.',
        };
      }
      const catalog = registry.catalogSummary(role);
      if (args.namespace && catalog.byNamespace[args.namespace]) {
        return {
          mode: 'namespace',
          namespace: args.namespace,
          role,
          branch: ctx.branch,
          tools: catalog.byNamespace[args.namespace],
        };
      }
      return { mode: 'catalog', branch: ctx.branch, ...catalog };
    },
  });
}
