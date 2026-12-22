// Shared clinical knowledge for the engines: lab/vital naming, synonyms, LOINC crosswalk, value parsing, flags, formulas.
// Everything here is general terminology or published formula, never a task answer.
import { clean, clocks, codings, conceptText, norm, refOf, ms, ctMs } from './util.mjs';

/** Curated crosswalk for common MIMIC-IV lab item ids (d_labitems) to LOINC. Verify locally before external exchange. */
export const LOINC_XWALK = {
  50912: ['2160-0', 'Creatinine [Mass/volume] in Serum or Plasma'], 51006: ['3094-0', 'Urea nitrogen [Mass/volume] in Serum or Plasma'],
  50971: ['2823-3', 'Potassium [Moles/volume] in Serum or Plasma'], 50983: ['2951-2', 'Sodium [Moles/volume] in Serum or Plasma'],
  50902: ['2075-0', 'Chloride [Moles/volume] in Serum or Plasma'], 50882: ['1963-8', 'Bicarbonate [Moles/volume] in Serum or Plasma'],
  50931: ['2345-7', 'Glucose [Mass/volume] in Serum or Plasma'], 50893: ['17861-6', 'Calcium [Mass/volume] in Serum or Plasma'],
  50960: ['19123-9', 'Magnesium [Mass/volume] in Serum or Plasma'], 50970: ['2777-1', 'Phosphate [Mass/volume] in Serum or Plasma'],
  50868: ['33037-3', 'Anion gap in Serum or Plasma'], 50862: ['1751-7', 'Albumin [Mass/volume] in Serum or Plasma'],
  50885: ['1975-2', 'Bilirubin.total [Mass/volume] in Serum or Plasma'], 50883: ['1968-7', 'Bilirubin.direct [Mass/volume] in Serum or Plasma'],
  50861: ['1742-6', 'Alanine aminotransferase [Enzymatic activity/volume] in Serum or Plasma'], 50878: ['1920-8', 'Aspartate aminotransferase [Enzymatic activity/volume] in Serum or Plasma'],
  50863: ['6768-6', 'Alkaline phosphatase [Enzymatic activity/volume] in Serum or Plasma'], 50927: ['2324-2', 'Gamma glutamyl transferase'],
  50976: ['2885-2', 'Protein [Mass/volume] in Serum or Plasma'], 50813: ['2524-7', 'Lactate [Moles/volume] in Serum or Plasma'],
  51003: ['6598-7', 'Troponin T.cardiac [Mass/volume] in Serum or Plasma'], 51002: ['10839-9', 'Troponin I.cardiac [Mass/volume] in Serum or Plasma'],
  50911: ['13969-1', 'Creatine kinase.MB [Mass/volume] in Serum or Plasma'], 50910: ['2157-6', 'Creatine kinase [Enzymatic activity/volume] in Serum or Plasma'],
  50963: ['33762-6', 'Natriuretic peptide.B prohormone N-Terminal'], 50924: ['2276-4', 'Ferritin [Mass/volume] in Serum or Plasma'],
  50952: ['2498-4', 'Iron [Mass/volume] in Serum or Plasma'], 50998: ['3034-3', 'Transferrin [Mass/volume] in Serum or Plasma'], 50953: ['2500-7', 'Iron binding capacity'],
  51222: ['718-7', 'Hemoglobin [Mass/volume] in Blood'], 51221: ['4544-3', 'Hematocrit [Volume Fraction] of Blood'], 51301: ['6690-2', 'Leukocytes [#/volume] in Blood'],
  51300: ['6690-2', 'Leukocytes [#/volume] in Blood'], 51265: ['777-3', 'Platelets [#/volume] in Blood'], 51279: ['789-8', 'Erythrocytes [#/volume] in Blood'],
  51250: ['787-2', 'MCV [Entitic volume]'], 51248: ['785-6', 'MCH [Entitic mass]'], 51249: ['786-4', 'MCHC [Mass/volume]'], 51277: ['788-0', 'Erythrocyte distribution width [Ratio]'],
  51237: ['6301-6', 'INR in Platelet poor plasma by Coagulation assay'], 51274: ['5902-2', 'Prothrombin time (PT)'], 51275: ['3173-2', 'aPTT in Blood by Coagulation assay'],
  51214: ['3255-7', 'Fibrinogen [Mass/volume] in Platelet poor plasma'], 50820: ['2744-1', 'pH of Arterial blood'], 50821: ['2703-7', 'Oxygen [Partial pressure] in Arterial blood'],
  50818: ['2019-8', 'Carbon dioxide [Partial pressure] in Arterial blood'], 50802: ['1925-7', 'Base excess in Arterial blood'], 51082: ['2161-8', 'Creatinine [Mass/volume] in Urine'],
  51498: ['2965-2', 'Specific gravity of Urine'], 50889: ['1988-5', 'C reactive protein [Mass/volume] in Serum or Plasma'], 51288: ['30341-2', 'Erythrocyte sedimentation rate'],
  50954: ['14804-9', 'Lactate dehydrogenase [Enzymatic activity/volume] in Serum or Plasma'], 50956: ['3040-3', 'Lipase [Enzymatic activity/volume] in Serum or Plasma'],
  50867: ['1798-8', 'Amylase [Enzymatic activity/volume] in Serum or Plasma'], 51196: ['48065-7', 'Fibrin D-dimer FEU'], 50993: ['3016-3', 'Thyrotropin [Units/volume] in Serum or Plasma'],
  50852: ['4548-4', 'Hemoglobin A1c/Hemoglobin.total in Blood'], 50907: ['2093-3', 'Cholesterol [Mass/volume] in Serum or Plasma'], 51000: ['2571-8', 'Triglyceride [Mass/volume] in Serum or Plasma'],
};

