// Namespace: terminology (3 tools)
// terminology.resolve_orderable, terminology.crosswalk, terminology.reference_lookup
import { LABS, PANELS, IMAGING, PATHOLOGY, PROCEDURES, MEDICATIONS, SYSTEMS } from '../../../lib/catalog.mjs';
import * as payerRef from '../../../lib/payer/reference.mjs';
import { LOCAL_FORMULARY_CROSSWALK, MIMIC_LAB_TO_LOINC } from '../utils.mjs';

const SYNONYM_MAP = {
  lft: ['comprehensive metabolic panel', 'ast', 'alt', 'bilirubin', 'alkaline phosphatase'],
  hepatic: ['comprehensive metabolic panel', 'ast', 'alt', 'bilirubin', 'alkaline phosphatase'],
  liver: ['comprehensive metabolic panel', 'ast', 'alt', 'bilirubin', 'alkaline phosphatase'],
  bmp: ['comprehensive metabolic panel', 'creatinine', 'sodium', 'potassium', 'glucose', 'urea nitrogen'],
  renal: ['creatinine', 'urea nitrogen', 'potassium', 'comprehensive metabolic panel'],
  cxr: ['xr chest'],
  xray: ['xr chest', 'xr lumbar', 'xr thoracic'],
  cta: ['ct chest', 'ct abdomen'],
  ekg: ['ecg', '12-lead'],
  ecg: ['12-lead', 'ecg'],
  coags: ['inr'],
  trop: ['troponin'],
  dxa: ['dxa bone density'],
};

