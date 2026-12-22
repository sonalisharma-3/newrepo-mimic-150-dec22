// schedule_* and messages_*: conflict-aware scheduling (provider, location AND patient double-booking, which the
// booking screen does not check), insurance warnings at booking, and patient messaging with a pre-send check
// (readability, jargon, other-patient identifiers, placeholders) and thread/read-state awareness.
import { ToolError, round, idFromRef, toIso, conceptText } from '../core/util.mjs';
import { branchNowIso, branchTimeMs } from '../../../lib/sim-clock.mjs';
import { loadPatient } from './patient.mjs';

const APPT_TYPES = ['Office visit', 'Follow-up', 'New patient', 'Procedure', 'Telephone visit', 'Imaging'];
const INACTIVE = new Set(['cancelled', 'noshow', 'entered-in-error']);
const part = (a, kind) => (a.participant || []).find((p) => p.type?.[0]?.text === kind)?.actor?.display ?? null;
const patientOf = (a) => (a.participant || []).find((p) => p.actor?.reference?.startsWith('Patient/'))?.actor.reference ?? a._patient ?? null;
const span = (a) => { const s = Date.parse(a.start); const e = a.end ? Date.parse(a.end) : s + (a.minutesDuration || 30) * 60000; return [s, e]; };
const overlaps = (s1, e1, s2, e2) => s1 < e2 && s2 < e1;
const apptView = (a) => ({ ref: `Appointment/${a.id}`, start: a.start, end: a.end ?? null, minutes: a.minutesDuration ?? null, status: a.status, type: a.appointmentType?.text ?? null, provider: part(a, 'provider'), location: part(a, 'location'), patient: patientOf(a), reason: a.description ?? null });
const THREAD = 'urn:hospital-desktop:thread';
const threadOf = (c) => c.identifier?.find((i) => i.system === THREAD)?.value || c.id;
const fromPatient = (c) => c.sender?.reference?.startsWith('Patient/');

