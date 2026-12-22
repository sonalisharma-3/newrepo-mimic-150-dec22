// Model Context Protocol over streamable HTTP, stateless: every POST carries one JSON-RPC message (or a batch) and is
// answered in the same response, as JSON or, when the client accepts only an event stream, as one server-sent event.
// There is no server-initiated stream, so GET answers 405 as the transport allows.
import { TOOLS, VERSION, inputSchemaOf, runTool } from './registry.mjs';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'Tools over one hospital record. Call system_info for the list, session_context to see your role and branch. The branch is fixed by ?branch= on this endpoint URL; writes are refused on main. Writes are two steps: write_preview, then write_commit with the token it returns. Results name their source records and say what is missing; nothing is decided for you.';

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const toolEntry = (t) => ({ name: t.name, title: t.title, description: `${t.description}${t.readOnly ? '' : ' WRITES to the connection\'s branch through the platform\'s audited routes.'}`, inputSchema: inputSchemaOf(t), annotations: { title: t.title, readOnlyHint: Boolean(t.readOnly), destructiveHint: false, idempotentHint: true, openWorldHint: false } });

/** One JSON-RPC message in, one answer out (null for a notification). makeCtx gives a fresh platform context per tool call. */
export async function handleMessage(msg, makeCtx) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || (msg.method != null && typeof msg.method !== 'string')) return rpcError(msg?.id, -32600, 'Not a JSON-RPC 2.0 request');
  if (msg.method == null) return null; // a response from the client: nothing to answer
  const { id, method, params = {} } = msg; const isNote = id === undefined || id === null;
  const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'healthcare-insilico-agent-native', title: 'Healthcare InSilico agent-native layer', version: VERSION }, instructions: INSTRUCTIONS });
  if (method.startsWith('notifications/')) return null;
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS.map(toolEntry) });
  if (method === 'resources/list') return ok({ resources: [] });
  if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
  if (method === 'prompts/list') return ok({ prompts: [] });
  if (method === 'tools/call') {
    if (!params || typeof params.name !== 'string') return rpcError(id, -32602, 'tools/call needs params.name');
    let ctx; try { ctx = makeCtx(); } catch (err) { return ok({ content: [{ type: 'text', text: JSON.stringify({ error: { code: err.code || 'invalid-request', message: err.message } }) }], isError: true }); }
    const { ok: fine, result, images } = await runTool(params.name, params.arguments, ctx);
    const content = [{ type: 'text', text: JSON.stringify(result) }];
    for (const im of images) { content.push({ type: 'image', data: Buffer.from(im.png).toString('base64'), mimeType: 'image/png' }); }
    return ok({ content, structuredContent: result, isError: !fine });
  }
  return isNote ? null : rpcError(id, -32601, `Method not found: ${method}`);
}

/** The HTTP side. body is the parsed JSON (or undefined when it could not be parsed). Returns { status, headers, body } with body a string. */
export async function handleHttp({ method, accept = '', body, parseError, makeCtx }) {
  const base = { 'Cache-Control': 'no-store' };
  if (method === 'GET' || method === 'HEAD') return { status: 405, headers: { ...base, Allow: 'POST, DELETE', 'Content-Type': 'application/json' }, body: JSON.stringify(rpcError(null, -32000, 'This endpoint answers each POST directly and opens no server-initiated stream. Send JSON-RPC by POST. A readable description is at /agent-native/info.')) };
  if (method === 'DELETE') return { status: 200, headers: { ...base, 'Content-Type': 'application/json' }, body: '{}' }; // sessions hold no state: ending one always succeeds
  if (method !== 'POST') return { status: 405, headers: { ...base, Allow: 'POST, DELETE', 'Content-Type': 'application/json' }, body: JSON.stringify(rpcError(null, -32000, 'Method not allowed')) };
  let answer;
  if (parseError || body == null) answer = rpcError(null, -32700, 'Parse error: the body is not JSON');
  else if (Array.isArray(body)) { if (!body.length) answer = rpcError(null, -32600, 'Empty batch'); else { const outs = []; for (const m of body) { const o = await handleMessage(m, makeCtx); if (o) outs.push(o); } answer = outs.length ? outs : null; } }
  else answer = await handleMessage(body, makeCtx);
  if (answer == null) return { status: 202, headers: base, body: '' };
  const text = JSON.stringify(answer);
  const wantsStream = /text\/event-stream/.test(accept) && !/application\/json|\*\/\*/.test(accept);
  if (wantsStream) return { status: 200, headers: { ...base, 'Content-Type': 'text/event-stream' }, body: `event: message\ndata: ${text}\n\n` };
  return { status: 200, headers: { ...base, 'Content-Type': 'application/json; charset=utf-8' }, body: text };
}
