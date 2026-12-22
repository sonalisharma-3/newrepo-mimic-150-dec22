// payer_*: the hospital side of coverage and prior authorization. Coverage with plan rules on the service date, a
// need check per code with existing authorizations, policy versions and diffs, a criterion-by-criterion evidence map
// that searches the WHOLE chart for what could be attached (and says what cannot be attached), rule-level forensics for
// a pended/denied case, the two-midnight stay review, and submission through the payer route. Nothing here decides.
import { ToolError, round, idFromRef, toIso, ctMs, codings, conceptText } from '../core/util.mjs';
import { LOINC_XWALK } from '../core/clinical.mjs';
import { createInsApi } from '../../../lib/payer/api.mjs';
import { evaluate, triage } from '../../../lib/payer/policies.mjs';
import { evaluateWithElm } from '../../../lib/payer/cql.mjs';
import { loadPatient } from './patient.mjs';
import { textsOf } from './orders.mjs';

const INS = new WeakMap();
const ins = (env) => { let x = INS.get(env.store); if (!x) { x = createInsApi({ store: env.store }); INS.set(env.store, x); } return x; };
const ictx = (env) => ({ actor: env.actor, branch: env.branch, asOf: env.asOf ?? null, runId: env.runId ?? null, why: 'agent-native read' });
const day = (v) => String(v || '').slice(0, 10);
const strip = ({ _seq, meta, _groupKey, _org, _branch, _sandbox, _released, _validAt, _recordedAt, _updatedBy, _patient, ...d }) => d;
const NEG = /\b(no|not|without|negative for|denies|denied|free of|absent|ruled out|no evidence of)\b[^.;:\n]{0,40}$/i;
const STOP = new Set(['documented', 'either', 'within', 'previous', 'months', 'least', 'weeks', 'history', 'active', 'condition', 'qualifying', 'diagnosis', 'performed', 'without', 'contrast', 'structured', 'management', 'therapy']);
const msToDays = (v) => (v == null ? null : round(v / 86400000, 1));

async function services(a) {
  const list = (a.services || (a.code ? [{ code: a.code }] : [])).map((s) => (typeof s === 'string' ? { code: s } : s)).filter((s) => s?.code);
  if (!list.length) throw new ToolError('Give services:[{code}] (CPT/HCPCS/RxNorm/admission code) or code.');
  return list.map((s) => ({ code: String(s.code), units: s.units ?? 1, ...(s.modifiers ? { modifiers: s.modifiers } : {}) }));
}
function serviceDateOf(env, a) { return day(a.serviceDate || env.store.now()); }
async function existingAuths(env, pid, codes) {
  const I = ins(env); const ctx = ictx(env); const rows = await I.auths.workQueue(ctx, { patient: pid });
  return rows.filter((r) => (r.services || []).some((s) => codes.includes(String(s.code)))).map((r) => ({ id: r.id, status: r.status, services: (r.services || []).map((s) => s.code), authNumber: r.authNumber ?? null, validFrom: r.from ?? null, validTo: r.to ?? null, expired: r.expired, unitsApproved: r.units ?? null, unitsUsed: r.unitsUsed ?? 0, deadline: r.deadline ?? null, timeLeftHours: r.timeLeftMs != null ? round(r.timeLeftMs / 3600000, 1) : null, infoNeeded: r.infoNeeded, unmet: (r.unmet || []).map((u) => u.text || u) }));
}
function policyDiff(a, b) {
  if (!a || !b) return null; const A = new Map(a.criteria.map((c) => [c.id, c])); const B = new Map(b.criteria.map((c) => [c.id, c]));
  return { from: a.version, to: b.version, added: [...B.keys()].filter((k) => !A.has(k)).map((k) => ({ id: k, text: B.get(k).text })), removed: [...A.keys()].filter((k) => !B.has(k)).map((k) => ({ id: k, text: A.get(k).text })), changed: [...B.keys()].filter((k) => A.has(k) && JSON.stringify(A.get(k)) !== JSON.stringify(B.get(k))).map((k) => ({ id: k, before: A.get(k).text, after: B.get(k).text, evidenceBefore: A.get(k).evidence, evidenceAfter: B.get(k).evidence })), requiredDocuments: JSON.stringify(a.requiredDocuments || []) === JSON.stringify(b.requiredDocuments || []) ? null : { before: a.requiredDocuments || [], after: b.requiredDocuments || [] } };
}

