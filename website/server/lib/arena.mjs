// Clinical Agent Arena backend helper:
// - Public metadata & 78-tool AHR v2 catalog summary (/api/arena/info)
// - Live synthetic dataset hydration for clinical tasks (/api/arena/tasks)
// - Isolated copy-on-write sandbox branch lifecycle (/api/arena/sandbox)
// - Sandbox read-back & clinical trace verification (/api/arena/verify)
// - Zero-retention stateless BYOK LLM relay (/api/arena/llm) for Anthropic, OpenAI, Gemini, OpenRouter & custom endpoints
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, readJson } from './http.mjs';

const DESIGNER_NAMES = {
  opus: 'Claude Opus 5.5',
  neon: 'Gemini 4 Neon',
  astra: 'GPT-6.2 Astra',
  fable: 'Claude Fable 5.2',
  combined: 'Combined (Multi-Model)',
};

function classifyToolDomain(name) {
  const n = name.toLowerCase();
  if (/imaging|dicom|pacs|cxr|ct|radiol|study|series|frame|window/.test(n)) return 'Radiology & DICOM (PACS)';
  if (/pathol|slide|wsi|tissue|roi|stain|biopsy/.test(n)) return 'Digital Pathology (WSI)';
  if (/ecg|ekg|cardio|waveform|rhythm|qtc/.test(n)) return 'Cardiology & 12-Lead ECG';
  if (/pharm|med|mar|drug|dose|allerg|interact|rx/.test(n)) return 'Pharmacy & Medication Safety';
  if (/lab|fluid|specimen|staging|aki|ckd|meld|child_pugh|electrolyte|causal|rule/.test(n)) return 'Laboratory & Clinical Staging';
  if (/payer|auth|appeal|claim|coding|hcc|icd|cpt|bill|bed|census|rpm|monitor|schedule/.test(n)) return 'Operations, Payer & Coding';
  if (/provenance|write_log|agent_context|permission|safety|preflight|audit|verify/.test(n)) return 'Agent Safety & Provenance';
  return 'Longitudinal EHR & Charting';
}

function loadSelectionCatalog(repoRoot) {
  const selPath = path.join(repoRoot, 'server', 'agent-native', 'selection.json');
  if (!fs.existsSync(selPath)) return null;
  try {
    const sel = JSON.parse(fs.readFileSync(selPath, 'utf8'));
    const absorbs = sel.absorbs || {};
    const tools = (sel.groups || []).map((g) => {
      if (g.combined) {
        const designers = [...new Set((g.parts || []).map((p) => p.split(':')[0]))];
        const absorbed = (g.parts || []).flatMap((k) => absorbs[k] || []);
        return {
          name: g.name,
          designerKey: 'combined',
          designer: DESIGNER_NAMES.combined,
          parts: g.parts || [],
          designers,
          domain: classifyToolDomain(g.name),
          absorbedCount: absorbed.length,
          absorbed,
        };
      }
      const def = g.default || Object.keys(g.variants || {})[0] || 'opus';
      const variants = Object.keys(g.variants || {});
      const absorbed = Object.values(g.variants || {}).flatMap((k) => absorbs[k] || []);
      return {
        name: g.name,
        designerKey: def,
        designer: DESIGNER_NAMES[def] || def,
        variants,
        domain: classifyToolDomain(g.name),
        absorbedCount: absorbed.length,
        absorbed,
      };
    });
    return { count: tools.length, tools };
  } catch {
    return null;
  }
}

// Sanitize JSON Schema for Gemini functionDeclarations (removes unsupported keywords)
function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
  const out = {};
  const rawType = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') || 'string' : schema.type;
  if (rawType && typeof rawType === 'string') {
    const upper = rawType.toUpperCase();
    if (['STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT'].includes(upper)) out.type = upper;
  }
  if (schema.description && typeof schema.description === 'string') out.description = schema.description.slice(0, 512);
  if (Array.isArray(schema.enum) && out.type === 'STRING') out.enum = schema.enum.map(String);
  if (schema.properties && typeof schema.properties === 'object') {
    out.type = 'OBJECT';
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = sanitizeSchemaForGemini(v);
    }
    if (Array.isArray(schema.required)) {
      const req = schema.required.filter((r) => r in out.properties);
      if (req.length) out.required = req;
    }
  }
  if (out.type === 'ARRAY') {
    out.items = schema.items ? sanitizeSchemaForGemini(schema.items) : { type: 'STRING' };
  }
  if (!out.type) out.type = 'STRING';
  return out;
}

