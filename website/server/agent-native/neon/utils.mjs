// Shared utilities for the Agent-Native Hospital Layer:
// dual-clock resolution, IEEE-754 float cleaning, patient & location resolvers,
// lab/medication normalizers, provenance builders, and safe request context.
import { mrnOf } from '../../lib/clinical-rules.mjs';
import { SYSTEMS, MEDICATIONS, LABS } from '../../lib/catalog.mjs';
import { HttpError, requestContext } from '../../lib/http.mjs';

export const PROTOCOL_VERSION = '2025-03-26';
export const SERVER_INFO = {
  name: 'healthcare-insilico-agent-native',
  version: '1.0.0',
  title: 'Healthcare InSilico Agent-Native Hospital MCP Server',
};

/** Clean IEEE-754 floating-point noise (e.g. 5.000000353902578 -> 5, 2.500000176951289 -> 2.5). */
export function cleanFloat(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  if (Number.isInteger(n)) return n;
  const rounded4 = Math.round(n * 10000) / 10000;
  if (Math.abs(n - rounded4) < 1e-4) {
    const rounded2 = Math.round(n * 100) / 100;
    if (Math.abs(n - rounded2) < 1e-4) return rounded2;
    return rounded4;
  }
  return Number(n.toPrecision(6));
}

/** Extract dual clocks: clinicalTime (when care occurred) vs recordedAt (when imported/logged). */
export function clinicalTimeOf(doc) {
  if (!doc) return { clinicalTime: null, recordedAt: null, clockSource: 'none' };
  const candidates = [
    ['effectiveDateTime', doc.effectiveDateTime],
    ['effectivePeriod.start', doc.effectivePeriod?.start],
    ['period.start', doc.period?.start],
    ['started', doc.started],
    ['authoredOn', doc.authoredOn],
    ['whenHandedOver', doc.whenHandedOver],
    ['whenPrepared', doc.whenPrepared],
    ['performedDateTime', doc.performedDateTime],
    ['performedPeriod.start', doc.performedPeriod?.start],
    ['collection.collectedDateTime', doc.collection?.collectedDateTime],
    ['onsetDateTime', doc.onsetDateTime],
    ['recordedDate', doc.recordedDate],
    ['issued', doc.issued],
    ['date', doc.date],
    ['sent', doc.sent],
    ['start', doc.start],
    ['_validAt', doc._validAt],
    ['_recordedAt', doc._recordedAt],
  ];
  for (const [src, raw] of candidates) {
    if (typeof raw === 'string' && raw.length >= 10 && !Number.isNaN(Date.parse(raw))) {
      return {
        clinicalTime: raw,
        recordedAt: doc._recordedAt || doc.meta?.lastUpdated || null,
        clockSource: src,
      };
    }
  }
  return {
    clinicalTime: null,
    recordedAt: doc._recordedAt || doc.meta?.lastUpdated || null,
    clockSource: 'missing',
  };
}

/** Standard provenance pointer attached to every derived fact. */
export function provenanceOf(doc) {
  if (!doc) return null;
  const clocks = clinicalTimeOf(doc);
  return {
    ref: `${doc.resourceType}/${doc.id}`,
    resourceType: doc.resourceType,
    id: doc.id,
    versionId: doc.meta?.versionId || null,
    clinicalTime: clocks.clinicalTime,
    recordedAt: clocks.recordedAt,
    branch: doc._branch || null,
  };
}

/** Compute age in years at a clinical reference date (NOT wall-clock 2026). */
export function ageAt(birthDate, refIso) {
  if (!birthDate || !refIso) return null;
  const b = Date.parse(birthDate);
  const r = Date.parse(refIso);
  if (Number.isNaN(b) || Number.isNaN(r)) return null;
  const years = (r - b) / (365.2425 * 86400 * 1000);
  return years >= 0 && years < 150 ? Math.floor(years) : null;
}