/** Chart-wide candidates for each criterion. Only DocumentReference notes and quantity Observations can be attached. */
async function candidatesFor(env, pid, policy) {
  const conds = await env.data.forPatient('Condition', pid);
  const dxCodes = conds.flatMap((c) => codings(c.code).map((x) => ({ code: String(x.code).replace('.', '').toUpperCase(), display: x.display || conceptText(c.code), system: x.system, ref: `Condition/${c.id}`, status: c.clinicalStatus?.coding?.[0]?.code ?? null, verification: c.verificationStatus?.coding?.[0]?.code ?? null })));
  const notes = await env.data.forPatient('DocumentReference', pid); const reports = await env.data.forPatient('DiagnosticReport', pid);
  const labs = await env.data.labs(pid);
  const out = {};
  for (const cr of policy.criteria) {
    const e = cr.evidence || {}; const c = { attachable: [], notAttachable: [], hints: [] };
    if (e.kind === 'diagnosis') {
      const wants = (e.codes || []).map((x) => String(x).replace('.', '').toUpperCase());
      c.attachable = dxCodes.filter((d) => wants.some((w) => d.code.startsWith(w))).map((d) => ({ diagnosis: d.code, display: d.display, source: d.ref, clinicalStatus: d.status, how: 'add to diagnoses[]' }));
      if (!c.attachable.length) c.hints.push(dxCodes.length ? `None of the patient's ${dxCodes.length} coded diagnoses matches ${wants.slice(0, 8).join(', ')}${wants.length > 8 ? '…' : ''}.` : 'The patient has no coded diagnoses.');
    } else if (e.kind === 'value') {
      const hits = labs.filter((o) => codings(o.code).some((x) => x.code === e.code || LOINC_XWALK[x.code]?.[0] === e.code) && o.valueQuantity?.value != null).sort((x, y) => (ctMs(y) ?? 0) - (ctMs(x) ?? 0));
      c.attachable = hits.slice(0, 5).map((o) => { const v = o.valueQuantity.value; const t = e.threshold; const ok = { '>': v > t, '>=': v >= t, '<': v < t, '<=': v <= t, '=': v === t }[e.op || '>=']; return { observation: `Observation/${o.id}`, value: v, unit: o.valueQuantity.unit ?? null, at: toIso(o.effectiveDateTime), meetsThreshold: ok ?? null, how: 'add id to observations[]', viaCrosswalk: !codings(o.code).some((x) => x.code === e.code) }; });
      if (c.attachable.some((x) => x.viaCrosswalk)) c.hints.push(`The payer evaluator matches the observation's FIRST code against ${e.code}; a crosswalked local code may not be recognised as this value.`);
      if (!hits.length) c.hints.push(`No result coded ${e.code} for this patient.`);
      else if (hits.length > 5) c.hints.push(`${hits.length} results coded ${e.code}; the 5 most recent are listed.`);
    } else if (e.kind === 'document') {
      const types = (e.types || []).map((t) => String(t).toLowerCase());
      c.attachable = notes.filter((d) => types.some((t) => `${d.type?.text || ''} ${d.description || ''} ${conceptText(d.type) || ''}`.toLowerCase().includes(t))).map((d) => ({ document: `DocumentReference/${d.id}`, title: d.type?.text || d.description || conceptText(d.type), how: 'add id to documents[]' }));
      if (!c.attachable.length) c.hints.push(`No note titled like ${types.join(' / ')}. Attachments are matched on the note title.`);
    }
    if (e.kind === 'text' || e.kind === 'answer' || e.kind === 'judgement' || !e.kind || (e.kind !== 'diagnosis' && !c.attachable.length)) {
      const phrases = e.any?.length ? e.any.map((p) => String(p).toLowerCase()) : [...new Set(String(cr.text).toLowerCase().replace(/\([^)]*\)/g, ' ').split(/[^a-z-]+/).filter((w) => w.length >= 6 && !STOP.has(w)))].slice(0, 8);
      const scan = (rec, kind) => { for (const { field, text } of textsOf(rec)) { const low = text.toLowerCase(); for (const p of phrases) { const i = low.indexOf(p); if (i < 0) continue; const before = text.slice(Math.max(0, i - 60), i).replace(/\s+/g, ' '); const ctx = NEG.test(before) ? 'negated' : 'affirmed'; const row = { phrase: p, context: ctx, source: `${rec.resourceType}/${rec.id}`, field, snippet: text.slice(Math.max(0, i - 60), i + p.length + 60).replace(/\s+/g, ' ') }; if (kind === 'note') c.attachable.push({ ...row, document: `DocumentReference/${rec.id}`, how: 'add id to documents[]' }); else c.notAttachable.push({ ...row, why: 'Diagnostic reports cannot be attached to a prior-auth request (only notes). Quote it in statement, or document it in a note.' }); } } };
      for (const d of notes) scan(d, 'note'); for (const r of reports) scan(r, 'report');
      c.attachable = c.attachable.slice(0, 8); c.notAttachable = c.notAttachable.slice(0, 8);
      if (e.kind === 'answer' || e.kind === 'judgement' || !e.kind) c.hints.push('A person must answer this criterion (questionnaire). Mentions above are hints for that person, not an answer.');
      if (phrases.length && !c.attachable.length && !c.notAttachable.length) c.hints.push(`No mention of ${phrases.slice(0, 5).join(', ')} in notes or reports. Not mentioned is not the same as absent.`);
    }
    out[cr.id] = c;
  }
  return { out, dxCodes };
}

