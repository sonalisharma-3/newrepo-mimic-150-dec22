// Small, dependency-free helpers shared by every agent-native tool.

export class ToolError extends Error {
  constructor(message, { code = 'invalid', status = 400, hint = null, details = null } = {}) {
    super(message); this.code = code; this.status = status; this.hint = hint; this.details = details;
  }
}

export const refOf = (r) => (r ? `${r.resourceType}/${r.id}` : null);
/** A provenance pointer: the exact record and version a value came from. */
export const src = (r) => (r ? { ref: refOf(r), versionId: r.meta?.versionId ?? null } : null);
export const idFromRef = (ref) => String(ref || '').split('/').pop();
export const typeFromRef = (ref) => String(ref || '').split('/')[0];

/** Parse anything date-like into an ISO UTC string, or null. */
export function toIso(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
export const ms = (v) => { const t = Date.parse(v); return Number.isNaN(t) ? null : t; };
export const HOUR = 3600e3; export const DAY = 24 * HOUR;

/**
 * Clinical time: when the event happened to the patient (not when it was filed). Ordered by specificity per type.
 * Returns { at, basis } where basis names the field used; at is the original string (keeps the source offset).
 */
const CLINICAL_FIELDS = ['effectiveDateTime', 'effectivePeriod.start', 'effectiveInstant', 'occurrenceDateTime', 'performedDateTime', 'performedPeriod.start',
  'collection.collectedDateTime', 'whenHandedOver', 'whenPrepared', 'started', 'start', 'period.start', 'onsetDateTime', 'recordedDate', 'authoredOn', 'issued', 'date', 'sent', 'dateAsserted'];
const pick = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
export function clinicalTime(r) {
  if (!r) return { at: null, basis: null };
  for (const f of CLINICAL_FIELDS) { const v = pick(r, f); if (typeof v === 'string' && ms(v) != null) return { at: v, basis: f }; }
  return { at: null, basis: null };
}
export const ctIso = (r) => toIso(clinicalTime(r).at);
export const ctMs = (r) => ms(clinicalTime(r).at);
/** Both clocks for one record. */
export function clocks(r) {
  const c = clinicalTime(r);
  const recordedAt = r?._recordedAt ?? r?.meta?.lastUpdated ?? null;
  const out = { clinicalTime: toIso(c.at), clinicalTimeLocal: c.at, timeBasis: c.at ? c.basis : 'recorded', recordedAt };
  if (out.clinicalTime && recordedAt) { const lagH = (ms(recordedAt) - ms(out.clinicalTime)) / HOUR; if (Math.abs(lagH) > 24 * 365) out.timeShifted = true; /* de-identified/shifted clinical dates: lag is meaningless */ else if (Math.abs(lagH) > 24) out.recordingLagHours = Math.round(lagH); }
  return out;
}
/** End of an interval-like record (period.end etc.). */
export function endTime(r) { return r?.period?.end ?? r?.effectivePeriod?.end ?? r?.performedPeriod?.end ?? r?.end ?? null; }

/** Remove floating-point noise (499.9999809 → 500) while keeping meaningful precision. */
export function clean(v, sig = 6) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  if (v === 0) return 0;
  const r = Number(v.toPrecision(sig));
  const rounded = Math.round(r * 1e4) / 1e4;
  return Math.abs(rounded - r) < 1e-9 ? rounded : r;
}
export const round = (v, dp = 2) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : v);