/** Escape XML entities for SVG rendering. */
export function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Build request context honoring ?branch=, ?_branch=, X-Branch, ?_asOf=, ?asOf=, X-Role, X-User-Id. */
export async function buildAgentContext(store, req, url) {
  const ctx = await requestContext(store, req, url);
  const branchParam = url.searchParams.get('branch') || url.searchParams.get('_branch') || req.headers['x-branch'];
  if (branchParam) ctx.branch = String(branchParam).trim();
  const asOfParam = url.searchParams.get('asOf') || url.searchParams.get('_asOf');
  if (asOfParam && !ctx.asOf) {
    const parsed = new Date(asOfParam);
    if (Number.isNaN(parsed.getTime())) throw new HttpError(400, `Invalid asOf "${asOfParam}"`);
    ctx.asOf = parsed.toISOString();
  }
  ctx.patientScopeId = req.person && !req.person.operator && req.person.role === 'patient' ? (req.person.patientId || null) : null;
  return ctx;
}

/** Resolve a patient by UUID, Patient/<uuid>, exact MRN, or partial MRN. */
export async function resolvePatient(store, identifier, opts = {}) {
  if (!identifier) throw new HttpError(400, 'patient identifier (MRN or Patient ID) is required');
  const raw = String(identifier).trim();
  const stripped = raw.replace(/^Patient\//i, '').replace(/^Patient\s+/i, '').trim();

  // Fast path: direct ID lookup
  const direct = await store.get('Patient', stripped, opts);
  if (direct) {
    return { patient: direct, patientRef: `Patient/${direct.id}`, mrn: mrnOf(direct) || null, ambiguous: false, candidates: [] };
  }

  // Search all patients on branch
  const all = await store.query('Patient', {}, opts);
  const qLower = stripped.toLowerCase();
  const exactMrn = all.find((p) => (mrnOf(p) || '').toLowerCase() === qLower);
  if (exactMrn) {
    return { patient: exactMrn, patientRef: `Patient/${exactMrn.id}`, mrn: mrnOf(exactMrn) || null, ambiguous: false, candidates: [] };
  }

  const partial = all.filter((p) => {
    const m = (mrnOf(p) || '').toLowerCase();
    const nm = (p.name?.[0]?.family || p.name?.[0]?.text || '').toLowerCase();
    return m.includes(qLower) || nm.includes(qLower) || p.id.toLowerCase().startsWith(qLower);
  });

  if (partial.length === 1) {
    return { patient: partial[0], patientRef: `Patient/${partial[0].id}`, mrn: mrnOf(partial[0]) || null, ambiguous: false, candidates: [] };
  }
  if (partial.length > 1) {
    return {
      patient: null,
      patientRef: null,
      mrn: null,
      ambiguous: true,
      candidates: partial.slice(0, 20).map((p) => ({
        id: p.id,
        mrn: mrnOf(p) || null,
        birthDate: p.birthDate || null,
        gender: p.gender || null,
      })),
    };
  }
  throw new HttpError(404, `Patient not found for identifier "${raw}"`);
}

/** Build a Location/<id> -> human-readable hierarchy map. */
export async function buildLocationMap(store, opts = {}) {
  const locs = await store.query('Location', {}, opts);
  const byId = new Map(locs.map((l) => [l.id, l]));
  const map = new Map();
  for (const l of locs) {
    const chain = [];
    let cur = l;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.name) chain.unshift(cur.name);
      const parentId = cur.partOf?.reference?.replace(/^Location\//, '');
      cur = parentId ? byId.get(parentId) : null;
    }
    const physicalType = l.physicalType?.coding?.[0]?.code || l.physicalType?.text || null;
    const rawName = l.name || l.description || l.id;
    const normalizedUnit = normalizeUnitName(rawName);
    map.set(`Location/${l.id}`, {
      id: l.id,
      ref: `Location/${l.id}`,
      name: rawName,
      normalizedUnit,
      physicalType,
      status: l.status || null,
      operationalStatus: l.operationalStatus?.code || null,
      fullPath: chain.join(' > ') || rawName,
    });
  }
  return map;
}

/** Collapse case-variant unit names like "Emergency department" and "Emergency Department". */
export function normalizeUnitName(name) {
  if (!name) return 'Unknown';
  const trimmed = String(name).trim().replace(/\s+/g, ' ');
  return trimmed.replace(/\b([a-z])([a-z]*)/gi, (_, first, rest) => {
    const word = first + rest;
    if (/^(ICU|ED|CCU|CVICU|MICU|SICU|NICU|PACU|OR|OB|ER|PICU|TSICU|CSR|L&D)$/i.test(word)) return word.toUpperCase();
    return first.toUpperCase() + rest.toLowerCase();
  });
}

