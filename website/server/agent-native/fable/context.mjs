// The one door from the agent-native layer into the platform.
//
// Every read and every write is an HTTP request to the platform's own routes on this same server, carrying the caller's
// identity (session cookie, role, user id) and the branch. So the permission map, consent filtering, insurer and
// patient scoping, state machines, safety alerts, the audit trail and the block on main all apply exactly as they do
// for the human screens. This file never writes to the store. It reads two pieces of metadata from it directly: the
// change mark (a sequence number, used to know when a cached chart is stale) and the branch row (kind, fork time).
import { ToolError, refOf } from './util.mjs';

const FORWARD = ['cookie', 'authorization', 'x-experiment-token', 'x-role', 'x-user-id', 'x-break-glass', 'x-gateway-key'];
// Types whose writes make a cached chart stale. Trace steps and audit events are left out: every read writes those.
const CHART_TYPES = ['Patient', 'Observation', 'MedicationAdministration', 'MedicationRequest', 'MedicationDispense', 'MedicationStatement', 'Condition', 'Procedure', 'DiagnosticReport', 'ImagingStudy', 'Encounter', 'DocumentReference', 'Communication', 'Appointment', 'ServiceRequest', 'Task', 'AllergyIntolerance', 'Specimen', 'Immunization', 'CarePlan', 'Goal'];
const STATUS_CODE = { 400: 'invalid-request', 401: 'not-signed-in', 403: 'not-permitted', 404: 'not-found', 405: 'not-allowed', 409: 'conflict', 410: 'branch-dropped', 412: 'version-conflict', 413: 'too-large', 422: 'invalid-content', 423: 'locked', 429: 'rate-limited' };

const shared = new Map(); // key -> { at, value }: small look-up tables (locations, catalogue, medication dictionary)
const charts = new Map();  // key -> { mark, chart }: whole charts, newest last
const patients = new Map(); // key -> { at, value }
const MAX_CHARTS = 4;
export function clearCaches() { shared.clear(); charts.clear(); patients.clear(); }

export const mrnOf = (p) => p?.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ?? p?.identifier?.find((i) => /mrn/i.test(i.system || ''))?.value ?? p?.identifier?.find((i) => !i.system && !i.type && i.value)?.value ?? null;
export const platformMessage = (body) => { if (!body) return null; if (typeof body === 'string') return body.slice(0, 500); if (body.resourceType === 'OperationOutcome') return (body.issue || []).map((i) => i.diagnostics || i.details?.text).filter(Boolean).join(' ') || 'Refused'; return body.error || body.message || null; };

function selfBase(req) {
  let host = req.socket.localAddress || '127.0.0.1'; if (host.startsWith('::ffff:')) host = host.slice(7); if (host === '::' || host === '0.0.0.0') host = '127.0.0.1';
  return `http://${host.includes(':') ? `[${host}]` : host}:${req.socket.localPort}`;
}