/** Abbreviations and synonyms clinicians and tasks use, mapped to the names found in MIMIC and in the platform catalogue. */
export const SYNONYMS = {
  cr: ['creatinine'], creat: ['creatinine'], scr: ['creatinine'], bun: ['urea nitrogen'], urea: ['urea nitrogen'], k: ['potassium'], na: ['sodium'], cl: ['chloride'],
  hco3: ['bicarbonate'], co2: ['bicarbonate', 'carbon dioxide'], bicarb: ['bicarbonate'], glu: ['glucose'], ca: ['calcium'], mg: ['magnesium'], phos: ['phosphate'],
  hgb: ['hemoglobin'], hb: ['hemoglobin'], haemoglobin: ['hemoglobin'], hct: ['hematocrit'], wbc: ['white blood cells', 'leukocytes'], plt: ['platelet count', 'platelets'],
  platelets: ['platelet count'], inr: ['inr(pt)', 'inr'], pt: ['pt'], ptt: ['ptt'], aptt: ['ptt'], trop: ['troponin t', 'troponin i'], troponin: ['troponin t', 'troponin i'],
  tnt: ['troponin t'], tni: ['troponin i'], ast: ['asparate aminotransferase (ast)', 'aspartate aminotransferase'], alt: ['alanine aminotransferase (alt)'],
  alp: ['alkaline phosphatase'], tbili: ['bilirubin, total'], bili: ['bilirubin, total'], alb: ['albumin'], lactate: ['lactate'], lac: ['lactate'],
  bnp: ['ntprobnp', 'nt-probnp', 'bnp'], ntprobnp: ['ntprobnp'], ldh: ['lactate dehydrogenase (ld)'], crp: ['c-reactive protein'], ferritin: ['ferritin'],
  tsat: ['iron', 'transferrin', 'iron binding capacity, total'], hr: ['heart rate'], pulse: ['heart rate'], sbp: ['blood pressure systolic', 'non invasive blood pressure systolic', 'arterial blood pressure systolic'],
  dbp: ['blood pressure diastolic', 'non invasive blood pressure diastolic'], map: ['blood pressure mean', 'non invasive blood pressure mean', 'arterial blood pressure mean'],
  rr: ['respiratory rate'], spo2: ['o2 saturation pulseoxymetry', 'oxygen saturation'], sat: ['o2 saturation pulseoxymetry'], temp: ['temperature fahrenheit', 'temperature celsius', 'body temperature'],
  weight: ['daily weight', 'admission weight (kg)', 'admission weight (lbs.)', 'body weight'], wt: ['daily weight', 'admission weight (kg)'], height: ['height (cm)', 'height', 'body height'],
  egfr: ['egfr', 'estimated gfr (mdrd equation)'], a1c: ['% hemoglobin a1c'], tsh: ['thyroid stimulating hormone'], ddimer: ['d-dimer'],
};
/** Panels as analyte groups (for grids and for "order a BMP" style requests). */
export const PANEL_GROUPS = {
  bmp: ['sodium', 'potassium', 'chloride', 'bicarbonate', 'urea nitrogen', 'creatinine', 'glucose', 'calcium, total'],
  cmp: ['sodium', 'potassium', 'chloride', 'bicarbonate', 'urea nitrogen', 'creatinine', 'glucose', 'calcium, total', 'albumin', 'protein, total', 'bilirubin, total', 'alkaline phosphatase', 'alanine aminotransferase (alt)', 'asparate aminotransferase (ast)'],
  renal: ['sodium', 'potassium', 'chloride', 'bicarbonate', 'urea nitrogen', 'creatinine', 'glucose', 'calcium, total', 'phosphate', 'albumin'],
  lft: ['alanine aminotransferase (alt)', 'asparate aminotransferase (ast)', 'alkaline phosphatase', 'bilirubin, total', 'bilirubin, direct', 'albumin', 'protein, total'],
  hepatic: ['alanine aminotransferase (alt)', 'asparate aminotransferase (ast)', 'alkaline phosphatase', 'bilirubin, total', 'bilirubin, direct', 'albumin', 'protein, total'],
  cbc: ['white blood cells', 'hemoglobin', 'hematocrit', 'platelet count', 'red blood cells', 'mcv', 'rdw'],
  coags: ['inr(pt)', 'pt', 'ptt', 'fibrinogen, functional'], cardiac: ['troponin t', 'troponin i', 'creatine kinase (ck)', 'ck-mb index', 'ntprobnp'],
  iron: ['iron', 'ferritin', 'transferrin', 'iron binding capacity, total'], abg: ['ph', 'po2', 'pco2', 'base excess', 'lactate'],
  lipid: ['cholesterol, total', 'triglycerides', 'cholesterol, hdl', 'cholesterol, ldl, calculated'],
};