const REPORT_SECTION_URLS = [
  ['CLINICAL HISTORY', 'urn:hospital-desktop:report-clinical'],
  ['TECHNIQUE', 'urn:hospital-desktop:report-technique'],
  ['FINDINGS', 'urn:hospital-desktop:report-findings'],
  ['GROSS', 'urn:hospital-desktop:report-gross'],
  ['MICROSCOPIC', 'urn:hospital-desktop:report-micro'],
  ['SYNOPTIC', 'urn:hospital-desktop:report-synoptic'],
  ['COMMENT', 'urn:hospital-desktop:report-comment'],
  ['IMPRESSION', 'urn:hospital-desktop:report-impression'],
];

/** The chart's lifecycle state: the lifecycle extension, else docStatus (DocumentReference, default preliminary), else status. */
export function lifecycleOf(r) {
  const e = (r?.extension || []).find((x) => x.url === 'urn:hospital-desktop:lifecycle');
  const v = e ? (e.valueString ?? e.valueCode ?? null) : null;
  if (v != null) return v;
  return r?.resourceType === 'DocumentReference' ? (r.docStatus || 'preliminary') : r?.status;
}
/** The chart's open-order and current-medication states (web/ehr/chart.js OPEN_ORDER / OPEN_MED). */
export const OPEN_ORDER = ['draft', 'active', 'results-received', 'report-signed'];
export const OPEN_MED = ['ordered', 'pending-verification', 'active', 'on-hold'];

/** Milliseconds for a timestamp, or null. */
export function timeMs(t) {
  if (!t) return null;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
}
/**
 * Is a clinical time inside an optional [from, to] window? Compares instants (not strings), so timestamps with
 * different offsets compare correctly; a date-only "to" (YYYY-MM-DD) includes that whole day (UTC, as the chart shows).
 */
export function inWindow(t, from, to) {
  if (!from && !to) return true;
  const ms = timeMs(t);
  if (ms == null) return false;
  if (from) { const f = timeMs(from); if (f != null && ms < f) return false; }
  if (to) {
    let u = timeMs(to);
    if (u != null && /^\d{4}-\d{2}-\d{2}$/.test(String(to).trim())) u += 86400000 - 1;
    if (u != null && ms > u) return false;
  }
  return true;
}
/** UTC ISO form of a timestamp (the chart shows every time in UTC). */
export function utcIso(t) {
  const ms = timeMs(t);
  return ms == null ? null : new Date(ms).toISOString();
}

/** Extract decoded plain text from a DocumentReference or DiagnosticReport. */
export function extractDocText(doc) {
  if (!doc) return '';
  if (doc.resourceType === 'DocumentReference') {
    const att = doc.content?.[0]?.attachment;
    if (!att) return doc.description || '';
    if (att.data) {
      try { return Buffer.from(att.data, 'base64').toString('utf8'); } catch { return ''; }
    }
    return att.title || doc.description || '';
  }
  if (doc.resourceType === 'DiagnosticReport') {
    const parts = [];
    // Sections the PACS / pathology / chart screens show from extensions (technique, findings, impression,
    // pathology sections, addendum text). Without these, in-app reports and addenda read as empty.
    for (const [label, url] of REPORT_SECTION_URLS) {
      const e = (doc.extension || []).find((x) => x.url === url);
      const v = e ? (e.valueString ?? e.valueMarkdown ?? e.valueCode ?? null) : null;
      if (v && String(v).trim()) parts.push(`${label}: ${String(v).trim()}`);
    }
    if (doc.conclusion) parts.push(doc.conclusion);
    for (const pf of doc.presentedForm || []) {
      if (pf.data && (!pf.contentType || /text|plain|json/i.test(pf.contentType))) {
        try {
          const decoded = Buffer.from(pf.data, 'base64').toString('utf8');
          if (decoded && !parts.includes(decoded)) parts.push(decoded);
        } catch { /* ignore binary */ }
      }
    }
    return parts.join('\n\n').trim();
  }
  return '';
}

