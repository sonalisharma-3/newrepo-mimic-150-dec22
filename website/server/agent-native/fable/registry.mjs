// The list of agent-native tools, argument checking, the one way a tool is run, and the Info content (JSON and HTML).
import { ToolError } from './util.mjs';
import { tools as core } from './tools/core.mjs';
import { tools as record } from './tools/record.mjs';
import { tools as labs } from './tools/labs.mjs';
import { tools as medication } from './tools/medication.mjs';
import { tools as imaging } from './tools/imaging.mjs';
import { tools as ecg } from './tools/ecg.mjs';
import { tools as pathology } from './tools/pathology.mjs';
import { tools as coverage } from './tools/coverage.mjs';
import { tools as schedule } from './tools/schedule.mjs';
import { tools as terminology } from './tools/terminology.mjs';
import { tools as write } from './tools/write.mjs';

export const VERSION = '1.0.0';
export const ROOT_CAUSES = {
  RC1: 'Lists truncate, page or filter without saying so',
  RC2: 'Two clocks: date-shifted clinical time against wall-clock record time, mixed zones and precisions',
  RC3: 'One fact is spread over several screens and applications',
  RC4: 'Values are unstructured or carry local codes, opaque identifiers and numeric noise',
  RC5: 'Derived values are computed by hand, without stored inputs',
  RC6: 'No way to compare serial records side by side',
  RC7: 'Missing is displayed like negative',
  RC8: 'Pixels and waveforms are reachable only through a canvas',
  RC9: 'Writes are easy to get wrong and hard to check before they happen',
  RC10: 'Provenance and state are hidden',
  RC11: 'Permissions fail silently and context is lost between applications',
};

const systemInfo = {
  name: 'system_info', namespace: 'system', readOnly: true,
  title: 'What this layer offers',
  description: 'Lists every agent-native tool with what it does, its inputs, the friction it removes and an example call. The same content as the page at /agent-native/info. Pass a tool name for that tool alone, or a namespace for one group.',
  input: { type: 'object', properties: { tool: { type: 'string', description: 'One tool name.' }, namespace: { type: 'string' }, detail: { type: 'string', enum: ['index', 'full'], description: 'index: names and one line each. full (default for a single tool or namespace): schemas and examples.' } } },
  removes: 'discoverability; an agent must learn what exists without reading code. Practice frictions: every task began with exploration (S01 F14, S03 F10, S17 F9 snapshot overload; S13 F13 "which app is authoritative").',
  example: { tool: 'record_query' },
  handler: async (args) => info({ tool: args.tool, namespace: args.namespace, detail: args.detail || (args.tool || args.namespace ? 'full' : 'index') }),
};

export const TOOLS = [systemInfo, ...core, ...record, ...labs, ...medication, ...imaging, ...ecg, ...pathology, ...coverage, ...schedule, ...terminology, ...write];
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
if (BY_NAME.size !== TOOLS.length) throw new Error('agent-native: two tools share a name');
export const getTool = (name) => BY_NAME.get(name) || null;

