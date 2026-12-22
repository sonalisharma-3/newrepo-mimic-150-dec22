// Shared helpers for the agent-native layer: errors, clinical time, text matching, numbers, report sections, diffs.
// Nothing here knows a patient, a date or a task: every function works on whatever record it is given.

/** An error a tool reports to the caller in plain words. code is a short stable slug. */
export class ToolError extends Error {
  constructor(code, message, details = null) { super(message); this.code = code; this.details = details; }
}

// ---------- references ----------
export const refOf = (r) => (r ? `${r.resourceType}/${r.id}` : null);
export const idOf = (ref) => (typeof ref === 'string' ? ref.split('/').pop() : null);
export const source = (r) => (r ? { ref: refOf(r), version: r.meta?.versionId ?? null, recorded_at: r.meta?.lastUpdated ?? null } : null);
export const codings = (concept) => (Array.isArray(concept) ? concept : concept ? [concept] : []).flatMap((c) => c?.coding || []);
export const firstCoding = (concept) => codings(concept)[0] || null;
/** The readable name of a coded thing: text, then display, then the bare code. */
export const labelOf = (concept) => { const c = Array.isArray(concept) ? concept[0] : concept; if (!c) return null; return c.text || codings(c).find((x) => x.display)?.display || codings(c)[0]?.code || null; };
export const shortSystem = (system) => { if (!system) return null; const s = String(system); if (s.includes('loinc')) return 'LOINC'; if (s.includes('snomed')) return 'SNOMED CT'; if (s.includes('rxnorm')) return 'RxNorm'; if (s.includes('icd-10') || s.includes('icd10')) return 'ICD-10'; if (s.includes('icd-9') || s.includes('icd9')) return 'ICD-9'; if (s.includes('ndc')) return 'NDC'; if (s.includes('mimic')) return `local:${s.split('/').pop()}`; if (s.startsWith('urn:hospital-desktop:')) return `platform:${s.slice('urn:hospital-desktop:'.length)}`; return s.split('/').pop(); };
export const profileOf = (r) => (r?.meta?.profile || [])[0]?.split('/').pop() || null;
export const tagsOf = (r) => (r?.meta?.tag || []).filter((t) => t.system === 'urn:hospital-desktop:flags').map((t) => t.code);
export const extensionValue = (r, url) => { const e = (r?.extension || []).find((x) => x.url === url); if (!e) return null; return e.valueString ?? e.valueCode ?? e.valueDateTime ?? e.valueBoolean ?? e.valueQuantity ?? e.valueCoding ?? null; };

// ---------- time ----------
// A record has a clinical time (when the thing happened to the patient) and a record time (when it was filed).
// Imported data is date-shifted, so the two are often a century apart. Every tool reports which field a time came from.
const TIME_FIELDS = {
  Observation: ['effectiveDateTime', 'effectivePeriod.start', 'issued'],
  MedicationAdministration: ['effectiveDateTime', 'effectivePeriod.start'],
  MedicationRequest: ['authoredOn', 'dispenseRequest.validityPeriod.start'],
  MedicationDispense: ['whenHandedOver', 'whenPrepared'],
  MedicationStatement: ['effectiveDateTime', 'effectivePeriod.start', 'dateAsserted'],
  Encounter: ['period.start'],
  Condition: ['onsetDateTime', 'recordedDate'],
  Procedure: ['performedDateTime', 'performedPeriod.start'],
  DiagnosticReport: ['effectiveDateTime', 'effectivePeriod.start', 'issued'],
  ImagingStudy: ['started'],
  DocumentReference: ['date'],
  Communication: ['sent'],
  Appointment: ['start'],
  ServiceRequest: ['authoredOn', 'occurrenceDateTime'],
  Task: ['authoredOn'],
  Specimen: ['collection.collectedDateTime', 'receivedTime'],
  AllergyIntolerance: ['onsetDateTime', 'recordedDate'],
  Immunization: ['occurrenceDateTime'],
  AuditEvent: ['recorded'],
};
const END_FIELDS = { MedicationAdministration: 'effectivePeriod.end', Encounter: 'period.end', Procedure: 'performedPeriod.end', Appointment: 'end', Observation: 'effectivePeriod.end' };
export const dig = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
export const isIsoish = (s) => typeof s === 'string' && /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/.test(s);
export const epochOf = (s) => { if (!s) return null; const t = Date.parse(s); return Number.isNaN(t) ? null : t; };
export const precisionOf = (s) => (!s ? null : /T\d{2}:\d{2}/.test(s) ? 'time' : /^\d{4}-\d{2}-\d{2}$/.test(s) ? 'day' : /^\d{4}-\d{2}$/.test(s) ? 'month' : /^\d{4}$/.test(s) ? 'year' : 'time');
/**
 * The clinical time of a record: { at, end, basis, precision, epoch }. basis names the field used, or says that the
 * record has no clinical time of its own (then at is null: the record time is never passed off as a clinical time).
 */
