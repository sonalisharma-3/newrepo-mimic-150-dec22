// Insurance: who covers the patient and when, whether a service needs authorization and on what rule, the
// authorization cases with their clocks, and the written policies. Read-only: nothing here files, decides or appeals.
import { ToolError, epochOf, round, norm, matchesText, uniq, completeness, intArg, listArg, isIsoish } from '../util.mjs';

const SIM = 'Insurance in this hospital is simulated: plans, policies and deadlines are the simulator\'s, each with the source it names.';
const CLOCK = 'Insurance records (coverage periods, service dates, deadlines) are on the wall clock. Clinical dates of imported patients are date-shifted and cannot be matched to them by date.';
const days = (ms) => (ms == null ? null : round(ms / 864e5, 1));
const strip = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_'))) : o);
const plansOf = (ctx) => ctx.shared('ins-plans', 60e3, async () => { const r = await ctx.call('GET', '/api/ins/plans'); return r.status === 200 && Array.isArray(r.body) ? r.body : []; });
const policiesOf = (ctx) => ctx.shared('ins-policies', 60e3, async () => { const r = await ctx.call('GET', '/api/ins/policies'); return r.status === 200 && Array.isArray(r.body) ? r.body : []; });
const insGet = async (ctx, path, params) => { const r = await ctx.call('GET', path, { params }); if (r.status >= 400) throw new ToolError(r.status === 403 ? 'not-permitted' : r.status === 404 ? 'not-found' : 'refused', `${path} was refused for role "${ctx.role}" (${r.status}): ${r.body?.error || r.body?.issue?.[0]?.diagnostics || ''}`, { status: r.status }); return r.body; };
const deadlineWords = (d) => (d ? Object.fromEntries(Object.entries(d).map(([k, v]) => [k.replace(/Ms$/, '_days'), days(v)])) : null);

async function coverageSummary(args, ctx) {
  const p = await ctx.patient(args.patient); if (args.date && !isIsoish(String(args.date))) throw new ToolError('invalid-input', '"date" must be an ISO date.');
  const b = await insGet(ctx, `/api/ins/coverage/${encodeURIComponent(p.id)}`, args.date ? { date: args.date } : {}); const all = await insGet(ctx, `/api/ins/coverage/${encodeURIComponent(p.id)}`, {});
  const card = b.card || {}; const inForce = new Set((b.coverage || []).map((c) => c.id)); const on = args.date || new Date().toISOString().slice(0, 10);
  const rows = (card.coverage || all.coverage || []).map((c) => ({
    coverage_id: c.id, order: c.order, plan: { id: c.plan, name: c.planName, type: c.type, insurer: c.insurer }, member_id: c.memberId ?? 'not recorded', period: { start: c.start ?? null, end: c.end ?? 'open-ended' }, status: c.status,
    in_force_on_date: args.date ? inForce.has(c.id) : (c.status === 'active' && (!c.start || c.start <= on) && (!c.end || c.end >= on)), entered_by: c.by ?? c._updatedBy ?? null, recorded_at: c._recordedAt ?? null,
    benefits: c.benefits ?? null, accumulators: c.accumulators ?? null, deadlines_source: c.deadlinesSource ?? null,
  }));
  const auth = await ctx.call('GET', '/api/ins/auth'); const cases = auth.status === 200 && Array.isArray(auth.body) ? auth.body.filter((a) => a.patient === p.id) : null;
  const claims = await ctx.call('GET', '/api/ins/claims'); const cl = claims.status === 200 && Array.isArray(claims.body) ? claims.body.filter((c) => c.patient === p.id) : null;
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch, as_of_date: on, date_basis: args.date ? 'the date given' : 'today on the wall clock',
    self_pay: Boolean(card.selfPay), coverage: rows, coverage_count: rows.length,
    ...(rows.length === 0 ? { no_coverage_note: card.selfPay ? 'The patient is marked self-pay.' : 'No coverage is on record. That means none was entered; it is not proof the patient is uninsured.' } : {}),
    ...(rows.length && !rows.some((r) => r.in_force_on_date) ? { gap: `No coverage on record is in force on ${on}. Check the periods above before assuming the patient is uninsured on that date.` } : {}),
    authorization_cases: cases ? { count: cases.length, cases: cases.slice(0, 50).map((a) => ({ case: a.id, status: a.status, services: (a.services || []).map((s) => s.code), plan: a.plan, submitted_at: a.submittedAt ?? null, decision_due: a.deadline ?? null })), note: 'auth_cases with "case" gives one in full.' } : `not visible to role "${ctx.role}" (${auth.status})`,
    claims: cl ? { count: cl.length, claims: cl.slice(0, 50).map((c) => ({ claim: c.id, status: c.status ?? null, encounter: c.encounter ?? null, total: c.total ?? c.billed ?? null, plan: c.planName ?? c.plan ?? null })) } : `not visible to role "${ctx.role}" (${claims.status})`,
    notes: [CLOCK, SIM, 'Which coverage is primary follows the "order" on record; coordination of benefits is not re-derived here.'],
  };
}