export function codings(cc) { return (Array.isArray(cc) ? cc : cc ? [cc] : []).flatMap((c) => c?.coding || []); }
export function conceptText(cc) {
  if (!cc) return null;
  const c = Array.isArray(cc) ? cc[0] : cc;
  return c?.text || c?.coding?.find((x) => x.display)?.display || c?.coding?.[0]?.code || null;
}
export const shortSystem = (s) => String(s || '').replace(/^http:\/\/mimic\.mit\.edu\/fhir\/mimic\/CodeSystem\//, 'mimic:').replace(/^http:\/\/loinc\.org$/, 'LOINC').replace(/^http:\/\/snomed\.info\/sct$/, 'SNOMED').replace(/^urn:hospital-desktop:/, 'hd:');

export function decodeB64(s) { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch { return ''; } }

/** Linear regression slope (units per hour) of points [{t(ms), v}]. */
export function slopePerHour(points) {
  const p = points.filter((x) => Number.isFinite(x.t) && Number.isFinite(x.v));
  if (p.length < 2) return null;
  const n = p.length; const mt = p.reduce((s, x) => s + x.t, 0) / n; const mv = p.reduce((s, x) => s + x.v, 0) / n;
  let num = 0; let den = 0; for (const x of p) { num += (x.t - mt) * (x.v - mv); den += (x.t - mt) ** 2; }
  return den ? (num / den) * HOUR : null;
}
export function quantile(sorted, q) { if (!sorted.length) return null; const i = (sorted.length - 1) * q; const lo = Math.floor(i); const hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }

// ---------- text matching ----------
export const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}%.+/ ]+/gu, ' ').replace(/\s+/g, ' ').trim();
export const tokens = (s) => norm(s).split(' ').filter(Boolean);
/** Similarity 0..1 between a query and a candidate string: exact > prefix > token overlap > trigram. */
export function similarity(q, c) {
  const a = norm(q); const b = norm(c);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.startsWith(a) || a.startsWith(b)) return 0.9 - Math.min(0.3, Math.abs(a.length - b.length) / 100);
  const ta = new Set(tokens(a)); const tb = new Set(tokens(b));
  let inter = 0; for (const t of ta) if (tb.has(t) || [...tb].some((x) => x.startsWith(t) && t.length >= 3)) inter += 1;
  const tok = inter / Math.max(ta.size, 1);
  if (b.includes(a)) return Math.max(0.8, tok * 0.85);
  const tri = (s) => { const set = new Set(); const p = `  ${s} `; for (let i = 0; i < p.length - 2; i += 1) set.add(p.slice(i, i + 3)); return set; };
  const A = tri(a); const B = tri(b); let k = 0; for (const t of A) if (B.has(t)) k += 1;
  const dice = (2 * k) / (A.size + B.size);
  return Math.max(tok * 0.85, dice * 0.75);
}

// ---------- budgets ----------
/** Approximate tokens of a JSON value (4 chars per token). */
export const approxTokens = (v) => Math.ceil(JSON.stringify(v ?? null).length / 4);
/**
 * Trim the largest arrays inside a result until it fits the token budget. Every trimmed array is replaced in place and a
 * `_truncated` note records what was dropped, so the agent always knows it is not seeing everything.
 */
export function fitBudget(result, budget) {
  if (!budget || approxTokens(result) <= budget) return result;
  const notes = [];
  const out = structuredClone(result);
  for (let guard = 0; guard < 60 && approxTokens(out) > budget; guard += 1) {
    let best = null;
    const walk = (node, path, depth) => {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        const size = JSON.stringify(node).length;
        if (node.length > 1 && (!best || size > best.size)) best = { node, path, size };
        node.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
        return;
      }
      for (const [k, v] of Object.entries(node)) if (k !== '_truncated') walk(v, path ? `${path}.${k}` : k, depth + 1);
    };
    walk(out, '', 0);
    if (!best) break;
    const before = best.node.length; const keep = Math.max(1, Math.floor(before / 2));
    best.node.splice(keep);
    const prev = notes.find((n) => n.path === best.path);
    if (prev) prev.shown = keep; else notes.push({ path: best.path || '(root)', total: before, shown: keep });
  }
  if (out && typeof out === 'object' && !Array.isArray(out)) out._truncated = { budgetTokens: budget, arrays: notes, hint: 'Raise "budget", narrow the window or filter, or page with "cursor"/"offset" to see the rest.' };
  return out;
}

export function paginate(list, { offset = 0, limit = 200 } = {}) {
  const o = Math.max(0, Number(offset) || 0); const l = Math.max(1, Math.min(5000, Number(limit) || 200));
  const page = list.slice(o, o + l);
  return { total: list.length, offset: o, shown: page.length, nextOffset: o + l < list.length ? o + l : null, items: page };
}

export function groupBy(list, fn) { const m = new Map(); for (const x of list) { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }
export const uniq = (a) => [...new Set(a)];
export const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
export const pctChange = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && a !== 0 ? round(((b - a) / Math.abs(a)) * 100, 1) : null);

/** Parse a window spec: from/to ISO, or anchor time ± hours. */
export function windowOf({ from, to, around, hoursBefore, hoursAfter }) {
  let lo = from ? ms(from) : null; let hi = to ? ms(to) : null;
  if (around != null) { const t = typeof around === 'number' ? around : ms(around); if (t != null) { lo = t - (Number(hoursBefore ?? 24) * HOUR); hi = t + (Number(hoursAfter ?? 24) * HOUR); } }
  return { lo, hi, contains: (t) => t != null && (lo == null || t >= lo) && (hi == null || t <= hi) };
}

/** Hour of day in the record's own offset (MIMIC times carry -04:00/-05:00), used for shift labels. */
export function localHour(isoWithOffset) {
  const m = /T(\d{2}):(\d{2})/.exec(String(isoWithOffset || ''));
  return m ? Number(m[1]) + Number(m[2]) / 60 : null;
}
export function localDate(isoWithOffset) { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(isoWithOffset || '')); return m ? m[1] : null; }
