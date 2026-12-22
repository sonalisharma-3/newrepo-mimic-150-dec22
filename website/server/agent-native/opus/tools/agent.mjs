// agent_* and access_*: self-description, task-to-tool planning, batching with dependency piping, connection context,
// and a role/prerequisite advisor built on the platform's own permission map.
import { ToolError, similarity, tokens, ms, round } from '../core/util.mjs';
import { ROLES, permissionFor, mayWrite, rolesThatMay, knownRoleIds, orderModeRequired, describeWrite } from '../../../lib/roles.mjs';
import { isCritical } from '../../../lib/safety-alerts.mjs';

/** Curated workflow recipes: the tool chains that replace the GUI journeys seen in Phase 1 (and the ones predicted). */
const RECIPES = [
  { id: 'mar-audit', match: /\b(dose|doses|administ|mar|given|count|prn|medication|medications|drug|drugs|medication audit|how many times)\b/i, chain: ['patient_resolve', 'encounter_list', 'meds_reconcile', 'meds_administrations', 'meds_dose_totals'], why: 'Complete MAR history (no paging), order-vs-given reconciliation and per-day totals with provenance.' },
  { id: 'drug-response', match: /\b(response|after (the )?dose|effect of|did .* (lower|raise|improve)|before and after)\b/i, chain: ['meds_administrations', 'meds_response', 'timeline_compile'], why: 'Pairs each dose with the vital/lab before and after.' },
  { id: 'lab-trend', match: /\b(trend|creatinine|troponin|potassium|sodium|hemoglobin|lab|labs|result|aki|kidney|renal|egfr|crcl|lft|liver)\b/i, chain: ['labs_search', 'labs_trend', 'labs_kidney', 'labs_panel_grid'], why: 'Analyte lookup by name/abbreviation, full series with flags, slopes and KDIGO staging.' },
  { id: 'serial-imaging', match: /\b(x-?ray|cxr|radiograph|imaging|ct|ctpa|study|studies|prior|comparison|report|impression|opacity|effusion|pacs)\b/i, chain: ['imaging_studies', 'imaging_select_prior', 'imaging_report_diff', 'imaging_compare_strip', 'imaging_report'], why: 'Every study (no worklist filter), the right comparison prior, report deltas and a side-by-side image.' },
  { id: 'measurement', match: /\b(measure|ctr|cardiothoracic|ratio|diameter|length|size|mm|rv\/lv|annotation|ruler)\b/i, chain: ['imaging_dicom_inspect', 'imaging_render', 'imaging_measure', 'imaging_save_measurement', 'imaging_annotations'], why: 'Calibration check, render, calibrated geometry and a verified saved measurement.' },
  { id: 'ecg', match: /\b(ecg|ekg|qtc|qt|rhythm|st elevation|stemi|bundle branch|rbbb|lbbb|axis)\b/i, chain: ['ecg_list', 'ecg_analyze', 'ecg_compare', 'ecg_render', 'ecg_interpret'], why: 'Chronological ECGs with machine flags, waveform DSP, serial diff and a standard-paper PNG.' },
  { id: 'pathology', match: /\b(slide|pathology|tissue|biopsy|micron|µm|um|wsi|histology)\b/i, chain: ['pathology_slides', 'pathology_tissue_map', 'pathology_render_region', 'pathology_measure', 'pathology_save_annotation', 'pathology_annotations'], why: 'Find slides (with or without a case), locate tissue, render and measure in microns.' },
  { id: 'prior-auth', match: /\b(prior auth|authori[sz]ation|pa\b|precert|coverage|insurance|payer|plan|policy|criteria|cpt|hcpcs)\b/i, chain: ['payer_coverage', 'payer_pa_check', 'payer_policy_explorer', 'payer_evidence_map', 'payer_auth_submit'], why: 'Coverage, a read-only PA requirement check, the policy in force and chart evidence per criterion.' },
  { id: 'denial-appeal', match: /\b(denial|denied|appeal|claim|precertification|stay|inpatient|observation status|two-midnight)\b/i, chain: ['payer_case_forensics', 'payer_stay_review', 'encounter_list', 'timeline_compile', 'payer_evidence_map'], why: 'Auth/claim chain, encounter sequence (ED arrival, admission), deadlines and appeal prerequisites.' },
  { id: 'scheduling', match: /\b(schedule|appointment|book|slot|follow-?up visit|clinic|availability)\b/i, chain: ['schedule_find_slots', 'schedule_book', 'access_permission_advisor'], why: 'Conflict-free slots against booked appointments, then a guarded booking.' },
  { id: 'patient-message', match: /\b(message|portal|explain to the patient|letter|notify|communicat)\b/i, chain: ['imaging_report', 'messages_compose_check', 'messages_thread_status', 'messages_send'], why: 'Readability and release checks before a guarded send; delivery status after.' },
  { id: 'order', match: /\b(order|bmp|cmp|cbc|panel|place an order|request a test)\b/i, chain: ['orders_catalog_search', 'orders_place', 'access_permission_advisor'], why: 'Exact catalogue item (or closest superset), dry-run, then commit.' },
  { id: 'handoff', match: /\b(summary|summari[sz]e|handoff|what changed|since|overview|snapshot|chart review)\b/i, chain: ['patient_snapshot', 'timeline_state_diff', 'timeline_compile', 'labs_abnormal_scan'], why: 'Snapshot with missingness, then what changed in the window.' },
  { id: 'search', match: /\b(find|search|mention|documented|note|notes|plan|history of)\b/i, chain: ['chart_search', 'notes_read', 'provenance_trace'], why: 'Full-text/regex across notes, reports, orders and messages with exact source offsets.' },
  { id: 'codes', match: /\b(code|loinc|icd|rxnorm|ndc|abbreviation|what is|formulary)\b/i, chain: ['terminology_resolve', 'meds_resolve', 'problems_consolidate'], why: 'Local codes, abbreviations and crosswalks resolved with usage counts.' },
  { id: 'write', match: /\b(sign|save|write|update|create|submit|commit|document)\b/i, chain: ['access_permission_advisor', 'write_preflight', 'write_commit', 'provenance_trace'], why: 'Check permission and prerequisites, dry-run, commit with idempotency, verify the receipt.' },
];