async function authRequirementCheck(args, ctx) {
  const p = await ctx.patient(args.patient); const services = (Array.isArray(args.services) ? args.services : listArg(args.services)).map((s) => (typeof s === 'string' ? { code: s.trim() } : { code: String(s.code || '').trim(), ...(s.units ? { units: Number(s.units) } : {}) })).filter((s) => s.code);
  if (!services.length) throw new ToolError('invalid-input', 'Give at least one service code (for example a CPT, HCPCS or RxNorm code) in "services". terminology_search can find codes.');
  const plans = await plansOf(ctx); const policies = await policiesOf(ctx); const cov = await ctx.call('GET', `/api/ins/coverage/${encodeURIComponent(p.id)}`, { params: args.service_date ? { date: args.service_date } : {} });
  const inForce = cov.status === 200 ? cov.body.coverage || [] : []; const defaults = [];
  const body = { patient: p.id, ...(args.service_date ? { serviceDate: args.service_date } : {}), ...(args.setting ? { setting: args.setting } : {}), ...(args.urgency ? { urgency: args.urgency } : {}) };
  if (!args.service_date) defaults.push('service_date not given: the platform used today (wall clock) to pick the coverage'); if (!args.setting) defaults.push('setting not given: the platform default applied'); if (!args.urgency) defaults.push('urgency not given: treated as standard');
  const results = [];
  for (const s of services.slice(0, 25)) {
    const r = await ctx.call('POST', '/api/ins/auth/need', { body: { ...body, services: [s] } });
    if (r.status >= 400) { results.push({ code: s.code, answer: 'not determined', reason: `The platform refused the check (${r.status}): ${r.body?.error || ''}` }); continue; }
    const n = r.body; const plan = plans.find((x) => x.id === n.plan) || null; const onList = plan ? (plan.authRequired || []).includes(s.code) : null;
    const applicable = policies.filter((x) => (x.appliesTo || []).some((a) => String(a.code) === s.code)); const knownAnywhere = plans.some((x) => (x.authRequired || []).includes(s.code)) || applicable.length > 0;
    results.push({
      code: s.code, authorization_needed: n.needed === true ? 'yes' : n.needed === false ? 'no rule on record requires it' : 'not determined', platform_reason: n.why ?? null,
      plan: n.plan ? { id: n.plan, name: n.planName ?? plan?.name ?? null, insurer: plan?.insurer ?? null } : 'no plan was found for this patient on the service date',
      on_the_plans_authorization_list: onList, policy: n.policy ? strip(n.policy) : applicable.length ? applicable.map((x) => ({ policy: x.policyId || x.id, version: x.version, title: x.title, effective: x.effective, source: x.source })) : 'no written policy on record applies to this code',
      decision_time_allowed: n.deadline ? { standard_days: days(n.deadline.standardMs), expedited_days: days(n.deadline.expeditedMs), source: plan?.deadlinesSource ?? null } : null,
      ...(n.needed === false && !knownAnywhere ? { caution: `The code "${s.code}" is on no plan's authorization list and no policy in this system. "No rule requires it" may mean the code is unknown here (wrong code system, typo, or a code the simulator does not carry), not that the service is exempt.` } : {}),
    });
  }
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch,
    inputs_used: { services: services.map((s) => s.code), service_date: args.service_date ?? null, setting: args.setting ?? null, urgency: args.urgency ?? null, defaults_applied: defaults },
    coverage_in_force: inForce.length ? inForce.map((c) => ({ plan: c.plan, name: c.planName, insurer: c.insurer, order: c.order, period: { start: c.start, end: c.end ?? 'open-ended' } })) : `none on record${args.service_date ? ` on ${args.service_date}` : ''}`,
    results, ...(services.length > 25 ? { warning: `Only the first 25 of ${services.length} codes were checked.` } : {}),
    notes: ['This reports what the plan\'s list and policies on record say. It does not request an authorization and does not decide whether the service is covered or medically necessary.', CLOCK, SIM],
  };
}

