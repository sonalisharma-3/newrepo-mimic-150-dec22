// write_* and provenance_*: one generic, safe write path for anything the specialised tools do not cover, and a
// provenance trace for any record. Writes go only through the FHIR API (lifecycle, role, duplicate/allergy safety,
// If-Match, Idempotency-Key, audit), only on a practice branch, and always come back with a receipt.
import { ToolError, idFromRef, toIso } from '../core/util.mjs';
import { mayWrite, rolesThatMay, describeWrite } from '../../../lib/roles.mjs';

const OPS = ['$transition', '$release', '$acknowledge', '$cosign'];
const LINK_FIELDS = ['subject', 'patient', 'encounter', 'basedOn', 'derivedFrom', 'result', 'request', 'partOf', 'medicationReference', 'specimen', 'focus', 'imagingStudy', 'hasMember', 'context', 'replaces', 'about', 'for', 'reasonReference', 'supportingInfo', 'performer', 'requester'];
function refsIn(doc) {
  const out = [];
  for (const f of LINK_FIELDS) { const v = doc?.[f]; for (const x of Array.isArray(v) ? v : v ? [v] : []) { const r = x?.reference || x?.actor?.reference || (Array.isArray(x?.encounter) ? x.encounter[0]?.reference : null); if (r && /^[A-Z][A-Za-z]+\/[^/]+$/.test(r)) out.push({ field: f, ref: r }); } }
  for (const e of doc?.extension || []) if (e.valueReference?.reference) out.push({ field: `extension:${String(e.url).split(':').pop()}`, ref: e.valueReference.reference });
  return out;
}
function parseTarget(a) {
  if (a.operation && !OPS.includes(a.operation)) throw new ToolError(`operation must be one of ${OPS.join(', ')}`);
  const type = a.resourceType || a.body?.resourceType || (a.ref ? a.ref.split('/')[0] : null); const id = a.id || (a.ref ? idFromRef(a.ref) : a.body?.id) || null;
  if (!type || !/^[A-Z][A-Za-z]+$/.test(type)) throw new ToolError('Give resourceType (or ref Type/id, or body.resourceType).');
  const interaction = a.operation || (id && a.method !== 'POST' ? 'update' : 'create');
  return { type, id, interaction };
}
function topDiff(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})].filter((k) => !k.startsWith('_') && k !== 'meta'));
  return [...keys].filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])).map((k) => ({ field: k, before: a?.[k] === undefined ? null : JSON.stringify(a[k]).slice(0, 200), after: b?.[k] === undefined ? null : JSON.stringify(b[k]).slice(0, 200) }));
}
async function receiptFor(env, ref, patientRef, sinceIso) {
  const filters = patientRef ? { patient: patientRef, contains: [{ entity: [{ what: { reference: ref } }] }] } : { contains: [{ entity: [{ what: { reference: ref } }] }] };
  const events = (await env.store.query('AuditEvent', filters, { branch: env.branch })).filter((e) => (e.entity || []).some((x) => x.what?.reference === ref)).filter((e) => !sinceIso || String(e.recorded) >= sinceIso).sort((x, y) => String(x.recorded).localeCompare(String(y.recorded)));
  const out = [];
  for (const e of events.slice(-20)) {
    const tsId = (e.entity || []).find((x) => x.what?.identifier?.system === 'urn:hospital-desktop:trace-step')?.what.identifier.value;
    const ts = tsId ? await env.store.get('TraceStep', tsId, { branch: 'main' }) : null;
    out.push({ auditEvent: `AuditEvent/${e.id}`, recorded: e.recorded, action: e.action, subtype: e.subtype?.[0]?.code ?? null, outcome: e.outcome, description: e.outcomeDesc ?? null, who: (e.agent || []).map((g) => g.who?.display || g.who?.identifier?.value || g.type?.text).filter(Boolean), version: (e.entity || []).find((x) => x.what?.reference === ref)?.detail?.find((d) => d.type === 'versionId')?.valueString ?? null, traceStep: ts ? { id: ts.id, runId: ts.runId, action: ts.did?.type, why: ts.why, who: ts.who, source: ts.source, branch: ts.saw?.branch } : null });
  }
  return out;
}