/** Workflow prerequisites layered on top of the role map. */
const GOALS = {
  'place-order': { type: 'ServiceRequest', interaction: 'create', prereq: (role) => [orderModeRequired(role, 'ServiceRequest') ? { item: 'Order mode (verbal/telephone/protocol) extension required; the order then waits for a physician co-signature', status: 'unmet-until-provided' } : null, { item: 'No active duplicate of the same code (else 409 with duplicate-order, override needs a reason)', status: 'checked-at-write' }] },
  prescribe: { type: 'MedicationRequest', interaction: 'create', prereq: (role) => [orderModeRequired(role, 'MedicationRequest') ? { item: 'Order mode required (nurse-entered), physician co-signature follows', status: 'unmet-until-provided' } : null, { item: 'Pharmacist verification before the order becomes active on the MAR', status: 'after-write' }, { item: 'Allergy and interaction checks', status: 'checked-at-write' }] },
  'verify-medication': { type: 'MedicationRequest', interaction: 'verify', prereq: () => [{ item: 'Order in pending-verification (POST /api/pharmacy/orders/{id}/decision)', status: 'check-order' }] },
  'cosign-order': { type: 'ServiceRequest', interaction: 'cosign', prereq: () => [{ item: 'Order carries pending-cosign=true', status: 'check-order' }] },
  'administer-medication': { type: 'MedicationAdministration', interaction: 'create', prereq: () => [{ item: 'Order active and pharmacist-verified (or emergency override on STAT)', status: 'check-order' }, { item: 'Five rights: patient scan (MRN) and medication scan', status: 'checked-at-write' }, { item: 'High-alert drugs need a witness', status: 'checked-at-write' }] },
  'sign-imaging-report': { type: 'DiagnosticReport', interaction: 'sign', prereq: () => [{ item: 'Technique, findings and impression (conclusion) all present; no [bracket] placeholders', status: 'check-report' }, { item: 'Critical finding communicated if flagged critical', status: 'check-report' }] },
  'sign-note': { type: 'DocumentReference', interaction: 'sign', prereq: () => [{ item: 'Note exists in preliminary docStatus', status: 'check-record' }] },
  'release-result': { type: 'DiagnosticReport', interaction: '$release', prereq: () => [{ item: 'Result is final/amended/corrected/appended', status: 'check-record' }, { item: 'A critical result is acknowledged first', status: 'check-record' }] },
  'acknowledge-critical': { type: 'Observation', interaction: '$acknowledge', prereq: () => [{ item: 'Result flagged LL or HH', status: 'check-record' }] },
  'interpret-ecg': { type: 'DiagnosticReport', interaction: 'create', prereq: () => [{ item: 'Conclusion text before signing (POST /api/ecg/{id}/interpret then $transition to final)', status: 'check-report' }] },
  'save-image-measurement': { type: 'Observation', interaction: 'create', prereq: () => [{ item: 'Study exists on this branch; measurement saved preliminary', status: 'checked-at-write' }] },
  'book-appointment': { type: 'Appointment', interaction: 'create', prereq: () => [{ item: 'No overlapping booked appointment for patient/provider (schedule_find_slots checks; the platform does not)', status: 'agent-checks' }] },
  'send-patient-message': { type: 'Communication', interaction: 'create', prereq: () => [{ item: 'Result being discussed is released to the portal (else the patient reads a message without the report)', status: 'agent-checks' }] },
  'submit-prior-auth': { payer: ['administrator', 'nurse', 'physician'], prereq: () => [{ item: 'Hospital provider profile set up (409 otherwise)', status: 'checked-at-write' }, { item: 'Run payer_pa_check first: a "no PA needed" result leaves no record unless you document it', status: 'advice' }] },
  'check-eligibility': { payer: ['administrator', 'physician', 'nurse', 'coder'], prereq: () => [{ item: 'Writes 270/271 messages (not a pure read). payer_coverage is the read-only alternative', status: 'advice' }] },
  'file-appeal': { payer: ['administrator', 'nurse', 'physician', 'coder'], prereq: () => [{ item: 'Decision is denied / partially-approved / partially-paid / downgraded', status: 'check-record' }, { item: 'Appeal letter (kind appeal) signed by a physician', status: 'check-record' }, { item: 'Within the plan filing window; no other open appeal', status: 'check-record' }] },
  'build-claim': { payer: ['administrator', 'coder'], prereq: () => [{ item: 'Encounter coded (InsCoding) first', status: 'check-record' }] },
  'set-stay-status': { payer: ['administrator', 'physician'], prereq: () => [{ item: 'Inpatient needs expectedMidnights; changing from inpatient before discharge needs committee agreement (condition code 44)', status: 'check-record' }] },
};