export const NOISE = (name) => /\bhold\b/i.test(name || '') || /^[A-Z]$/.test(String(name || '').trim()) || /^(h|l|i)$/i.test(String(name || '').trim()) || /specimen type|^comments?$|^problem$/i.test(name || '');

/** Expand a query (name, abbreviation, panel) into candidate analyte names. */
export function expandQuery(q) {
  const n = norm(q).replace(/[^a-z0-9 ,()%.-]/g, '');
  if (PANEL_GROUPS[n.replace(/ panel$/, '')]) return { panel: n.replace(/ panel$/, ''), names: PANEL_GROUPS[n.replace(/ panel$/, '')] };
  const out = new Set([n]);
  for (const t of [n, n.replace(/\s+/g, '')]) for (const s of SYNONYMS[t] || []) out.add(s);
  return { panel: null, names: [...out] };
}

/** Parse "<0.01", ">500", "1,200" etc. into a number with comparator. */
export function parseValue(o) {
  if (o.valueQuantity && typeof o.valueQuantity.value === 'number') return { value: clean(o.valueQuantity.value), unit: o.valueQuantity.unit ?? o.valueQuantity.code ?? null, comparator: o.valueQuantity.comparator ?? null, raw: o.valueQuantity.value };
  const s = o.valueString ?? (o.valueCodeableConcept ? conceptText(o.valueCodeableConcept) : null) ?? (typeof o.valueInteger === 'number' ? String(o.valueInteger) : null) ?? (typeof o.valueBoolean === 'boolean' ? String(o.valueBoolean) : null);
  if (s == null) return { value: null, unit: null, comparator: null, text: null };
  const m = /^\s*([<>]=?)?\s*(-?\d[\d,]*\.?\d*)/.exec(String(s));
  const txt = String(s); const t = txt.length > 2000 ? { text: `${txt.slice(0, 2000)}…`, textTruncated: true, textLength: txt.length } : { text: txt };
  if (m) return { value: clean(Number(m[2].replace(/,/g, ''))), unit: null, comparator: m[1] || null, ...t, censored: Boolean(m[1]) };
  return { value: null, unit: null, comparator: null, ...t };
}
export function rangeOf(o) {
  const r = (o.referenceRange || [])[0];
  if (!r) return null;
  return { low: r.low?.value != null ? clean(r.low.value) : null, high: r.high?.value != null ? clean(r.high.value) : null, text: r.text ?? null };
}
/** H/L/N from the record's interpretation, else derived from its own reference range (marked derived). */
export function flagOf(o, v, range) {
  const interp = codings(o.interpretation).map((c) => c.code).find(Boolean);
  if (interp) return { flag: interp, flagSource: 'record' };
  if (v == null || !range) return { flag: null, flagSource: range ? 'no-numeric-value' : 'no-reference-range' };
  if (range.low != null && v < range.low) return { flag: 'L', flagSource: 'derived-from-reference-range' };
  if (range.high != null && v > range.high) return { flag: 'H', flagSource: 'derived-from-reference-range' };
  return { flag: 'N', flagSource: 'derived-from-reference-range' };
}
export function obsName(o) { return conceptText(o.code) || 'Observation'; }
export function obsCode(o) { const c = codings(o.code)[0]; return c ? { system: c.system, code: c.code } : null; }
export function loincFor(o) {
  const c = codings(o.code);
  const l = c.find((x) => x.system === 'http://loinc.org'); if (l) return { code: l.code, display: l.display ?? null, source: 'record' };
  const item = c.find((x) => /d-labitems/.test(x.system || ''));
  if (item && LOINC_XWALK[item.code]) return { code: LOINC_XWALK[item.code][0], display: LOINC_XWALK[item.code][1], source: 'agent-native curated crosswalk (verify locally)' };
  return null;
}