export function registerTerminologyTools(registry) {
  // 36. terminology.resolve_orderable
  registry.register({
    name: 'terminology.resolve_orderable',
    namespace: 'terminology',
    description: 'Fuzzy orderable catalog resolver (eliminates the broken HTML <datalist> order-entry trap). Resolves clinical synonyms/abbreviations (LFT, BMP, CMP, CXR, CTA, troponin, ECG, etc.) to exact hospital catalog codes, panel components, and valid FHIR ServiceRequest / MedicationRequest order templates.',
    frictionsSolved: ['RC-6'],
    keywords: ['order', 'catalog', 'catalogue', 'panel', 'lab', 'imaging', 'lft', 'bmp', 'cmp', 'loinc', 'cpt', 'fuzzy'],
    example: { query: 'hepatic function panel' },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Free-text clinical order name, abbreviation, or code.' },
        category: { type: 'string', enum: ['all', 'lab', 'panel', 'imaging', 'pathology', 'procedure', 'medication'], description: 'Filter category (default all).' },
        limit: { type: 'number', description: 'Max matches (default 15).' },
      },
    },
    async handler(args) {
      const rawQ = String(args.query || '').trim();
      const q = rawQ.toLowerCase();
      const cat = args.category || 'all';
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));

      const expandedTerms = new Set([q, ...q.split(/\s+/).filter((w) => w.length >= 2)]);
      for (const [abbr, syns] of Object.entries(SYNONYM_MAP)) {
        if (q.includes(abbr)) {
          for (const s of syns) expandedTerms.add(s);
        }
      }

      const candidates = [];
      const add = (kind, item, score) => candidates.push({ kind, score, ...item });
      const scoreText = (text, code) => {
        const tl = String(text || '').toLowerCase();
        const cl = String(code || '').toLowerCase();
        let sc = 0;
        if (cl === q || tl === q) sc += 20;
        if (tl.includes(q)) sc += 10;
        for (const t of expandedTerms) {
          if (tl.includes(t)) sc += 4;
          if (cl.includes(t)) sc += 5;
        }
        return sc;
      };

      if (cat === 'all' || cat === 'panel') {
        for (const p of PANELS) {
          const sc = scoreText(`${p.name} ${p.short}`, p.code);
          if (sc > 0) {
            const comps = p.components.map((c) => LABS.find((l) => l.code === c)).filter(Boolean).map((l) => ({ code: l.code, name: l.name, unit: l.unit }));
            add('panel', { code: p.code, system: SYSTEMS.loinc, name: p.name, short: p.short, components: comps, orderCategory: 'laboratory' }, sc + 2);
          }
        }
      }
      if (cat === 'all' || cat === 'lab') {
        for (const l of LABS) {
          const sc = scoreText(l.name, l.code);
          if (sc > 0) add('lab', { code: l.code, system: SYSTEMS.loinc, name: l.name, unit: l.unit, refRange: `${l.low} - ${l.high}`, orderCategory: 'laboratory' }, sc);
        }
      }
      if (cat === 'all' || cat === 'imaging') {
        for (const im of IMAGING) {
          const sc = scoreText(`${im.name} ${im.modality} ${im.bodySite}`, im.code);
          if (sc > 0) add('imaging', { code: im.code, system: /^\d{5}$/.test(im.code) ? 'http://www.ama-assn.org/go/cpt' : SYSTEMS.loinc, name: im.name, modality: im.modality, bodySite: im.bodySite, orderCategory: 'imaging' }, sc);
        }
      }
      if (cat === 'all' || cat === 'pathology') {
        for (const pa of PATHOLOGY || []) {
          const sc = scoreText(pa.name, pa.code);
          if (sc > 0) add('pathology', { code: pa.code, system: SYSTEMS.loinc, name: pa.name, orderCategory: 'pathology' }, sc);
        }
      }
      if (cat === 'all' || cat === 'procedure') {
        for (const pr of PROCEDURES || []) {
          const sc = scoreText(pr.name, pr.code);
          if (sc > 0) add('procedure', { code: pr.code, system: SYSTEMS.loinc, name: pr.name, orderCategory: 'procedure' }, sc);
        }
      }
      if (cat === 'all' || cat === 'medication') {
        for (const m of MEDICATIONS) {
          const sc = scoreText(`${m.name} ${(m.classes || []).join(' ')}`, m.code);
          if (sc > 0) add('medication', { code: m.code, system: SYSTEMS.rxnorm, name: m.name, defaultDose: `${m.dose} ${m.unit}`, route: m.route, frequency: m.frequency, classes: m.classes }, sc);
        }
      }

      candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      const note = (/hepatic|lft/i.test(q) && !candidates.some((c) => /hepatic/i.test(c.name)))
        ? 'No dedicated "Hepatic Function Panel" exists in the hospital catalog; CMP (LOINC 24323-8) includes AST, ALT, Alkaline Phosphatase, Total Bilirubin, Albumin, and Total Protein.'
        : (/bmp|basic metabolic/i.test(q) && !candidates.some((c) => /basic metabolic/i.test(c.name)))
          ? 'No standalone "Basic Metabolic Panel (BMP)" template exists in the hospital catalog; individual Creatinine/BUN/electrolyte orders or CMP (LOINC 24323-8) are available.'
          : null;

      return {
        query: rawQ,
        matchCount: candidates.length,
        catalogNote: note,
        matches: candidates.slice(0, limit),
      };
    },
  });

  // 37. terminology.crosswalk
  registry.register({
    name: 'terminology.crosswalk',
    namespace: 'terminology',
    description: 'Local-code / abbreviation / MIMIC-itemID / LOINC / RxNorm crosswalk & normalizer. Resolves cryptic formulary codes (HYDR2, HEPA5I, ACET325, H1B1ED) and MIMIC lab item IDs (e.g. 50912 -> Creatinine LOINC 2160-0) using curated clinical crosswalks plus live hospital Medication resources.',
    frictionsSolved: ['RC-4'],
    keywords: ['crosswalk', 'code', 'abbreviation', 'mimic', 'loinc', 'rxnorm', 'formulary', 'hydr2', 'hepa5i'],
    example: { codes: ['HYDR2', 'HEPA5I', '50912', '50878'] },
    inputSchema: {
      type: 'object',
      required: ['codes'],
      properties: {
        codes: { type: 'array', items: { type: 'string' }, description: 'List of local formulary codes, MIMIC item IDs, LOINC, or RxNorm codes to resolve.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const inputCodes = (args.codes || []).map((c) => String(c).trim()).filter(Boolean);
      const meds = await store.query('Medication', {}, opts);

      const results = inputCodes.map((raw) => {
        const upper = raw.toUpperCase();
        if (LOCAL_FORMULARY_CROSSWALK[upper]) {
          return { code: raw, resolved: true, kind: 'local_formulary', ...LOCAL_FORMULARY_CROSSWALK[upper] };
        }
        if (MIMIC_LAB_TO_LOINC[raw]) {
          return { code: raw, resolved: true, kind: 'mimic_lab_itemid', ...MIMIC_LAB_TO_LOINC[raw], note: 'MIMIC internal item ID (not a valid LOINC code).' };
        }
        const labHit = LABS.find((l) => l.code === raw || l.name.toLowerCase() === raw.toLowerCase());
        if (labHit) return { code: raw, resolved: true, kind: 'loinc_lab', loinc: labHit.code, name: labHit.name, unit: labHit.unit };
        const medCat = MEDICATIONS.find((m) => m.code === raw || m.name.toLowerCase() === raw.toLowerCase());
        if (medCat) return { code: raw, resolved: true, kind: 'rxnorm_formulary', rxnorm: medCat.code, name: medCat.name, classes: medCat.classes };

        // Live Medication store lookup
        const liveMed = meds.find((m) => {
          const ids = (m.identifier || []).map((i) => i.value);
          const cds = (m.code?.coding || []).map((c) => c.code);
          return ids.some((v) => String(v).toUpperCase() === upper) || cds.some((v) => String(v).toUpperCase() === upper);
        });
        if (liveMed) {
          return {
            code: raw,
            resolved: true,
            kind: 'hospital_medication_resource',
            medicationId: liveMed.id,
            display: liveMed.code?.text || liveMed.code?.coding?.[0]?.display || null,
            identifiers: liveMed.identifier || [],
          };
        }
        return { code: raw, resolved: false, kind: 'unmapped', note: 'Code not found in local crosswalk or hospital Medication store.' };
      });

      return { count: results.length, resolvedCount: results.filter((r) => r.resolved).length, results };
    },
  });

  // 38. terminology.reference_lookup
  registry.register({
    name: 'terminology.reference_lookup',
    namespace: 'terminology',
    allowedSides: ['any'],
    description: 'Queries the platform\'s payer reference database (ICD-10-CM, HCPCS/CPT, NPI) and explicitly reports which reference datasets are loaded vs unloaded.',
    frictionsSolved: ['RC-4', 'RC-6'],
    keywords: ['reference', 'icd10', 'cpt', 'hcpcs', 'npi', 'billing', 'codes', 'payer'],
    example: { query: '71275', system: 'cpt' },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Code or description substring to search.' },
        system: { type: 'string', description: 'Optional system filter (icd10, hcpcs, cpt, carc, rarc).' },
        npi: { type: 'string', description: 'Optional 10-digit NPI number to look up.' },
        limit: { type: 'number', description: 'Max results (default 20).' },
      },
    },
    async handler(args) {
      const status = payerRef.referenceStatus();
      const out = { referenceTablesStatus: status };
      if (args.npi) {
        const hit = payerRef.npi(String(args.npi));
        out.npiLookup = hit ? { found: true, ...hit } : { found: false, npi: args.npi };
      }
      if (args.query) {
        out.codeSearch = payerRef.searchCodes(args.system || null, String(args.query), Math.min(50, Number(args.limit) || 20));
      }
      return out;
    },
  });
}
