import { readJson, send } from '../../lib/http.mjs';
import { permissionFor } from '../../lib/roles.mjs';
import { manifest, registry, validate } from './registry.mjs';
import { inspect, measure, query } from './records.mjs';
import { workspace } from './workspace.mjs';
import { write } from './write.mjs';
import { plain, requireThat, timestamp } from './common.mjs';

const methods = {
  'records.query': query,
  'records.inspect': inspect,
  'records.measure': measure,
  'workspace.read': workspace,
  'records.write': write,
};
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const info = { name: 'hospital-agent-native', version: '1.0.0' };

export async function handleAgent(req, res, url, cors, env) {
  const respond = (status, data, headers) => send(res, status, data, { ...cors, ...headers });
  if (req.headers.origin) {
    let origin;
    try {
      origin = new URL(req.headers.origin);
    } catch {
      return respond(403, { error: 'Invalid origin' });
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && origin.host === req.headers.host;
    if (
      !['http:', 'https:'].includes(origin.protocol) ||
      origin.origin !== req.headers.origin ||
      !(local || env.allowed.has(origin.origin) || env.publicOrigins.has(origin.origin))
    )
      return respond(403, { error: 'Untrusted agent endpoint origin' });
  }
  if (url.pathname === '/agent-native/info') {
    if (req.method !== 'GET') return respond(405, null, { Allow: 'GET' });
    return respond(200, manifest);
  }
  if (url.pathname !== '/agent-native/mcp') return respond(404, { error: 'Unknown agent route' });
  if (req.method !== 'POST') return respond(405, null, { Allow: 'POST' });
  let id = null;
  const error = (status, code, message) => respond(status, { jsonrpc: '2.0', id, error: { code, message } });
  const version = req.headers['mcp-protocol-version'];
  if (version && !versions.includes(version)) return error(400, -32600, 'Unsupported MCP protocol version');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return error(415, -32600, 'Use application/json');
  let rpc;
  try {
    rpc = await readJson(req, { limit: 1024 * 1024 });
  } catch (e) {
    return error(e.status || 400, -32700, 'Invalid or oversized JSON message');
  }
  if (!plain(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string')
    return error(400, -32600, 'Invalid JSON-RPC request');
  if (!Object.hasOwn(rpc, 'id'))
    return rpc.method.startsWith('notifications/') ? respond(202, null) : error(400, -32600, 'Request id required');
  if (typeof rpc.id !== 'string' && !Number.isSafeInteger(rpc.id)) return error(400, -32600, 'Invalid request id');
  id = rpc.id;
  const ok = (result) => respond(200, { jsonrpc: '2.0', id, result });
  if (rpc.method === 'initialize') {
    if (typeof rpc.params?.protocolVersion !== 'string') return error(200, -32602, 'protocolVersion required');
    return ok({
      protocolVersion: versions.includes(rpc.params.protocolVersion) ? rpc.params.protocolVersion : versions[0],
      capabilities: { tools: {} },
      serverInfo: info,
      instructions: 'Use hospital.info for source views, snapshot semantics and example calls.',
    });
  }
  if (rpc.method === 'ping') return ok({});
  if (rpc.method === 'tools/list')
    return ok({
      tools: registry.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
        annotations: { readOnlyHint: name !== 'records.write' },
      })),
    });
  if (rpc.method !== 'tools/call') return error(200, -32601, 'Unknown method');
  const name = rpc.params?.name,
    tool = registry.find((t) => t.name === name);
  if (!tool) return error(200, -32602, 'Unknown tool');
  const args = rpc.params.arguments === undefined ? {} : rpc.params.arguments;
  try {
    validate(tool.inputSchema, args);
  } catch (e) {
    return error(200, -32602, e.message);
  }
  try {
    let data;
    if (name === 'hospital.info') data = manifest;
    else {
      const ctx = env.ctx;
      const branches = ['branch', '_branch'].flatMap((k) => url.searchParams.getAll(k));
      requireThat(
        new Set(branches).size <= 1 && branches.every((b) => /^[A-Za-z0-9._-]{1,160}$/.test(b)),
        'Ambiguous or invalid branch'
      );
      ctx.branch = branches[0] || 'main';
      const branch = await env.store.getBranch(ctx.branch);
      requireThat(!branch.droppedAt, 'Practice branch has been retired', 410);
      const snapshots = [...url.searchParams.getAll('_asOf'), ...(args.asOf ? [args.asOf] : [])].map(timestamp);
      requireThat(new Set(snapshots).size <= 1, 'Conflicting record snapshots');
      ctx.asOf = snapshots[0] || (name === 'records.write' ? null : env.store.now());
      const perm = permissionFor(ctx.actor.role);
      requireThat(perm, 'Supply a recognized platform role or session', 403);
      if (name.startsWith('records.'))
        requireThat(
          perm.apps.includes('ehr') || perm.id === 'patient',
          'Chart access is unavailable for this role',
          403
        );
      const result = await methods[name](args, { ...env, req, perm });
      data = { branch: ctx.branch, asOf: ctx.asOf, ...result };
    }
    const image = data.image;
    if (image) delete data.image;
    return ok({
      structuredContent: data,
      content: [{ type: 'text', text: JSON.stringify(data) }, ...(image ? [image] : [])],
    });
  } catch (e) {
    if (!e.status || e.status >= 500) console.error('agent-native', name, e.name, e.code || 'source-failure');
    const data = {
      status: e.status || 500,
      message: e.status && e.status < 500 ? e.message : 'Platform source failed. No complete result is available.',
      ...(e.outcome ? { outcome: e.outcome } : {}),
    };
    return ok({ isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
  }
}