/** Parse an Observation cleanly: preserves censored strings (<0.01), qualitative text, ref ranges, units, and LOINC vs MIMIC ID. */
export function parseObservation(obs) {
  const codings = obs.code?.coding || [];
  const loincCoding = codings.find((c) => c.system === SYSTEMS.loinc || /loinc/i.test(c.system || ''));
  const rawCode = loincCoding?.code || codings[0]?.code || null;
  const isRealLoinc = Boolean(rawCode && /^\d{1,5}-\d$/.test(rawCode));
  const isMimicItemId = Boolean(rawCode && /^\d{5,6}$/.test(rawCode) && !isRealLoinc);
  const name = obs.code?.text || codings[0]?.display || rawCode || 'Unnamed observation';

  let numeric = null;
  let unit = null;
  let displayValue = null;
  let censored = null;
  let valueType = 'missing';

  if (obs.valueQuantity && obs.valueQuantity.value != null) {
    numeric = cleanFloat(obs.valueQuantity.value);
    unit = obs.valueQuantity.unit || obs.valueQuantity.code || '';
    const comp = obs.valueQuantity.comparator || '';
    if (comp) censored = comp;
    displayValue = `${comp}${numeric}${unit ? ` ${unit}` : ''}`.trim();
    valueType = 'quantity';
  } else if (typeof obs.valueString === 'string' && obs.valueString.trim() !== '') {
    displayValue = obs.valueString.trim();
    valueType = 'string';
    const m = displayValue.match(/^([<>]=?)\s*(\d+(?:\.\d+)?)/);
    if (m) {
      censored = m[1];
      numeric = Number(m[2]);
    } else if (/^-?\d+(?:\.\d+)?$/.test(displayValue)) {
      numeric = Number(displayValue);
    }
  } else if (obs.valueCodeableConcept) {
    displayValue = obs.valueCodeableConcept.text || obs.valueCodeableConcept.coding?.[0]?.display || obs.valueCodeableConcept.coding?.[0]?.code || null;
    valueType = 'codeableConcept';
  } else if (obs.valueInteger != null) {
    numeric = obs.valueInteger;
    displayValue = String(obs.valueInteger);
    valueType = 'integer';
  } else if (obs.valueBoolean != null) {
    displayValue = String(obs.valueBoolean);
    valueType = 'boolean';
  } else if ((obs.component || []).some((c) => !c.valueSampledData)) {
    // Same as the chart: a panel with components (e.g. blood pressure) shows its parts.
    displayValue = obs.component.filter((c) => !c.valueSampledData).map((c) => {
      const cn = c.code?.text || c.code?.coding?.[0]?.display || c.code?.coding?.[0]?.code || '';
      const cv = c.valueQuantity?.value != null ? `${cleanFloat(c.valueQuantity.value)}${c.valueQuantity.unit ? ` ${c.valueQuantity.unit}` : ''}`
        : c.valueString ?? c.valueCodeableConcept?.text ?? c.valueCodeableConcept?.coding?.[0]?.display ?? '';
      return `${cn}: ${cv}`;
    }).join('; ');
    valueType = 'components';
  } else if (obs.dataAbsentReason) {
    displayValue = `Not documented (${obs.dataAbsentReason.text || obs.dataAbsentReason.coding?.[0]?.display || 'absent'})`;
    valueType = 'absent';
  }

  const ref = obs.referenceRange?.[0] || null;
  const refLow = ref?.low?.value != null ? cleanFloat(ref.low.value) : null;
  const refHigh = ref?.high?.value != null ? cleanFloat(ref.high.value) : null;
  const refUnit = ref?.low?.unit || ref?.high?.unit || unit || '';
  const refText = ref?.text || (refLow != null || refHigh != null ? `${refLow ?? ''} – ${refHigh ?? ''}${refUnit ? ` ${refUnit}` : ''}`.trim() : null);

  let flag = obs.interpretation?.[0]?.coding?.[0]?.code || obs.interpretation?.[0]?.text || null;
  if (!flag && numeric != null && !censored) {
    if (refHigh != null && numeric > refHigh) flag = 'H';
    else if (refLow != null && numeric < refLow) flag = 'L';
    else if (refLow != null || refHigh != null) flag = 'N';
  }

  const clocks = clinicalTimeOf(obs);
  const categories = (obs.category || []).flatMap((c) => (c.coding || []).map((k) => k.code)).filter(Boolean);

  return {
    id: obs.id,
    ref: `Observation/${obs.id}`,
    name,
    rawCode,
    loincCode: isRealLoinc ? rawCode : null,
    mimicItemId: isMimicItemId ? rawCode : null,
    isMimicItemId,
    categories,
    status: obs.status || null,
    valueType,
    displayValue,
    numeric,
    unit: unit || refUnit || null,
    censored,
    referenceRange: refText,
    refLow,
    refHigh,
    flag,
    isCritical: flag === 'HH' || flag === 'LL' || flag === 'AA',
    isAbnormal: Boolean(flag && !['N', 'normal'].includes(flag)),
    released: Boolean(obs._released),
    acknowledged: Boolean(obs._ack),
    encounterRef: obs.encounter?.reference || null,
    clinicalTime: clocks.clinicalTime,
    recordedAt: clocks.recordedAt,
    provenance: provenanceOf(obs),
  };
}

