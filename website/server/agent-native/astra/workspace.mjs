import { renderFrame } from './frame.mjs';
import { gate, scopeBody } from '../../lib/patient-scope.mjs';
import { checkPatient, getRecord } from './access.mjs';
import { atPath, brief, page, project, requireThat, source, timestamp } from './common.mjs';

// Every path is defined here. A client supplies identifiers, never an upstream URL or method.
export const views = {
  catalog: ['ehr', '/api/catalog'],
  study: ['pacs', '/api/pacs/studies/{id}', 'ImagingStudy'],
  frame: ['pacs', '/dicom-web/wado', 'ImagingStudy'],
  movements: ['beds', '/api/beds/movements/{id}', 'Encounter'],
  pathologyCase: ['pathology', '/api/pathology/cases/{id}', 'Specimen'],
  slideInfo: ['pathology', '/pathology/slides/{id}/info', 'ImagingStudy'],
  slideTile: ['pathology', '/pathology/slides/{id}/tiles/{level}/{x}_{y}.jpg', 'ImagingStudy'],
  slideAnnotations: ['pathology', '/api/pathology/slides/{id}/annotations', 'ImagingStudy'],
  ecgs: ['ecg', '/api/ecg?patient={patient}'],
  ecg: ['ecg', '/api/ecg/{id}', 'Observation'],
  medicationReview: ['pharmacy', '/api/pharmacy/orders/{id}/review', 'MedicationRequest'],
  specimen: ['lab', '/api/lab/specimens/{id}', 'Specimen'],
  mar: ['mar', '/api/nursing/mar?patient={patient}'],
  monitoring: ['monitoring', '/api/rpm/patients/{patient}'],
  coverage: ['billing', '/api/ins/coverage/{patient}'],
  plans: ['policy', '/api/ins/plans'],
  policies: ['policy', '/api/ins/policies'],
  requirement: ['billing', '/api/ins/auth/need'],
  authorizations: ['billing', '/api/ins/auth?patient={patient}'],
  authorization: ['billing', '/api/ins/auth/{id}'],
  claims: ['billing', '/api/ins/claims?patient={patient}'],
  claim: ['billing', '/api/ins/claims/{id}'],
  payerClaims: ['payer', '/api/ins/payer/queue?queue=claims&all=1'],
  payerClaim: ['payer', '/api/ins/payer/claims/{id}'],
  payerQueue: ['payer', '/api/ins/payer/queue?all=1'],
  payerCase: ['payer', '/api/ins/payer/cases/{id}'],
  portalInsurance: ['portal', '/api/ins/my?patient={patient}'],
};

