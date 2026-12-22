// Appointments: who is booked when, whether a proposed time collides with anything on record, and open times inside
// hours the caller states. The platform keeps no provider calendars or opening hours, so none are invented here.
import { ToolError, refOf, epochOf, bound, norm, matchesText, uniq, completeness, intArg, isIsoish } from '../util.mjs';

const actorOf = (a, kind) => (a.participant || []).find((p) => (p.type || []).some((t) => norm(t.text || t.coding?.[0]?.code) === kind))?.actor?.display ?? null;
const patientOf = (a) => (a.participant || []).map((p) => p.actor?.reference).find((r) => r && r.startsWith('Patient/')) ?? null;
/** Titles, punctuation and case removed, so "Dr. A. Lee, MD" and "a lee" compare equal. */
export const personKey = (s) => norm(String(s || '').replace(/\b(dr|doctor|md|do|np|pa|rn|prof)\b\.?/gi, ' '));
const row = (a) => ({ ref: refOf(a), status: a.status, start: a.start ?? null, end: a.end ?? null, minutes: a.minutesDuration ?? (epochOf(a.start) != null && epochOf(a.end) != null ? Math.round((epochOf(a.end) - epochOf(a.start)) / 60e3) : null), type: a.appointmentType?.text ?? a.appointmentType?.coding?.[0]?.display ?? null, description: a.description ?? null, patient: patientOf(a), provider: actorOf(a, 'provider') ?? 'not recorded', location: actorOf(a, 'location') ?? 'not recorded', recorded_at: a.meta?.lastUpdated ?? null });
const overlaps = (a0, a1, b0, b1) => a0 < b1 && b0 < a1;
const LIVE = (a) => !['cancelled', 'noshow', 'entered-in-error'].includes(a.status);

/** Open intervals of at least `minutes` inside [dayStart, dayEnd) not covered by busy intervals. Exported for the tests. */
export function freeSlots(busy, dayStart, dayEnd, minutes) {
  const b = busy.filter(([s, e]) => e > dayStart && s < dayEnd).sort((x, y) => x[0] - y[0]); const out = []; let t = dayStart;
  for (const [s, e] of b) { while (t + minutes * 60e3 <= Math.min(s, dayEnd)) { out.push([t, t + minutes * 60e3]); t += minutes * 60e3; } if (e > t) t = e; }
  while (t + minutes * 60e3 <= dayEnd) { out.push([t, t + minutes * 60e3]); t += minutes * 60e3; }
  return out;
}
const offsetMs = (z) => { if (!z || z === 'Z') return 0; const m = /^([+-])(\d{2}):?(\d{2})$/.exec(z); if (!m) throw new ToolError('invalid-input', `"utc_offset" must look like -05:00 or Z; got "${z}".`); return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60e3; };