const COMMON = { reason: { type: 'string', description: 'Optional. Why you are making this call, in a few words. It is written to the platform audit trail with every record this call reads or writes.' } };
// Descriptions for inputs that mean the same thing in every tool (used when a tool does not give its own), then per tool.
const SHARED_INPUT_TEXT = {
  patient: 'The patient: record number (MRN), Patient id, or "Patient/<id>". Find one with patient_find.',
  encounter: 'Limit to one visit: an Encounter id from patient_overview or record_query.',
  from: 'Start of the time window, ISO date or date-time in the record\'s (date-shifted) clinical time. A bare date includes that whole day.',
  to: 'End of the time window, ISO date or date-time in the record\'s (date-shifted) clinical time. A bare date includes that whole day.',
  limit: 'Most rows to return. The completeness block says how many matched and whether the list was cut.',
  offset: 'Rows to skip, for paging through a list that was cut.',
  text: 'Words to look for in names and text (case and punctuation ignored).',
  modality: 'Limit to one modality code as recorded on the study (for example a radiograph or CT code from imaging_studies).',
  include_inactive: 'true to include cancelled, stopped and entered-in-error records. Left out by default, and the answer counts how many were left out.',
  include_cancelled: 'true to include cancelled and entered-in-error records. Left out by default.',
  study: 'An ImagingStudy id or accession number from imaging_studies.',
  slide: 'A slide ImagingStudy id from pathology_slides.',
  ecg: 'An ECG Observation id from ecg_studies.',
  grid: 'Draw pixel-coordinate ticks on the picture edges so points can be placed (default true).',
};
const TOOL_INPUT_TEXT = {
  'system_info.namespace': 'One namespace (for example record, imaging, write) to list only its tools.',
  'chart_timeline.order': 'asc (oldest first) or desc (newest first).',
  'chart_timeline.include_bedside_charting': 'true to include high-volume bedside charting rows, which are left out by default and counted.',
  'imaging_reports.full_text': 'true to return each report\'s whole text as well as its sections.',
  'imaging_render.from_position': 'Montage: first image position in the series (1 is the first image).',
  'imaging_render.to_position': 'Montage: last image position in the series.',
  'imaging_render.invert': 'true to invert grey levels.',
  'ecg_render.from_seconds': 'Start of the part of the tracing to draw, in seconds from its beginning.',
  'ecg_render.to_seconds': 'End of the part of the tracing to draw, in seconds from its beginning.',
  'pathology_slides.detect_tissue': 'With "slide": true to outline the pieces of tissue and report the size of each (a detection, not a confirmed count).',
  'pathology_render.overlay_tissue': 'true to draw the detected tissue outlines and their numbers on the picture.',
  'pathology_render.overlay_annotations': 'true to draw the saved annotations of the slide on the picture.',
  'auth_requirement_check.urgency': 'standard or expedited, passed to the payer rules as given. When omitted the answer says the platform default applied.',
  'auth_cases.overdue_only': 'true to list only undecided cases whose decision deadline has passed.',
  'auth_cases.sort': 'deadline (soonest decision deadline first) or submitted (newest first).',
  'policy_lookup.version': 'With "policy": one version of it. Without, the newest version by effective date is returned and the others are listed.',
  'schedule_search.provider': 'Provider name as free text. Titles and letter case are ignored; the name variants matched are listed.',
  'schedule_search.location': 'Clinic or location name as free text.',
  'write_preview.release': 'For portal_release: true to release the result to the patient portal, false to withdraw it.',
  'write_preview.comment': 'For result_acknowledge: the comment stored with the acknowledgement.',
  'write_log.include_reads': 'true to list read events too. By default only creates, updates, deletes and operations are listed.',
};
const describeInputs = (t) => Object.fromEntries(Object.entries(t.input?.properties || {}).map(([k, p]) => [k, p.description ? p : { ...p, description: TOOL_INPUT_TEXT[`${t.name}.${k}`] || SHARED_INPUT_TEXT[k] || `See the description of ${t.name}.` }]));
export const inputSchemaOf = (t) => ({ type: 'object', additionalProperties: false, ...t.input, properties: { ...describeInputs(t), ...COMMON } });