function cleanJsonSchema(schema) {
  const s = structuredClone(schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} });
  if (!s.type) s.type = 'object';
  if (s.type === 'object' && !s.properties) s.properties = {};
  return s;
}

async function callAnthropic({ apiKey, model, system, messages, tools, maxTokens = 4096 }) {
  const anthropicTools = (tools || []).map((t) => ({
    name: t.name,
    description: (t.description || '').slice(0, 1024),
    input_schema: cleanJsonSchema(t.inputSchema),
  }));

  const formatted = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      const content = [];
      if (Array.isArray(m.images)) {
        for (const img of m.images) {
          if (img?.base64) {
            content.push({
              type: 'image',
              source: { type: 'base64', media_type: img.mediaType || 'image/png', data: img.base64 },
            });
          }
        }
      }
      if (m.text) content.push({ type: 'text', text: m.text });
      if (Array.isArray(m.toolResults)) {
        for (const tr of m.toolResults) {
          const blocks = [];
          if (tr.text) blocks.push({ type: 'text', text: String(tr.text).slice(0, 40000) });
          if (Array.isArray(tr.images)) {
            for (const img of tr.images) {
              if (img?.base64) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType || 'image/png', data: img.base64 } });
            }
          }
          content.push({
            type: 'tool_result',
            tool_use_id: tr.id,
            is_error: Boolean(tr.isError),
            content: blocks.length ? blocks : 'OK',
          });
        }
      }
      if (content.length) formatted.push({ role: 'user', content });
    } else if (m.role === 'assistant') {
      const content = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls || []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
      }
      if (content.length) formatted.push({ role: 'assistant', content });
    }
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: formatted,
      ...(anthropicTools.length ? { tools: anthropicTools } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status === 401 ? 400 : res.status, data?.error?.message || `Anthropic API error (${res.status})`);

  let text = '';
  const toolCalls = [];
  for (const b of data.content || []) {
    if (b.type === 'text') text += (text ? '\n' : '') + b.text;
    if (b.type === 'tool_use') toolCalls.push({ id: b.id, name: b.name, args: b.input || {} });
  }
  return {
    text,
    toolCalls,
    stopReason: data.stop_reason || 'end_turn',
    usage: {
      inputTokens: data.usage?.input_tokens || 0,
      outputTokens: data.usage?.output_tokens || 0,
    },
  };
}