function resolvePath(obj, pathStr) {
  const parts = String(pathStr).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let v = obj; for (const k of parts) { if (v == null) return undefined; v = v[k]; } return v;
}
function substitute(args, outputs) {
  const deps = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (typeof v.$ref === 'string') { const [step, ...rest] = v.$ref.split('.'); deps.add(step); return { __ref: step, path: rest.join('.') }; }
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    if (typeof v === 'string' && v.startsWith('$ref:')) { const [step, ...rest] = v.slice(5).split('.'); deps.add(step); return { __ref: step, path: rest.join('.') }; }
    return v;
  };
  const tpl = walk(args);
  const fill = (v) => {
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') { if ('__ref' in v) { const o = outputs.get(v.__ref); if (!o?.ok) throw new ToolError(`step ${v.__ref} failed or is missing`); return v.path ? resolvePath(o.result, v.path) : o.result; } return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])); }
    return v;
  };
  return { deps, fill: () => fill(tpl) };
}

export default [
  {
    name: 'agent_discover', title: 'Tool catalogue with root causes and examples',
    description: 'Lists every agent-native tool (name, dotted alias, namespace, read/write, inputs, root causes removed, frictions addressed, example). Filter by namespace, keyword or writes-only.',
    input: { namespace: { type: 'string' }, keyword: { type: 'string' }, writesOnly: { type: 'boolean' }, compact: { type: 'boolean', description: 'Names and one-line descriptions only' } },
    rootCauses: ['RC8', 'RC10'], frictions: ['S10 F1', 'S13 P2'], example: { namespace: 'labs' },
    async handler(a, env) {
      let tools = env.registry.catalog();
      if (a.namespace) tools = tools.filter((t) => t.namespace === a.namespace);
      if (a.writesOnly) tools = tools.filter((t) => t.write);
      if (a.keyword) { const k = a.keyword.toLowerCase(); tools = tools.filter((t) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(k)); }
      const namespaces = [...new Set(env.registry.catalog().map((t) => t.namespace))];
      if (a.compact) return { count: tools.length, namespaces, tools: tools.map((t) => ({ name: t.name, write: t.write, description: t.description.slice(0, 160) })) };
      return { count: tools.length, namespaces, tools: tools.map(({ inputSchema, ...t }) => ({ ...t, inputs: Object.fromEntries(Object.entries(inputSchema.properties).map(([k, v]) => [k, v.description || v.type])), required: inputSchema.required })) };
    },
  },
  {
    name: 'agent_recommend_tools', title: 'Plan a tool chain for a task',
    description: 'Given a free-text task (and optionally a role), returns the recommended tool chain with reasons, matched workflow recipes, lexical matches over the catalogue, and which write steps this role may or may not perform.',
    input: { task: { type: 'string' }, role: { type: 'string', description: 'Defaults to the connection role' }, max: { type: 'integer' } },
    required: ['task'], rootCauses: ['RC8', 'RC10'], frictions: ['S13 P2', 'S10 F1', 'S12 F10'], example: { task: 'count every dose of a drug during the last admission and check for orders never given' },
    async handler(a, env) {
      const role = a.role || env.role; const cat = env.registry.catalog();
      const recipes = RECIPES.filter((r) => r.match.test(a.task));
      const chain = []; const reasons = {};
      for (const r of recipes) for (const t of r.chain) if (!chain.includes(t)) { chain.push(t); reasons[t] = r.why; }
      const qt = tokens(a.task).filter((t) => t.length > 2);
      const lexical = cat.map((t) => ({ name: t.name, score: round(Math.max(...qt.map((q) => similarity(q, `${t.title} ${t.description}`)), 0) + qt.filter((q) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(q)).length * 0.15, 2) }))
        .filter((x) => x.score > 0.5).sort((x, y) => y.score - x.score).slice(0, 8);
      for (const l of lexical) if (!chain.includes(l.name) && chain.length < (a.max || 10)) { chain.push(l.name); reasons[l.name] = 'lexical match with the task'; }
      if (!chain.length) { chain.push('patient_snapshot', 'timeline_compile', 'chart_search'); Object.assign(reasons, { patient_snapshot: 'default start', timeline_compile: 'default start', chart_search: 'default start' }); }
      if (!chain.includes('patient_resolve') && /\b(n9\d{3,}|mrn|patient)\b/i.test(a.task)) chain.unshift('patient_resolve'), reasons.patient_resolve = 'resolve the patient first (any MRN/id)';
      const steps = chain.slice(0, a.max || 10).map((n) => { const t = cat.find((x) => x.name === n); return t && { tool: n, write: t.write, why: reasons[n], example: t.example, ...(t.write ? { roleMayWrite: role ? writeHint(n, role) : 'unknown role' } : {}) }; }).filter(Boolean);
      return { task: a.task, role, recipes: recipes.map((r) => r.id), steps, tip: 'Run independent read steps together with agent_batch; write tools preview by default (commit:true writes).' };
    },
  },
  {
    name: 'agent_batch', title: 'Run many tool calls in one round trip, with $ref piping',
    description: 'Executes up to 25 steps. Steps without references run in parallel; a step can use an earlier step\'s output with {"$ref":"<stepId>.<path>"} or "$ref:<stepId>.<path>" (e.g. "$ref:p.matches.0.id"). Shared token budget, per-step errors do not abort the batch; dependants of a failed step are skipped with the reason.',
    input: { steps: { type: 'array', items: { type: 'object' }, description: '[{ "id": "p", "tool": "patient_resolve", "args": {...} }, ...]' }, stopOnError: { type: 'boolean' } },
    required: ['steps'], rootCauses: ['RC1', 'RC8'], frictions: ['S05 E3', 'S13 F2', 'S11 F5'],
    example: { steps: [{ id: 'p', tool: 'patient_resolve', args: { patient: '<MRN>' } }, { id: 'labs', tool: 'labs_trend', args: { patient: '$ref:p.matches.0.id', analytes: ['creatinine'] } }] },
    async handler(a, env) {
      if (!Array.isArray(a.steps) || !a.steps.length) throw new ToolError('steps must be a non-empty array');
      if (a.steps.length > 25) throw new ToolError('At most 25 steps per batch');
      const steps = a.steps.map((s, i) => ({ id: String(s.id ?? i), tool: s.tool || s.name, args: s.args || s.arguments || {} }));
      if (steps.some((s) => ['agent_batch', 'agent.batch'].includes(s.tool))) throw new ToolError('Nested batches are not allowed');
      const ids = new Set(steps.map((s) => s.id)); if (ids.size !== steps.length) throw new ToolError('Step ids must be unique');
      const per = Math.max(1500, Math.floor((a.budget || 24000) / steps.length));
      const prepared = steps.map((s) => ({ ...s, ...substitute(s.args, null) }));
      for (const p of prepared) for (const d of p.deps) if (!ids.has(d) && !steps[Number(d)]) throw new ToolError(`Step ${p.id} references unknown step ${d}`);
      const outputs = new Map(); const pending = new Set(prepared.map((p) => p.id)); const t0 = Date.now();
      for (let round2 = 0; pending.size && round2 < 30; round2 += 1) {
        const ready = prepared.filter((p) => pending.has(p.id) && [...p.deps].every((d) => outputs.has(d) || outputs.has(steps[Number(d)]?.id)));
        if (!ready.length) throw new ToolError(`Dependency cycle among steps: ${[...pending].join(', ')}`);
        await Promise.all(ready.map(async (p) => {
          pending.delete(p.id);
          const t = Date.now();
          try {
            const args = substitute(p.args, outputs).fill();
            const out = await env.registry.call(p.tool, { budget: per, ...args }, env);
            const rec = { id: p.id, tool: out.tool, ok: true, ms: out.ms, result: out.result };
            outputs.set(p.id, rec); if (/^\d+$/.test(p.id) === false) outputs.set(String(steps.findIndex((s) => s.id === p.id)), rec);
          } catch (err) {
            const rec = { id: p.id, tool: p.tool, ok: false, ms: Date.now() - t, error: err.message, code: err.code || 'error', ...(err.hint ? { hint: err.hint } : {}) };
            outputs.set(p.id, rec); outputs.set(String(steps.findIndex((s) => s.id === p.id)), rec);
            if (a.stopOnError) pending.clear();
          }
        }));
      }
      const results = steps.map((s) => outputs.get(s.id) || { id: s.id, tool: s.tool, ok: false, error: 'not run', code: 'skipped' });
      return { steps: results.length, ok: results.filter((r) => r.ok).length, totalMs: Date.now() - t0, results };
    },
  },
  {
    name: 'agent_context', title: 'Connection context: role, branch, clocks, data epoch',
    description: 'Who/where/when: role and its write permissions, branch (and whether writes are allowed on it), system clock, as-of, and for a patient their data epoch and the offset between de-identified clinical years and system time.',
    input: { patient: { type: 'string', description: 'Optional: include this patient\'s data epoch' } },
    rootCauses: ['RC2', 'RC7', 'RC10'], frictions: ['S11 F6', 'S13 F7', 'S20 P3', 'S01 F3', 'S12 F8'], example: { patient: '<MRN>' },
    async handler(a, env) {
      const perm = permissionFor(env.role);
      let branch = { id: env.branch, writable: env.branch !== 'main' || !env.forbidWrites };
      if (env.branch !== 'main') { const b = await env.store.getBranch(env.branch); branch = { ...branch, parent: b.parentBranch, forkedAt: b.forkedAt, kind: b.kind, careCap: b.careCap }; }
      const out = {
        role: env.role, roleKnown: Boolean(perm), roleLabel: perm?.label ?? null, user: env.actor.id,
        writes: perm ? (perm.writes === '*' ? 'everything a person may do' : perm.writes) : `unknown role; known: ${knownRoleIds().join(', ')}`,
        apps: perm?.apps ?? [], branch, asOf: env.asOf, systemNow: env.store.now(),
        rules: ['Reads use this branch (copy-on-write view of main).', branch.writable ? 'Writes are allowed on this branch through the platform routes.' : 'Writes are refused: connect with ?branch=<practice copy>.', 'clinicalTime = when it happened (shifted years); recordedAt = when filed in this system.'],
      };
      if (a.patient) {
        const p = await env.data.resolvePatient(a.patient);
        const epoch = await env.data.epochOf(p.id);
        const offsetYears = epoch.last ? round((ms(epoch.last) - Date.parse(out.systemNow)) / (365.25 * 86400e3), 1) : null;
        out.patient = { ref: `Patient/${p.id}`, epoch, clinicalYearsAheadOfSystemClock: offsetYears, note: offsetYears > 0 ? 'Clinical dates are de-identified into the future: they are past events. Do not treat them as upcoming.' : null };
        out._patientRef = `Patient/${p.id}`;
      }
      return out;
    },
  },
  {
    name: 'access_permission_advisor', title: 'Can this role do X? What is missing?',
    description: 'Evaluates the platform\'s own permission map for a role and either (a) a resource type + interaction or (b) a workflow goal, and returns allowed, the roles that may, and workflow prerequisites (co-signature, pharmacist verification, final-before-release, critical acknowledgement, signed appeal letter, branch). Optionally checks a concrete record.',
    input: {
      role: { type: 'string', description: 'Defaults to the connection role' }, goal: { type: 'string', enum: Object.keys(GOALS) },
      type: { type: 'string', description: 'FHIR type, e.g. DiagnosticReport' }, interaction: { type: 'string', description: 'create | update | transition | sign | cosign | verify | $release | $acknowledge' },
      record: { type: 'string', description: 'Optional Type/id to check concrete prerequisites (status, critical acknowledgement, pending co-signature)' },
    },
    rootCauses: ['RC10', 'RC9'], frictions: ['S14 F1', 'S17 E4', 'S16 P3', 'S14 F7'], example: { role: 'billing', goal: 'check-eligibility' },
    async handler(a, env) {
      const role = a.role || env.role; const perm = permissionFor(role);
      if (!perm) return { role, known: false, knownRoles: knownRoleIds(), note: 'Unknown roles are refused on every write.' };
      const out = { role, label: perm.label, branchWritable: env.branch !== 'main', checks: [] };
      if (a.goal) {
        const g = GOALS[a.goal];
        if (g.payer) {
          const raw = role; const allowed = g.payer.includes(raw);
          out.checks.push({ goal: a.goal, allowed, rolesThatMay: g.payer, note: role === 'billing' ? 'The payer routes compare the literal role: "billing" is refused on hospital payer writes even though it aliases to coder for chart permissions.' : null });
        } else {
          const allowed = mayWrite(role, g.type, g.interaction);
          out.checks.push({ goal: a.goal, type: g.type, interaction: g.interaction, allowed, action: describeWrite(g.type, g.interaction), rolesThatMay: rolesThatMay(g.type, g.interaction).map((r) => ROLES.find((x) => x.id === r)?.label || r) });
        }
        out.prerequisites = g.prereq(role).filter(Boolean);
      }
      if (a.type) {
        const inter = a.interaction || 'create';
        out.checks.push({ type: a.type, interaction: inter, allowed: mayWrite(role, a.type, inter), action: describeWrite(a.type, inter), rolesThatMay: rolesThatMay(a.type, inter) });
      }
      if (a.record) {
        const [type, id] = a.record.split('/'); const r = await env.data.get(type, id);
        if (!r) out.record = { ref: a.record, found: false };
        else {
          const status = type === 'DocumentReference' ? (r.docStatus ?? 'preliminary') : r.status;
          const ext = (u) => (r.extension || []).find((e) => e.url === u);
          out.record = {
            ref: a.record, found: true, status, lifecycle: ext('urn:hospital-desktop:lifecycle')?.valueCode ?? null,
            final: ['final', 'amended', 'corrected', 'appended'].includes(status), critical: isCritical(r), criticalAcknowledged: Boolean(r._ack),
            pendingCosign: ext('urn:hospital-desktop:pending-cosign')?.valueBoolean === true, releasedToPortal: Boolean(r._released),
            sections: type === 'DiagnosticReport' ? { technique: Boolean(ext('urn:hospital-desktop:report-technique')?.valueString), findings: Boolean(ext('urn:hospital-desktop:report-findings')?.valueString), conclusion: Boolean(r.conclusion) } : undefined,
          };
          if (out.record.critical && !out.record.criticalAcknowledged) out.record.blocker = 'Critical result not acknowledged: release is refused until $acknowledge.';
        }
      }
      if (env.branch === 'main' && env.forbidWrites) out.branchNote = 'This connection is on main: every write tool will refuse. Use ?branch=<practice copy>.';
      return out;
    },
  },
];

function writeHint(tool, role) {
  const map = { orders_place: ['ServiceRequest', 'create'], schedule_book: ['Appointment', 'create'], messages_send: ['Communication', 'create'], imaging_save_measurement: ['Observation', 'create'], write_commit: [null, null], write_preflight: [null, null] };
  const [t, i] = map[tool] || [null, null];
  if (!t) return 'depends on the record (use access_permission_advisor)';
  const ok = mayWrite(role, t, i);
  return ok ? 'allowed' : orderModeRequired(role, t) ? 'only with an order mode (verbal/telephone/protocol), then co-signature' : `refused for ${role}; may: ${rolesThatMay(t, i).join(', ')}`;
}