function allow(area, perm) {
  if (area === 'portal') return perm.id === 'patient';
  if (perm.id === 'patient') return false;
  if (area === 'policy') return perm.apps.includes('payer') || perm.nav.includes('billing');
  if (area === 'billing') return perm.nav.includes('billing') || perm.chartTabs.includes('coverage');
  if (['ecg', 'mar'].includes(area)) return perm.chartTabs.includes(area);
  return perm.apps.includes(area);
}
function scrub(v) {
  if (!v || typeof v !== 'object') return;
  for (const key of Object.keys(v)) {
    if (key.startsWith('_')) delete v[key];
    else scrub(v[key]);
  }
}
export async function workspace(a, env) {
  const { ctx, perm } = env;
  if (a.serviceDate) timestamp(a.serviceDate + 'T00:00:00Z');
  const [area, template, recordType] = views[a.view];
  requireThat(allow(area, perm), 'View unavailable for this role', 403);
  const wantsPatient =
    !!recordType || template.includes('{patient}') || ['authorization', 'claim', 'requirement'].includes(a.view);
  requireThat(
    wantsPatient === Boolean(a.patient),
    wantsPatient ? 'Supply the exact patient id.' : 'This view has no patient filter.'
  );
  if (a.patient) await checkPatient(a.patient, env);
  let record;
  if (recordType) {
    requireThat(a.id, 'Supply the source record id');
    record = await getRecord(recordType + '/' + a.id, env, a.patient);
  }
  const allowedArgs = new Set(
    ['view', 'path', 'offset', 'limit', 'term', 'asOf', ...template.matchAll(/\{(\w+)\}/g)].map((x) =>
      typeof x === 'string' ? x : x[1]
    )
  );
  if (wantsPatient) allowedArgs.add('patient');
  if (a.view === 'frame')
    for (const k of ['id', 'series', 'instance', 'frame', 'center', 'width']) allowedArgs.add(k);
  if (['coverage', 'requirement'].includes(a.view)) allowedArgs.add('serviceDate');
  if (a.view === 'requirement') for (const k of ['services', 'setting', 'urgency']) allowedArgs.add(k);
  if (a.view === 'policies') allowedArgs.add('code');
  for (const k of Object.keys(a)) requireThat(allowedArgs.has(k), k + ' is unsupported for ' + a.view);

  if (['frame', 'slideTile'].includes(a.view)) {
    for (const k of ['path', 'term', 'offset', 'limit'])
      requireThat(a[k] === undefined, k + ' cannot select part of an image');
  }
  if (a.view === 'frame') return renderFrame(a, record, ctx);
  const path = template.replace(/\{(\w+)\}/g, (_, k) => {
    requireThat(a[k] !== undefined && !['.', '..'].includes(a[k]), 'Supply a valid ' + k);
    return encodeURIComponent(a[k]);
  });
  const url = new URL(path, 'http://localhost');
  url.searchParams.set('_branch', ctx.branch);
  url.searchParams.set('_asOf', ctx.asOf);
  if (a.code) url.searchParams.set('code', a.code);
  if (a.serviceDate && a.view === 'coverage') url.searchParams.set('date', a.serviceDate);

  const req = { method: 'GET', person: env.req.person, headers: env.req.headers };
  const provenance = {
    method: 'GET',
    href: url.pathname + url.search,
    ...(record ? { record: source(record, ctx) } : {}),
  };
  let body, coverage;
  if (a.view === 'requirement') {
    requireThat(
      a.services?.length && a.serviceDate && a.setting && a.urgency,
      'Supply service codes, serviceDate, setting and urgency for the platform CRD check'
    );
    const coverageUrl = new URL('/api/ins/coverage/' + encodeURIComponent(a.patient), url);
    coverageUrl.search = url.search;
    coverageUrl.searchParams.set('date', a.serviceDate);
    const response = await env.routeApi(req, coverageUrl, null, ctx);
    requireThat(
      response.status === 200 && Array.isArray(response.body.coverage),
      'Coverage source unavailable',
      502
    );
    coverage = response.body.coverage;
    provenance.coverage = coverageUrl.pathname + coverageUrl.search;
    if (coverage.length > 1 && coverage[0].order === coverage[1].order)
      return {
        source: provenance.coverage,
        serviceDate: a.serviceDate,
        needed: null,
        state: 'Multiple active coverage records share first priority. Resolve coordination of benefits.',
        coverageIds: coverage.map((c) => c.id),
      };
    if (!coverage.length)
      return {
        source: provenance.coverage,
        serviceDate: a.serviceDate,
        needed: null,
        state: 'Coverage not documented for the service date.',
      };
    body = {
      patient: a.patient,
      services: a.services.map((code) => ({ code })),
      setting: a.setting,
      urgency: a.urgency,
      serviceDate: a.serviceDate,
    };
    req.method = 'POST';
    Object.assign(provenance, { method: req.method, body, coverageIds: coverage.map((c) => c.id) });
  }
  if (perm.id === 'patient') await gate({ req, url, body, pid: req.person.patientId, store: env.store });
  if (a.view === 'slideInfo')
    requireThat(
      ctx.branch !== 'main',
      'Opening slide metadata records an audit event. Supply a practice branch.',
      409
    );
  const out = path.startsWith('/pathology/')
    ? await env.slideRoutes.handle(req, url, ctx)
    : await env.routeApi(req, url, body, ctx);
  requireThat(out.status < 400, out.body?.error || 'Platform view unavailable', out.status);
  if (out.raw) {
    requireThat(out.raw.length <= 4 * 1024 * 1024, 'Tile exceeds image response limit', 413);
    return {
      source: provenance,
      bytes: out.raw.length,
      image: { type: 'image', mimeType: 'image/jpeg', data: Buffer.from(out.raw).toString('base64') },
    };
  }
  let result = structuredClone(out.body);
  if (['authorization', 'claim'].includes(a.view))
    requireThat(result.patient === a.patient, 'Case unavailable for this patient', 404);
  if (perm.id === 'patient') {
    const scoped = scopeBody(result, req.person.patientId);
    requireThat(!scoped.refused, 'Portal view unavailable', 403);
    result = scoped.body;
  }
  if (['ecg', 'study'].includes(a.view)) {
    const ref = record.resourceType + '/' + record.id;
    const field = a.view === 'ecg' ? 'result' : 'imagingStudy';
    const reports = await env.store.query(
      'DiagnosticReport',
      { patient: 'Patient/' + a.patient, where: (r) => r[field]?.some((link) => link.reference === ref) },
      ctx
    );
    provenance.linkedReports = reports.map((r) => ({
      ...source(r, ctx),
      status: r.status,
      recorded: r.meta?.lastUpdated,
    }));
  }
  if (a.view === 'requirement') {
    const sources = new URLSearchParams({ _branch: ctx.branch, _asOf: ctx.asOf });
    if (result.plan) provenance.plan = { id: result.plan, href: '/api/ins/plans?' + sources };
    if (result.policy?.id) {
      sources.set('version', result.policy.version);
      provenance.policy = {
        id: result.policy.id,
        version: result.policy.version,
        href: '/api/ins/policies/' + encodeURIComponent(result.policy.id) + '?' + sources,
      };
    }
  }
  scrub(result);
  const context = {};
  if (a.view === 'coverage') {
    context.coverageState = result.coverage?.length ? 'documented' : 'not documented for lookup date';
    context.dateBasis = { coverage: a.serviceDate || 'platform current day', card: 'platform current day' };
  }
  if (a.view === 'catalog') context.verified = result.verified;
  const pointer = a.path || '';
  if (a.term) {
    const rows = atPath(result, pointer);
    requireThat(Array.isArray(rows), 'Select an array by JSON pointer before filtering its entries');
    const hits = [];
    rows.forEach((v, i) => {
      if (JSON.stringify(v).toLowerCase().includes(a.term.toLowerCase()))
        hits.push({ path: pointer + '/' + i, value: brief(v) });
    });
    return {
      source: provenance,
      term: a.term,
      sourceTotal: rows.length,
      ...page(hits, a.offset, a.limit),
      ...context,
    };
  }
  return { source: provenance, ...context, field: project(result, pointer, a.offset, a.limit) };
}
