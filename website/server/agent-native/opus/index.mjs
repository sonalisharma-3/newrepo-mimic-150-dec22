// Agent-Native Hospital Layer: Streamable HTTP MCP server at /agent-native/mcp, a self-describing catalogue at
// /agent-native/info, and server-rendered images at /agent-native/render/<tool>. Mounted by one route line in
// server/index.mjs, after the platform's sign-in, patient-scope and insurer gates. Reads go straight to the versioned
// store (branch and as-of aware); writes go only through the platform's own routes with the caller's role.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRegistry } from './core/registry.mjs';
import { createData } from './core/data.mjs';
import { ToolError } from './core/util.mjs';
import { recordAction, LIVE_RUN_ID } from '../../lib/audit.mjs';
import { logRoleRefusal, INSURER_ROLES } from '../../lib/roles.mjs';
import { send } from '../../lib/http.mjs';
import { TOOL_MODULES } from './tools/index.mjs';

export const VERSION = '1.0.0';
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.resolve(HERE, '..', '..', '..', 'agent-native', 'opus');

const MOUNTED = new WeakMap();
/** The one entry point server/index.mjs calls. Memoised per store, so the hook stays one line. */
export function mountAgentNative({ store, fhir, routeApi }) {
  if (!MOUNTED.has(store)) MOUNTED.set(store, createAgentNative({ store, fhir, routeApi }));
  return MOUNTED.get(store);
}

export function buildRegistry() {
  const reg = createRegistry();
  for (const mod of TOOL_MODULES) for (const def of mod) reg.add(def);
  return reg;
}

