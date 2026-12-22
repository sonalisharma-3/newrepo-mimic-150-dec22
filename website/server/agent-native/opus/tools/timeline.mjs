// timeline_*: one chronological stream across every source with both clocks, anchor algebra ("±24 h around study X",
// "since last dose of Y") and a what-changed engine.
import { ToolError, clocks, conceptText, codings, ms, HOUR, refOf, idFromRef, decodeB64, round, ctMs, toIso, endTime } from '../core/util.mjs';
import { points, NOISE } from '../core/clinical.mjs';
import { loadPatient } from './patient.mjs';
import { medContext, adminView, drugMatcher } from './meds.mjs';
import { vitalPoints } from './labs.mjs';

const ALL_TYPES = ['encounters', 'labs', 'vitals', 'administrations', 'orders', 'dispenses', 'notes', 'imaging', 'reports', 'ecg', 'procedures', 'conditions', 'messages', 'tasks'];
const DEFAULT_TYPES = ALL_TYPES.filter((t) => t !== 'vitals');

async function collect(env, pid, types, { abnormalOnly = false } = {}) {
  const ev = []; const want = new Set(types);
  const push = (r, type, summary, extra = {}) => { const c = clocks(r); ev.push({ t: c.clinicalTime, recordedAt: c.recordedAt, timeBasis: c.timeBasis, ...(c.recordingLagHours ? { lagHours: c.recordingLagHours } : {}), type, summary, source: refOf(r), encounter: r.encounter?.reference || r.context?.reference || (Array.isArray(r.context?.encounter) ? r.context.encounter[0]?.reference : null) || null, ...extra }); };
  if (want.has('encounters')) {
    const locs = await env.data.locationNames();
    for (const e of await env.data.encounters(pid)) {
      push(e, 'encounter-start', `${e.class?.code || ''} encounter start${e.hospitalization?.admitSource ? ` (from ${conceptText(e.hospitalization.admitSource)})` : ''}`);
      if (e.period?.end) ev.push({ t: toIso(e.period.end), recordedAt: e._recordedAt, timeBasis: 'period.end', type: 'encounter-end', summary: `${e.class?.code || ''} encounter end${e.hospitalization?.dischargeDisposition ? ` -> ${conceptText(e.hospitalization.dischargeDisposition)}` : ''}`, source: refOf(e), encounter: refOf(e) });
      for (const l of e.location || []) if (l.period?.start) ev.push({ t: toIso(l.period.start), recordedAt: e._recordedAt, timeBasis: 'location.period.start', type: 'location', summary: `moved to ${locs.get(l.location?.reference) || l.location?.display || 'unknown location'}`, source: refOf(e), encounter: refOf(e) });
    }
  }
  if (want.has('labs')) {
    for (const o of await env.data.labs(pid)) for (const p of points(o)) {
      if (abnormalOnly && (!p.flag || p.flag === 'N')) continue; // admin rows (Hold tubes, indices) are kept: the chart lists them too
      ev.push({ t: p.clinicalTime, recordedAt: p.recordedAt, timeBasis: p.timeBasis, type: 'lab', summary: `${p.name} ${p.comparator || ''}${p.value ?? p.text ?? ''} ${p.unit || ''}${p.flag && p.flag !== 'N' ? ` [${p.flag}]` : ''}`.replace(/\s+/g, ' ').trim(), source: p.source, encounter: p.encounter, flag: p.flag });
    }
  }
  if (want.has('vitals')) for (const p of await vitalPoints(env, pid)) ev.push({ t: p.clinicalTime, recordedAt: p.recordedAt, timeBasis: p.timeBasis, type: 'vital', summary: `${p.name} ${p.value ?? p.text ?? ''} ${p.unit || ''}`.trim(), source: p.source, encounter: p.encounter });
  if (want.has('administrations') || want.has('orders') || want.has('dispenses')) {
    const ctx = await medContext(env, pid);
    if (want.has('administrations')) for (const ad of ctx.admins) { const v = adminView(env, ad, ctx); ev.push({ t: v.at, recordedAt: ad._recordedAt, timeBasis: 'effective', type: 'administration', summary: `${v.drug || 'unknown drug'} ${v.dose ?? ''} ${v.unit || ''}${v.rate ? ` @ ${v.rate.value} ${v.rate.unit}` : ''}${v.route ? ` ${v.route}` : ''}${v.status !== 'completed' ? ` (${v.status})` : ''}`.replace(/\s+/g, ' ').trim(), source: v.source, encounter: v.encounter, drug: v.drug }); }
    if (want.has('orders')) {
      for (const o of ctx.orders) { const nm = env.data.medNameOf(o, ctx.idx, null); push(o, 'medication-order', `${nm.name || 'unnamed medication'} ordered (${o.status}${o.dosageInstruction?.[0]?.text ? `; ${o.dosageInstruction[0].text}` : ''})`); }
      for (const s of await env.data.forPatient('ServiceRequest', pid)) push(s, 'service-order', `${conceptText(s.code) || 'order'} (${(s.extension || []).find((e) => e.url === 'urn:hospital-desktop:lifecycle')?.valueCode || s.status})`);
    }
    if (want.has('dispenses')) for (const d of ctx.dispenses) { const nm = env.data.medNameOf(d, ctx.idx, ctx.orderById); push(d, 'dispense', `${nm.name || 'medication'} dispensed (${d.status})`); }
  }
  if (want.has('notes')) for (const d of await env.data.forPatient('DocumentReference', pid)) { const text = decodeB64(d.content?.[0]?.attachment?.data).replace(/\s+/g, ' ').slice(0, 140); push(d, 'note', `${conceptText(d.type) || 'note'} (${d.docStatus || 'preliminary'}): ${text}`); }
  if (want.has('imaging')) for (const s of await env.data.forPatient('ImagingStudy', pid)) push(s, 'imaging-study', `${s.modality?.[0]?.code || ''} ${s.description || ''} ${(s.series || []).map((x) => x.description).filter(Boolean).slice(0, 3).join('/')}`.trim());
  if (want.has('reports') || want.has('ecg')) {
    for (const r of await env.data.forPatient('DiagnosticReport', pid)) {
      const isEcg = codings(r.category).some((c) => c.code === 'ecg');
      if ((isEcg && want.has('ecg')) || (!isEcg && want.has('reports'))) push(r, isEcg ? 'ecg-report' : 'report', `${conceptText(r.code) || 'report'} (${r.status}): ${(r.conclusion || '').replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }
  if (want.has('ecg')) for (const o of await env.data.ecgs(pid)) push(o, 'ecg', `12-lead ECG: ${(o.valueString || '').slice(0, 160)}`, { critical: (o.interpretation || []).some((i) => codings(i).some((c) => c.code === 'HH')) || /\*\*\*/.test(o.valueString || '') });
  if (want.has('procedures')) for (const p of await env.data.forPatient('Procedure', pid)) push(p, 'procedure', `${conceptText(p.code) || 'procedure'}${endTime(p) ? ` until ${endTime(p)}` : ''}`);
  if (want.has('conditions')) for (const c of await env.data.forPatient('Condition', pid)) push(c, 'condition', `${codings(c.code)[0]?.code || ''} ${conceptText(c.code) || ''}`.trim());
  if (want.has('messages')) for (const m of await env.data.forPatient('Communication', pid)) push(m, 'message', `${m.sender?.display || m.sender?.reference || 'sender'} -> ${(m.recipient || []).map((x) => x.display || x.reference).join(', ')}: ${(m.payload?.[0]?.contentString || '').replace(/\s+/g, ' ').slice(0, 120)}`);
  if (want.has('tasks')) for (const t of await env.data.forPatient('Task', pid)) push(t, 'task', `${conceptText(t.code) || 'task'} (${t.status}): ${(t.description || '').slice(0, 120)}`);
  return ev;
}

async function resolveAnchor(env, pid, anchor) {
  if (!anchor) return null;
  if (typeof anchor === 'string') anchor = anchor.includes('/') ? { ref: anchor } : { time: anchor };
  if (anchor.time) { const t = ms(anchor.time); if (t == null) throw new ToolError('anchor.time must be ISO'); return { t, label: `time ${anchor.time}` }; }
  if (anchor.ref) {
    const [type, id] = anchor.ref.split('/'); const r = await env.data.get(type, id);
    if (!r) throw new ToolError(`Anchor ${anchor.ref} not found`, { status: 404 });
    const t = ctMs(r) ?? ms(r._recordedAt); return { t, end: ms(endTime(r)), label: `${anchor.ref} at ${new Date(t).toISOString()}`, source: anchor.ref };
  }
  if (anchor.encounter) {
    const e = await env.data.get('Encounter', idFromRef(anchor.encounter)); if (!e) throw new ToolError(`Encounter ${anchor.encounter} not found`, { status: 404 });
    return { t: ms(e.period?.start), end: ms(e.period?.end) ?? ms(e.period?.start), label: `Encounter/${e.id}`, source: `Encounter/${e.id}` };
  }
  if (anchor.lastDoseOf || anchor.firstDoseOf) {
    const ctx = await medContext(env, pid); const m = drugMatcher(anchor.lastDoseOf || anchor.firstDoseOf);
    const doses = ctx.admins.map((ad) => adminView(env, ad, ctx)).filter((v) => v.status === 'completed' && m(v.drug || '', v.alsoKnownAs || [])).sort((x, y) => ms(x.at) - ms(y.at));
    if (!doses.length) throw new ToolError(`No completed administration of "${anchor.lastDoseOf || anchor.firstDoseOf}"`, { status: 404 });
    const d = anchor.lastDoseOf ? doses[doses.length - 1] : doses[0];
    return { t: ms(d.at), label: `${anchor.lastDoseOf ? 'last' : 'first'} dose of ${d.drug} at ${d.at}`, source: d.source };
  }
  throw new ToolError('anchor needs one of: ref, encounter, time, lastDoseOf, firstDoseOf');
}

export default [
  {
    name: 'timeline_compile', title: 'Unified multi-source timeline with dual clocks and anchors',
    description: 'Merges encounters and location moves, labs, vitals, administrations, medication and service orders, dispenses, notes, imaging, reports, ECGs, procedures, conditions, messages and tasks into one ascending timeline. Each event has t (clinical time), recordedAt, timeBasis, source and encounter. Window by from/to, or an anchor {ref|encounter|time|lastDoseOf|firstDoseOf} with hoursBefore/hoursAfter. Filter by types, text, abnormal labs only.',
    input: {
      patient: { type: 'string' }, types: { type: 'array', items: { type: 'string', enum: ALL_TYPES }, description: `Default: all except vitals. Options: ${ALL_TYPES.join(', ')}` },
      anchor: { type: ['object', 'string'], description: '{"ref":"ImagingStudy/x"} | {"encounter":"id"} | {"time":"ISO"} | {"lastDoseOf":"drug"} | {"firstDoseOf":"drug"}' },
      hoursBefore: { type: 'number' }, hoursAfter: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' },
      text: { type: 'string', description: 'Keep events whose summary contains this (case-insensitive)' }, abnormalLabsOnly: { type: 'boolean' }, order: { type: 'string', enum: ['asc', 'desc'] }, offset: { type: 'integer' }, limit: { type: 'integer' },
    },
    required: ['patient'], rootCauses: ['RC2', 'RC1', 'RC3'], frictions: ['S07 E1', 'S05 E4', 'S01 F6', 'S06 F5', 'S16 F6', 'S20 E3', 'S09 F5'],
    example: { patient: '<MRN>', anchor: { lastDoseOf: '<drug name fragment>' }, hoursBefore: 6, hoursAfter: 12, types: ['administrations', 'vitals', 'labs'] },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const types = a.types?.length ? a.types : DEFAULT_TYPES;
      const bad = types.filter((t) => !ALL_TYPES.includes(t)); if (bad.length) throw new ToolError(`Unknown types: ${bad.join(', ')}`, { hint: ALL_TYPES.join(', ') });
      const anchor = await resolveAnchor(env, pid, a.anchor);
      let lo = a.from ? ms(a.from) : null; let hi = a.to ? ms(a.to) : null;
      if (anchor) { lo = anchor.t - (a.hoursBefore ?? 24) * HOUR; hi = (anchor.end ?? anchor.t) + (a.hoursAfter ?? 24) * HOUR; }
      let ev = await collect(env, pid, types, { abnormalOnly: a.abnormalLabsOnly });
      const undated = ev.filter((e) => !e.t);
      ev = ev.filter((e) => e.t && (lo == null || ms(e.t) >= lo) && (hi == null || ms(e.t) <= hi));
      if (a.text) { const q = a.text.toLowerCase(); ev = ev.filter((e) => e.summary.toLowerCase().includes(q)); }
      ev.sort((x, y) => ms(x.t) - ms(y.t) || x.type.localeCompare(y.type));
      if (a.order === 'desc') ev.reverse();
      if (anchor) for (const e of ev) e.hoursFromAnchor = round((ms(e.t) - anchor.t) / HOUR, 2);
      const counts = ev.reduce((m, e) => ({ ...m, [e.type]: (m[e.type] || 0) + 1 }), {});
      const offset = a.offset ?? 0; const limit = a.limit ?? 400;
      return { patient: pref, anchor: anchor ? { label: anchor.label, source: anchor.source ?? null, at: new Date(anchor.t).toISOString() } : null, window: { from: lo != null ? new Date(lo).toISOString() : null, to: hi != null ? new Date(hi).toISOString() : null }, order: a.order || 'asc', total: ev.length, counts, offset, nextOffset: offset + limit < ev.length ? offset + limit : null, events: ev.slice(offset, offset + limit), undatedEvents: undated.length, clockNote: 't = clinical time (when it happened, de-identified years); recordedAt = when it was filed in this system.', _patientRef: pref };
    },
  },
  {
    name: 'timeline_state_diff', title: 'What changed between two times (or in the last N hours of the record)',
    description: 'Compares the patient state at T1 and T2: labs that became abnormal or normalised and key value changes (with both values and sources), drugs started, stopped and continued (from administrations), new orders, notes, imaging, reports and ECGs, and location moves. Default T2 = the patient\'s latest event, T1 = T2 - sinceHours (default 12).',
    input: { patient: { type: 'string' }, t1: { type: 'string' }, t2: { type: 'string' }, sinceHours: { type: 'number' } },
    required: ['patient'], rootCauses: ['RC2', 'RC4'], frictions: ['S01 F5', 'S13 F7', 'S11 F6'], example: { patient: '<MRN>', sinceHours: 12 },
    async handler(a, env) {
      const { pid, pref } = await loadPatient(env, a.patient);
      const ev = await collect(env, pid, ['labs', 'administrations', 'orders', 'notes', 'imaging', 'reports', 'ecg', 'encounters', 'procedures']);
      const latest = Math.max(...ev.map((e) => ms(e.t) || 0));
      const t2 = a.t2 ? ms(a.t2) : latest; const t1 = a.t1 ? ms(a.t1) : t2 - (a.sinceHours ?? 12) * HOUR;
      if (t1 == null || t2 == null || t1 >= t2) throw new ToolError('Need t1 < t2 (ISO times) or sinceHours');
      const span = t2 - t1;
      const inW = (e) => ms(e.t) > t1 && ms(e.t) <= t2; const before = (e) => ms(e.t) <= t1; const prevW = (e) => ms(e.t) > t1 - span && ms(e.t) <= t1;
      // Labs: per analyte, state at t1 vs t2.
      const labs = new Map();
      for (const o of await env.data.labs(pid)) for (const p of points(o)) { if (NOISE(p.name) || !p.clinicalTime) continue; if (!labs.has(p.name)) labs.set(p.name, []); labs.get(p.name).push(p); }
      const becameAbnormal = []; const normalised = []; const changed = [];
      for (const [name, pts] of labs) {
        pts.sort((x, y) => ms(x.clinicalTime) - ms(y.clinicalTime));
        const atT1 = pts.filter((p) => ms(p.clinicalTime) <= t1).pop(); const win = pts.filter((p) => ms(p.clinicalTime) > t1 && ms(p.clinicalTime) <= t2); if (!win.length) continue;
        const atT2 = win[win.length - 1]; const abn = (p) => p && p.flag && p.flag !== 'N';
        const item = { name, before: atT1 ? { value: atT1.value ?? atT1.text, flag: atT1.flag, at: atT1.clinicalTime, source: atT1.source } : null, after: { value: atT2.value ?? atT2.text, flag: atT2.flag, at: atT2.clinicalTime, source: atT2.source }, unit: atT2.unit, drawsInWindow: win.length };
        if (abn(atT2) && !abn(atT1)) becameAbnormal.push(item); else if (!abn(atT2) && abn(atT1)) normalised.push(item);
        else if (atT1 && typeof atT1.value === 'number' && typeof atT2.value === 'number' && atT1.value !== 0 && Math.abs((atT2.value - atT1.value) / atT1.value) >= 0.2) changed.push({ ...item, percent: round(((atT2.value - atT1.value) / Math.abs(atT1.value)) * 100, 1) });
      }
      const drugsIn = new Set(ev.filter((e) => e.type === 'administration' && inW(e)).map((e) => e.drug)); const drugsPrev = new Set(ev.filter((e) => e.type === 'administration' && prevW(e)).map((e) => e.drug));
      const pick = (type) => ev.filter((e) => e.type === type && inW(e)).map((e) => ({ t: e.t, summary: e.summary, source: e.source }));
      return {
        patient: pref, t1: new Date(t1).toISOString(), t2: new Date(t2).toISOString(), basis: a.t2 ? 'given' : 'T2 = latest event in this record',
        labs: { becameAbnormal, normalised, changedBy20PercentOrMore: changed },
        medications: { started: [...drugsIn].filter((d) => !drugsPrev.has(d)), stopped: [...drugsPrev].filter((d) => !drugsIn.has(d)), continued: [...drugsIn].filter((d) => drugsPrev.has(d)), comparison: `administrations in (T1,T2] vs the preceding window of equal length` },
        newOrders: [...pick('medication-order'), ...pick('service-order')], notes: pick('note'), imaging: pick('imaging-study'), reports: pick('report'), ecgs: [...pick('ecg'), ...pick('ecg-report')], movements: [...pick('location'), ...pick('encounter-start'), ...pick('encounter-end')], procedures: pick('procedure'),
        eventsBeforeT1: ev.filter(before).length, _patientRef: pref,
      };
    },
  },
];
export { collect, resolveAnchor };