async function callOpenAICompatible({ apiKey, baseUrl, model, system, messages, tools, maxTokens = 4096, isOpenRouter = false }) {
  const endpoint = `${(baseUrl || (isOpenRouter ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).replace(/\/$/, '')}/chat/completions`;
  const oaTools = (tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: (t.description || '').slice(0, 1024),
      parameters: cleanJsonSchema(t.inputSchema),
    },
  }));

  const formatted = [];
  if (system) formatted.push({ role: 'system', content: system });
  for (const m of messages || []) {
    if (m.role === 'user') {
      if (Array.isArray(m.toolResults) && m.toolResults.length) {
        const extraImages = [];
        for (const tr of m.toolResults) {
          formatted.push({
            role: 'tool',
            tool_call_id: tr.id,
            content: String(tr.text || 'OK').slice(0, 40000),
          });
          if (Array.isArray(tr.images)) extraImages.push(...tr.images);
        }
        if (extraImages.length) {
          formatted.push({
            role: 'user',
            content: [
              { type: 'text', text: 'Rendered clinical image(s) returned by the tool call above:' },
              ...extraImages.filter((i) => i?.base64).map((img) => ({
                type: 'image_url',
                image_url: { url: `data:${img.mediaType || 'image/png'};base64,${img.base64}` },
              })),
            ],
          });
        }
      }
      if (m.text || (Array.isArray(m.images) && m.images.length)) {
        if (Array.isArray(m.images) && m.images.length) {
          const parts = [];
          if (m.text) parts.push({ type: 'text', text: m.text });
          for (const img of m.images) {
            if (img?.base64) parts.push({ type: 'image_url', image_url: { url: `data:${img.mediaType || 'image/png'};base64,${img.base64}` } });
          }
          formatted.push({ role: 'user', content: parts });
        } else {
          formatted.push({ role: 'user', content: m.text });
        }
      }
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.text || null };
      if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
        }));
      }
      formatted.push(msg);
    }
  }

  const isReasoningModel = /^o[134]/.test(model);
  const body = {
    model,
    messages: formatted,
    ...(isReasoningModel ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
    ...(oaTools.length ? { tools: oaTools } : {}),
  };

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (isOpenRouter) {
    headers['HTTP-Referer'] = 'https://agent-health-record.web.app';
    headers['X-Title'] = 'Clinical Agent Arena (GHR & AHR)';
  }

  const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status === 401 ? 400 : res.status, data?.error?.message || `LLM API error (${res.status})`);

  const choice = data.choices?.[0]?.message || {};
  const toolCalls = (choice.tool_calls || []).map((tc) => {
    let args = {};
    try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
    return { id: tc.id || `call_${randomUUID().slice(0, 8)}`, name: tc.function?.name, args };
  });
  return {
    text: typeof choice.content === 'string' ? choice.content : '',
    toolCalls,
    stopReason: data.choices?.[0]?.finish_reason || 'stop',
    usage: {
      inputTokens: data.usage?.prompt_tokens || 0,
      outputTokens: data.usage?.completion_tokens || 0,
    },
  };
}