const typeOk = (v, type) => { const types = Array.isArray(type) ? type : [type]; return types.some((t) => (t === 'array' ? Array.isArray(v) : t === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : t === 'null' ? v === null : typeof v === t)); };
/** Checks arguments against the tool's schema. Mild coercion (a numeric string for a number, "true" for a boolean, JSON text for an array or object); anything else is an error that names the accepted inputs. */
export function checkArgs(tool, raw) {
  const schema = inputSchemaOf(tool); const props = schema.properties; const args = {};
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) throw new ToolError('invalid-input', 'Arguments must be an object.', { accepted: Object.keys(props) });
  for (const [k, v0] of Object.entries(raw || {})) {
    if (v0 === undefined || v0 === null) continue;
    const p = props[k];
    if (!p) throw new ToolError('invalid-input', `"${k}" is not an input of ${tool.name}.`, { accepted: Object.fromEntries(Object.entries(props).map(([n, d]) => [n, d.description || d.type || ''])) });
    let v = v0;
    if (p.type && !typeOk(v, p.type) && typeof v === 'string') {
      const want = Array.isArray(p.type) ? p.type : [p.type]; const s = v.trim();
      if ((want.includes('integer') || want.includes('number')) && s !== '' && Number.isFinite(Number(s))) v = Number(s);
      else if (want.includes('boolean') && /^(true|false)$/i.test(s)) v = /^true$/i.test(s);
      else if ((want.includes('array') || want.includes('object')) && /^[[{]/.test(s)) { try { v = JSON.parse(s); } catch { /* reported below */ } }
      else if (want.includes('array')) v = s.split(',').map((x) => x.trim()).filter(Boolean);
    }
    if (p.type && !typeOk(v, p.type)) throw new ToolError('invalid-input', `"${k}" must be ${Array.isArray(p.type) ? p.type.join(' or ') : p.type}; got ${JSON.stringify(v0).slice(0, 80)}.`, { input: k, description: p.description || null });
    if (p.enum && !p.enum.includes(v)) throw new ToolError('invalid-input', `"${k}" must be one of: ${p.enum.join(', ')}; got ${JSON.stringify(v0).slice(0, 80)}.`, { input: k, allowed: p.enum });
    args[k] = v;
  }
  for (const r of schema.required || []) if (args[r] === undefined || args[r] === '') throw new ToolError('invalid-input', `"${r}" is required for ${tool.name}.`, { required: schema.required, example: tool.example || null });
  return args;
}

const MAX_RESULT_BYTES = 1.5e6;
/**
 * Runs one tool. Returns { ok, result, images } where images is [{ png: Buffer, caption }]. A ToolError becomes
 * { ok: false, result: { error: { code, message, details } } }: the caller always gets words, never a stack.
 */
export async function runTool(name, rawArgs, ctx) {
  const tool = getTool(name); const started = Date.now();
  const meta = () => ({ tool: name, branch: ctx.branch, role: ctx.role, read_only: tool ? Boolean(tool.readOnly) : null, platform_requests: ctx.calls, took_ms: Date.now() - started, answered_at: new Date().toISOString() });
  try {
    if (!tool) throw new ToolError('unknown-tool', `There is no tool named "${name}".`, { tools: TOOLS.map((t) => t.name) });
    const args = checkArgs(tool, rawArgs); ctx.tool = name; ctx.reason = args.reason ? String(args.reason).slice(0, 300) : null; delete args.reason;
    const out = (await tool.handler(args, ctx)) || {}; const { _images = [], ...result } = out;
    const size = Buffer.byteLength(JSON.stringify(result));
    if (size > MAX_RESULT_BYTES) throw new ToolError('result-too-large', `The answer is ${Math.round(size / 1024)} KB, above the ${Math.round(MAX_RESULT_BYTES / 1024)} KB limit of one call. Nothing was cut silently: narrow the call (a time window, a filter, a smaller limit, or fields) and page through.`, { bytes: size });
    return { ok: true, result: { ...result, _meta: meta() }, images: _images };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, result: { error: { code: err.code, message: err.message, details: err.details || null }, _meta: meta() }, images: [] };
    return { ok: false, result: { error: { code: 'tool-failed', message: `${name} failed inside the agent-native layer: ${err.message}. Nothing was written by this failure. The record itself is unaffected; the same data can still be read through record_query or the human screens.` }, _meta: meta() }, images: [] };
  }
}

