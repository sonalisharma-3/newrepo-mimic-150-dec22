// Combined tools: each is ONE tool with the features of two model-built tools.
// `run(call, args)` calls the parts through the model layers that own them
// (call(key, args) -> parsed JSON result, or { error }), and returns one answer.
// The parts stay unchanged in their own folders; nothing here re-implements them.

const pick = (args, names) => Object.fromEntries(names.filter((n) => args[n] !== undefined).map((n) => [n, args[n]]));
const has = (args, names) => names.some((n) => args[n] !== undefined && args[n] !== null && args[n] !== '');
const failed = (r) => r == null || r.error !== undefined;

export const COMBINED = {
  messages_send: {
    parts: ['opus:messages_send', 'opus:messages_compose_check'],
    description: 'Checks a patient message and, given a topic, previews or sends it. The check always runs: reading grade (target 6-8), clinical jargon with plain-language alternatives, unfilled placeholders, identifiers of other patients. With topic: builds the same Communication the chart builds (sender, recipient = patient, topic, payload, thread) and previews it; with commit:true it is sent on this branch. Without topic only the check runs.',
    inputSchema: { type: 'object', properties: {
      patient: { type: 'string' }, text: { type: 'string' }, topic: { type: 'string', description: 'Needed to preview or send; leave out to only check the text' },
      thread: { type: 'string' }, sender: { type: 'string' }, audience: { type: 'string', description: 'For the check, e.g. patient or caregiver' },
      commit: { type: 'boolean', description: 'true sends the message; default preview only' } }, required: ['patient', 'text'] },
    async run(call, a) {
      const check = await call('opus:messages_compose_check', pick(a, ['patient', 'text', 'audience']));
      if (!has(a, ['topic'])) return { check, send: null, note: 'Only checked: give topic to preview or send.' };
      const send = await call('opus:messages_send', pick(a, ['patient', 'text', 'topic', 'thread', 'sender', 'commit']));
      return { check, send };
    },
  },

  terminology_resolve: {
    parts: ['opus:terminology_resolve', 'opus:orders_catalog_search'],
    description: 'Looks a term up everywhere at once: codes and names (LOINC catalogue, MIMIC lab item ids with the LOINC crosswalk and real usage counts, medications, conditions, imaging) and the order catalogue (orderable labs, panels with components, imaging with modality, pathology, ECG and referrals, each with the exact EHR picker label). Give a term (name, abbreviation, code); optional domains for the code lookup, category and patient for the order catalogue.',
    inputSchema: { type: 'object', properties: {
      term: { type: 'string' }, domains: { type: 'array', items: { type: 'string' } }, category: { type: 'string', description: 'Order catalogue category' },
      patient: { type: 'string', description: 'Order catalogue: rank by this patient' }, limit: { type: 'integer' } }, required: ['term'] },
    async run(call, a) {
      const [codes, orderables] = await Promise.all([
        call('opus:terminology_resolve', pick(a, ['term', 'domains', 'limit'])),
        call('opus:orders_catalog_search', { query: a.term, ...pick(a, ['category', 'patient', 'limit']) }),
      ]);
      return { term: a.term, codes, orderables };
    },
  },

  write_commit: {
    parts: ['opus:write_commit', 'opus:write_preflight'],
    description: 'One FHIR create/update or $transition/$release/$acknowledge/$cosign on this practice branch, with its safety check built in. The check always runs first: may this role do it (and which roles may), a dry run of the exact record, and a stale-read check when you give expectedVersion. With dryRun:true it stops there. Otherwise the write happens only if the check passed (If-Match with the version, idempotency key, X-Reasoning from reason).',
    inputSchema: { type: 'object', properties: {
      resourceType: { type: 'string' }, id: { type: 'string' }, ref: { type: 'string' }, method: { type: 'string' }, operation: { type: 'string' }, body: { type: 'object' },
      expectedVersion: { type: 'string', description: 'The version you read; a stale read stops the write' }, ifMatch: { type: ['boolean', 'string'] },
      idempotencyKey: { type: 'string' }, reason: { type: 'string', description: 'Lands in the trace as the reason' },
      dryRun: { type: 'boolean', description: 'true: only check, never write' } } },
    async run(call, a) {
      const target = pick(a, ['resourceType', 'id', 'ref', 'method', 'operation', 'body']);
      // Same rule as the chart's "New care task" form: a new task must say who it is assigned to.
      const type = a.resourceType || a.body?.resourceType;
      const creating = !a.operation && !a.id && !a.ref && String(a.method || 'POST').toUpperCase() === 'POST';
      if (type === 'Task' && creating && !String(a.body?.owner?.display || a.body?.owner?.reference || '').trim()) {
        return { written: false, blockedBecause: 'a new Task needs an owner: who it is assigned to, as body.owner = { "display": "<team or person, e.g. Referral coordinator>" }' };
      }
      const check = await call('opus:write_preflight', { ...target, ...pick(a, ['expectedVersion']) });
      const blocked = failed(check) ? 'the check itself failed'
        : check.roleCheck?.allowed === false ? `role ${check.roleCheck.role} may not do this (roles that may: ${(check.roleCheck.rolesThatMay || []).join(', ')})`
        : check.dryRun && check.dryRun.ok === false ? 'the dry run was rejected'
        : check.stale === true || check.staleRead === true ? 'the record changed since the version you read' : null;
      if (a.dryRun === true) return { check, written: false, note: 'dryRun: nothing written' };
      if (blocked) return { check, written: false, blockedBecause: blocked };
      const write = await call('opus:write_commit', { ...target, ...pick(a, ['ifMatch', 'idempotencyKey', 'reason']) });
      return { check, write, written: !failed(write) };
    },
  },

  agent_context: {
    parts: ['opus:agent_context', 'opus:access_permission_advisor'],
    description: 'Who/where/when: role and what it may write, branch (and whether writes are allowed), system clock against the patient\'s date-shifted clinical time, as-of. Give patient for that patient\'s data epoch. Give role, goal, type + interaction, or record to also ask "may this role do that?": allowed or not, which roles may, and prerequisites (co-signature, pharmacist verification, final-before-release, critical acknowledgement).',
    inputSchema: { type: 'object', properties: {
      patient: { type: 'string' }, role: { type: 'string', description: 'Defaults to your role' }, goal: { type: 'string' },
      type: { type: 'string', description: 'FHIR type, e.g. DiagnosticReport' }, interaction: { type: 'string', description: 'create | update | transition | sign | cosign | verify ...' },
      record: { type: 'string', description: 'Type/id to check concrete prerequisites' } } },
    async run(call, a) {
      const ask = has(a, ['role', 'goal', 'type', 'interaction', 'record']);
      const [context, permission] = await Promise.all([
        call('opus:agent_context', pick(a, ['patient'])),
        ask ? call('opus:access_permission_advisor', pick(a, ['role', 'goal', 'type', 'interaction', 'record'])) : null,
      ]);
      return ask ? { context, permission } : { context };
    },
  },

  labs_organ_function: {
    parts: ['opus:labs_kidney', 'neon:labs.renal_hepatic_profile'],
    description: 'Kidney and liver function for one patient. Kidney: serum creatinine series with the KDIGO creatinine criteria at each draw (rise >=0.3 mg/dL within 48 h; 1.5x/2x/3x the lowest value in the prior 7 days) and the stage, in a window you choose. Profile: latest Cr/BUN, eGFR (CKD-EPI 2021, race-free), Cockcroft-Gault only when a weight is documented, liver tests, and what is missing before dosing decisions.',
    inputSchema: { type: 'object', properties: {
      patient: { type: 'string' }, from: { type: 'string', description: 'ISO start (clinical time), kidney series' }, to: { type: 'string' },
      around: { type: 'string', description: 'Anchor time; with hoursBefore/hoursAfter' }, hoursBefore: { type: 'number' }, hoursAfter: { type: 'number' },
      encounter: { type: 'string', description: 'Encounter id: restrict the kidney series to its period' } }, required: ['patient'] },
    async run(call, a) {
      const [kidney, profile] = await Promise.all([
        call('opus:labs_kidney', pick(a, ['patient', 'from', 'to', 'around', 'hoursBefore', 'hoursAfter', 'encounter'])),
        call('neon:labs.renal_hepatic_profile', pick(a, ['patient'])),
      ]);
      return { kidney, profile };
    },
  },

  labs_query: {
    parts: ['neon:labs.query', 'opus:labs_abnormal_scan'],
    description: 'Searches a patient\'s lab results across the whole chart by analyte name or regex, LOINC or MIMIC item id, and date range, with exact timestamps, units, reference ranges and qualitative values. With abnormalOnly (or criticalOnly) it also returns the abnormal scan: out-of-range and critical results grouped by analyte with count, worst value, latest value and unacknowledged critical flags. The scan covers from/to (or encounter) when given; with neither it covers only the last 72 h of the patient\'s labs (its window is returned), while the results list always covers the whole chart.',
    inputSchema: { type: 'object', properties: {
      patient: { type: 'string' }, analyte: { type: 'string', description: 'Name, abbreviation, regex, LOINC or item id' }, from: { type: 'string' }, to: { type: 'string' },
      abnormalOnly: { type: 'boolean' }, criticalOnly: { type: 'boolean', description: 'Abnormal scan: only critical (LL/HH)' },
      encounter: { type: 'string', description: 'Abnormal scan: restrict to this encounter' }, limit: { type: 'number', description: 'Rows, default 100, at most 500' } }, required: ['patient'] },
    async run(call, a) {
      const scan = a.abnormalOnly === true || a.criticalOnly === true;
      const [results, abnormalScan] = await Promise.all([
        call('neon:labs.query', { ...pick(a, ['patient', 'analyte', 'from', 'to', 'limit']), ...(scan ? { abnormalOnly: true } : {}) }),
        scan ? call('opus:labs_abnormal_scan', pick(a, ['patient', 'criticalOnly', 'from', 'to', 'encounter'])) : null,
      ]);
      const scanDefaultWindow = scan && !has(a, ['from', 'to', 'encounter']);
      return scan ? { results, abnormalScan, ...(scanDefaultWindow ? { abnormalScanNote: 'No from/to/encounter given: abnormalScan covers only the last 72 h of this patient\'s labs (see abnormalScan.window). results covers the whole chart. Give from/to to scan a longer period.' } : {}) } : { results };
    },
  },
};