export default [
  {
    name: 'write_preflight', title: 'Will this write succeed? Role, lifecycle and safety checks without writing',
    description: 'For any FHIR create/update or operation ($transition, $release, $acknowledge, $cosign): checks the role locally (which roles may do it, and in plain words what it is), then on a practice branch runs the server dry-run (?dry=true) which applies lifecycle, duplicate-order and allergy safety and returns the exact would-write document or the refusal. Nothing is written.',
    input: { resourceType: { type: 'string' }, id: { type: 'string' }, ref: { type: 'string' }, method: { type: 'string', enum: ['POST', 'PUT'] }, operation: { type: 'string', enum: OPS }, body: { type: 'object' }, expectedVersion: { type: 'string', description: 'The version you read; flags a stale read' } },
    rootCauses: ['RC12', 'RC13'], frictions: ['S14 F1', 'S11 F4', 'S12 F3'], example: { resourceType: 'ServiceRequest', body: { resourceType: 'ServiceRequest', status: 'active', intent: 'order', subject: { reference: 'Patient/<id>' } } },
    async handler(a, env) {
      const { type, id, interaction } = parseTarget(a);
      const signing = interaction === '$transition' && ['final', 'amended', 'corrected', 'completed'].includes(String(a.body?.to || ''));
      const checked = interaction === '$transition' ? 'update' : interaction === '$cosign' ? 'cosign' : interaction; // what the server actually checks
      const allowed = mayWrite(env.role, type, checked, { signing }); const who = rolesThatMay(type, checked, { signing });
      const current = id ? await env.data.get(type, id) : null;
      if (id && !current && interaction !== 'create') return { ok: false, reason: `${type}/${id} not found on this branch`, roleCheck: { role: env.role, allowed, rolesThatMay: who } };
      const out = { target: id ? `${type}/${id}` : type, interaction, what: (() => { try { return describeWrite(type, interaction, { signing }); } catch { return null; } })(), roleCheck: { role: env.role, checkedAs: checked, signing, allowed, rolesThatMay: who }, current: current ? { versionId: current.meta?.versionId ?? null, status: current.status ?? null, docStatus: current.docStatus ?? null } : null, ...(a.expectedVersion && current ? { staleRead: String(current.meta?.versionId) !== String(a.expectedVersion), expectedVersion: String(a.expectedVersion) } : {}) };
      if (env.forbidWrites) return { ...out, dryRun: null, note: 'main is read-only for agents: re-run with ?branch=<sandbox> for the server dry-run.' };
      if (OPS.includes(interaction)) return { ...out, dryRun: null, note: 'Operations have no server dry-run; the role check above and the current status are the preflight. write_commit performs it with If-Match.' };
      const path = id && interaction === 'update' ? `/fhir/R4/${type}/${id}` : `/fhir/R4/${type}`;
      const res = await env.api(interaction === 'update' ? 'PUT' : 'POST', path, { body: { ...(a.body || {}), resourceType: type, ...(id ? { id } : {}) }, dry: true });
      const wouldWrite = res.body?.wouldWrite ?? null;
      return { ...out, dryRun: { status: res.status, ok: res.status < 300, ...(res.status < 300 ? { wouldWrite, changes: current && wouldWrite ? topDiff(current, wouldWrite) : null } : { refusal: res.body }) }, _patientRef: (wouldWrite || a.body)?.subject?.reference || current?.subject?.reference };
    },
  },
  {
    name: 'write_commit', title: 'Commit a FHIR write or operation with If-Match, Idempotency-Key, readback and an audit receipt', write: true,
    description: 'Performs one FHIR create/update or $transition/$release/$acknowledge/$cosign on this practice branch through the platform API (never main). Uses If-Match with the current version unless you pass ifMatch:false, and an Idempotency-Key if given (safe retries). Returns the saved record\'s version, a readback, the field-level change, and the receipt: the AuditEvent(s) on the branch and the TraceStep (who, why, run).',
    input: { resourceType: { type: 'string' }, id: { type: 'string' }, ref: { type: 'string' }, method: { type: 'string', enum: ['POST', 'PUT'] }, operation: { type: 'string', enum: OPS }, body: { type: 'object' }, ifMatch: { type: ['boolean', 'string'] }, idempotencyKey: { type: 'string' }, reason: { type: 'string', description: 'Sent as X-Reasoning: lands in the TraceStep why' } },
    rootCauses: ['RC12', 'RC13'], frictions: ['S07 P1', 'S12 F9', 'S11 F10'], example: { ref: 'DiagnosticReport/<id>', operation: '$transition', body: { to: 'final' } },
    async handler(a, env) {
      const { type, id, interaction } = parseTarget(a);
      const before = id ? await env.data.get(type, id) : null;
      if (id && !before && interaction !== 'create') throw new ToolError(`${type}/${id} not found on this branch`, { code: 'not-found', status: 404 });
      const headers = { ...(a.idempotencyKey ? { 'Idempotency-Key': a.idempotencyKey } : {}), ...(a.reason ? { 'X-Reasoning': a.reason } : {}) };
      if (before && a.ifMatch !== false) headers['If-Match'] = typeof a.ifMatch === 'string' ? a.ifMatch : `W/"${before.meta?.versionId}"`;
      // The platform checks If-Match on PUT but not on operations; check the version here too so a stale write never lands.
      if (before && typeof a.ifMatch === 'string') { const want = a.ifMatch.replace(/^W\//, '').replace(/"/g, ''); if (String(before.meta?.versionId) !== want) return { committed: false, status: 412, refusal: { error: `Version mismatch: you expected version ${want}, the record is at version ${before.meta?.versionId}.` }, hint: 'Re-read the record (provenance_trace) and retry with the current version.' }; }
      const started = new Date(Date.parse(env.store.now()) - 1000).toISOString();
      let res;
      if (OPS.includes(interaction)) res = await env.api('POST', `/fhir/R4/${type}/${id}/${interaction}`, { body: a.body || {}, headers });
      else if (interaction === 'update') { const { _seq, meta, ...rest } = { ...(before || {}), ...(a.body || {}) }; res = await env.api('PUT', `/fhir/R4/${type}/${id}`, { body: { ...Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('_'))), resourceType: type, id }, headers }); }
      else res = await env.api('POST', `/fhir/R4/${type}`, { body: { ...(a.body || {}), resourceType: type }, headers });
      if (res.status >= 300) return { committed: false, status: res.status, refusal: res.body, hint: res.status === 412 ? 'Version conflict: someone changed it. Re-read and retry.' : res.status === 403 ? 'Role refused: see write_preflight rolesThatMay.' : null };
      const savedId = res.body?.id || id; const after = savedId ? await env.data.get(type, savedId) : null;
      const ref = `${type}/${savedId}`; const pref = after?.subject?.reference || after?._patient || null;
      return { committed: true, status: res.status, ref, versionId: after?.meta?.versionId ?? res.body?.meta?.versionId ?? null, readBack: after ? { status: after.status ?? null, docStatus: after.docStatus ?? null, lastUpdated: after.meta?.lastUpdated ?? null } : null, changes: topDiff(before, after), receipt: await receiptFor(env, ref, pref, started), branch: env.branch, ...(pref ? { _patientRef: pref } : {}) };
    },
  },
  {
    name: 'provenance_trace', title: 'Full provenance of any record: versions, who/why, audit trail, and linked records both ways',
    description: 'For a record ref: every version on this branch view (with status changes and field diffs), the AuditEvents and TraceSteps (actor, role, run, reason) that produced or read it, the records it points to (subject, encounter, basedOn, derivedFrom, result, request...) and the patient\'s records that point to it. Use it to verify where a derived value or an agent write came from.',
    input: { ref: { type: 'string' }, includeReads: { type: 'boolean' } }, required: ['ref'], rootCauses: ['RC13', 'RC1'], frictions: ['S14 F7', 'S18 P2', 'S11 F7'], example: { ref: 'Observation/<id>' },
    async handler(a, env) {
      const [type, id] = String(a.ref).split('/'); if (!type || !id) throw new ToolError('ref must be Type/id');
      const cur = await env.data.get(type, id); if (!cur) throw new ToolError(`${a.ref} not found on this branch view`, { code: 'not-found', status: 404 });
      const hist = await env.store.history(type, id, { branch: env.branch });
      const versions = hist.map((v, i) => ({ versionId: v.meta?.versionId ?? String(i + 1), branch: v._branch ?? null, recordedAt: v._recordedAt ?? v.meta?.lastUpdated ?? null, updatedBy: v._updatedBy ?? null, status: v.status ?? null, ...(i ? { changes: topDiff(hist[i - 1], v) } : { created: true }) }));
      const pref = cur.subject?.reference || cur.patient?.reference || cur._patient || null;
      let trail = await receiptFor(env, a.ref, pref, null); if (!a.includeReads) trail = trail.filter((t) => t.subtype !== 'read');
      const out = refsIn(cur);
      const inbound = [];
      if (pref && /^Patient\//.test(pref)) {
        for (const t of ['Observation', 'DiagnosticReport', 'MedicationAdministration', 'MedicationRequest', 'MedicationDispense', 'ServiceRequest', 'Communication', 'DocumentReference', 'Task', 'ImagingStudy', 'Procedure', 'Encounter']) {
          if (t === type && t === 'Observation') continue;
          for (const r of await env.data.forPatient(t, idFromRef(pref))) for (const l of refsIn(r)) if (l.ref === a.ref && !['subject', 'patient'].includes(l.field)) inbound.push({ ref: `${t}/${r.id}`, via: l.field, status: r.status ?? null });
        }
      }
      return { ref: a.ref, current: { versionId: cur.meta?.versionId ?? null, status: cur.status ?? null, branch: cur._branch ?? null, recordedAt: cur._recordedAt ?? null, clinicalTime: toIso(cur.effectiveDateTime || cur.issued || cur.authoredOn || cur.effectivePeriod?.start || cur.started || cur.sent || cur.date) ?? null }, versions, auditTrail: trail, linksOut: out, linksIn: inbound.slice(0, 100), note: trail.length ? null : 'No audit events for this record on this branch view (imported records carry no write events).', ...(pref ? { _patientRef: pref } : {}) };
    },
  },
];