// ---------- Info ----------
const describe = (t, full) => ({
  name: t.name, namespace: t.namespace, kind: t.readOnly ? 'read-only' : 'writes (through the platform\'s audited routes, on the connection\'s branch only)', title: t.title,
  ...(full ? { description: t.description, inputs: inputSchemaOf(t).properties, required: t.input?.required || [], output: t.output || 'A JSON object. Lists come with a completeness block (total_matching, returned, truncated); derived values with their source records; missing data is named as missing. _meta says which branch and role answered.', removes_friction: t.removes, example_call: { tool: t.name, arguments: t.example || {} } } : { summary: String(t.description).split(/(?<=\.)\s/)[0], removes_friction: t.removes }),
});
export function info({ tool, namespace, detail = 'full' } = {}) {
  if (tool && !getTool(tool)) throw new ToolError('unknown-tool', `There is no tool named "${tool}".`, { tools: TOOLS.map((t) => t.name) });
  const list = TOOLS.filter((t) => (!tool || t.name === tool) && (!namespace || t.namespace === namespace));
  if (namespace && !list.length) throw new ToolError('invalid-input', `There is no namespace "${namespace}".`, { namespaces: [...new Set(TOOLS.map((t) => t.namespace))] });
  return {
    name: 'Healthcare InSilico agent-native layer', version: VERSION,
    endpoints: { mcp: 'POST /agent-native/mcp?branch=<branch id> (MCP, streamable HTTP, JSON-RPC 2.0)', rest: 'POST /agent-native/tools/<tool>?branch=<branch id> with the arguments as a JSON body (read-only tools also answer GET with query parameters)', info_page: 'GET /agent-native/info', info_json: 'GET /agent-native/info.json', changelog: 'GET /agent-native/changelog' },
    rules: [
      'The branch is fixed by ?branch= on the endpoint URL. With no branch the connection reads main and every write is refused.',
      'Identity is the caller\'s own: the session cookie, or X-Role and X-User-Id in "Try as" mode. Every read and write goes through the platform\'s own routes, so roles, consent, state machines, safety checks and the audit trail apply as they do on the human screens.',
      'Writes are two steps: write_preview shows exactly what would be written and returns a confirm token; write_commit with that token writes it once (repeating the call does not write twice).',
      'Nothing here decides: tools return records, computed values with their inputs, and what is missing. Clinical and coverage judgements stay with the caller.',
      'Clinical times of imported patients are date-shifted and are not comparable with the wall clock. Every time says which field it came from.',
    ],
    root_causes: ROOT_CAUSES,
    tool_count: list.length, namespaces: [...new Set(list.map((t) => t.namespace))],
    tools: list.map((t) => describe(t, detail === 'full')),
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** The Info page: plain HTML, no script, readable by an agent with a browser or with a text fetch. */
export function infoHtml({ branch = 'main' } = {}) {
  const i = info({ detail: 'full' }); const q = branch && branch !== 'main' ? `?branch=${encodeURIComponent(branch)}` : '';
  const tool = (t) => `<section id="${esc(t.name)}"><h3>${esc(t.name)} <small>${esc(t.namespace)} · ${esc(t.kind.split(' ')[0])}</small></h3>
<p><b>${esc(t.title)}.</b> ${esc(t.description)}</p>
<table><tr><th>Input</th><th>Type</th><th>Meaning</th></tr>${Object.entries(t.inputs).map(([n, d]) => `<tr><td><code>${esc(n)}</code>${t.required.includes(n) ? ' <em>required</em>' : ''}</td><td>${esc(Array.isArray(d.type) ? d.type.join(' | ') : d.type || '')}${d.enum ? `<br><small>${esc(d.enum.join(' | '))}</small>` : ''}</td><td>${esc(d.description || '')}</td></tr>`).join('')}</table>
<p><b>Output:</b> ${esc(t.output)}</p>
<p><b>Friction it removes:</b> ${esc(t.removes_friction)}</p>
<p><b>Example call</b> (MCP <code>tools/call</code>, or <code>POST /agent-native/tools/${esc(t.name)}${esc(q)}</code>):</p><pre>${esc(JSON.stringify({ name: t.name, arguments: t.example_call.arguments }, null, 1))}</pre></section>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agent-native layer: Info</title><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1000px;margin:24px auto;padding:0 16px;color:#1b1f24}code,pre{font:13px ui-monospace,Menlo,monospace}pre{background:#f4f5f7;padding:10px;overflow:auto;border-radius:6px}table{border-collapse:collapse;width:100%;margin:8px 0}td,th{border:1px solid #d6d9de;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f4f5f7}section{border-top:1px solid #d6d9de;margin-top:20px}small{color:#5a6270;font-weight:normal}em{color:#9a3412;font-style:normal;font-size:12px}</style></head><body>
<h1>Healthcare InSilico: agent-native layer</h1>
<p>Version ${esc(i.version)}. ${i.tool_count} tools for agents, served by the platform. This page is for agents; the human screens are unchanged. Branch of this page: <code>${esc(branch)}</code>. The same content as JSON: <a href="/agent-native/info.json">/agent-native/info.json</a>, and as the MCP tool <code>system_info</code>. Changes: <a href="/agent-native/changelog">/agent-native/changelog</a>.</p>
<h2>How to connect</h2><ul>${Object.entries(i.endpoints).map(([k, v]) => `<li><b>${esc(k)}</b>: <code>${esc(v)}</code></li>`).join('')}</ul>
<h2>Rules</h2><ul>${i.rules.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
<h2>Root causes the tools address</h2><ul>${Object.entries(i.root_causes).map(([k, v]) => `<li><b>${k}</b>: ${esc(v)}</li>`).join('')}</ul>
<h2>Tools</h2><table><tr><th>Tool</th><th>Group</th><th>Kind</th><th>What it does</th></tr>${i.tools.map((t) => `<tr><td><a href="#${esc(t.name)}"><code>${esc(t.name)}</code></a></td><td>${esc(t.namespace)}</td><td>${esc(t.kind.split(' ')[0])}</td><td>${esc(t.title)}</td></tr>`).join('')}</table>
${i.tools.map(tool).join('\n')}
</body></html>`;
}