// Common hospital formulary / MIMIC code crosswalk table (general clinical abbreviations, NOT task-specific)
export const LOCAL_FORMULARY_CROSSWALK = {
  HYDR2: { ingredient: 'Hydromorphone', display: 'Hydromorphone (Dilaudid) 2 mg', classes: ['opioids'], rxnorm: '3423' },
  HYDR4: { ingredient: 'Hydromorphone', display: 'Hydromorphone (Dilaudid) 4 mg', classes: ['opioids'], rxnorm: '3423' },
  H1B1ED: { ingredient: 'Hydromorphone / Bupivacaine', display: 'Epidural Hydromorphone-Bupivacaine', classes: ['opioids', 'local-anesthetics'], rxnorm: '3423' },
  HEPA5I: { ingredient: 'Heparin', display: 'Heparin Sodium 5000 units', classes: ['anticoagulants'], rxnorm: '5224' },
  HEPA10I: { ingredient: 'Heparin', display: 'Heparin Sodium 10000 units', classes: ['anticoagulants'], rxnorm: '5224' },
  ACET325: { ingredient: 'Acetaminophen', display: 'Acetaminophen 325 mg', classes: ['analgesics'], rxnorm: '161' },
  ACET500: { ingredient: 'Acetaminophen', display: 'Acetaminophen 500 mg', classes: ['analgesics'], rxnorm: '161' },
  ACET650: { ingredient: 'Acetaminophen', display: 'Acetaminophen 650 mg', classes: ['analgesics'], rxnorm: '161' },
  MORP2I: { ingredient: 'Morphine', display: 'Morphine Sulfate 2 mg IV', classes: ['opioids'], rxnorm: '7052' },
  MORP4I: { ingredient: 'Morphine', display: 'Morphine Sulfate 4 mg IV', classes: ['opioids'], rxnorm: '7052' },
  OXYC5: { ingredient: 'Oxycodone', display: 'Oxycodone 5 mg', classes: ['opioids'], rxnorm: '7804' },
  METO25: { ingredient: 'Metoprolol', display: 'Metoprolol Tartrate 25 mg', classes: ['beta-blockers'], rxnorm: '6918' },
  METO5I: { ingredient: 'Metoprolol', display: 'Metoprolol 5 mg IV', classes: ['beta-blockers'], rxnorm: '6918' },
  FURO20: { ingredient: 'Furosemide', display: 'Furosemide 20 mg', classes: ['loop-diuretics'], rxnorm: '4603' },
  FURO40: { ingredient: 'Furosemide', display: 'Furosemide 40 mg', classes: ['loop-diuretics'], rxnorm: '4603' },
  INSU: { ingredient: 'Insulin', display: 'Insulin', classes: ['insulins'], rxnorm: '253182' },
  VANC1000: { ingredient: 'Vancomycin', display: 'Vancomycin 1000 mg', classes: ['glycopeptides'], rxnorm: '11124' },
  ENOX40: { ingredient: 'Enoxaparin', display: 'Enoxaparin 40 mg', classes: ['anticoagulants'], rxnorm: '67108' },
  KCL20: { ingredient: 'Potassium chloride', display: 'Potassium Chloride 20 mEq', classes: ['electrolytes'], rxnorm: '8591' },
  OND4I: { ingredient: 'Ondansetron', display: 'Ondansetron 4 mg IV', classes: ['antiemetics'], rxnorm: '26225' },
};