async function authCases(args, ctx) {
  const plans = await plansOf(ctx);
  if (args.case) {
    const a = await insGet(ctx, `/api/ins/auth/${encodeURIComponent(String(args.case))}`); const plan = plans.find((x) => x.id === a.plan) || null; const now = Date.now();
    const decided = (a.history || []).filter((h) => /denied|approved|partial|decid/i.test(h.what || '')).at(-1) || null; const denied = /den/i.test(a.status || '');
    const decidedAt = a.decidedAt ?? decided?.at ?? null; const appealBy = denied && decidedAt && plan?.deadlines?.appealFileMs ? new Date(epochOf(decidedAt) + plan.deadlines.appealFileMs).toISOString() : null;
    let stay = null; if (a.encounter) { const s = await ctx.call('GET', `/api/ins/stays/${encodeURIComponent(a.encounter)}`); stay = s.status === 200 ? { status: s.body.status, admitted_at: s.body.admittedAt, discharged_at: s.body.dischargedAt ?? null, midnights: s.body.midnightsSoFar ?? null, hours: s.body.hoursSoFar ?? null, observation_notice: s.body.observationNotice ?? null } : `not readable (${s.status})`; }
    let encounters = null; if (!a.encounter && a.patient) { try { const chart = await ctx.chart(a.patient); encounters = chart.of('Encounter').map((e) => ({ ref: `Encounter/${e.id}`, class: e.class?.code ?? null, start: e.period?.start ?? null, end: e.period?.end ?? null })).sort((x, y) => String(y.start).localeCompare(String(x.start))).slice(0, 8); } catch { encounters = null; } }
    return {
      branch: ctx.branch,
      case: { id: a.id, kind: a.kind, status: a.status, urgency: a.urgency, owner: a.owner ?? null, patient: a.patient ? `Patient/${a.patient}` : null, plan: { id: a.plan, name: a.planName, insurer: plan?.insurer ?? null }, member_id: a.memberId ?? null, coverage_id: a.coverage ?? null, services: a.services || [], diagnoses: a.diagnoses || [], setting: a.setting ?? null, service_date: a.serviceDate ?? 'not recorded', requesting_provider: a.requester ?? null, authorization_number: a.authNumber ?? 'none issued', linked_order: a.order ?? 'none', linked_encounter: a.encounter ? `Encounter/${a.encounter}` : 'none: the case is not linked to an encounter' },
      clocks: { submitted_at: a.submittedAt ?? null, decision_due: a.deadline ?? null, time_left_days: a.timeLeftMs != null ? days(a.timeLeftMs) : null, overdue: a.timeLeftMs != null ? a.timeLeftMs < 0 && !decidedAt : null, deadline_missed: a.deadlineMissed ? { at: a.deadlineMissed.at, rule: a.deadlineMissed.rule, meaning: a.deadlineMissed.text } : null, decided_at: decidedAt ?? 'no decision on record', appeal_must_be_filed_by: appealBy ? { at: appealBy, days_left: days(epochOf(appealBy) - now), basis: `decision time + the plan's appeal filing window of ${days(plan.deadlines.appealFileMs)} days`, source: plan.deadlinesSource ?? 'not stated' } : denied ? 'cannot be computed: the decision time or the plan\'s appeal window is not on record' : 'not applicable: the case is not denied', all_plan_windows_days: deadlineWords(plan?.deadlines), plan_rule_on_missed_deadline: plan?.onMissedDeadline ?? null, wall_clock_now: new Date(now).toISOString() },
      decision: { note: a.decisionNote ?? 'none on record', unmet_criteria: a.unmet?.length ? a.unmet : 'none listed', information_requested: a.infoNeeded?.length ? a.infoNeeded : 'none listed', letters: (a.letters || []).map((l) => ({ id: l.id, kind: l.kind ?? null, signed: Boolean(l.signedBy || l.signedAt), text: String(l.text || '').slice(0, 1500) })), peer_to_peer: a.peer || [], appeals: (a.appeals || []).map((x) => ({ id: x.id, level: x.level, status: x.status ?? null, filed_at: x.filedAt ?? null, reason: x.reason ?? null })) },
      what_was_sent: { values: a.sent?.values || [], documents: a.sent?.documents || [], messages: (a.messages || []).map((m) => ({ at: m.at, from: m.from, to: m.to, type: m.type, summary: m.summary })) },
      history: a.history || [],
      ...(stay ? { stay } : {}), ...(encounters ? { encounters_of_this_patient: { note: 'The case names no encounter. These are the patient\'s encounters, newest first, for the caller to match by content. Their dates are clinical (date-shifted) and cannot be matched to the service date by date.', encounters } } : {}),
      notes: ['Nothing was filed or decided. Whether to appeal, and on what grounds, is the caller\'s judgement; policy_lookup shows the criteria text.', CLOCK, SIM],
    };
  }
  const rows0 = await insGet(ctx, '/api/ins/auth', {}); let rows = Array.isArray(rows0) ? rows0 : rows0.rows || [];
  const total = rows.length; let scope = null;
  if (args.patient) { const p = await ctx.patient(args.patient); rows = rows.filter((a) => a.patient === p.id); scope = { ref: `Patient/${p.id}`, mrn: p.mrn }; }
  const st = listArg(args.status).map((s) => s.toLowerCase()); if (st.length) rows = rows.filter((a) => st.includes(String(a.status).toLowerCase()));
  if (args.text) rows = rows.filter((a) => matchesText([a.id, a.patientNumber, a.plan, a.status, a.kind, a.authNumber, a.decisionNote, ...(a.services || []).map((s) => s.code)].filter(Boolean).join(' '), args.text));
  if (args.overdue_only === true) rows = rows.filter((a) => a.timeLeftMs != null && a.timeLeftMs < 0 && /submitted|pend|review|info/i.test(a.status || ''));
  const sort = args.sort || 'deadline'; rows.sort((a, b) => (sort === 'submitted' ? String(b.submittedAt).localeCompare(String(a.submittedAt)) : (epochOf(a.deadline) ?? Infinity) - (epochOf(b.deadline) ?? Infinity)));
  const limit = intArg(args.limit, 50, 1, 500); const offset = intArg(args.offset, 0, 0, 1e6); const shown = rows.slice(offset, offset + limit);
  const byStatus = {}; for (const a of rows) byStatus[a.status] = (byStatus[a.status] || 0) + 1;
  return {
    branch: ctx.branch, ...(scope ? { patient: scope } : {}), completeness: completeness(rows.length, shown.length, { cases_visible_to_this_role: total, offset, sort: sort === 'submitted' ? 'newest submitted first' : 'earliest decision deadline first' }), by_status: byStatus,
    cases: shown.map((a) => ({ case: a.id, patient: a.patient ? `Patient/${a.patient}` : null, patient_number: a.patientNumber ?? null, kind: a.kind, status: a.status, urgency: a.urgency, services: (a.services || []).map((s) => `${s.code}${s.units > 1 ? ` x${s.units}` : ''}`), plan: a.plan, owner: a.owner ?? null, submitted_at: a.submittedAt ?? null, decision_due: a.deadline ?? null, time_left_days: a.timeLeftMs != null ? days(a.timeLeftMs) : null, authorization_number: a.authNumber ?? null, unmet_criteria: (a.unmet || []).length, information_requested: (a.infoNeeded || []).length, decision_note: a.decisionNote ?? null })),
    notes: ['Call again with "case" for one case in full (clocks, unmet criteria, letters, appeal deadline).', CLOCK],
  };
}

