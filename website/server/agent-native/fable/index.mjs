// Mount point of the agent-native layer. The platform's request handler calls handle() for every path under
// /agent-native, after it has established who is asking (session, role, patient scope). Nothing else is hooked.
//
//   POST /agent-native/mcp?branch=<id>            MCP (streamable HTTP)
//   GET  /agent-native/info | /info.json          what exists and how to call it
//   GET  /agent-native/changelog                  CHANGELOG-AGENT-NATIVE.md
//   POST /agent-native/tools/<name>?branch=<id>   one tool, arguments as the JSON body
//   GET  /agent-native/tools/<name>?...           read-only tools, arguments as query parameters (.png: the first image)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { makeContext } from './context.mjs';
import { handleHttp } from './mcp.mjs';
import { TOOLS, getTool, runTool, info, infoHtml } from './registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHANGELOG = path.join(HERE, '..', '..', '..', 'agent-native', 'fable', 'CHANGELOG-AGENT-NATIVE.md');
const ERROR_STATUS = { 'invalid-input': 400, 'invalid-request': 400, 'invalid-branch': 400, 'unknown-tool': 404, 'not-found': 404, 'patient-not-found': 404, 'not-permitted': 403, 'not-signed-in': 401, 'main-branch-write-refused': 409, conflict: 409, 'version-conflict': 412, locked: 423, 'result-too-large': 413, 'tool-failed': 500, 'platform-unreachable': 502 };
const instances = new WeakMap();

async function readBody(req, limit = 8 * 1024 * 1024) {
  if ('_json' in req) return { body: await req._json }; // the platform already read it (a patient's own-record check)
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) return { tooLarge: true }; chunks.push(c); }
  if (!size) return { body: null };
  try { return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }; } catch { return { parseError: true }; }
}
function reply(req, res, status, headers, body) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
  const head = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...headers };
  if (payload.length > 1400 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && /json|text/.test(String(head['Content-Type'] || ''))) { res.writeHead(status, { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }); return res.end(zlib.gzipSync(payload, { level: 1 })); }
  res.writeHead(status, head); return res.end(payload);
}
const json = (req, res, status, obj, cors) => reply(req, res, status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify(obj));

/** Query parameters as tool arguments: a value that reads as JSON (number, true/false, [..], {..}) is taken as JSON. */
function queryArgs(url) {
  const args = {};
  for (const [k, v] of url.searchParams) { if (['branch', '_branch', 'role'].includes(k)) continue; let x = v; if (/^(-?\d+(\.\d+)?|true|false|\[.*\]|\{.*\})$/s.test(v)) { try { x = JSON.parse(v); } catch { x = v; } } args[k] = k in args ? [].concat(args[k], x) : x; }
  return args;
}

export function agentNative(store) {
  if (instances.has(store)) return instances.get(store);
  const api = {
    async handle(req, res, url, cors = {}) {
      const p = url.pathname.replace(/\/+$/, '') || '/agent-native'; const method = req.method;
      const makeCtx = () => makeContext({ req, url, store });
      try {
        if (p === '/agent-native') { res.writeHead(302, { ...cors, Location: `/agent-native/info${url.search}` }); return res.end(); }
        if (p === '/agent-native/mcp') {
          const read = method === 'POST' ? await readBody(req) : {};
          if (read.tooLarge) return json(req, res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }, cors);
          const out = await handleHttp({ method, accept: String(req.headers.accept || ''), body: read.body, parseError: read.parseError, makeCtx });
          return reply(req, res, out.status, { ...cors, ...out.headers }, out.body);
        }
        if (p === '/agent-native/info' && method === 'GET') { const ctx = makeCtx(); return reply(req, res, 200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' }, infoHtml({ branch: ctx.branch })); }
        if (p === '/agent-native/info.json' && method === 'GET') return json(req, res, 200, info({ tool: url.searchParams.get('tool') || undefined, namespace: url.searchParams.get('namespace') || undefined, detail: url.searchParams.get('detail') || 'full' }), cors);
        if (p === '/agent-native/changelog' && method === 'GET') return reply(req, res, 200, { ...cors, 'Content-Type': 'text/markdown; charset=utf-8' }, fs.existsSync(CHANGELOG) ? fs.readFileSync(CHANGELOG) : 'No changelog file found.');
        if (p === '/agent-native/tools' && method === 'GET') return json(req, res, 200, info({ detail: 'index' }), cors);
        const m = /^\/agent-native\/tools\/([a-z_]+)(\.png)?$/.exec(p);
        if (m) {
          const tool = getTool(m[1]); const wantPng = Boolean(m[2]);
          if (!tool) return json(req, res, 404, { error: { code: 'unknown-tool', message: `There is no tool named "${m[1]}".`, details: { tools: TOOLS.map((t) => t.name) } } }, cors);
          if (method !== 'POST' && !(method === 'GET' && tool.readOnly)) return json(req, res, 405, { error: { code: 'not-allowed', message: tool.readOnly ? 'Use GET with query parameters or POST with a JSON body.' : `${tool.name} writes: call it with POST and a JSON body.` } }, { ...cors, Allow: tool.readOnly ? 'GET, POST' : 'POST' });
          let args;
          if (method === 'POST') { const read = await readBody(req); if (read.parseError) return json(req, res, 400, { error: { code: 'invalid-request', message: 'The body is not valid JSON.' } }, cors); if (read.tooLarge) return json(req, res, 413, { error: { code: 'too-large', message: 'Request body too large' } }, cors); args = { ...queryArgs(url), ...(read.body || {}) }; } else args = queryArgs(url);
          const { ok, result, images } = await runTool(tool.name, args, makeCtx());
          const status = ok ? 200 : ERROR_STATUS[result.error.code] || 400;
          if (wantPng && ok) { if (!images.length) return json(req, res, 404, { error: { code: 'no-image', message: `${tool.name} returned no image for these arguments.` }, result }, cors); return reply(req, res, 200, { ...cors, 'Content-Type': 'image/png' }, Buffer.from(images[0].png)); }
          return json(req, res, status, images.length ? { ...result, png_images: images.map((im) => ({ caption: im.caption || null, mime_type: 'image/png', base64: Buffer.from(im.png).toString('base64') })) } : result, cors);
        }
        return json(req, res, 404, { error: { code: 'not-found', message: `Nothing is served at ${p}. See /agent-native/info.` } }, cors);
      } catch (err) {
        const code = err.code && typeof err.code === 'string' ? err.code : 'tool-failed';
        return json(req, res, ERROR_STATUS[code] || 500, { error: { code, message: err.message } }, cors);
      }
    },
  };
  instances.set(store, api); return api;
}