export function createAgentNative({ store, fhir, routeApi }) {
  const registry = buildRegistry();
  const sessions = new Map(); // Mcp-Session-Id -> { createdAt, clientInfo, protocolVersion }

  /** Everything a tool needs, bound to one request: who, which branch, which time, data access and the platform's write path. */
  async function envFor(req, url, ctx) {
    const q = url.searchParams;
    const branch = q.get('branch') || q.get('_branch') || req.headers['x-branch'] || ctx.branch || 'main';
    if (branch !== 'main') await store.getBranch(branch).then((b) => { if (b.droppedAt) throw new ToolError(`Branch "${branch}" was dropped`, { code: 'gone', status: 410 }); });
    const headerRole = req.headers['x-role'] ? String(req.headers['x-role']) : null;
    const role = headerRole || q.get('role') || ctx.actor.role || 'unspecified';
    const userId = req.headers['x-user-id'] ? String(req.headers['x-user-id']) : (q.get('user') || role);
    const actor = { kind: 'human', id: `${userId}`.slice(0, 120), role };
    const asOf = q.get('_asOf') || q.get('asOf') || null;
    const why = ctx.why || null;
    const data = createData(store, { branch, asOf });
    const isolated = Boolean(store.isolatedRunId && req.experimentSession?.arm==='AHR' &&
      req.experimentSession.runId===store.isolatedRunId && branch==='main');
    const env = {
      store, fhir, branch, asOf, role, actor, why, data, registry, ctx: { ...ctx, actor, branch, asOf },
      forbidWrites: branch === 'main' && !isolated ? 'Writes from agent runs are refused on main. Reconnect with ?branch=<practice copy id> (the practice-copy branch).' : null,
      forbidClinical: INSURER_ROLES.includes(role) ? 'The insurer sees only what the hospital sent, in the Payer Portal; the agent-native clinical layer is for hospital staff.'
        : role === 'patient' ? 'Patients use the Patient Portal; the agent-native layer is for hospital staff.' : null,
      /** Call a platform route in-process with this caller's role, branch and audit trail. */
      async api(method, p, { body = null, query = {}, headers = {}, dry = false } = {}) {
        if (method !== 'GET' && branch === 'main' && !isolated) throw new ToolError('Refusing to write to main from an agent run.', { code: 'forbidden', status: 403 });
        const u = new URL(p, 'http://localhost');
        for (const [k, v] of Object.entries(query)) if (v != null) u.searchParams.set(k, String(v));
        u.searchParams.set('_branch', branch);
        if (dry) u.searchParams.set('dry', 'true');
        const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
        const fake = { method, headers: { ...h, 'x-role': role, 'x-user-id': actor.id }, url: `${u.pathname}${u.search}`, socket: {}, on() {} };
        const c = { ...ctx, actor, branch, asOf: null, area: p.startsWith('/fhir/') ? 'fhir' : 'api', why: h['x-reasoning'] || why || `agent-native ${method} ${u.pathname}`, idempotencyKey: h['idempotency-key'] || null, run: ctx.run, runId: ctx.runId };
        try {
          const out = await routeApi(fake, u, body, c);
          return { status: out.status, body: out.body, headers: out.headers || {} };
        } catch (err) {
          await logRoleRefusal(store, c, err, { method, path: u.pathname });
          return { status: err.status || 500, body: { error: err.message, code: err.code, ...(err.issues ? { issues: err.issues } : {}) } };
        }
      },
      /** One read TraceStep + AuditEvent per patient-scoped tool call, like the chart's own read log. */
      async auditRead(patientRef, toolName, args) {
        const safeArgs = Object.fromEntries(Object.entries(args || {}).filter(([, v]) => v == null || typeof v !== 'object').slice(0, 12));
        await store.transaction((tx) => recordAction(tx, {
          runId: ctx.runId ?? LIVE_RUN_ID, actor, kind: 'read', action: `agent-native.${toolName}`, args: safeArgs, why, branch, asOf,
          entityRef: patientRef, patientRef, audit: true, source: 'agent-native', description: `agent-native ${toolName} ${patientRef}`,
        }));
      },
      callTool: (name, args) => registry.call(name, args, env),
    };
    return env;
  }

  // ---------- MCP (JSON-RPC 2.0 over Streamable HTTP) ----------
  const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
  async function rpc(msg, env, sessionInfo) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid Request');
    const { id, method, params = {} } = msg;
    const isNote = id === undefined || method.startsWith('notifications/');
    try {
      switch (method) {
        case 'initialize': {
          const asked = params.protocolVersion; const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
          sessionInfo.init = { protocolVersion, clientInfo: params.clientInfo || null };
          return { jsonrpc: '2.0', id, result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, logging: {} },
            serverInfo: { name: 'hospital-agent-native', title: 'Agent-Native Hospital Layer', version: VERSION },
            instructions: INSTRUCTIONS(env),
          } };
        }
        case 'ping': return isNote ? null : { jsonrpc: '2.0', id, result: {} };
        case 'logging/setLevel': return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: registry.mcpList() } };
        case 'tools/call': {
          const name = params.name; const args = params.arguments || {};
          try {
            const out = await registry.call(name, args, env);
            const content = [{ type: 'text', text: JSON.stringify(out.result) }];
            for (const img of out.images) content.push({ type: 'image', data: Buffer.from(img.data).toString('base64'), mimeType: img.mime || 'image/png' });
            return { jsonrpc: '2.0', id, result: { content, structuredContent: out.result, isError: false, _meta: { tool: out.tool, ms: out.ms, approxTokens: out.tokens, branch: env.branch, role: env.role } } };
          } catch (err) {
            const e = toolErrorBody(err);
            if (e.code === 'unknown-tool') return rpcError(id, -32602, e.error, e);
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(e) }], structuredContent: e, isError: true } };
          }
        }
        case 'resources/list': return { jsonrpc: '2.0', id, result: { resources: RESOURCES.map(({ read, ...r }) => r) } };
        case 'resources/templates/list': return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
        case 'resources/read': {
          const r = RESOURCES.find((x) => x.uri === params.uri);
          if (!r) return rpcError(id, -32002, `Resource not found: ${params.uri}`);
          return { jsonrpc: '2.0', id, result: { contents: [{ uri: r.uri, mimeType: r.mimeType, text: await r.read(env) }] } };
        }
        case 'prompts/list': return { jsonrpc: '2.0', id, result: { prompts: PROMPTS.map(({ text, ...p }) => p) } };
        case 'prompts/get': {
          const p = PROMPTS.find((x) => x.name === params.name);
          if (!p) return rpcError(id, -32602, `Unknown prompt ${params.name}`);
          return { jsonrpc: '2.0', id, result: { description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text(params.arguments || {}) } }] } };
        }
        default:
          if (isNote) return null;
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      console.error(err);
      return isNote ? null : rpcError(id, -32603, err.message || 'Internal error');
    }
  }

  const RESOURCES = [
    { uri: 'agent-native://catalog', name: 'catalog', title: 'Tool catalogue', mimeType: 'application/json', description: 'Every tool with namespace, schema, root causes solved and an example call.', read: async () => JSON.stringify(info()) },
    { uri: 'agent-native://changelog', name: 'changelog', title: 'CHANGELOG-AGENT-NATIVE.md', mimeType: 'text/markdown', description: 'What the layer adds and why.', read: async () => readDoc('CHANGELOG-AGENT-NATIVE.md') },
    { uri: 'agent-native://context', name: 'context', title: 'Connection context', mimeType: 'application/json', description: 'Branch, role, clock and write rules for this connection.', read: async (env) => JSON.stringify((await env.callTool('agent_context', {})).result) },
  ];
  const PROMPTS = [
    { name: 'mar_audit', description: 'Audit every dose of a drug for one admission', arguments: [{ name: 'patient', required: true }, { name: 'drug', required: true }],
      text: (a) => `Use agent_batch to run patient_resolve(${a.patient}), encounter_list, meds_reconcile(drug="${a.drug}") and meds_dose_totals(drug="${a.drug}"). Report counts with record references and every discrepancy flag; do not infer doses that are not documented.` },
    { name: 'serial_imaging', description: 'Compare serial chest radiographs', arguments: [{ name: 'patient', required: true }],
      text: (a) => `Call imaging_studies(patient="${a.patient}"), then imaging_report_diff on the ordered study ids and imaging_compare_strip for the ones with pixels. Cite report ids for each change.` },
    { name: 'prior_auth', description: 'Check prior authorization and gather evidence', arguments: [{ name: 'patient', required: true }, { name: 'code', required: true }],
      text: (a) => `Call payer_coverage(patient="${a.patient}"), payer_pa_check(services=["${a.code}"]) and, if a policy applies, payer_evidence_map. Present supporting, contradicting and missing evidence; never decide coverage.` },
  ];

  function info() {
    const tools = registry.catalog();
    const namespaces = {};
    for (const t of tools) (namespaces[t.namespace] ||= []).push(t.name);
    return {
      name: 'Agent-Native Hospital Layer', version: VERSION, toolCount: tools.length,
      mcp: { endpoint: '/agent-native/mcp', transport: 'Streamable HTTP (POST JSON-RPC 2.0; JSON or SSE response by Accept header)', protocolVersions: PROTOCOL_VERSIONS },
      connection: {
        branch: 'Add ?branch=<practice copy id> (or ?_branch=) to the MCP URL. Every read and write uses that branch; writes are refused on main.',
        role: 'Send X-Role (or ?role=) and X-User-Id. Writes go through the platform routes and its role map; refusals name the roles that may.',
        asOf: 'Optional ?_asOf=<ISO> reads the record as it was recorded at that instant (read-only).',
        budget: 'Every tool takes "budget" (approx tokens). Lists report total/shown; trimmed arrays carry _truncated.',
        render: 'GET /agent-native/render/<tool>?<args> returns the first image a tool produces (PNG).',
      },
      namespaces, tools,
    };
  }
  function infoMarkdown() {
    const i = info(); const lines = [`# ${i.name} v${i.version}`, '', `${i.toolCount} tools. MCP: POST ${i.mcp.endpoint}.`, '', ...Object.entries(i.connection).map(([k, v]) => `- **${k}**: ${v}`), ''];
    for (const [ns, names] of Object.entries(i.namespaces)) {
      lines.push(`## ${ns}`, '');
      for (const n of names) { const t = i.tools.find((x) => x.name === n); lines.push(`### ${t.name}${t.write ? ' (write)' : ''}`, t.description, '', `- Root causes: ${t.rootCauses.join(', ') || '-'}; frictions: ${t.frictions.join(', ') || '-'}`, `- Inputs: ${Object.keys(t.inputSchema.properties).join(', ')}`, t.example ? `- Example: \`${JSON.stringify(t.example)}\`` : '', ''); }
    }
    return lines.join('\n');
  }
  const readDoc = (f) => { try { return fs.readFileSync(path.join(DOCS, f), 'utf8'); } catch { return `${f} not found`; } };

  async function readBody(req) {
    if (req._json) return req._json; // the platform may have read it already (patient-scope check)
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 4 * 1024 * 1024) throw new ToolError('Request too large', { status: 413 }); chunks.push(c); }
    if (!size) return null;
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { __parseError: true }; }
  }

  async function handle(req, res, url, ctx, cors = {}) {
    const p = url.pathname.replace(/\/+$/, '') || '/agent-native';
    try {
      if (p === '/agent-native' || p === '/agent-native/healthz') return send(res, 200, { ok: true, name: 'agent-native', version: VERSION, tools: registry.size, mcp: '/agent-native/mcp', info: '/agent-native/info' }, cors);
      if (p === '/agent-native/info') {
        if (url.searchParams.get('format') === 'md' || String(req.headers.accept || '').includes('text/markdown')) { res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', ...cors }); return res.end(infoMarkdown()); }
        return send(res, 200, info(), cors);
      }
      if (p === '/agent-native/changelog') { res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', ...cors }); return res.end(readDoc('CHANGELOG-AGENT-NATIVE.md')); }
      if (p.startsWith('/agent-native/render/')) {
        const name = decodeURIComponent(p.slice('/agent-native/render/'.length));
        const env = await envFor(req, url, ctx);
        let args = {};
        if (url.searchParams.get('args')) { try { args = JSON.parse(url.searchParams.get('args')); } catch { throw new ToolError('args must be JSON'); } }
        const tool = registry.resolve(name);
        if (!tool) throw new ToolError(`Unknown tool ${name}`, { status: 404 });
        for (const [k, v] of url.searchParams) if (!['args', 'branch', '_branch', 'role', 'user', '_asOf', 'asOf'].includes(k) && k in tool.inputSchema.properties) args[k] = v;
        const out = await registry.call(name, args, env);
        const img = out.images[0];
        if (!img) return send(res, 422, { error: `${name} produced no image for these arguments`, result: out.result }, cors);
        res.writeHead(200, { 'Content-Type': img.mime || 'image/png', 'Cache-Control': 'private, no-store', ...cors });
        return res.end(Buffer.from(img.data));
      }
      if (p === '/agent-native/mcp') {
        if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json', ...cors }); return res.end(JSON.stringify({ error: 'This server does not open a server-to-client stream; POST JSON-RPC messages instead.' })); }
        if (req.method === 'DELETE') { const sid = req.headers['mcp-session-id']; if (sid) sessions.delete(String(sid)); res.writeHead(204, cors); return res.end(); }
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST, DELETE', ...cors }); return res.end(); }
        const body = await readBody(req);
        if (!body || body.__parseError) return send(res, 400, rpcError(null, -32700, 'Parse error'), cors);
        const env = await envFor(req, url, ctx);
        let sid = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
        const sessionInfo = {};
        const batch = Array.isArray(body);
        const msgs = batch ? body : [body];
        if (!msgs.length) return send(res, 400, rpcError(null, -32600, 'Empty batch'), cors);
        const replies = (await Promise.all(msgs.map((m) => rpc(m, env, sessionInfo)))).filter(Boolean);
        const headers = { ...cors };
        if (sessionInfo.init) { sid = randomUUID(); sessions.set(sid, { createdAt: new Date().toISOString(), ...sessionInfo.init }); if (sessions.size > 5000) sessions.delete(sessions.keys().next().value); }
        if (sid) headers['Mcp-Session-Id'] = sid;
        const proto = sessionInfo.init?.protocolVersion || (sid && sessions.get(sid)?.protocolVersion) || req.headers['mcp-protocol-version'];
        if (proto) headers['MCP-Protocol-Version'] = String(proto);
        if (!replies.length) { res.writeHead(202, headers); return res.end(); }
        const payload = batch ? replies : replies[0];
        const accept = String(req.headers.accept || '');
        if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
          res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          for (const r of batch ? replies : [payload]) res.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
          return res.end();
        }
        return send(res, 200, payload, headers);
      }
      return send(res, 404, { error: `No agent-native route ${p}`, routes: ['/agent-native/mcp', '/agent-native/info', '/agent-native/render/<tool>', '/agent-native/changelog'] }, cors);
    } catch (err) {
      const e = toolErrorBody(err);
      return send(res, e.status || 500, e, cors);
    }
  }
  return { handle, registry, info, envFor };
}

export function toolErrorBody(err) {
  if (err instanceof ToolError) return { error: err.message, code: err.code, status: err.status, ...(err.hint ? { hint: err.hint } : {}), ...(err.details ? { details: err.details } : {}) };
  if (err?.status && err.status < 500) return { error: err.message, code: err.code || 'invalid', status: err.status };
  console.error(err);
  return { error: err?.message || 'Internal error', code: 'internal', status: 500 };
}

const INSTRUCTIONS = (env) => `Agent-native hospital tools over the live record (branch "${env.branch}", role "${env.role}").
Start with agent_recommend_tools (describe the task) or patient_resolve (any MRN / id). Use agent_batch to run independent reads in one round trip.
Times: every event has clinicalTime (when it happened; date-shifted years such as 2150 are normal) and recordedAt (when filed). "Latest" means the patient's own latest event, not today's date.
Missing data is reported as missing, never as negative. Write tools preview by default (commit:true to write), need ?branch=<practice copy> and a role that may write, and go through the platform's audited routes.`;