async function policyLookup(args, ctx) {
  const all = await policiesOf(ctx); const plans = await plansOf(ctx);
  if (!all.length) { const r = await ctx.call('GET', '/api/ins/policies'); if (r.status >= 400) throw new ToolError(r.status === 403 ? 'not-permitted' : 'refused', `The policy library was refused for role "${ctx.role}" (${r.status}).`); }
  const plansFor = (pol) => plans.filter((pl) => (pol.appliesTo || []).some((a) => (pl.authRequired || []).includes(String(a.code)))).map((pl) => ({ plan: pl.id, name: pl.name, insurer: pl.insurer }));
  if (args.policy) {
    const want = String(args.policy); const versions = all.filter((x) => (x.policyId || x.id) === want || x.id === want); if (!versions.length) throw new ToolError('not-found', `No policy "${want}" is in the library.`, { policies: uniq(all.map((x) => x.policyId || x.id)) });
    versions.sort((a, b) => String(b.effective).localeCompare(String(a.effective)) || Number(b.version) - Number(a.version)); const pol = args.version ? versions.find((v) => String(v.version) === String(args.version)) : versions[0];
    if (!pol) throw new ToolError('not-found', `Policy "${want}" has no version "${args.version}".`, { versions: versions.map((v) => v.version) });
    return {
      branch: ctx.branch,
      policy: { id: pol.policyId || pol.id, record_id: pol.id, version: pol.version, title: pol.title, effective: pol.effective ?? 'not recorded', source: pol.source ?? 'not stated', reviewed: Boolean(pol.reviewed), confirmed_by: pol.confirmedBy ?? null, confirmed_at: pol.confirmedAt ?? null, usable: pol.usable !== false, applies_to: pol.appliesTo || [], required_documents: pol.requiredDocuments || [],
        criteria: (pol.criteria || []).map((c, i) => ({ number: i + 1, id: c.id, text: c.text, evidence_expected: c.evidence ? strip(c.evidence) : 'not specified', ...(c.any ? { any_of: c.any } : {}), ...(c.all ? { all_of: c.all } : {}) })), machine_logic: pol.elm || pol.elmLibrary ? 'present (CQL/ELM)' : 'none: criteria are text and evidence hints only' },
      other_versions: versions.filter((v) => v !== pol).map((v) => ({ version: v.version, effective: v.effective, record_id: v.id })), version_note: args.version ? null : 'The newest version by effective date is shown. A case decided earlier may have been judged under an older version: check the effective date against the service date.',
      plans_requiring_authorization_for_these_codes: plansFor(pol),
      notes: ['Criteria are quoted from the library. Whether a patient meets a criterion is a judgement on the chart; this tool does not evaluate it.', SIM],
    };
  }
  let rows = all; const code = args.code ? String(args.code).trim() : null;
  if (code) rows = rows.filter((x) => (x.appliesTo || []).some((a) => String(a.code) === code));
  if (args.text) rows = rows.filter((x) => matchesText([x.title, x.policyId, x.id, x.source, ...(x.criteria || []).map((c) => c.text)].join(' '), args.text) || norm([x.title, ...(x.criteria || []).map((c) => c.text)].join(' ')).includes(norm(args.text)));
  if (args.plan) { const pl = plans.find((x) => x.id === args.plan || norm(x.name) === norm(args.plan)); if (!pl) throw new ToolError('not-found', `No plan "${args.plan}".`, { plans: plans.map((x) => ({ id: x.id, name: x.name })) }); rows = rows.filter((x) => (x.appliesTo || []).some((a) => (pl.authRequired || []).includes(String(a.code)))); }
  return {
    branch: ctx.branch, completeness: completeness(rows.length, rows.length, { policies_in_library: all.length }),
    policies: rows.map((x) => ({ policy: x.policyId || x.id, version: x.version, title: x.title, effective: x.effective ?? null, source: x.source ?? null, usable: x.usable !== false, applies_to: x.appliesTo || [], criteria: (x.criteria || []).length, plans_requiring_authorization: plansFor(x).map((pl) => pl.plan) })),
    ...(code && !rows.length ? { no_match_note: `No policy applies to code "${code}". Plans listing it for authorization: ${plans.filter((pl) => (pl.authRequired || []).includes(code)).map((pl) => pl.id).join(', ') || 'none'}. A code with no policy is not thereby covered or exempt.` } : {}),
    plans: plans.map((pl) => ({ plan: pl.id, name: pl.name, insurer: pl.insurer, type: pl.type, codes_requiring_authorization: pl.authRequired || [], referral_required: pl.referralRequired ?? null, windows_days: deadlineWords(pl.deadlines), deadlines_source: pl.deadlinesSource ?? null, on_missed_deadline: pl.onMissedDeadline ?? null, timely_filing_days: pl.timelyFilingDays ?? null })),
    notes: ['Call again with "policy" for the criteria text.', SIM],
  };
}