export default [
  {
    name: 'payer_coverage', title: 'Coverage, plan rules and benefits for a patient on a service date',
    description: 'Active coverages in COB order on the service date (default: the simulation clock, since clinical dates are de-identified/shifted), each with plan type, member id, services on the plan\'s prior-auth list, decision/appeal deadlines (in days), appeal routes, gold-card rule, benefits and the member card. Self-pay and no-coverage are explicit. This reads the plan on file: it does not run an eligibility check with the insurer (no 270/271 is sent or recorded). When a task asks you to run the eligibility check, run it in the insurance app.',
    input: { patient: { type: 'string' }, serviceDate: { type: 'string' } }, required: ['patient'], rootCauses: ['RC11'], frictions: ['S14 F2', 'S15 E4', 'S15 P2'], example: { patient: '<mrn>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const I = ins(env); const ctx = ictx(env); const on = serviceDateOf(env, a);
      const covs = await I.plans.coverageOf(ctx, pid, on); const all = (await env.data.query('InsCoverage')).filter((x) => x.patient === pid).map(strip);
      const rows = []; for (const c of covs) {
        const plan = c.plan ? await env.data.get('InsPlan', c.plan) : null;
        rows.push({ coverage: c.id, order: c.order === 2 ? 'secondary' : 'primary', type: c.type, insurer: c.insurer ?? null, plan: plan ? { id: plan.id, name: plan.name, type: plan.type, authRequired: plan.authRequired || [], deadlinesDays: Object.fromEntries(Object.entries(plan.deadlines || {}).map(([k, v]) => [k.replace(/Ms$/, ''), msToDays(v)])), deadlinesSource: plan.deadlinesSource ?? null, appeals: plan.appeals || [], goldCard: plan.goldCard ?? null, benefits: plan.benefits ?? null, prepayReview: plan.prepayReview || [] } : null, memberId: c.memberId ?? null, start: c.start ?? null, end: c.end ?? null });
      }
      const lib = await I.policies.library(ctx);
      for (const r of rows) if (r.plan) r.plan.authRequiredDetail = r.plan.authRequired.map((code) => { const ps = lib.filter((p) => p.usable !== false && (p.appliesTo || []).some((x) => String(x.code) === String(code))); const top = ps.sort((x, y) => String(y.version).localeCompare(String(x.version), undefined, { numeric: true }))[0]; return { code, description: top?.appliesTo?.find((x) => String(x.code) === String(code))?.display ?? null, policy: top ? { id: top.id, version: top.version, title: top.title } : null }; });
      let card = null; try { card = await I.plans.card(ctx, pid); } catch { card = null; }
      return { patient: pref, serviceDate: on, status: rows.length ? (rows.some((r) => r.type === 'self-pay') ? 'self-pay' : 'insured') : 'no-active-coverage', coverages: rows, inactiveOrOtherDates: all.filter((x) => !covs.some((c) => c.id === x.id)).map((x) => ({ coverage: x.id, status: x.status, start: x.start ?? null, end: x.end ?? null, plan: x.plan ?? null })), card, dateNote: 'Coverage is checked on the service date (simulation clock by default). Clinical record dates in this hospital are shifted and are not coverage dates.', _patientRef: pref };
    },
  },
  {
    name: 'payer_pa_check', title: 'Does this service need prior authorization, per code, with existing auths and the governing policy',
    description: 'Runs the platform\'s need check (CRD) for the services on the service date and setting, and adds: which codes individually are on the plan\'s list, existing authorizations for the same codes (status, number, validity window, units used), the governing policy version with criteria kinds and required documents, and the deadline the insurer has. Emergency setting (POS 23) or urgency emergency never needs auth. Diagnoses do not change whether auth is needed.',
    input: { patient: { type: 'string' }, services: { type: 'array', items: { type: ['object', 'string'] } }, code: { type: 'string' }, serviceDate: { type: 'string' }, setting: { type: 'string', description: 'Place of service code, e.g. 11 office, 19/22 outpatient hospital, 21 inpatient, 23 emergency' }, urgency: { type: 'string', enum: ['standard', 'expedited', 'emergency'] }, kind: { type: 'string', enum: ['initial', 'extension', 'retro', 'concurrent', 'post-acute'] } },
    required: ['patient'], rootCauses: ['RC11'], frictions: ['S14 F2', 'S14 F3', 'S14 F6', 'S14 F7', 'S16 F1'], example: { patient: '<mrn>', services: [{ code: '<CPT/HCPCS>' }] },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const I = ins(env); const ctx = ictx(env); const svc = await services(a); const on = serviceDateOf(env, a);
      const need = await I.auths.need({ patient: pid, services: svc, serviceDate: on, setting: a.setting, urgency: a.urgency, kind: a.kind }, ctx);
      const cov = (await I.plans.coverageOf(ctx, pid, on))[0]; const plan = cov?.plan ? await env.data.get('InsPlan', cov.plan) : null;
      const perCode = svc.map((s) => ({ code: s.code, onPlanList: plan ? (plan.authRequired || []).includes(s.code) : null }));
      const existing = await existingAuths(env, pid, svc.map((s) => s.code));
      const usable = existing.filter((x) => ['approved', 'partially-approved'].includes(x.status) && !x.expired && (!x.validTo || on <= x.validTo) && (!x.validFrom || on >= x.validFrom));
      return { patient: pref, serviceDate: on, setting: a.setting ?? null, needed: need.needed, why: need.why ?? null, selfPay: need.selfPay ?? false, plan: need.planName ?? null, perCode, existingAuthorizations: existing, alreadyCovered: usable.length ? usable.map((u) => u.id) : null, policy: need.policy ?? null, planVersion: plan?.meta?.versionId ?? null, notConsidered: ['diagnosis codes (they do not change whether auth is needed)', ...(a.setting ? [] : ['place of service (none given: emergency exemption not applied)']), ...(a.urgency ? [] : ['urgency (none given)'])], insurerDeadlineDays: need.deadline ? { standard: msToDays(need.deadline.standardMs), expedited: msToDays(need.deadline.expeditedMs) } : null, whoMaySubmit: ['administrator', 'nurse', 'physician'], note: 'This is the plan\'s rule check, not a coverage decision. Only the insurer decides.', _patientRef: pref };
    },
  },
  {
    name: 'payer_policy_explorer', title: 'Payer policies by code or text, with every version and what changed',
    description: 'Searches the policy library (confirmed policies and reference drafts) by service code, text or id; returns each policy\'s versions, usable flag, criteria with evidence kinds (diagnosis codes, value thresholds, text phrases, required documents, questionnaire answers) and a version-to-version diff, plus which version applies on a service date.',
    input: { code: { type: 'string' }, text: { type: 'string' }, policyId: { type: 'string' }, serviceDate: { type: 'string' } }, rootCauses: ['RC11'], frictions: ['S15 P1', 'S15 P2', 'S15 E5'], example: { code: '<CPT/HCPCS>' },
    async handler(a, env) {
      if (!a.code && !a.text && !a.policyId) throw new ToolError('Give code, text or policyId.');
      const I = ins(env); const ctx = ictx(env); let lib = await I.policies.library(ctx, { code: a.code || null });
      if (a.text) { const t = a.text.toLowerCase(); lib = lib.filter((p) => `${p.title} ${(p.criteria || []).map((c) => c.text).join(' ')}`.toLowerCase().includes(t)); }
      if (a.policyId) lib = lib.filter((p) => (p.policyId || p.id).startsWith(a.policyId) || p.id === a.policyId);
      const groups = new Map(); for (const p of lib) { const k = p.policyId || String(p.id).replace(/--v\d+$/, ''); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
      let applies = null; if (a.code) { try { const pf = await I.policies.policyFor(ctx, [a.code], serviceDateOf(env, a)); applies = pf ? { id: pf.id, version: pf.version, title: pf.title } : null; } catch { applies = null; } }
      const policies = [...groups.entries()].map(([k, vs]) => { vs.sort((x, y) => String(x.version).localeCompare(String(y.version), undefined, { numeric: true })); const latest = vs[vs.length - 1];
        return { policy: k, title: latest.title, source: latest.source ?? null, versions: vs.map((v) => ({ id: v.id, version: v.version, usable: v.usable !== false, from: v.from || 'confirmed', effective: v.effective ?? v.effectiveFrom ?? null })), appliesTo: latest.appliesTo || [], requiredDocuments: latest.requiredDocuments || [], criteria: (latest.criteria || []).map((c) => ({ id: c.id, text: c.text, kind: c.evidence?.kind || 'judgement', ...(c.evidence?.codes ? { codes: c.evidence.codes } : {}), ...(c.evidence?.code ? { code: c.evidence.code, op: c.evidence.op, threshold: c.evidence.threshold } : {}), ...(c.evidence?.any ? { phrases: c.evidence.any } : {}), ...(c.evidence?.types ? { documentTypes: c.evidence.types } : {}), ...(c.exception ? { exception: true } : {}) })), diffs: vs.slice(1).map((v, i) => policyDiff(vs[i], v)) }; });
      const plansAll = (await env.data.query('InsPlan')).filter((pl) => pl.status !== 'retired');
      for (const pol of policies) pol.plansRequiringAuth = plansAll.filter((pl) => (pl.authRequired || []).some((c) => pol.appliesTo.some((x) => String(x.code) === String(c)))).map((pl) => ({ id: pl.id, name: pl.name }));
      return { query: { code: a.code ?? null, text: a.text ?? null, policyId: a.policyId ?? null }, appliesOnServiceDate: applies, total: policies.length, policies, note: 'Policies marked SIMULATED are not any real insurer\'s policy.' };
    },
  },
  {
    name: 'payer_evidence_map', title: 'Criterion-by-criterion evidence map with chart-wide candidates and a rules preview',
    description: 'For the policy governing the services: evaluates what you plan to send (diagnoses, documents, observations, answers) with the payer\'s own evaluator, then searches the whole chart for each criterion: matching coded diagnoses, qualifying results vs threshold, notes by title, and phrase mentions (negation-aware). It separates attachable evidence (notes, results) from evidence that cannot be attached (e.g. radiology reports), shows the best-case packet, and previews which automated rule would fire for both. A preview of rules only: only the insurer decides.',
    input: { patient: { type: 'string' }, services: { type: 'array', items: { type: ['object', 'string'] } }, code: { type: 'string' }, serviceDate: { type: 'string' }, setting: { type: 'string' }, urgency: { type: 'string', enum: ['standard', 'expedited', 'emergency'] }, diagnoses: { type: 'array', items: { type: 'string' } }, documents: { type: 'array', items: { type: 'string' } }, observations: { type: 'array', items: { type: 'string' } }, answers: { type: 'object' } },
    required: ['patient'], rootCauses: ['RC11', 'RC5'], frictions: ['S16 P1', 'S16 P3', 'S14 F6'], example: { patient: '<mrn>', code: '<CPT/HCPCS>' },
    async handler(a, env) {
      const { pid, pref, patient } = await loadPatient(env, a.patient); const I = ins(env); const ctx = ictx(env); const svc = await services(a); const on = serviceDateOf(env, a);
      const policy = await I.policies.policyFor(ctx, svc.map((s) => s.code), on);
      const cov = (await I.plans.coverageOf(ctx, pid, on))[0]; const plan = cov?.plan ? strip(await env.data.get('InsPlan', cov.plan)) : null;
      if (!policy) return { patient: pref, services: svc, policy: null, plan: plan?.name ?? null, note: 'No reviewed policy governs these services: the insurer routes such requests to a person. Use payer_pa_check to see whether auth is needed at all.', _patientRef: pref };
      const ids = (xs) => (xs || []).map((x) => idFromRef(x));
      const packet = { diagnoses: a.diagnoses || [], ...(await I.auths.packetFrom(ctx, pid, { documents: ids(a.documents), observations: ids(a.observations) })), answers: a.answers || {} };
      const dropped = { documents: ids(a.documents).filter((d) => !packet.documents.some((x) => x.id === d)), observations: ids(a.observations).filter((o) => !packet.values.some((x) => x.id === o)) };
      let ev; try { ev = await evaluateWithElm(policy, packet, patient); } catch { ev = evaluate(policy, packet); }
      const { out: cand, dxCodes } = await candidatesFor(env, pid, policy);
      const best = { diagnoses: [...new Set([...(a.diagnoses || []), ...Object.values(cand).flatMap((c) => c.attachable.filter((x) => x.diagnosis).map((x) => x.diagnosis))])], documents: [...new Set([...ids(a.documents), ...Object.values(cand).flatMap((c) => c.attachable.filter((x) => x.document).map((x) => idFromRef(x.document)))])], observations: [...new Set([...ids(a.observations), ...Object.values(cand).flatMap((c) => c.attachable.filter((x) => x.observation && x.meetsThreshold).map((x) => idFromRef(x.observation)))])] };
      const bestPacket = { diagnoses: best.diagnoses, ...(await I.auths.packetFrom(ctx, pid, { documents: best.documents, observations: best.observations })), answers: a.answers || {} };
      let evBest; try { evBest = await evaluateWithElm(policy, bestPacket, patient); } catch { evBest = evaluate(policy, bestPacket); }
      const tri = (e, p) => (plan ? triage({ request: { services: svc, setting: a.setting, urgency: a.urgency, kind: 'initial', documents: p.documents }, plan, policy, evaluation: e }) : null);
      const notesAll = await env.data.forPatient('DocumentReference', pid);
      const requiredDocuments = (policy.requiredDocuments || []).map((t) => { const low = String(t).toLowerCase(); const m = notesAll.filter((d) => String(d.type?.text || d.description || 'Note').toLowerCase().includes(low)); return { required: t, matchRule: 'a sent note\'s title must contain this text (case-insensitive)', matchingNotes: m.map((d) => ({ document: `DocumentReference/${d.id}`, title: d.type?.text || d.description })), satisfiedAsPlanned: packet.documents.some((d) => String(d.title || '').toLowerCase().includes(low)), note: m.length ? null : 'No note on the chart has a matching title; a justification statement is titled "Medical justification" and does not satisfy it.' }; });
      const criteria = policy.criteria.map((cr, i) => ({ id: cr.id, text: cr.text, kind: cr.evidence?.kind || 'judgement', asPlanned: { status: ev.criteria[i]?.status, evidence: ev.criteria[i]?.evidence ?? null }, bestCase: { status: evBest.criteria[i]?.status }, candidates: cand[cr.id] }));
      return {
        patient: pref, services: svc, serviceDate: on, plan: plan?.name ?? null, policy: { id: policy.id, version: policy.version, title: policy.title, source: policy.source ?? null, requiredDocuments: policy.requiredDocuments || [] }, requiredDocuments,
        asPlanned: { met: ev.met, notMet: (ev.notMet || []).length ?? null, unknown: (ev.unknown || []).length ?? null, rulesPreview: tri(ev, packet) }, ignoredInputs: dropped.documents.length || dropped.observations.length ? { ...dropped, why: 'Not this patient\'s, not found, or (observations) without a numeric value: the payer packet drops them silently.' } : null,
        bestCasePacket: { ...best, met: evBest.met, rulesPreview: tri(evBest, bestPacket) }, criteria, patientDiagnosisCodes: dxCodes.length,
        boundaries: ['Rules preview only: the insurer decides; a hospital agent never approves or denies.', 'Answer-type criteria need a person\'s answer (questionnaire).', 'Unknown is not unmet: it means nothing sent proves it either way.'],
        _patientRef: pref,
      };
    },
  },
  {
    name: 'payer_case_forensics', title: 'Why a prior-auth case is pended/denied: rule firings, inputs, messages, deadlines, next actions',
    description: 'For an authorization id (or all of a patient\'s), reconstructs the case: submitted services/diagnoses/attachments, every automated rule that fired with its inputs, status history, insurer letters and X12/FHIR messages, unmet criteria and information requested, deadlines with time left, appeals, and the next actions with who may take them (attach, appeal, peer-to-peer).',
    input: { auth: { type: 'string' }, patient: { type: 'string' } }, rootCauses: ['RC11', 'RC13'], frictions: ['S16 F1', 'S16 F9', 'S16 P1'], example: { patient: '<mrn>' },
    async handler(a, env) {
      const I = ins(env); const ctx = ictx(env); let ids = [];
      let pref = null;
      if (a.auth) ids = [a.auth]; else if (a.patient) { const p = await loadPatient(env, a.patient); pref = p.pref; ids = (await I.auths.workQueue(ctx, { patient: p.pid })).map((x) => x.id); } else throw new ToolError('Give auth or patient.');
      const cases = [];
      for (const id of ids.slice(0, 10)) {
        let v; try { v = await I.auths.hospitalView(ctx, id); } catch (e) { cases.push({ id, error: e.message }); continue; }
        const rules = (await env.data.query('InsRuleLog')).filter((r) => r.case === id).sort((x, y) => String(x.at).localeCompare(String(y.at))).map((r) => ({ at: r.at, rule: r.rule, outcome: r.outcome, why: r.why, inputs: r.inputs }));
        const plan = v.plan ? await env.data.get('InsPlan', v.plan) : null;
        const next = [];
        if (v.status === 'info-requested' || v.status === 'pended') next.push({ action: 'attach', route: `POST /api/ins/auth/${id}/attach`, what: v.infoNeeded || [], who: ['administrator', 'nurse', 'physician', 'coder'] });
        if (v.status === 'denied' || v.status === 'partially-approved') { next.push({ action: 'peer-to-peer', route: `POST /api/ins/auth/${id}/peer`, who: ['physician'] }); next.push({ action: 'appeal', route: 'POST /api/ins/appeals', needs: 'a physician-signed appeal letter', who: ['administrator', 'nurse', 'physician', 'coder'], routes: plan?.appeals || [], fileWithinDays: msToDays(plan?.deadlines?.appealFileMs) }); }
        let stay = null; const admission = (v.services || []).some((x) => /ADMIT|INPT/i.test(String(x.code))) || v.admission;
        if (v.encounter || admission) { const encId = v.encounter ? idFromRef(v.encounter) : null; const encs = encId ? [encId] : (await env.data.encounters(v.patient)).filter((e) => ['IMP', 'ACUTE', 'OBSENC'].includes(e.class?.code)).map((e) => e.id).slice(-3); stay = []; for (const e of encs) { try { const st = await I.ops.stay(ctx, e); stay.push({ encounter: `Encounter/${e}`, status: st.status, class: st.class ?? null, midnightsSoFar: st.midnightsSoFar, admittedAt: st.admittedAt, mismatch: admission && st.status !== 'inpatient' ? `Authorization is for an admission but the stay is recorded as ${st.status}` : null }); } catch { /* not a stay */ } } }
        cases.push({ id, status: v.status, stay, patient: v.patient ? `Patient/${v.patient}` : null, plan: v.planName ?? null, services: v.services, diagnoses: v.diagnoses || [], sent: { documents: (v.sent?.documents || []).length, values: (v.sent?.values || []).length, detail: v.sent ?? null }, policy: v.policy ?? null, submittedAt: v.submittedAt ?? null, deadline: v.deadline ?? null, timeLeftHours: v.timeLeftMs != null ? round(v.timeLeftMs / 3600000, 1) : null, history: v.history || [], ruleFirings: rules, infoNeeded: v.infoNeeded || [], unmet: v.unmet || [], decisionNote: v.decisionNote ?? null, authNumber: v.authNumber ?? null, letters: (v.letters || []).map((l) => ({ id: l.id, kind: l.kind ?? l.type ?? null, at: l.at, from: l.from, signedBy: l.signedBy ?? null, text: String(l.text || l.body || '').slice(0, 600) })), appeals: v.appeals || [], messages: (v.messages || []).map((m) => ({ at: m.at, from: m.from, to: m.to, type: m.type, summary: m.summary })), nextActions: next });
      }
      return { ...(pref ? { patient: pref, _patientRef: pref } : {}), total: cases.length, ...(ids.length > 10 ? { truncated: { authorizations: ids.length, shown: 10, hint: 'Pass auth for a specific case.' } } : {}), cases, note: 'Rule firings are the insurer\'s automated rules; a pend is never a denial, and only the insurer decides.' };
    },
  },
  {
    name: 'payer_stay_review', title: 'Inpatient vs observation (two-midnight) review for an encounter',
    description: 'Shows the payer-side stay record for an encounter: current status (inpatient/observation/outpatient), midnights and hours so far, expected midnights, the two-midnight advice, observation-notice (MOON) due state, and who may change the status. Read-only.',
    input: { encounter: { type: 'string' } }, required: ['encounter'], rootCauses: ['RC11'], frictions: ['S16 F4', 'S16 F7'], example: { encounter: '<Encounter id>' },
    async handler(a, env) {
      const I = ins(env); const ctx = ictx(env); const id = idFromRef(a.encounter);
      let s; try { s = await I.ops.stay(ctx, id); } catch (e) { throw new ToolError(e.message, { code: 'not-found', status: e.status || 404 }); }
      return { encounter: `Encounter/${id}`, ...s, whoMayChange: ['physician', 'administrator'], dateNote: 'Midnights are counted on the encounter period; an open encounter counts up to the simulation clock.', ...(s.patient ? { _patientRef: `Patient/${s.patient}` } : {}) };
    },
  },
  {
    name: 'payer_auth_submit', title: 'Submit a prior-auth request (or attach to one) through the payer route (preview by default)', write: true,
    description: 'Builds the exact request for POST /api/ins/auth (or /api/ins/auth/{id}/attach) from services, diagnoses, note ids, observation ids, questionnaire answers and an optional justification statement; previews the evidence map and rules preview first. commit:true sends it on this sandbox branch (role-checked: administrator, nurse or physician submit) and reads the case back. Never on main.',
    input: { patient: { type: 'string' }, auth: { type: 'string', description: 'Existing authorization id to attach to (instead of a new request)' }, services: { type: 'array', items: { type: ['object', 'string'] } }, code: { type: 'string' }, serviceDate: { type: 'string' }, setting: { type: 'string' }, urgency: { type: 'string', enum: ['standard', 'expedited'] }, kind: { type: 'string', enum: ['initial', 'extension', 'retro', 'concurrent', 'post-acute'] }, diagnoses: { type: 'array', items: { type: 'string' } }, documents: { type: 'array', items: { type: 'string' } }, observations: { type: 'array', items: { type: 'string' } }, answers: { type: 'object' }, statement: { type: 'string' }, commit: { type: 'boolean' } },
    required: ['patient'], rootCauses: ['RC11', 'RC13'], frictions: ['S14 F4', 'S14 F5', 'S16 P1'], example: { patient: '<mrn>', code: '<CPT/HCPCS>', diagnoses: ['<ICD-10>'], commit: false },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const ids = (xs) => (xs || []).map((x) => idFromRef(x));
      const body = a.auth ? { documents: ids(a.documents), observations: ids(a.observations), ...(a.answers ? { answers: a.answers } : {}), ...(a.statement ? { statement: a.statement } : {}) }
        : { patient: pid, services: await services(a), serviceDate: serviceDateOf(env, a), ...(a.setting ? { setting: a.setting } : {}), urgency: a.urgency || 'standard', kind: a.kind || 'initial', diagnoses: a.diagnoses || [], documents: ids(a.documents), observations: ids(a.observations), ...(a.answers ? { answers: a.answers } : {}), ...(a.statement ? { statement: a.statement } : {}) };
      const route = a.auth ? `/api/ins/auth/${encodeURIComponent(a.auth)}/attach` : '/api/ins/auth';
      const mayRole = ['administrator', 'nurse', 'physician', ...(a.auth ? ['coder'] : [])].includes(env.role);
      let map = null; if (!a.auth) { try { map = (await env.callTool('payer_evidence_map', { patient: pid, services: body.services, serviceDate: body.serviceDate, setting: a.setting, diagnoses: body.diagnoses, documents: body.documents, observations: body.observations, answers: a.answers })).result; } catch (e) { map = { error: e.message }; } }
      const preview = { route: `POST ${route}?_branch=${env.branch}`, body, role: env.role, roleAllowed: mayRole, rulesPreview: map?.asPlanned?.rulesPreview ?? null, policy: map?.policy ?? null, unmetOrUnknown: map?.criteria?.filter((c) => c.asPlanned.status !== 'met').map((c) => ({ id: c.id, status: c.asPlanned.status, bestCase: c.bestCase.status })) ?? null };
      if (!a.commit) return { committed: false, preview, next: 'Review the evidence map, then call again with commit:true (sandbox branch only).', _patientRef: pref };
      const res = await env.api('POST', route, { body });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body, _patientRef: pref };
      const id = a.auth || res.body?.id; const back = id ? (await env.callTool('payer_case_forensics', { auth: id })).result.cases[0] : null;
      return { committed: true, status: res.status, auth: id, readBack: back, _patientRef: pref };
    },
  },
];
