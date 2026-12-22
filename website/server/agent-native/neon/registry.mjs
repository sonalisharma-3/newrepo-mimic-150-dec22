// Tool registry, role/side enforcement, and intelligent task-to-tool recommender.
import { HttpError } from '../../lib/http.mjs';
import { INSURER_ROLES, permissionFor } from '../../lib/roles.mjs';

export function createToolRegistry() {
  const tools = new Map();

  function register(spec) {
    if (!spec?.name || typeof spec.handler !== 'function') {
      throw new Error(`Invalid tool spec: ${spec?.name}`);
    }
    if (tools.has(spec.name)) throw new Error(`Duplicate tool "${spec.name}"`);
    tools.set(spec.name, {
      name: spec.name,
      namespace: spec.namespace || spec.name.split('.')[0],
      description: spec.description || '',
      inputSchema: spec.inputSchema || { type: 'object', properties: {} },
      frictionsSolved: spec.frictionsSolved || [],
      readOnly: spec.readOnly !== false,
      allowedSides: spec.allowedSides || ['hospital'], // 'hospital' | 'insurer' | 'any'
      keywords: spec.keywords || [],
      example: spec.example || {},
      handler: spec.handler,
    });
  }

  function sideOfRole(role) {
    if (INSURER_ROLES.includes(role)) return 'insurer';
    if (role === 'administrator') return 'any';
    return 'hospital';
  }

  function isAllowedForRole(tool, role) {
    const side = sideOfRole(role);
    if (side === 'any' || tool.allowedSides.includes('any')) return true;
    return tool.allowedSides.includes(side);
  }

  function list({ namespace = null, role = null } = {}) {
    let arr = [...tools.values()];
    if (namespace) arr = arr.filter((t) => t.namespace === namespace);
    if (role) arr = arr.filter((t) => isAllowedForRole(t, role));
    return arr;
  }

  function mcpToolList(role = null) {
    return list({ role }).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        readOnlyHint: t.readOnly,
        openWorldHint: false,
      },
    }));
  }

  async function invoke(name, args, ctx, deps) {
    const tool = tools.get(name);
    if (!tool) throw new HttpError(404, `Unknown MCP tool "${name}". Call agent.discover to list available tools.`);
    if (!isAllowedForRole(tool, ctx.actor.role)) {
      throw new HttpError(403, `Role "${ctx.actor.role}" is not permitted to invoke "${name}" (insurer/hospital boundary).`);
    }
    const cleanArgs = args && typeof args === 'object' ? args : {};
    const t0 = Date.now();
    const result = await tool.handler(cleanArgs, ctx, deps);
    return {
      result,
      meta: {
        tool: name,
        branch: ctx.branch,
        asOf: ctx.asOf || null,
        role: ctx.actor.role,
        elapsedMs: Date.now() - t0,
      },
    };
  }

  function recommend({ task = '', role = null, limit = 8 } = {}) {
    const candidates = list({ role });
    if (!task.trim()) {
      return candidates.slice(0, limit).map((t) => ({
        name: t.name,
        namespace: t.namespace,
        description: t.description,
        readOnly: t.readOnly,
      }));
    }
    const q = task.toLowerCase();
    const tokens = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
    const scored = candidates.map((t) => {
      const hay = `${t.name} ${t.namespace} ${t.description} ${(t.keywords || []).join(' ')} ${(t.frictionsSolved || []).join(' ')}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (t.name.toLowerCase().includes(tok)) score += 6;
        if (t.namespace.toLowerCase() === tok) score += 5;
        if ((t.keywords || []).some((k) => k.toLowerCase().includes(tok))) score += 4;
        if (hay.includes(tok)) score += 2;
      }
      return { tool: t, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);

    return scored.slice(0, limit).map(({ tool, score }) => ({
      name: tool.name,
      namespace: tool.namespace,
      score,
      readOnly: tool.readOnly,
      description: tool.description,
      example: tool.example,
    }));
  }

  function catalogSummary(role = null) {
    const arr = list({ role });
    const byNamespace = {};
    for (const t of arr) {
      (byNamespace[t.namespace] ||= []).push({
        name: t.name,
        readOnly: t.readOnly,
        description: t.description,
        frictionsSolved: t.frictionsSolved,
        inputSchema: t.inputSchema,
        example: t.example,
      });
    }
    return {
      totalTools: arr.length,
      namespaces: Object.keys(byNamespace).sort(),
      byNamespace,
      role: role ? (permissionFor(role)?.id || role) : null,
    };
  }

  return { register, list, get: (n) => tools.get(n), mcpToolList, invoke, recommend, catalogSummary };
}