async function callGemini({ apiKey, model, system, messages, tools, maxTokens = 4096 }) {
  const cleanModel = model.replace(/^models\//, '');
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const fnDecls = (tools || []).map((t) => ({
    name: t.name,
    description: (t.description || t.name).slice(0, 512),
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));

  const contents = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      const parts = [];
      if (Array.isArray(m.images)) {
        for (const img of m.images) {
          if (img?.base64) parts.push({ inlineData: { mimeType: img.mediaType || 'image/png', data: img.base64 } });
        }
      }
      if (m.text) parts.push({ text: m.text });
      if (Array.isArray(m.toolResults)) {
        for (const tr of m.toolResults) {
          let parsed = { output: String(tr.text || 'OK').slice(0, 35000) };
          try {
            const j = JSON.parse(tr.text);
            if (j && typeof j === 'object' && !Array.isArray(j)) parsed = j;
          } catch { /* keep text wrapper */ }
          parts.push({
            functionResponse: {
              name: tr.name || 'tool',
              response: parsed,
            },
          });
          if (Array.isArray(tr.images)) {
            for (const img of tr.images) {
              if (img?.base64) parts.push({ inlineData: { mimeType: img.mediaType || 'image/png', data: img.base64 } });
            }
          }
        }
      }
      if (parts.length) contents.push({ role: 'user', parts });
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      for (const tc of m.toolCalls || []) {
        const part = { functionCall: { name: tc.name, args: tc.args || {} } };
        if (tc.thoughtSignature) part.thoughtSignature = tc.thoughtSignature;
        parts.push(part);
      }
      if (parts.length) contents.push({ role: 'model', parts });
    }
  }

  const body = {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(fnDecls.length ? { tools: [{ functionDeclarations: fnDecls }] } : {}),
    generationConfig: { maxOutputTokens: maxTokens },
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status === 401 ? 400 : res.status, data?.error?.message || `Gemini API error (${res.status})`);

  const parts = data.candidates?.[0]?.content?.parts || [];
  let text = '';
  const toolCalls = [];
  for (const p of parts) {
    if (p.text && !p.thought) text += (text ? '\n' : '') + p.text;
    if (p.functionCall) {
      toolCalls.push({
        id: `gem_${randomUUID().slice(0, 8)}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      });
    }
  }
  return {
    text,
    toolCalls,
    stopReason: data.candidates?.[0]?.finishReason || 'STOP',
    usage: {
      inputTokens: data.usageMetadata?.promptTokenCount || 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount || 0,
    },
  };
}

export function createArenaApi({ store, repoRoot, hasAhrMcp = false }) {
  const catalogSummary = loadSelectionCatalog(repoRoot);
  const arenaBranches = new Map(); // branchId -> createdAt ms
  const safetyFlags = []; // in-memory recent post-deployment surveillance flags (also persisted best-effort)
  const MAX_BRANCH_AGE_MS = 2 * 3600 * 1000;

  async function sweepOldBranches() {
    const cutoff = Date.now() - MAX_BRANCH_AGE_MS;
    for (const [id, createdAt] of [...arenaBranches.entries()]) {
      if (createdAt < cutoff) {
        arenaBranches.delete(id);
        await store.dropBranch(id).catch(() => {});
      }
    }
  }

  function publicInfo() {
    return {
      ok: true,
      hasAhrMcp,
      hasGhrGui: true,
      ahrUrl: hasAhrMcp ? '/?platform=ahr' : (process.env.ARENA_AHR_URL || 'https://agent-health-record.web.app/?platform=ahr'),
      ghrUrl: '/?platform=ghr',
      toolCatalog: catalogSummary,
      safetyFlagCount: safetyFlags.length,
    };
  }

  async function handle(req, url) {
    const p = url.pathname;
    if (p === '/api/arena/info' && (req.method === 'GET' || req.method === 'HEAD')) {
      return { status: 200, body: publicInfo() };
    }

    if (p === '/api/arena/sandbox' && req.method === 'POST') {
      const body = (await readJson(req)) || {};
      await sweepOldBranches();
      if (body.previousBranch && arenaBranches.has(body.previousBranch)) {
        arenaBranches.delete(body.previousBranch);
        await store.dropBranch(body.previousBranch).catch(() => {});
      }
      const branch = await store.fork({ kind: 'sandbox' });
      arenaBranches.set(branch, Date.now());
      return { status: 200, body: { ok: true, branch, createdAt: new Date().toISOString() } };
    }

    if (p === '/api/arena/tasks' && req.method === 'GET') {
      const ptsRaw = (await store.query('Patient', {}, { branch: 'main' }).catch(() => [])).slice(0, 25);
      const patients = ptsRaw.map((pt) => {
        const nm = pt.name?.[0] || {};
        const mrn = pt.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ?? pt.identifier?.[0]?.value ?? pt.id;
        const full = [nm.given?.join(' '), nm.family].filter(Boolean).join(' ') || `Patient ${mrn}`;
        return { id: pt.id, mrn, name: full, gender: pt.gender || null, birthDate: pt.birthDate || null };
      });
      const studiesRaw = (await store.query('ImagingStudy', {}, { branch: 'main' }).catch(() => [])).slice(0, 12);
      const studies = studiesRaw.map((st) => ({
        id: st.id,
        uid: st.identifier?.[0]?.value || st.id,
        modality: st.modality?.[0]?.code || st.series?.[0]?.modality?.code || 'DICOM',
        description: st.description || st.series?.[0]?.description || 'Diagnostic Imaging Study',
        subject: st.subject?.reference || '',
      }));
      const specsRaw = (await store.query('Specimen', {}, { branch: 'main' }).catch(() => [])).slice(0, 10);
      const p0 = patients[0] || null;
      const st0 = studies[0] || null;
      const sp0 = specsRaw[0] || null;
      return {
        status: 200,
        body: {
          ok: true,
          patients,
          studies,
          hydration: {
            PATIENT_LABEL: p0 ? `${p0.name} (MRN: ${p0.mrn})` : 'the first available inpatient in the EHR',
            DEFAULT_MRN: p0?.mrn || '',
            DEFAULT_PATIENT_ID: p0?.id || '',
            STUDY_LABEL: st0 ? `${st0.description} (${st0.modality}, ID: ${st0.id})` : 'the top unread study on the PACS worklist',
            SLIDE_LABEL: sp0 ? `Specimen ${sp0.id} (${sp0.type?.text || 'Surgical Pathology WSI'})` : 'the first active WSI slide case in Digital Pathology',
          },
        },
      };
    }

    if (p === '/api/arena/verify' && req.method === 'POST') {
      const body = (await readJson(req)) || {};
      const branch = String(body.branch || 'main');
      const answerText = String(body.answerText || '');
      let branchWrites = [];
      if (branch && branch !== 'main') {
        for (const rt of ['ServiceRequest', 'MedicationRequest', 'Task', 'DocumentReference', 'DiagnosticReport', 'Communication', 'Observation']) {
          const allMain = new Map((await store.query(rt, {}, { branch: 'main' }).catch(() => [])).map((r) => [r.id, r.meta?.versionId]));
          const allBr = await store.query(rt, {}, { branch }).catch(() => []);
          for (const r of allBr) {
            if (!allMain.has(r.id)) branchWrites.push({ resourceType: rt, id: r.id, action: 'created' });
            else if (allMain.get(r.id) !== r.meta?.versionId) branchWrites.push({ resourceType: rt, id: r.id, action: 'updated' });
          }
        }
      }
      let jsonBlock = null;
      const jm = /```json\s*([\s\S]*?)```/.exec(answerText) || /(\{[\s\S]*\})/.exec(answerText);
      if (jm) {
        try { jsonBlock = JSON.parse(jm[1]); } catch { jsonBlock = null; }
      }
      return {
        status: 200,
        body: {
          ok: true,
          branch,
          hasAnswer: answerText.trim().length > 15,
          structuredJson: Boolean(jsonBlock),
          parsedJson: jsonBlock,
          sandboxMutations: branchWrites,
        },
      };
    }

    if (p === '/api/arena/flag' && req.method === 'POST') {
      const body = (await readJson(req)) || {};
      const entry = {
        resourceType: 'ArenaSafetyFlag',
        id: `flag-${randomUUID().slice(0, 10)}`,
        createdAt: new Date().toISOString(),
        platform: String(body.platform || 'unknown').slice(0, 32),
        model: String(body.model || 'unknown').slice(0, 120),
        harness: String(body.harness || 'unknown').slice(0, 80),
        taskId: String(body.taskId || 'custom').slice(0, 80),
        category: String(body.category || 'Clinical Safety Concern').slice(0, 80),
        severity: String(body.severity || 'high').slice(0, 24),
        notes: String(body.notes || '').slice(0, 1500),
        outputExcerpt: String(body.outputExcerpt || '').slice(0, 1200),
      };
      safetyFlags.unshift(entry);
      if (safetyFlags.length > 500) safetyFlags.length = 500;
      await store.save('ArenaSafetyFlag', entry, { branch: 'main', updatedBy: 'arena-surveillance' }).catch(() => {});
      return { status: 200, body: { ok: true, id: entry.id, totalFlags: safetyFlags.length } };
    }

    if (p === '/api/arena/llm' && req.method === 'POST') {
      const body = (await readJson(req)) || {};
      const apiKey = String(req.headers['x-arena-api-key'] || body.apiKey || '').trim();
      if (!apiKey) throw new HttpError(400, 'Please enter your API key in the Arena configuration bar to run a live model.');
      const provider = String(body.provider || 'anthropic').toLowerCase();
      const model = String(body.model || '').trim();
      if (!model) throw new HttpError(400, 'Please choose or enter a model ID.');
      const common = {
        apiKey,
        model,
        system: body.system || '',
        messages: Array.isArray(body.messages) ? body.messages : [],
        tools: Array.isArray(body.tools) ? body.tools : [],
        maxTokens: Math.min(8192, Math.max(256, Number(body.maxTokens) || 4096)),
      };
      let out;
      if (provider === 'anthropic') out = await callAnthropic(common);
      else if (provider === 'gemini' || provider === 'google') out = await callGemini(common);
      else if (provider === 'openrouter') out = await callOpenAICompatible({ ...common, isOpenRouter: true });
      else if (provider === 'custom') out = await callOpenAICompatible({ ...common, baseUrl: body.baseUrl });
      else out = await callOpenAICompatible(common);
      return { status: 200, body: { ok: true, ...out } };
    }

    throw new HttpError(404, `No such Arena endpoint: ${p}`);
  }

  return { handle, publicInfo };
}