export function clinicalTime(r) {
  const fields = TIME_FIELDS[r?.resourceType] || ['effectiveDateTime', 'authoredOn', 'date', 'period.start', 'started', 'issued', 'sent', 'start'];
  for (const f of fields) {
    const v = dig(r, f);
    if (typeof v === 'string' && epochOf(v) != null) {
      const endField = END_FIELDS[r.resourceType]; const end = endField ? dig(r, endField) : null;
      return { at: v, end: typeof end === 'string' ? end : null, basis: f, precision: precisionOf(v), epoch: epochOf(v) };
    }
  }
  return { at: null, end: null, basis: 'no clinical time on the record', precision: null, epoch: null };
}
export const hoursBetween = (a, b) => (a == null || b == null ? null : round((b - a) / 36e5, 2));
export function ageAt(birthDate, at) {
  const b = epochOf(birthDate); const t = epochOf(at); if (b == null || t == null) return null;
  const bd = new Date(b); const td = new Date(t); let age = td.getUTCFullYear() - bd.getUTCFullYear();
  if (td.getUTCMonth() < bd.getUTCMonth() || (td.getUTCMonth() === bd.getUTCMonth() && td.getUTCDate() < bd.getUTCDate())) age -= 1;
  return age;
}
/** Accepts a date or date-time; a bare date as an upper bound means the end of that day. Throws on text that is not a date. */
export function bound(value, which, name = which) {
  if (value == null || value === '') return null;
  if (!isIsoish(String(value))) throw new ToolError('invalid-input', `"${name}" must be an ISO date or date-time (for example 2130-05-01 or 2130-05-01T14:30:00-04:00); got "${value}"`);
  const s = String(value); const p = precisionOf(s);
  if (p === 'time') return epochOf(s);
  const start = epochOf(s.length === 4 ? `${s}-01-01` : s.length === 7 ? `${s}-01` : s);
  if (which === 'from') return start - 14 * 3600e3; // a bare date has no zone: widen by the largest offset so nothing on that local day is cut
  const d = new Date(start); if (p === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1); else if (p === 'month') d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + 1);
  return d.getTime() + 12 * 3600e3;
}
/** The calendar day a record shows, read from its own text (its own zone), not converted. */
export const dayOf = (s) => (typeof s === 'string' && s.length >= 10 ? s.slice(0, 10) : null);

