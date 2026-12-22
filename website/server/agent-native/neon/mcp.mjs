// Streamable HTTP MCP (JSON-RPC 2.0) protocol handler at /agent-native/mcp.
// Respects ?branch= / ?_branch=, ?asOf= / ?_asOf=, and X-Role / X-User-Id.
import { randomUUID } from 'node:crypto';
import { errorStatus } from '../../lib/http.mjs';
import { PROTOCOL_VERSION, SERVER_INFO } from './utils.mjs';

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data = undefined) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

export function createMcpHandler({ registry, deps }) {
  const sessions = new Map();

  async function handleOne(msg, ctx, sessionId) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request');
    }
    const { id, method, params = {} } = msg;

    // Notifications (no id)
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: 'Healthcare InSilico Agent-Native MCP Server. Pass ?branch=<branch> on the MCP URL to isolate writes. Call agent.discover to inspect all tools or get a workflow recommendation.',
        _meta: { sessionId, branch: ctx.branch, role: ctx.actor.role },
      });
    }

    if (method === 'ping') {
      return rpcResult(id, { ok: true, branch: ctx.branch, role: ctx.actor.role, timestamp: deps.store.now() });
    }

    if (method === 'tools/list') {
      return rpcResult(id, {
        tools: registry.mcpToolList(ctx.actor.role),
      });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      if (!toolName || typeof toolName !== 'string') {
        return rpcError(id, -32602, 'tools/call requires params.name');
      }
      try {
        const { result, meta } = await registry.invoke(toolName, toolArgs, ctx, deps);
        const payload = { ...result, _meta: meta };
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
          isError: false,
        });
      } catch (err) {
        const status = errorStatus(err);
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: err.message, code: err.code || 'error', status, tool: toolName, branch: ctx.branch }, null, 2) }],
          isError: true,
        });
      }
    }

    if (method === 'resources/list') {
      return rpcResult(id, {
        resources: [
          {
            uri: 'agent-native://info',
            name: 'Agent-Native Tool Catalog',
            description: 'Complete machine-readable catalog of all Agent-Native Hospital MCP tools, namespaces, schemas, and frictions solved.',
            mimeType: 'application/json',
          },
        ],
      });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri === 'agent-native://info') {
        const summary = registry.catalogSummary(ctx.actor.role);
        return rpcResult(id, {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(summary, null, 2) }],
        });
      }
      return rpcError(id, -32002, `Resource not found: ${uri}`);
    }

    if (method === 'prompts/list') {
      return rpcResult(id, { prompts: [] });
    }

    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  return async function handleMcp(req, url, body, ctx) {
    const method = req.method;

    if (method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid) sessions.delete(String(sid));
      return { status: 200, body: { closed: true, sessionId: sid || null } };
    }

    if (method === 'GET') {
      const accept = String(req.headers.accept || '');
      if (accept.includes('text/event-stream')) {
        return {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: `event: endpoint\ndata: ${JSON.stringify({ endpoint: url.pathname + url.search, branch: ctx.branch, protocolVersion: PROTOCOL_VERSION })}\n\n`,
        };
      }
      return {
        status: 200,
        body: {
          protocol: 'MCP Streamable HTTP (JSON-RPC 2.0)',
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          endpoint: '/agent-native/mcp',
          infoUrl: '/agent-native/info',
          branch: ctx.branch,
          role: ctx.actor.role,
          toolCount: registry.list({ role: ctx.actor.role }).length,
        },
      };
    }

    if (method !== 'POST') {
      return { status: 405, body: { error: `Method ${method} not allowed on /agent-native/mcp` } };
    }

    let sessionId = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
    if (!sessionId) {
      sessionId = `an-${randomUUID()}`;
      if (sessions.size > 500) sessions.clear();
      sessions.set(sessionId, { createdAt: Date.now(), branch: ctx.branch });
    }

    const headers = { 'Mcp-Session-Id': sessionId };

    if (Array.isArray(body)) {
      const responses = [];
      for (const item of body) {
        const r = await handleOne(item, ctx, sessionId);
        if (r !== null) responses.push(r);
      }
      if (!responses.length) return { status: 202, headers, body: '' };
      return { status: 200, headers, body: responses };
    }

    const response = await handleOne(body, ctx, sessionId);
    if (response === null) return { status: 202, headers, body: '' };

    const accept = String(req.headers.accept || '');
    if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
      return {
        status: 200,
        headers: { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: `event: message\ndata: ${JSON.stringify(response)}\n\n`,
      };
    }

    return { status: 200, headers, body: response };
  };
}