async function scheduleSearch(args, ctx) {
  const { rows: all, total, truncated } = await ctx.search('Appointment', {}); let p = null;
  if (args.patient) p = await ctx.patient(args.patient);
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const prov = args.provider ? personKey(args.provider) : null; const loc = args.location ? norm(args.location) : null;
  const provMatch = (a) => { const k = personKey(actorOf(a, 'provider')); return Boolean(k) && (k === prov || matchesText(k, prov) || matchesText(prov, k)); };
  const locMatch = (a) => { const k = norm(actorOf(a, 'location')); return Boolean(k) && (k === loc || k.includes(loc) || loc.includes(k)); };
  let rows = all.filter((a) => (!p || patientOf(a) === `Patient/${p.id}`) && (!prov || provMatch(a)) && (!loc || locMatch(a)) && (from == null || (epochOf(a.start) ?? -Infinity) >= from) && (to == null || (epochOf(a.start) ?? Infinity) <= to) && (args.include_cancelled === true || LIVE(a)));
  rows.sort((x, y) => (epochOf(x.start) ?? 0) - (epochOf(y.start) ?? 0)); const limit = intArg(args.limit, 100, 1, 1000); const shown = rows.slice(0, limit);
  const out = {
    branch: ctx.branch, ...(p ? { patient: { ref: `Patient/${p.id}`, mrn: p.mrn } } : {}),
    completeness: completeness(rows.length, shown.length, { appointments_on_record: total, platform_list_truncated: truncated, cancelled_included: args.include_cancelled === true, order: 'earliest first' }),
    appointments: shown.map(row),
    names_on_record: { providers: uniq(all.map((a) => actorOf(a, 'provider'))).slice(0, 100), locations: uniq(all.map((a) => actorOf(a, 'location'))).slice(0, 100), note: 'Provider and location are free text on each appointment; the same person may be written more than one way. Matching here ignores titles, case and punctuation.' },
    notes: ['Appointments are on the wall clock, not on the date-shifted clinical clock.', 'The platform keeps no provider calendars, opening hours, leave or room capacity. An empty result means no appointment is recorded, not that the time is available in reality.'],
  };
  const pr = args.propose;
  if (pr) {
    if (!pr.start || !isIsoish(String(pr.start)) || !/T\d{2}:\d{2}/.test(String(pr.start))) throw new ToolError('invalid-input', 'propose.start must be an ISO date-time with a zone, for example 2030-01-15T09:30:00-05:00.');
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(String(pr.start))) throw new ToolError('invalid-input', 'propose.start has no time zone. Give an offset (for example -05:00) or Z so the time is unambiguous.');
    const s = epochOf(pr.start); const e = pr.end ? epochOf(pr.end) : s + (Number(pr.minutes) > 0 ? Number(pr.minutes) : 30) * 60e3; if (!(e > s)) throw new ToolError('invalid-input', 'The proposed end is not after the start.');
    const pk = pr.provider ? personKey(pr.provider) : prov; const lk = pr.location ? norm(pr.location) : loc; const pid = p ? `Patient/${p.id}` : null;
    const hits = all.filter((a) => LIVE(a) && epochOf(a.start) != null && overlaps(s, e, epochOf(a.start), epochOf(a.end) ?? epochOf(a.start) + (a.minutesDuration || 30) * 60e3)).map((a) => { const why = []; if (pid && patientOf(a) === pid) why.push('same patient'); const ak = personKey(actorOf(a, 'provider')); if (pk && ak && (ak === pk || matchesText(ak, pk) || matchesText(pk, ak))) why.push('same provider'); const al = norm(actorOf(a, 'location')); if (lk && al && (al === lk || al.includes(lk) || lk.includes(al))) why.push('same location'); return { ...row(a), conflict_because: why }; }).filter((h) => h.conflict_because.length);
    out.proposed = { start: new Date(s).toISOString(), end: new Date(e).toISOString(), minutes: Math.round((e - s) / 60e3), checked_against: { patient: pid, provider: pr.provider ?? args.provider ?? 'not given: provider conflicts were not checked', location: pr.location ?? args.location ?? 'not given: location conflicts were not checked' }, conflicts: hits, verdict: hits.length ? `${hits.length} overlapping appointment(s) on record` : 'no overlapping appointment on record for the patient, provider and location that were checked', in_the_past: s < Date.now() ? 'The proposed start is before the present wall-clock time.' : false, to_book: hits.length ? null : { tool: 'write_preview', arguments: { action: 'appointment_book', patient: pid, appointment: { start: new Date(s).toISOString(), minutes: Math.round((e - s) / 60e3), provider: pr.provider ?? args.provider ?? null, location: pr.location ?? args.location ?? null, type: pr.type ?? null } } } };
  }
  const wh = args.working_hours;
  if (wh) {
    if (!args.from || !args.to) throw new ToolError('invalid-input', 'Open times need "from" and "to" dates to search between.');
    const m1 = /^(\d{1,2}):(\d{2})$/.exec(String(wh.start || '')); const m2 = /^(\d{1,2}):(\d{2})$/.exec(String(wh.end || '')); if (!m1 || !m2) throw new ToolError('invalid-input', 'working_hours needs start and end as HH:MM, for example { "start": "08:00", "end": "17:00", "utc_offset": "-05:00" }.');
    if (!wh.utc_offset) throw new ToolError('invalid-input', 'working_hours.utc_offset is required (for example "-05:00"): the platform records no clinic time zone, and guessing one would move every slot.');
    const off = offsetMs(String(wh.utc_offset)); const daysOk = Array.isArray(wh.weekdays) && wh.weekdays.length ? wh.weekdays.map(Number) : [1, 2, 3, 4, 5]; const minutes = intArg(wh.slot_minutes, 30, 5, 480);
    const busy = all.filter((a) => LIVE(a) && epochOf(a.start) != null && ((prov && provMatch(a)) || (loc && locMatch(a)) || (p && patientOf(a) === `Patient/${p.id}`))).map((a) => [epochOf(a.start), epochOf(a.end) ?? epochOf(a.start) + (a.minutesDuration || 30) * 60e3]);
    const d0 = Date.parse(`${String(args.from).slice(0, 10)}T00:00:00Z`); const d1 = Date.parse(`${String(args.to).slice(0, 10)}T00:00:00Z`); const slots = []; const max = intArg(wh.max_slots, 40, 1, 500);
    for (let d = d0; d <= d1 && slots.length < max && (d - d0) / 864e5 < 62; d += 864e5) { if (!daysOk.includes(new Date(d).getUTCDay())) continue; const ds = d + (Number(m1[1]) * 60 + Number(m1[2])) * 60e3 - off; const de = d + (Number(m2[1]) * 60 + Number(m2[2])) * 60e3 - off; for (const [s, e] of freeSlots(busy, Math.max(ds, wh.include_past === true ? ds : Date.now()), de, minutes)) { if (slots.length >= max) break; slots.push({ start: new Date(s).toISOString(), end: new Date(e).toISOString(), local_start: new Date(s + off).toISOString().replace('Z', '').slice(0, 16) }); } }
    out.open_times = { assumption: `Hours ${wh.start} to ${wh.end} at UTC${wh.utc_offset} on weekdays ${daysOk.join(',')} (0 = Sunday) were supplied by the caller, not read from the platform.`, slot_minutes: minutes, busy_appointments_considered: busy.length, considered_busy_for: [prov ? `provider "${args.provider}"` : null, loc ? `location "${args.location}"` : null, p ? 'this patient' : null].filter(Boolean), slots, ...(slots.length >= max ? { truncated: `stopped at ${max} slots; raise working_hours.max_slots or narrow the dates` } : {}), ...(!prov && !loc && !p ? { warning: 'No provider, location or patient was given, so nothing was treated as busy.' } : {}) };
  }
  return out;
}

