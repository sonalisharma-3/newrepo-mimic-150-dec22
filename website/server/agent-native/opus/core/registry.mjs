// Tool registry: schema checks, alias names, token budgets, timing and read auditing for every agent-native tool.
import { ToolError, fitBudget, approxTokens } from './util.mjs';

export const DEFAULT_BUDGET = 12000;

const COMMON_PROPS = {
  budget: { type: 'integer', description: 'Approximate token ceiling for the answer (default 12000). Arrays are trimmed largest-first with a _truncated note.' },
};

export function createRegistry() {
  const tools = new Map(); const aliases = new Map();
  function add(def) {
    if (!def?.name || typeof def.handler !== 'function') throw new Error(`bad tool definition ${def?.name}`);
    if (tools.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
    const namespace = def.namespace || def.name.split('_')[0];
    const tool = {
      ...def, namespace,
      readOnly: def.write ? false : def.readOnly !== false,
      inputSchema: { type: 'object', properties: { ...(def.input || {}), ...COMMON_PROPS }, required: def.required || [], additionalProperties: false },
    };
    tools.set(def.name, tool);
    const dotted = `${namespace}.${def.name.slice(namespace.length + 1)}`;
    aliases.set(dotted, def.name); aliases.set(def.name.replace(/_/g, '.'), def.name);
    for (const a of def.aliases || []) aliases.set(a, def.name);
  }
  const resolve = (name) => tools.get(name) || tools.get(aliases.get(name)) || null;

  function validate(tool, args) {
    const a = { ...(args || {}) };
    const props = tool.inputSchema.properties;
    const unknown = Object.keys(a).filter((k) => !(k in props));
    if (unknown.length) throw new ToolError(`Unknown argument(s) for ${tool.name}: ${unknown.join(', ')}`, { code: 'invalid-argument', hint: `Accepted: ${Object.keys(props).join(', ')}` });
    for (const req of tool.inputSchema.required) if (a[req] == null || a[req] === '') throw new ToolError(`${tool.name} needs "${req}"`, { code: 'required', hint: props[req]?.description || null });
    for (const [k, v] of Object.entries(a)) {
      const s = props[k]; if (v == null || !s) continue;
      const types = [].concat(s.type || []);
      if (types.includes('integer') || types.includes('number')) { if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) && !types.includes('string')) a[k] = Number(v); }
      if (types.includes('boolean') && typeof v === 'string' && !types.includes('string')) a[k] = v === 'true';
      if (types.includes('array') && !Array.isArray(a[k]) && typeof a[k] === 'string' && !types.includes('string')) a[k] = a[k].split(',').map((x) => x.trim()).filter(Boolean);
      const t = Array.isArray(a[k]) ? 'array' : a[k] === null ? 'null' : typeof a[k];
      const ok = !types.length || types.some((x) => (x === 'integer' ? Number.isInteger(a[k]) : x === 'number' ? typeof a[k] === 'number' : x === t));
      if (!ok) throw new ToolError(`Argument "${k}" of ${tool.name} must be ${types.join(' or ')}`, { code: 'invalid-argument' });
      if (s.enum && !s.enum.includes(a[k])) throw new ToolError(`Argument "${k}" must be one of ${s.enum.join(', ')}`, { code: 'invalid-argument' });
    }
    return a;
  }

  /** Run a tool. Returns { result, images, ms, tokens } or throws ToolError. */
  async function call(name, args, env) {
    const tool = resolve(name);
    if (!tool) throw new ToolError(`Unknown tool "${name}"`, { code: 'unknown-tool', status: 404, hint: 'Call agent_discover (or GET /agent-native/info) for the catalogue.' });
    const a = validate(tool, args);
    if (tool.write && env.forbidWrites) throw new ToolError(env.forbidWrites, { code: 'forbidden', status: 403 });
    if (!tool.write && env.forbidClinical && !['agent', 'access'].includes(tool.namespace)) throw new ToolError(env.forbidClinical, { code: 'forbidden', status: 403 });
    const t0 = Date.now();
    const out = await tool.handler(a, env);
    let result = out ?? {};
    const images = result._images || []; delete result._images;
    const patientRef = result._patientRef; delete result._patientRef;
    if (patientRef && env.auditRead) await env.auditRead(patientRef, tool.name, a).catch(() => {});
    result = fitBudget(result, a.budget ?? tool.defaultBudget ?? DEFAULT_BUDGET);
    return { tool: tool.name, result, images, ms: Date.now() - t0, tokens: approxTokens(result) };
  }

  /** The catalogue as agents see it (MCP tools/list shape plus discovery metadata). */
  function catalog({ includeHandlers = false } = {}) {
    return [...tools.values()].map((t) => ({
      name: t.name, alias: `${t.namespace}.${t.name.slice(t.namespace.length + 1)}`, namespace: t.namespace, title: t.title, description: t.description,
      readOnly: t.readOnly, write: Boolean(t.write), inputSchema: t.inputSchema, returns: t.returns || null,
      rootCauses: t.rootCauses || [], frictions: t.frictions || [], unlocks: t.unlocks || [], example: t.example || null, leaves: t.leaves || null,
      ...(includeHandlers ? { handler: t.handler } : {}),
    }));
  }
  function mcpList() {
    return [...tools.values()].map((t) => ({
      name: t.name, title: t.title, description: `${t.description}${t.write ? ' [WRITE: needs ?branch=<practice copy> and a role that may write; default is preview]' : ''}`,
      inputSchema: t.inputSchema,
      annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.readOnly || Boolean(t.idempotent), openWorldHint: false },
    }));
  }
  return { add, resolve, call, catalog, mcpList, get size() { return tools.size; }, names: () => [...tools.keys()] };
}