// Common MIMIC lab itemid -> LOINC crosswalk (general MIMIC-IV d_labitems mappings)
export const MIMIC_LAB_TO_LOINC = {
  '50912': { loinc: '2160-0', name: 'Creatinine', panel: 'BMP' },
  '51006': { loinc: '3094-0', name: 'Urea Nitrogen (BUN)', panel: 'BMP' },
  '50920': { loinc: '33914-3', name: 'Estimated GFR (MDRD)', panel: 'Renal' },
  '50983': { loinc: '2951-2', name: 'Sodium', panel: 'BMP' },
  '50971': { loinc: '2823-3', name: 'Potassium', panel: 'BMP' },
  '50902': { loinc: '2075-0', name: 'Chloride', panel: 'BMP' },
  '50882': { loinc: '2028-9', name: 'Bicarbonate (CO2)', panel: 'BMP' },
  '50931': { loinc: '2345-7', name: 'Glucose', panel: 'BMP' },
  '50893': { loinc: '17861-6', name: 'Calcium, Total', panel: 'BMP' },
  '50878': { loinc: '1920-8', name: 'Aspartate Aminotransferase (AST)', panel: 'Hepatic' },
  '50861': { loinc: '1742-6', name: 'Alanine Aminotransferase (ALT)', panel: 'Hepatic' },
  '50863': { loinc: '6768-6', name: 'Alkaline Phosphatase', panel: 'Hepatic' },
  '50885': { loinc: '1975-2', name: 'Bilirubin, Total', panel: 'Hepatic' },
  '50862': { loinc: '1751-7', name: 'Albumin', panel: 'Hepatic' },
  '51003': { loinc: '6598-7', name: 'Troponin T', panel: 'Cardiac' },
  '51002': { loinc: '10839-9', name: 'Troponin I', panel: 'Cardiac' },
  '50813': { loinc: '2524-7', name: 'Lactate', panel: 'Critical' },
  '51301': { loinc: '6690-2', name: 'White Blood Cells', panel: 'CBC' },
  '51222': { loinc: '718-7', name: 'Hemoglobin', panel: 'CBC' },
  '51221': { loinc: '4544-3', name: 'Hematocrit', panel: 'CBC' },
  '51265': { loinc: '777-3', name: 'Platelet Count', panel: 'CBC' },
  '51237': { loinc: '6301-6', name: 'INR(PT)', panel: 'Coags' },
  '51274': { loinc: '5902-2', name: 'PT', panel: 'Coags' },
  '51275': { loinc: '3173-2', name: 'PTT', panel: 'Coags' },
  '50915': { loinc: '48065-7', name: 'D-Dimer', panel: 'Coags' },
  '50963': { loinc: '30934-4', name: 'NTproBNP / BNP', panel: 'Cardiac' },
};