export const tools = [
  {
    name: 'coverage_summary', namespace: 'coverage', readOnly: true,
    title: 'Who covers this patient, and when',
    description: 'Lists the patient\'s insurance coverage on record with plan, insurer, member id, order (primary, secondary), period, whether it is in force on a given date, benefits and accumulators, who entered it, and the patient\'s authorization cases and claims in brief. Distinguishes "no coverage entered" from self-pay, and states that insurance dates are wall-clock while clinical dates are shifted.',
    input: { type: 'object', required: ['patient'], properties: { patient: { type: 'string', description: 'Patient id or MRN.' }, date: { type: 'string', description: 'ISO date to test coverage on. Default today (wall clock).' } } },
    removes: 'RC3, RC7, RC10. Practice frictions: S14 F10, S15 F8 (no end date or status), S15 F3, S15 F7 (plan, code list and policy in three places; bare codes), S14 F1, S16 F6 (coverage calendar against clinical dates).',
    example: { patient: '<MRN>' },
    handler: coverageSummary,
  },
  {
    name: 'auth_requirement_check', namespace: 'coverage', readOnly: true,
    title: 'Does this service need prior authorization, and on what rule',
    description: 'For each service code, asks the platform\'s own authorization rule whether prior authorization is needed for this patient, and reports the plan and insurer it was judged under, the coverage in force, whether the code is on the plan\'s list, any written policy that applies, the decision time allowed with its source, every input that was defaulted, and a caution when a "not needed" answer may only mean the code is unknown. It does not request an authorization.',
    input: { type: 'object', required: ['patient', 'services'], properties: { patient: { type: 'string' }, services: { type: 'array', items: { type: ['string', 'object'] }, description: 'Service codes, for example ["<CPT code>"] or [{ "code": "<code>", "units": 1 }].' }, service_date: { type: 'string', description: 'ISO date of service (wall clock).' }, setting: { type: 'string', description: 'For example outpatient, inpatient.' }, urgency: { type: 'string', enum: ['standard', 'expedited'] } } },
    removes: 'RC7, RC10. A look-up that is not a submission. Practice frictions: S14 F2 (only inside the submission form), S14 F6 (definitive answer with empty required fields), S14 F1 (which plan?), S14 F8 (mistyped code reads as "not needed").',
    example: { patient: '<MRN>', services: ['<CPT code>'], service_date: '<YYYY-MM-DD>' },
    handler: authRequirementCheck,
  },
  {
    name: 'auth_cases', namespace: 'coverage', readOnly: true,
    title: 'Authorization cases: the queue, or one case with its clocks',
    description: 'Lists prior-authorization cases (filter by patient, status, text, overdue; sorted by decision deadline) with counts by status, or returns one case in full: services, diagnoses, plan, what was sent, history, decision note, unmet criteria, information requested, letters, peer-to-peer and appeals, the decision deadline and time left, a missed-deadline rule if one fired, and for a denial the date an appeal must be filed by, computed from the plan\'s window with its cited source. Shows the linked encounter and stay status, or lists the patient\'s encounters when the case names none. It files and decides nothing.',
    input: { type: 'object', properties: { case: { type: 'string', description: 'Authorization case id.' }, patient: { type: 'string' }, status: { type: ['string', 'array'], description: 'One or more statuses.' }, text: { type: 'string' }, overdue_only: { type: 'boolean' }, sort: { type: 'string', enum: ['deadline', 'submitted'] }, limit: { type: 'integer' }, offset: { type: 'integer' } } },
    removes: 'RC1, RC3, RC2. Practice frictions: S16 F1, S16 F2 (case id not shown), S16 F3 (denial, admission and policy apart), S16 F4, S16 F5 (admission facts blank or conflicting), S16 F10, S14 F9, S15 F12 (no search, no ageing), S16 F12.',
    example: { patient: '<MRN>', status: 'denied' },
    handler: authCases,
  },
  {
    name: 'policy_lookup', namespace: 'coverage', readOnly: true,
    title: 'Coverage policies and plan rules as readable text',
    description: 'Lists the coverage policies in the library (filter by service code, text or plan) and every plan with its authorization list, time windows in days and their cited source. With a policy id: the criteria in order with the evidence each expects, effective date, version, source, required documents, other versions, and the plans that require authorization for its codes. Read-only; it does not evaluate a patient against the criteria.',
    input: { type: 'object', properties: { policy: { type: 'string', description: 'Policy id.' }, version: { type: 'string' }, code: { type: 'string', description: 'A service or drug code the policy applies to.' }, text: { type: 'string' }, plan: { type: 'string', description: 'Plan id or name.' } } },
    removes: 'RC4, RC9, RC10. Practice frictions: S15 F1 (raw JSON), S15 F2, S16 F8 (reading opens an edit dialog), S15 F4 (which plan), S15 F10 (no effective dates).',
    example: { code: '<service code>' },
    handler: policyLookup,
  },
];