const JARGON = { 'myocardial infarction': 'heart attack', 'mi ': 'heart attack ', hypertension: 'high blood pressure', hypotension: 'low blood pressure', 'renal': 'kidney', 'hepatic': 'liver', 'pulmonary': 'lung', 'cardiac': 'heart', 'edema': 'swelling', 'oedema': 'swelling', 'dyspnea': 'shortness of breath', 'pneumothorax': 'collapsed lung', 'effusion': 'fluid build-up', 'atelectasis': 'partly collapsed lung tissue', 'stenosis': 'narrowing', 'neoplasm': 'growth', 'malignant': 'cancerous', 'benign': 'not cancer', 'bid': 'twice a day', 'tid': 'three times a day', 'qid': 'four times a day', 'prn': 'as needed', 'po': 'by mouth', 'npo': 'nothing to eat or drink', 'aki': 'sudden kidney injury', 'ckd': 'long-term kidney disease', 'egfr': 'kidney filtration rate', 'creatinine': 'a kidney blood test (creatinine)', 'tachycardia': 'fast heart rate', 'bradycardia': 'slow heart rate', 'thrombosis': 'blood clot', 'embolism': 'blood clot that moved', 'aneurysm': 'bulging blood vessel', 'ectasia': 'widening of a vessel', 'idiopathic': 'of unknown cause', 'prophylaxis': 'prevention', 'contraindicated': 'not safe to use', 'hyperkalemia': 'high potassium', 'hypokalemia': 'low potassium', 'hyponatremia': 'low sodium', 'anemia': 'low red blood cells', 'sepsis': 'a serious body-wide infection', 'cxr': 'chest x-ray', 'sob': 'shortness of breath', 'hx': 'history', 'dx': 'diagnosis', 'tx': 'treatment', 'f/u': 'follow-up' };
function syllables(w) { w = w.toLowerCase().replace(/[^a-z]/g, ''); if (w.length <= 3) return 1; w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, ''); const m = w.match(/[aeiouy]{1,2}/g); return Math.max(1, m ? m.length : 1); }
export function readability(text) {
  const sentences = String(text).split(/[.!?]+\s|\n+/).filter((s) => s.trim().length > 1); const words = String(text).match(/[A-Za-z][A-Za-z'-]*/g) || [];
  if (!words.length) return { words: 0, sentences: 0, grade: null };
  const syl = words.reduce((s, w) => s + syllables(w), 0); const grade = 0.39 * (words.length / Math.max(1, sentences.length)) + 11.8 * (syl / words.length) - 15.59;
  return { words: words.length, sentences: sentences.length, wordsPerSentence: round(words.length / Math.max(1, sentences.length), 1), grade: round(grade, 1), target: 'grade 6-8 for patient-facing text' };
}
async function composeCheck(env, pid, text, { audience = 'patient' } = {}) {
  const issues = []; const low = ` ${String(text).toLowerCase()} `;
  const r = readability(text); if (audience === 'patient' && r.grade != null && r.grade > 8) issues.push({ severity: 'warn', kind: 'readability', detail: `Reading grade ~${r.grade} (target 6-8).` });
  const jargon = Object.entries(JARGON).filter(([k]) => new RegExp(`\\b${k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(low)).map(([k, v]) => ({ term: k.trim(), plain: v }));
  if (audience === 'patient' && jargon.length) issues.push({ severity: 'info', kind: 'jargon', detail: `${jargon.length} clinical term(s) with plain alternatives.`, terms: jargon });
  const placeholders = String(text).match(/\[[^\]]{1,40}\]|_{3,}|\bX{2,}\b|<[^>]{1,30}>|\{\{[^}]+\}\}|\bTBD\b/g) || [];
  if (placeholders.length) issues.push({ severity: 'block', kind: 'placeholder', detail: `Unfilled placeholder(s): ${[...new Set(placeholders)].join(', ')}` });
  // Identifiers of OTHER patients: any identifier-like token (5+ chars with a digit) found in the hospital's own
  // patient identifier index (all systems), not a guessed MRN shape.
  const tokens = [...new Set(String(text).match(/\b(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{5,24}\b/g) || [])];
  if (tokens.length) {
    const index = new Map(); for (const p of await env.data.patients()) for (const i of p.identifier || []) if (i.value) index.set(String(i.value).toUpperCase(), p.id);
    const others = tokens.filter((t) => { const who = index.get(t.toUpperCase()); return who && who !== pid; });
    if (others.length) issues.push({ severity: 'block', kind: 'other-patient-identifier', detail: `Text contains identifier(s) of another patient: ${others.join(', ')}` });
  }
  if (audience === 'patient' && !/\b(call|contact|reach|reply|message|questions?|appointment|follow[- ]?up|schedule)\b/i.test(text)) issues.push({ severity: 'info', kind: 'next-step', detail: 'No next step or way to reach the care team is stated.' });
  if (/\n\s*(?:[-*\u2022]|\d+[.)])\s|\n\n/.test(String(text))) issues.push({ severity: 'info', kind: 'formatting', detail: 'Line breaks/bullets are stored as typed, but the EHR thread view collapses them into one paragraph; keep each point a full sentence.' });
  if (String(text).trim().length < 15) issues.push({ severity: 'block', kind: 'empty', detail: 'Message is empty or too short.' });
  return { readability: r, issues, blocked: issues.some((i) => i.severity === 'block') };
}

export default [
  {
    name: 'schedule_find_slots', title: 'Free appointment slots with provider, location and patient conflicts checked',
    description: 'Finds free slots of a given length between from/to within working hours (UTC offset configurable), avoiding existing active appointments of the provider, the location AND the patient. Lists the conflicting appointments it stepped around. The booking screen itself does not check conflicts.',
    input: { from: { type: 'string' }, to: { type: 'string' }, minutes: { type: 'integer' }, provider: { type: 'string' }, location: { type: 'string' }, patient: { type: 'string' }, dayStartHour: { type: 'number' }, dayEndHour: { type: 'number' }, utcOffsetHours: { type: 'number', description: 'Local time offset for working hours (default 0 = UTC)' }, stepMinutes: { type: 'integer' }, limit: { type: 'integer' }, weekdaysOnly: { type: 'boolean' } },
    required: ['from', 'to'], rootCauses: ['RC14'], frictions: ['S17 E1', 'S17 E2', 'S17 P1', 'S17 P2'], example: { from: '<ISO start>', to: '<ISO end>', minutes: 30, provider: '<provider display>', location: '<location display>' },
    async handler(a, env) {
      const from = Date.parse(a.from); const to = Date.parse(a.to); if (!(from < to)) throw new ToolError('from must be before to (ISO date-times).');
      if (to - from > 62 * 86400000) throw new ToolError('Search window is limited to 62 days.');
      const mins = a.minutes || 30; const step = (a.stepMinutes || 15) * 60000; const off = (a.utcOffsetHours ?? 0) * 3600000;
      const ds = a.dayStartHour ?? 8; const de = a.dayEndHour ?? 17;
      let pid = null; let pref = null; if (a.patient) { const p = await loadPatient(env, a.patient); pid = p.pid; pref = p.pref; }
      const appts = (await env.data.query('Appointment')).filter((x) => !INACTIVE.has(x.status) && x.start);
      const relevant = appts.filter((x) => (a.provider && part(x, 'provider') === a.provider) || (a.location && part(x, 'location') === a.location) || (pref && patientOf(x) === pref));
      const busy = relevant.map((x) => ({ x, s: span(x) }));
      const slots = []; const stepped = new Map();
      for (let t = Math.ceil(from / step) * step; t + mins * 60000 <= to && slots.length < (a.limit || 20); t += step) {
        const local = new Date(t + off); const h = local.getUTCHours() + local.getUTCMinutes() / 60; const he = h + mins / 60; const dow = local.getUTCDay();
        if (h < ds || he > de) continue; if (a.weekdaysOnly !== false && (dow === 0 || dow === 6)) continue;
        const clash = busy.filter((b) => overlaps(t, t + mins * 60000, b.s[0], b.s[1]));
        if (clash.length) { for (const c of clash) stepped.set(c.x.id, c.x); continue; }
        slots.push({ start: new Date(t).toISOString(), end: new Date(t + mins * 60000).toISOString(), localStart: `${local.toISOString().slice(0, 16)} (UTC${off >= 0 ? '+' : ''}${off / 3600000})` });
      }
      return { window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, minutes: mins, checked: { provider: a.provider ?? null, location: a.location ?? null, patient: pref }, slots, conflictsAvoided: [...stepped.values()].map(apptView), appointmentTypes: APPT_TYPES, note: a.provider || a.location || pref ? null : 'No provider, location or patient given: every slot in hours is "free".', ...(pref ? { _patientRef: pref } : {}) };
    },
  },
  {
    name: 'schedule_book', title: 'Book or reschedule an appointment with conflict and coverage checks (preview by default)', write: true,
    description: 'Builds the same Appointment the booking screen builds (type, start, duration, provider, location, reason), checks overlaps for the provider, location and patient, and the coverage warning the screen shows (self-pay => good-faith estimate owed). Conflicts block unless allowOverlapReason is given. commit:true writes through FHIR on this sandbox branch and reads back. reschedule: give appointment id.',
    input: { patient: { type: 'string' }, start: { type: 'string' }, minutes: { type: 'integer', enum: [15, 30, 45, 60, 90] }, type: { type: 'string', enum: APPT_TYPES }, provider: { type: 'string' }, location: { type: 'string' }, reason: { type: 'string' }, appointment: { type: 'string', description: 'Existing Appointment id to reschedule' }, allowOverlapReason: { type: 'string' }, commit: { type: 'boolean' } },
    required: ['patient', 'start', 'provider'], rootCauses: ['RC14', 'RC13'], frictions: ['S17 E3', 'S17 P1', 'S17 E5'], example: { patient: '<mrn>', start: '<ISO>', minutes: 30, type: 'Follow-up', provider: '<provider display>', location: '<location display>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const begin = Date.parse(a.start); if (!Number.isFinite(begin)) throw new ToolError('start must be an ISO date-time.');
      const mins = a.minutes || 30; const existing = a.appointment ? await env.data.get('Appointment', idFromRef(a.appointment)) : null;
      if (a.appointment && !existing) throw new ToolError(`No Appointment ${a.appointment}`, { code: 'not-found', status: 404 });
      if (existing && patientOf(existing) !== pref) throw new ToolError('That appointment belongs to another patient.');
      const { _seq, ...base } = existing || {};
      const doc = { ...(existing ? base : { resourceType: 'Appointment', status: 'booked' }), appointmentType: { text: a.type || 'Office visit' }, ...(a.reason ? { description: a.reason } : {}), start: new Date(begin).toISOString(), end: new Date(begin + mins * 60000).toISOString(), minutesDuration: mins,
        participant: [{ actor: { reference: pref }, status: 'accepted' }, { type: [{ text: 'provider' }], actor: { display: a.provider }, status: 'accepted' }, { type: [{ text: 'location' }], actor: { display: a.location || 'Clinic A' }, status: 'accepted' }] };
      const conflicts = (await env.data.query('Appointment')).filter((x) => x.id !== existing?.id && !INACTIVE.has(x.status) && x.start && overlaps(begin, begin + mins * 60000, ...span(x))).map((x) => ({ ...apptView(x), clashOn: [part(x, 'provider') === a.provider && 'provider', part(x, 'location') === (a.location || 'Clinic A') && 'location', patientOf(x) === pref && 'patient'].filter(Boolean) })).filter((x) => x.clashOn.length);
      let coverage = null; try { coverage = (await env.callTool('payer_coverage', { patient: pid, serviceDate: doc.start.slice(0, 10) })).result.status; } catch { coverage = 'unknown'; }
      const warnings = [...(coverage === 'self-pay' || coverage === 'no-active-coverage' ? ['No coverage on file for this date: self-pay. A good faith estimate is owed before scheduled care.'] : []), ...(begin < branchTimeMs(env.branch, Date.parse(env.store.now())) ? ['Start is in the past relative to the simulation clock.'] : [])];
      const blocked = conflicts.length > 0 && !a.allowOverlapReason;
      const preview = { route: existing ? `PUT /fhir/R4/Appointment/${existing.id}?_branch=${env.branch}` : `POST /fhir/R4/Appointment?_branch=${env.branch}`, document: doc, conflicts, coverage, warnings, blocked, ...(blocked ? { why: 'Overlaps an active appointment of the same provider, location or patient. Pick another slot (schedule_find_slots) or give allowOverlapReason.' } : {}) };
      if (!a.commit || blocked) return { committed: false, preview, _patientRef: pref };
      if (a.allowOverlapReason && conflicts.length) doc.comment = `Overlap accepted: ${a.allowOverlapReason}`;
      const res = existing ? await env.api('PUT', `/fhir/R4/Appointment/${existing.id}`, { body: doc, headers: existing.meta?.versionId ? { 'If-Match': `W/"${existing.meta.versionId}"` } : {} }) : await env.api('POST', '/fhir/R4/Appointment', { body: doc });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body, _patientRef: pref };
      const back = await env.data.get('Appointment', res.body?.id || existing?.id);
      return { committed: true, status: res.status, appointment: back ? apptView(back) : res.body, versionId: back?.meta?.versionId ?? null, _patientRef: pref };
    },
  },
  {
    name: 'messages_thread_status', title: 'Patient message threads with unread state, last sender and release flags',
    description: 'Groups a patient\'s messages into threads (the EHR thread identifier), showing participants, message count, last message and sender, unread-from-patient count (read = received set), status (entered-in-error kept but flagged), and the latest messages\' text.',
    input: { patient: { type: 'string' }, includeText: { type: 'boolean' }, limit: { type: 'integer' } }, required: ['patient'], rootCauses: ['RC14'], frictions: ['S20 P4', 'S20 E5'], example: { patient: '<mrn>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const comms = (await env.data.forPatient('Communication', pid)).sort((x, y) => String(x.sent || '').localeCompare(String(y.sent || '')));
      const groups = new Map(); for (const c of comms) { const k = threadOf(c); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
      const threads = [...groups.entries()].map(([k, list]) => { const last = list[list.length - 1]; return { thread: k, topic: conceptText(list[0].topic) || null, messages: list.length, unreadFromPatient: list.filter((c) => fromPatient(c) && !c.received && c.status !== 'entered-in-error').length, lastAt: last.sent ?? null, lastFrom: fromPatient(last) ? 'patient' : last.sender?.display || 'staff', enteredInError: list.filter((c) => c.status === 'entered-in-error').length, items: list.slice(-(a.limit || 5)).map((c) => ({ ref: `Communication/${c.id}`, sent: c.sent ?? null, from: fromPatient(c) ? 'patient' : c.sender?.display || null, status: c.status, read: fromPatient(c) ? Boolean(c.received) : null, ...(a.includeText !== false ? { text: (c.payload || []).map((p) => p.contentString).filter(Boolean).join('\n').slice(0, 1200) } : {}) })) }; })
        .sort((x, y) => String(y.lastAt).localeCompare(String(x.lastAt)));
      return { patient: pref, threads: threads.length, unreadFromPatient: threads.reduce((s, t) => s + t.unreadFromPatient, 0), items: threads, _patientRef: pref };
    },
  },
  {
    name: 'messages_compose_check', title: 'Pre-send check for a patient message',
    description: 'Checks a draft for reading grade (target 6-8), clinical jargon with plain-language alternatives, unfilled placeholders, identifiers of OTHER patients, and a missing next step/contact line. Blocking issues are marked. It does not rewrite or decide content.',
    input: { patient: { type: 'string' }, text: { type: 'string' }, audience: { type: 'string', enum: ['patient', 'clinician'] } }, required: ['patient', 'text'], rootCauses: ['RC14', 'RC15'], frictions: ['S20 P1', 'S20 P2'], example: { patient: '<mrn>', text: '<draft message>' },
    async handler(a, env) { const { pid, pref } = await loadPatient(env, a.patient); return { patient: pref, ...(await composeCheck(env, pid, a.text, a)), _patientRef: pref }; },
  },
  {
    name: 'messages_send', title: 'Send a message to the patient through FHIR (preview by default)', write: true,
    description: 'Runs messages_compose_check, builds the same Communication the chart builds (sender, recipient = patient, topic, payload, thread identifier; a new thread takes the message id like the EHR does), and with commit:true writes it on this sandbox branch, then sets the thread id and reads it back. Blocking compose issues stop the send.',
    input: { patient: { type: 'string' }, text: { type: 'string' }, topic: { type: 'string' }, thread: { type: 'string' }, sender: { type: 'string' }, commit: { type: 'boolean' } }, required: ['patient', 'text', 'topic'], rootCauses: ['RC14', 'RC13'], frictions: ['S20 P1', 'S20 P4', 'S20 E5'], example: { patient: '<mrn>', topic: '<subject>', text: '<message>' },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient); const check = await composeCheck(env, pid, a.text);
      if (a.thread) { const t = (await env.data.forPatient('Communication', pid)).some((c) => threadOf(c) === a.thread); if (!t) throw new ToolError(`No thread ${a.thread} for this patient (see messages_thread_status).`, { code: 'not-found', status: 404 }); }
      const doc = { resourceType: 'Communication', status: 'completed', subject: { reference: pref }, sent: branchNowIso(env.branch, Date.parse(env.store.now())), sender: { display: a.sender || `${env.actor.id} (${env.role})` }, recipient: [{ reference: pref }], topic: { text: a.topic }, payload: [{ contentString: a.text }], ...(a.thread ? { identifier: [{ system: THREAD, value: a.thread }] } : {}) };
      const preview = { route: `POST /fhir/R4/Communication?_branch=${env.branch}`, document: doc, check };
      if (!a.commit || check.blocked) return { committed: false, preview, ...(check.blocked ? { why: 'Blocking issues in the draft.' } : { next: 'Call again with commit:true to send.' }), _patientRef: pref };
      const res = await env.api('POST', '/fhir/R4/Communication', { body: doc });
      if (res.status >= 300) return { committed: false, preview, status: res.status, error: res.body, _patientRef: pref };
      let saved = res.body;
      if (!a.thread && saved?.id) { const upd = await env.api('PUT', `/fhir/R4/Communication/${saved.id}`, { body: { ...saved, identifier: [{ system: THREAD, value: saved.id }] } }); if (upd.status < 300) saved = upd.body; }
      const back = await env.data.get('Communication', saved?.id);
      return { committed: true, ref: `Communication/${saved?.id}`, thread: back ? threadOf(back) : null, versionId: back?.meta?.versionId ?? null, status: back?.status ?? null, _patientRef: pref };
    },
  },
];
export { composeCheck };