export const tools = [
  {
    name: 'schedule_search', namespace: 'schedule', readOnly: true,
    title: 'Appointments, conflicts for a proposed time, and open times',
    description: 'Lists appointments by patient, provider, location and date range with full times and status. With "propose": checks a proposed start and length against every appointment on record for the same patient, provider or location and returns the overlaps with the reason for each, plus ready arguments to book when there is none. With "working_hours" (start, end, UTC offset supplied by the caller): lists open times not taken by recorded appointments. Provider names are matched ignoring titles and punctuation, and the spellings on record are listed. It never books.',
    input: { type: 'object', properties: { patient: { type: 'string' }, provider: { type: 'string' }, location: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, include_cancelled: { type: 'boolean' }, propose: { type: 'object', description: '{ "start": ISO date-time with zone, "minutes" or "end", "provider", "location", "type" }' }, working_hours: { type: 'object', description: '{ "start": "HH:MM", "end": "HH:MM", "utc_offset": "-05:00", "weekdays": [1,2,3,4,5], "slot_minutes": 30, "max_slots": 40 }' }, limit: { type: 'integer' } } },
    removes: 'RC1, RC7, RC2. Practice frictions: S17 F2 (no next-available), S17 F3 (empty or not loaded? conflict check unknown), S17 F1, S17 F12 (free-text providers), S17 F7 (30 days from what?), S17 F11.',
    example: { provider: '<provider name>', from: '<YYYY-MM-DD>', to: '<YYYY-MM-DD>', propose: { start: '<YYYY-MM-DDTHH:MM:SS-05:00>', minutes: 30 } },
    handler: scheduleSearch,
  },
];