/** One lab/vital observation flattened, with provenance and both clocks. Components (BP panels) become separate points. */
export function points(o, specimenType = null) {
  const base = { source: refOf(o), versionId: o.meta?.versionId ?? null, status: o.status ?? null, ...clocks(o), encounter: o.encounter?.reference ?? null };
  const hasValue = (c) => c.valueQuantity || c.valueString != null || c.valueCodeableConcept || c.valueInteger != null;
  if (o.component?.length && !hasValue(o) && o.component.some(hasValue)) {
    return o.component.filter(hasValue).map((c) => {
      const v = parseValue(c); const range = rangeOf(c);
      return { ...base, name: conceptText(c.code) || obsName(o), code: obsCode(c), ...v, range, ...flagOf(c, v.value, range) };
    });
  }
  const v = parseValue(o); const range = rangeOf(o);
  return [{ ...base, name: obsName(o), code: obsCode(o), loinc: loincFor(o), specimen: specimenType, ...v, range, ...flagOf(o, v.value, range), ...(o.note?.length ? { comment: o.note.map((n) => n.text).join(' ') } : {}) }];
}

// ---------- vitals ----------
const VITAL_PATTERNS = [
  ['heartRate', /^(heart rate|pulse)/i], ['systolic', /(systolic)/i], ['diastolic', /(diastolic)/i], ['meanArterial', /(blood pressure mean|bp mean)/i],
  ['respiratoryRate', /^respiratory rate/i], ['spo2', /^(o2 saturation|oxygen saturation|spo2)/i], ['temperatureF', /temperature fahrenheit/i], ['temperatureC', /(temperature celsius|body temperature)/i],
  ['weightKg', /(daily weight|admission weight \(kg\)|body weight|^weight)/i], ['weightLb', /admission weight \(lbs/i], ['heightCm', /(height \(cm\)|body height)/i], ['heightIn', /^height$/i],
];
export function vitalKind(name) { for (const [k, re] of VITAL_PATTERNS) if (re.test(name || '')) return k; return null; }

// ---------- renal formulas ----------
/** CKD-EPI 2021 (race-free) eGFR, mL/min/1.73m2. */
export function ckdEpi2021(scr, age, female) {
  if (!(scr > 0) || !(age > 0)) return null;
  const k = female ? 0.7 : 0.9; const a = female ? -0.241 : -0.302;
  return Math.round(142 * Math.min(scr / k, 1) ** a * Math.max(scr / k, 1) ** -1.2 * 0.9938 ** age * (female ? 1.012 : 1));
}
/** Cockcroft-Gault creatinine clearance, mL/min. */
export function cockcroftGault(scr, age, weightKg, female) {
  if (!(scr > 0) || !(age > 0) || !(weightKg > 0)) return null;
  return Math.round(((140 - age) * weightKg * (female ? 0.85 : 1)) / (72 * scr));
}
export function ageAt(birthDate, atIso) {
  if (!birthDate || !atIso) return null;
  const b = new Date(birthDate); const t = new Date(atIso);
  let y = t.getUTCFullYear() - b.getUTCFullYear();
  if (t.getUTCMonth() < b.getUTCMonth() || (t.getUTCMonth() === b.getUTCMonth() && t.getUTCDate() < b.getUTCDate())) y -= 1;
  return y;
}

/** Latest point per analyte name, plus the series. */
export function seriesByName(pts) {
  const m = new Map();
  for (const p of pts) { const k = p.name; if (!m.has(k)) m.set(k, []); m.get(k).push(p); }
  for (const arr of m.values()) arr.sort((a, b) => (ms(a.clinicalTime) ?? 0) - (ms(b.clinicalTime) ?? 0));
  return m;
}
export const sortByClinical = (list) => list.sort((a, b) => (ctMs(a) ?? ms(a._recordedAt) ?? 0) - (ctMs(b) ?? ms(b._recordedAt) ?? 0));