// ---------- numbers ----------
export function round(n, digits = 2) { if (n == null || !Number.isFinite(Number(n))) return null; const f = 10 ** digits; return Math.round((Number(n) + Number.EPSILON) * f) / f; }
/** Removes binary floating-point noise (5.000000353902578 -> 5) without inventing precision: six significant digits. */
export function clean(n) { if (n == null || !Number.isFinite(Number(n))) return null; const v = Number(Number(n).toPrecision(6)); return Object.is(v, -0) ? 0 : v; }
export const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// ---------- text ----------
export const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9%+]+/g, ' ').trim();
export const tokens = (s) => norm(s).split(' ').filter(Boolean);
/** Every word of the query starts some word of the text ("metop tart" matches "Metoprolol Tartrate"). */
export function matchesText(text, query) {
  const hay = tokens(text); const need = tokens(query);
  if (!need.length) return true;
  return need.every((n) => hay.some((h) => h.startsWith(n)));
}
/** All human-readable strings of a coded element, for matching. */
export const conceptStrings = (concept) => { const out = []; for (const c of (Array.isArray(concept) ? concept : concept ? [concept] : [])) { if (c.text) out.push(c.text); for (const k of c.coding || []) { if (k.display) out.push(k.display); if (k.code) out.push(String(k.code)); } } return out; };
export const decodeBase64Text = (data) => { try { return Buffer.from(String(data), 'base64').toString('utf8'); } catch { return null; } };
/** The text carried by a note, report or message, with where it was found. */
export function textOf(r) {
  if (!r) return { text: null, from: null };
  const att = (r.content || []).map((c) => c.attachment).find((a) => a?.data && /^text\//.test(a.contentType || 'text/plain')) || (r.presentedForm || []).find((a) => a?.data && /^text\//.test(a.contentType || 'text/plain'));
  if (att) return { text: decodeBase64Text(att.data), from: r.content ? 'content.attachment' : 'presentedForm' };
  if (r.payload?.length) return { text: r.payload.map((p) => p.contentString).filter(Boolean).join('\n'), from: 'payload' };
  if (typeof r.conclusion === 'string') return { text: r.conclusion, from: 'conclusion' };
  if (r.note?.length) return { text: r.note.map((n) => n.text).filter(Boolean).join('\n'), from: 'note' };
  if (typeof r.description === 'string') return { text: r.description, from: 'description' };
  return { text: null, from: null };
}

// ---------- free-text reports ----------
const SECTION_ALIASES = [
  ['indication', /^(clinical )?(indication|history|clinical history|clinical information|reason for exam(ination)?|reason)$/],
  ['examination', /^(exam(ination)?|study|procedure|type of exam(ination)?)$/],
  ['comparison', /^comparisons?$/],
  ['technique', /^technique$/],
  ['findings', /^(findings?|report|.* views? of the chest|chest.*|description)$/],
  ['impression', /^(impression|conclusion|summary|opinion|interpretation)$/],
  ['recommendation', /^recommendations?$/],
  ['notification', /^(notification|communication)s?$/],
];
/**
 * Splits a free-text report on its own headings ("FINDINGS:", "IMPRESSION:"). Returns { sections: [{ heading, key, text }],
 * byKey }. key is a standard name when the heading is a known synonym, else null. Text before the first heading is "preamble".
 */
export function reportSections(text) {
  const out = []; if (!text) return { sections: out, byKey: {} };
  const lines = String(text).replace(/\r/g, '').split('\n'); let cur = { heading: 'preamble', key: 'preamble', lines: [] };
  for (const line of lines) {
    const m = /^\s*([A-Z][A-Za-z ,/&()-]{1,60}?):\s*(.*)$/.exec(line);
    if (m && (m[1] === m[1].toUpperCase() || /^(Findings|Impression|Indication|History|Comparison|Technique|Conclusion|Recommendation|Examination|Exam)$/i.test(m[1]))) {
      out.push(cur); const h = m[1].trim(); const k = SECTION_ALIASES.find(([, re]) => re.test(h.toLowerCase()))?.[0] || null;
      cur = { heading: h, key: k, lines: m[2] ? [m[2]] : [] };
    } else cur.lines.push(line);
  }
  out.push(cur);
  const sections = out.map((s) => ({ heading: s.heading, key: s.key, text: s.lines.join('\n').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n').trim() })).filter((s) => s.text || s.heading !== 'preamble');
  const byKey = {}; for (const s of sections) if (s.key) byKey[s.key] = byKey[s.key] ? `${byKey[s.key]}\n${s.text}` : s.text;
  return { sections, byKey };
}
export const sentences = (text) => String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z0-9(])/).map((s) => s.trim()).filter((s) => s.length > 1);
/** Sentences only in a, only in b, and in both (compared without case, spacing or punctuation). Order is kept. */
export function diffSentences(a, b) {
  const A = sentences(a); const B = sentences(b); const na = new Set(A.map(norm)); const nb = new Set(B.map(norm));
  return { only_in_first: A.filter((s) => !nb.has(norm(s))), only_in_second: B.filter((s) => !na.has(norm(s))), in_both: A.filter((s) => nb.has(norm(s))) };
}
/** Leaf paths whose values differ between two JSON values. */
export function diffFields(a, b, path = '', out = [], limit = 200) {
  if (out.length >= limit) return out;
  if (a === b) return out;
  const oa = a && typeof a === 'object'; const ob = b && typeof b === 'object';
  if (!oa || !ob || Array.isArray(a) !== Array.isArray(b)) { if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: path || '(root)', before: brief(a), after: brief(b) }); return out; }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffFields(a[k], b[k], path ? `${path}.${k}` : k, out, limit);
  return out;
}
export const brief = (v, n = 160) => { if (v === undefined) return '(absent)'; const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s; };

