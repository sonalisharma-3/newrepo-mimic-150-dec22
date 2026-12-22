import { checkPatient, getRecord, types } from './access.mjs';
import { digest, refPattern, requireThat, source } from './common.mjs';
import { mentions } from '../../lib/patient-scope.mjs';

export const writable = ['DocumentReference', 'Communication', 'Task'];

async function validateLinks(doc, patient, env) {
  requireThat(!mentions(doc, patient).other, 'Resource refers to another patient', 409);
  const links = new Set();
  function visit(o) {
    if (!o || typeof o !== 'object') return;
    if (Object.hasOwn(o, 'reference')) links.add(o.reference);
    for (const v of Object.values(o)) if (typeof v === 'object') visit(v);
  }
  visit(doc);
  for (const ref of links) {
    const m = typeof ref === 'string' && new RegExp(refPattern).exec(ref);
    requireThat(m && types.includes(m[1]), 'Use local clinical resource references');
    const linked = await env.store.get(m[1], m[2], env.ctx);
    requireThat(
      linked && (!linked._patient || linked._patient === 'Patient/' + patient),
      'Referenced record unavailable for this patient',
      409
    );
  }
}
export async function write(a, env) {
  const { ctx, perm } = env;
  requireThat(ctx.branch !== 'main' && !ctx.asOf, 'Writes require a current practice branch', 409);
  requireThat(perm.apps.includes('ehr') && perm.id !== 'patient', 'Staff EHR session required', 403);
  const branch = await env.store.getBranch(ctx.branch);
  requireThat(branch.kind === 'sandbox' && !branch.droppedAt, 'A live sandbox is required', 409);
  await checkPatient(a.patient, env);
  const doc = a.resource,
    type = doc.resourceType;
  requireThat(writable.includes(type), 'Supported write types: ' + writable.join(', '));
  requireThat(
    doc[type === 'Task' ? 'for' : 'subject']?.reference === 'Patient/' + a.patient,
    'Resource must explicitly identify the same patient'
  );
  requireThat(
    typeof doc.status === 'string' && (type !== 'DocumentReference' || typeof doc.docStatus === 'string'),
    'Specify the intended resource and document status'
  );
  requireThat(!Object.keys(doc).some((k) => k.startsWith('_')), 'Server-owned fields are not write inputs');
  requireThat(
    !doc.meta?.versionId || doc.meta.versionId === a.expectedVersion,
    'Resource version disagrees with expectedVersion',
    409
  );
  const key = digest([ctx.branch, ctx.actor.id, ctx.actor.role, type, a.patient, a.requestKey]);
  const create = a.expectedVersion === '0';
  requireThat(
    create ? !doc.id : /^[A-Za-z0-9.-]{1,64}$/.test(doc.id || '') && !['.', '..'].includes(doc.id),
    'Omit id for create, supply id for update'
  );
  const id = create ? 'agent-' + key.slice(0, 48) : doc.id;
  if (!create) {
    const prior = await getRecord(type + '/' + id, env, a.patient);
    requireThat(!prior._lock, 'Record has a workflow lock', 423);
  }
  await validateLinks(doc, a.patient, env);
  const evidence = [];
  for (const item of a.evidence || []) {
    const r = await getRecord(item.ref, env, a.patient);
    requireThat(r.meta.versionId === item.version, 'Evidence has changed. Review the current version.', 409);
    evidence.push(item.ref + '@' + item.version);
  }
  const why = ['agent-native', a.reason, ...evidence].join(' | ');
  const url = new URL('/fhir/R4/' + type + '/' + id, 'http://localhost');
  url.searchParams.set('_branch', ctx.branch);
  if (a.mode === 'preview') url.searchParams.set('dry', 'true');
  const req = { method: 'PUT', headers: { 'if-match': 'W/"' + a.expectedVersion + '"' } };
  const out = await env.routeApi(req, url, doc, {
    ...ctx,
    area: 'fhir',
    why,
    idempotencyKey: a.mode === 'commit' ? digest([key, doc, a.expectedVersion, why]) : null,
  });
  if (out.status >= 400) {
    const error = new Error(out.body?.issue?.[0]?.diagnostics || 'Write rejected');
    error.status = out.status;
    error.outcome = out.body;
    throw error;
  }
  const saved = out.body.wouldWrite || out.body;
  return {
    mode: a.mode,
    patient: a.patient,
    evidence,
    status: out.status,
    recordStatus: saved.status,
    docStatus: saved.docStatus,
    ...(create ? {} : { previousVersion: a.expectedVersion }),
    [a.mode === 'preview' ? 'proposed' : 'saved']: source(saved, ctx),
  };
}