/** Builds the per-request context a tool handler receives. */
export function makeContext({ req, url, store, env = process.env }) {
  const branch = url.searchParams.get('branch') || url.searchParams.get('_branch') || String(req.headers['x-branch'] || '') || 'main';
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(branch)) throw new ToolError('invalid-branch', `"${branch}" is not a branch id`);
  // "Try as" (demo) mode trusts the role a client names in X-Role. A client that cannot set headers may name it in ?role=.
  // With a real sign-in the platform replaces this header from the session, so the query can never raise anyone's rights.
  if (!req.headers['x-role'] && url.searchParams.get('role') && !req.person) req.headers['x-role'] = String(url.searchParams.get('role')).slice(0, 64);
  const role = String(req.headers['x-role'] || 'unspecified'); const userId = String(req.headers['x-user-id'] || role);
  const base = selfBase(req); const headers = {};
  for (const h of FORWARD) if (req.headers[h]) headers[h] = String(req.headers[h]);
  const who = `${branch}|${role}|${userId}`;
  const ctx = { branch, role, userId, store, env, tool: null, reason: null, calls: 0 };

  /** One request to the platform. Returns { status, body, headers }. Never throws on an HTTP error status. */
  ctx.call = async (method, path, { params = {}, body, extraHeaders = {}, binary = false } = {}) => {
    const u = new URL(path, base);
    for (const [k, v] of Object.entries(params)) { if (v == null || v === '') continue; if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, String(x)); else u.searchParams.set(k, String(v)); }
    if (!u.searchParams.has('_branch')) u.searchParams.set('_branch', branch);
    const why = `agent-native ${ctx.tool || ''}${ctx.reason ? `: ${ctx.reason}` : ''}`.trim();
    const h = { ...headers, 'x-reasoning': encodeURIComponent(why.slice(0, 600)), ...extraHeaders };
    if (body !== undefined) h['content-type'] = 'application/json';
    ctx.calls += 1;
    let res; try { res = await fetch(u, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }); } catch (err) { throw new ToolError('platform-unreachable', `The platform did not answer ${method} ${u.pathname}: ${err.message}`); }
    const type = res.headers.get('content-type') || '';
    let out;
    if (binary && res.status < 400) out = new Uint8Array(await res.arrayBuffer());
    else { const text = await res.text(); if (/json/.test(type)) { try { out = JSON.parse(text); } catch { out = text; } } else out = text; }
    return { status: res.status, body: out, headers: res.headers, path: `${u.pathname}${u.search}` };
  };
  /** A request that must succeed; a refusal becomes a ToolError that keeps the platform's own words. */
  ctx.need = async (method, path, opts = {}) => {
    const r = await ctx.call(method, path, opts);
    if (r.status >= 400) {
      const msg = platformMessage(r.body) || `HTTP ${r.status}`;
      throw new ToolError(STATUS_CODE[r.status] || `http-${r.status}`, `${method} ${r.path.split('?')[0]} was refused by the platform (${r.status}): ${msg}`, { status: r.status, role, branch, issues: r.body?.issues || r.body?.issue || null });
    }
    return r.body;
  };
  ctx.get = (path, params) => ctx.need('GET', path, { params });
  ctx.post = (path, body, opts = {}) => ctx.need('POST', path, { body: body ?? {}, ...opts });

  /** A FHIR search, with the truth about whether everything came back. Returns { rows, total, truncated }. */
  ctx.search = async (type, params = {}) => {
    const b = await ctx.get(`/fhir/R4/${type}`, { _count: 2000, ...params });
    const rows = (b.entry || []).map((e) => e.resource);
    return { rows, total: b.total ?? rows.length, truncated: (b.total ?? rows.length) > rows.length };
  };
  ctx.read = async (ref) => { const [type, id] = String(ref).split('/'); if (!type || !id) throw new ToolError('invalid-input', `"${ref}" is not a record reference of the form Type/id`); return ctx.get(`/fhir/R4/${type}/${encodeURIComponent(id)}`); };

  /** A table kept for a few minutes per branch (not per patient): the catalogue, locations, the medication dictionary. */
  ctx.shared = async (name, ttlMs, load) => {
    const key = `${who}|${name}`; const hit = shared.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await load(); if (shared.size > 200) shared.clear(); shared.set(key, { at: Date.now(), value }); return value;
  };

  /**
   * Accepts a Patient id, "Patient/<id>" or a medical record number. Returns { id, mrn, patient }.
   * An MRN that matches nobody, or more than one patient, is an error that says so: the first match is never assumed.
   */
  ctx.patient = async (input) => {
    const raw = String(input ?? '').trim(); if (!raw) throw new ToolError('invalid-input', 'A patient is required: give the Patient id or the medical record number (MRN).');
    const key = `${who}|${raw}`; const hit = patients.get(key); if (hit && Date.now() - hit.at < 300e3) return hit.value;
    const id = raw.startsWith('Patient/') ? raw.slice(8) : raw; let patient = null;
    if (/^[A-Za-z0-9\-.]{8,64}$/.test(id) && (id.includes('-') || raw.startsWith('Patient/'))) { const r = await ctx.call('GET', `/fhir/R4/Patient/${encodeURIComponent(id)}`); if (r.status === 200) patient = r.body; else if (r.status !== 404) throw new ToolError(STATUS_CODE[r.status] || 'refused', `Reading the patient was refused (${r.status}): ${platformMessage(r.body)}`); }
    if (!patient) {
      const { rows } = await ctx.search('Patient', { identifier: raw });
      if (rows.length > 1) throw new ToolError('ambiguous-patient', `${rows.length} patients carry the identifier "${raw}". Use the Patient id.`, { candidates: rows.map((p) => ({ id: p.id, mrn: mrnOf(p), birthDate: p.birthDate ?? null })) });
      if (!rows.length) throw new ToolError('patient-not-found', `No patient has the id or MRN "${raw}" on branch "${branch}". Use patient_find to search.`);
      patient = rows[0];
    }
    const value = { id: patient.id, mrn: mrnOf(patient), patient }; if (patients.size > 500) patients.clear(); patients.set(key, { at: Date.now(), value }); return value;
  };

  /**
   * The whole chart of one patient, read through Patient/$everything (complete: no page limit, logged as a chart open).
   * Kept until any clinical record changes. Returns { patient, all, of(type), byRef, loadedAt }.
   */
  ctx.chart = async (patientId) => {
    const key = `${who}|${patientId}`; const mark = await store.changeMark(CHART_TYPES);
    const hit = charts.get(key); if (hit && hit.mark === mark) { charts.delete(key); charts.set(key, hit); return hit.chart; }
    const b = await ctx.get(`/fhir/R4/Patient/${encodeURIComponent(patientId)}/$everything`);
    const all = (b.entry || []).map((e) => e.resource); const types = new Map(); const byRef = new Map();
    for (const r of all) { if (!types.has(r.resourceType)) types.set(r.resourceType, []); types.get(r.resourceType).push(r); byRef.set(refOf(r), r); }
    const chart = { patient: all.find((r) => r.resourceType === 'Patient' && r.id === patientId) || null, all, of: (t) => types.get(t) || [], types: [...types.keys()], byRef, loadedAt: new Date().toISOString() };
    charts.set(key, { mark, chart }); while (charts.size > MAX_CHARTS) charts.delete(charts.keys().next().value);
    return chart;
  };

  /** Location id -> { name, kind, parent }. */
  ctx.locations = () => ctx.shared('locations', 600e3, async () => { const { rows } = await ctx.search('Location'); return new Map(rows.map((l) => [l.id, { name: l.name || l.alias?.[0] || l.id, kind: l.physicalType?.coding?.[0]?.display || null, parent: l.partOf?.display || null }])); });
  ctx.catalog = () => ctx.shared('catalog', 600e3, () => ctx.get('/api/catalog'));

  /** Branch facts from the branch table: { id, kind, parentBranch, forkedAt, careCap, droppedAt }. */
  ctx.branchInfo = async () => { try { return await store.getBranch(branch); } catch (err) { throw new ToolError(err.status === 404 ? 'unknown-branch' : 'branch-error', `Branch "${branch}": ${err.message}. Nothing was read from or written to main instead.`); } };
  /** Refuses a write on main. A run works on its practice copy. */
  ctx.assertWritable = () => { if (branch === 'main' && env.AGENT_NATIVE_ALLOW_MAIN_WRITES !== '1') throw new ToolError('main-branch-write-refused', 'This connection is on branch "main". The agent-native layer does not write to main: connect with ?branch=<your practice copy> on the URL.'); };
  ctx.invalidate = () => { for (const k of [...charts.keys()]) if (k.startsWith(`${branch}|`)) charts.delete(k); for (const k of [...shared.keys()]) if (k.startsWith(`${branch}|`) && !/\|(catalog|locations|medication-dictionary)$/.test(k)) shared.delete(k); };
  return ctx;
}