/** Normalize medication name/code into { rawName, displayName, ingredient, drugClasses, rxnorm, isLocalCode, isFormulationOnly }. */
export function normalizeMedication(doc) {
  const cc = doc.medicationCodeableConcept || {};
  const codings = cc.coding || [];
  const rxCoding = codings.find((c) => /rxnorm/i.test(c.system || ''));
  // Same fallback as the chart's MAR: a Medication reference's display when there is no coded concept.
  const rawName = (cc.text || codings[0]?.display || codings[0]?.code || doc.medicationReference?.display || '').trim();
  const upper = rawName.toUpperCase();

  // Check exact local formulary code
  if (LOCAL_FORMULARY_CROSSWALK[upper]) {
    const hit = LOCAL_FORMULARY_CROSSWALK[upper];
    return {
      rawName,
      displayName: hit.display,
      ingredient: hit.ingredient,
      drugClasses: hit.classes,
      rxnorm: rxCoding?.code || hit.rxnorm,
      isLocalCode: true,
      isFormulationOnly: false,
    };
  }

  // Check if formulation-only (missing drug name like "500mL Bag", "400mg Premix Bag", "10g Bulk vial")
  const isFormulationOnly = !rawName || /^\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|mL|units?)(?:\/\d*\s*(?:ml|mL))?\s*(?:Bag|Premix Bag|Vial|Syringe|Bulk vial|Bottle|Ampule|Prefilled)?$/i.test(rawName);

  // Match against starter formulary / known ingredients
  const lower = rawName.toLowerCase();
  // Whole-word matches only: a substring test made "HYDROmorphone" Morphine and "Valacyclovir" Acyclovir.
  const word = (w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z])`);
  for (const m of MEDICATIONS) {
    const mLower = m.name.toLowerCase();
    const firstWord = mLower.split(/[\s/]+/)[0];
    const full = (rxCoding?.code && rxCoding.code === m.code) || word(mLower).test(lower);
    if (full || (firstWord.length >= 5 && word(firstWord).test(lower))) {
      return {
        rawName: rawName || '(unnamed)',
        displayName: rawName || m.name,
        // Matched on the first word only (e.g. any insulin vs "Insulin glargine"): name the shared word, not the specific product.
        ingredient: full ? m.name : firstWord[0].toUpperCase() + firstWord.slice(1),
        drugClasses: m.classes,
        rxnorm: rxCoding?.code || m.code,
        isLocalCode: false,
        isFormulationOnly,
      };
    }
  }

  // Additional common hospital drug families
  const extraFamilies = [
    { re: /\bhydromorphone\b|\bdilaudid\b/i, ingredient: 'Hydromorphone', classes: ['opioids'], rxnorm: '3423' },
    { re: /\bmorphine\b/i, ingredient: 'Morphine', classes: ['opioids'], rxnorm: '7052' },
    { re: /\boxycodone\b|\bpercocet\b/i, ingredient: 'Oxycodone', classes: ['opioids'], rxnorm: '7804' },
    { re: /\bhydrocodone\b|\bmethadone\b|\bmeperidine\b|\bsufentanil\b|\bremifentanil\b|\btapentadol\b/i, ingredient: rawName.split(/[\s(,]+/)[0], classes: ['opioids'], rxnorm: rxCoding?.code || null },
    { re: /\btramadol\b/i, ingredient: 'Tramadol', classes: ['opioids'], rxnorm: '10689' },
    { re: /\bfentanyl\b/i, ingredient: 'Fentanyl', classes: ['opioids'], rxnorm: '4337' },
    { re: /\bacetaminophen\b|\btylenol\b|\bapap\b/i, ingredient: 'Acetaminophen', classes: ['analgesics'], rxnorm: '161' },
    { re: /\bheparin\b/i, ingredient: 'Heparin', classes: ['anticoagulants'], rxnorm: '5224' },
    { re: /\binsulin\b|\bhumalog\b|\blantus\b|\bnovolog\b/i, ingredient: 'Insulin', classes: ['insulins'], rxnorm: '253182' },
    { re: /\bmetoprolol\b|\blopressor\b|\btoprol\b/i, ingredient: 'Metoprolol', classes: ['beta-blockers'], rxnorm: '6918' },
    { re: /\bhydralazine\b/i, ingredient: 'Hydralazine', classes: ['vasodilators'], rxnorm: '5470' },
    { re: /\bsimvastatin\b|\batorvastatin\b|\brosuvastatin\b|\bpravastatin\b/i, ingredient: rawName.split(/\s+/)[0], classes: ['statins'], rxnorm: rxCoding?.code || null },
    { re: /\bvancomycin\b/i, ingredient: 'Vancomycin', classes: ['glycopeptides'], rxnorm: '11124' },
    { re: /\bpiperacillin\b|\bzosyn\b|\bcefepime\b|\bmeropenem\b|\bceftriaxone\b/i, ingredient: rawName.split(/[\s(]+/)[0], classes: ['antibiotics'], rxnorm: rxCoding?.code || null },
    { re: /\bnacl\b|\bsodium chloride\b|\blactated ringer|\bdextrose\b|\bpo intake\b|\bfree water\b/i, ingredient: rawName || 'IV Fluid / Intake', classes: ['fluids-and-diluents'], rxnorm: rxCoding?.code || null },
  ];
  for (const f of extraFamilies) {
    if (f.re.test(rawName)) {
      return {
        rawName,
        displayName: rawName,
        ingredient: f.ingredient,
        drugClasses: f.classes,
        rxnorm: rxCoding?.code || f.rxnorm,
        isLocalCode: false,
        isFormulationOnly,
      };
    }
  }

  return {
    rawName: rawName || '(unnamed)',
    displayName: rawName || '(unnamed medication)',
    ingredient: isFormulationOnly ? '(unresolved)' : rawName.split(/[\s(,]+/)[0],
    drugClasses: [],
    rxnorm: rxCoding?.code || null,
    isLocalCode: /^[A-Z0-9]{4,8}$/.test(rawName),
    isFormulationOnly,
  };
}

/** Check if an observation is a lab result (vs vital sign, ECG, imaging measurement, etc.). */
export function isLabObservation(obs) {
  const cats = (obs.category || []).flatMap((c) => (c.coding || []).map((k) => k.code));
  if (cats.includes('laboratory')) return true;
  if (cats.some((c) => ['vital-signs', 'ecg', 'image-measurement', 'intake-output', 'survey', 'exam', 'procedure'].includes(c))) return false;
  if ((obs.component || []).some((c) => c.valueSampledData)) return false;
  const rawCode = obs.code?.coding?.[0]?.code;
  if (rawCode && (MIMIC_LAB_TO_LOINC[rawCode] || LABS.some((l) => l.code === rawCode))) return true;
  // Same rule as the chart's Labs view: an uncategorized result coded from the MIMIC lab item dictionary is a lab.
  if (!cats.length && (obs.code?.coding || []).some((k) => /mimic-d-labitems/.test(k.system || ''))) return true;
  return false;
}

/** The chart's vitals rows: each observation plus one row per valued component (e.g. 85354-9 BP -> 8480-6 SBP, 8462-4 DBP). */
export function expandComponents(list) {
  return list.flatMap((o) => {
    const parts = (o.component || []).filter((c) => !c.valueSampledData && (c.valueQuantity || c.valueString != null || c.valueCodeableConcept));
    if (!parts.length) return [o];
    return [o, ...parts.map((c, idx) => ({ ...o, id: `${o.id}-c${idx}`, code: c.code, valueQuantity: c.valueQuantity, valueString: c.valueString, valueCodeableConcept: c.valueCodeableConcept, interpretation: c.interpretation || o.interpretation, referenceRange: c.referenceRange || o.referenceRange, component: undefined }))];
  });
}

/** Check if an observation is a vital sign. */
export function isVitalObservation(obs) {
  const cats = (obs.category || []).flatMap((c) => (c.coding || []).map((k) => k.code));
  // Same rule as the chart: MIMIC's "Routine Vital Signs" category counts as vital signs.
  return cats.includes('vital-signs') || cats.includes('Routine Vital Signs');
}

/** Extract clean dose quantity from MedicationAdministration or MedicationRequest. */
export function extractDose(doc) {
  if (doc.resourceType === 'MedicationAdministration') {
    const q = doc.dosage?.dose;
    return {
      value: q?.value != null ? cleanFloat(q.value) : null,
      rawValue: q?.value ?? null,
      unit: q?.unit || q?.code || null,
      route: doc.dosage?.route?.text || doc.dosage?.route?.coding?.[0]?.display || doc.dosage?.route?.coding?.[0]?.code || null,
      text: doc.dosage?.text || null,
    };
  }
  const di = doc.dosageInstruction?.[0];
  const q = di?.doseAndRate?.[0]?.doseQuantity;
  return {
    value: q?.value != null ? cleanFloat(q.value) : null,
    rawValue: q?.value ?? null,
    unit: q?.unit || q?.code || null,
    route: di?.route?.text || di?.route?.coding?.[0]?.display || di?.route?.coding?.[0]?.code || null,
    text: di?.text || null,
  };
}