// ---------- values ----------
/** "<0.01. Comment text" -> { comparator, number, rest }. A value that is not a number comes back with number null. */
export function parseValueText(s) {
  const text = String(s ?? '').trim(); if (!text) return { comparator: null, number: null, rest: null, text: null };
  const m = /^(<=|>=|<|>|≤|≥)?\s*(-?\d+(?:\.\d+)?)(?![\d:/-])\s*\.?\s*(.*)$/s.exec(text);
  if (!m) return { comparator: null, number: null, rest: null, text };
  return { comparator: m[1] ? m[1].replace('≤', '<=').replace('≥', '>=') : null, number: Number(m[2]), rest: m[3]?.trim() || null, text };
}
/** One line for any Observation value, with floating-point noise removed. Never "undefined". */
export function valueSummary(o) {
  if (!o) return null;
  if (o.valueQuantity && o.valueQuantity.value != null) return `${clean(o.valueQuantity.value)}${o.valueQuantity.unit ? ` ${o.valueQuantity.unit}` : ''}`;
  if (typeof o.valueString === 'string') return o.valueString;
  if (o.valueCodeableConcept) return labelOf(o.valueCodeableConcept);
  if (o.valueBoolean != null) return String(o.valueBoolean);
  if (o.valueInteger != null) return String(o.valueInteger);
  if (o.valueDateTime) return o.valueDateTime;
  if (Array.isArray(o.component) && o.component.length) {
    const parts = o.component.filter((c) => !c.valueSampledData).map((c) => { const v = valueSummary(c); return v == null ? null : `${labelOf(c.code) || '?'} ${v}`; }).filter(Boolean);
    const waves = o.component.filter((c) => c.valueSampledData).length;
    return [parts.slice(0, 8).join('; '), waves ? `[${waves} waveform lead(s)]` : null].filter(Boolean).join(' ') || null;
  }
  if (o.dataAbsentReason) return `no value (${labelOf(o.dataAbsentReason)})`;
  return null;
}

// ---------- small collections ----------
export function groupBy(items, key) { const m = new Map(); for (const it of items) { const k = key(it); if (!m.has(k)) m.set(k, []); m.get(k).push(it); } return m; }
export const countBy = (items, key) => { const out = {}; for (const it of items) { const k = String(key(it)); out[k] = (out[k] || 0) + 1; } return out; };
export const uniq = (xs) => [...new Set(xs.filter((x) => x != null && x !== ''))];
/** The standard envelope for "how complete is this list". */
export const completeness = (total, returned, extra = {}) => ({ total_matching: total, returned, truncated: returned < total, ...extra });
export const page = (rows, { limit, offset = 0 }) => rows.slice(offset, offset + limit);
export const intArg = (v, dflt, min, max) => { const n = v == null || v === '' ? dflt : Number(v); if (!Number.isFinite(n)) return dflt; return Math.max(min, Math.min(max, Math.floor(n))); };
export const listArg = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v.map(String) : String(v).split(',').map((s) => s.trim()).filter(Boolean));
