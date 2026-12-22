// General vocabulary used for matching free text against the record. These are starter sets of common clinical
// abbreviations and groupings, NOT verified terminology content: every tool that uses them says so in its answer and
// always shows the record's own name and code beside whatever it matched. Nothing here names a patient or a task.
import { norm } from './util.mjs';

export const VOCAB_NOTE = 'Synonyms, drug classes and panel definitions come from an unverified starter vocabulary in the agent-native layer. The record\'s own names and codes are shown beside every match.';

// abbreviation or common name -> names an analyte may carry in a laboratory feed
const LAB = {
  potassium: ['k', 'k+'], sodium: ['na', 'na+'], chloride: ['cl'], bicarbonate: ['hco3', 'co2', 'bicarb', 'tco2', 'carbon dioxide', 'calculated total co2'],
  'urea nitrogen': ['bun', 'urea', 'blood urea nitrogen'], creatinine: ['cr', 'creat', 'scr', 'serum creatinine'], glucose: ['glu', 'blood sugar', 'bg'],
  'calcium, total': ['ca', 'calcium', 'total calcium'], magnesium: ['mg', 'mag'], phosphate: ['phos', 'po4', 'phosphorus'],
  hemoglobin: ['hgb', 'hb', 'haemoglobin'], hematocrit: ['hct', 'haematocrit'], 'white blood cells': ['wbc', 'white count', 'leukocytes'], 'platelet count': ['plt', 'platelets', 'platelet'], 'red blood cells': ['rbc'],
  'asparate aminotransferase (ast)': ['ast', 'sgot', 'aspartate aminotransferase'], 'alanine aminotransferase (alt)': ['alt', 'sgpt', 'alanine aminotransferase'], 'alkaline phosphatase': ['alp', 'alk phos', 'alkphos'],
  'bilirubin, total': ['tbili', 'bili', 'bilirubin', 'total bilirubin', 'bilirubin total'], 'bilirubin, direct': ['dbili', 'direct bilirubin', 'conjugated bilirubin'], 'bilirubin, indirect': ['indirect bilirubin'],
  albumin: ['alb'], 'protein, total': ['total protein', 'tp'], 'inr(pt)': ['inr'], pt: ['prothrombin time', 'protime'], ptt: ['aptt', 'partial thromboplastin time'],
  'troponin t': ['troponin', 'trop', 'tnt', 'ctnt', 'ctn', 'cardiac troponin'], 'troponin i': ['troponin', 'trop', 'tni', 'ctni', 'cardiac troponin'],
  'creatine kinase, mb isoenzyme': ['ck-mb', 'ckmb', 'ck mb'], 'creatine kinase (ck)': ['ck', 'cpk', 'creatine kinase'], ntprobnp: ['bnp', 'probnp', 'nt-probnp', 'nt probnp'],
  lactate: ['lactic acid', 'lac'], '% hemoglobin a1c': ['a1c', 'hba1c', 'hemoglobin a1c', 'glycated hemoglobin'], 'estimated gfr (mdrd equation)': ['egfr', 'gfr', 'estimated gfr'],
  'thyroid stimulating hormone': ['tsh'], 'c-reactive protein': ['crp'], 'sedimentation rate': ['esr'], 'lactate dehydrogenase (ld)': ['ldh', 'ld'], 'gamma glutamyltransferase': ['ggt'],
  'd-dimer': ['ddimer', 'd dimer'], fibrinogen: ['fib'], ammonia: ['nh3'], lipase: [], amylase: [], ferritin: [], 'anion gap': ['ag'], ph: [], po2: ['pao2'], pco2: ['paco2'],
};
/** Names to try for a lab query, most specific first: the query itself, then every canonical name it is an alias of. */
export function labAlternatives(query) {
  const q = norm(query); const out = [q];
  for (const [canonical, aliases] of Object.entries(LAB)) if (norm(canonical) === q || aliases.some((a) => norm(a) === q)) out.push(norm(canonical));
  return [...new Set(out)];
}

// ingredient fragment -> class. A name belongs to a class when it contains the fragment as a word start.
export const DRUG_CLASSES = {
  opioids: ['morphine', 'hydromorphone', 'oxycodone', 'fentanyl', 'tramadol', 'codeine', 'hydrocodone', 'methadone', 'meperidine', 'oxymorphone', 'buprenorphine', 'tapentadol', 'remifentanil', 'sufentanil'],
  anticoagulants: ['heparin', 'enoxaparin', 'warfarin', 'apixaban', 'rivaroxaban', 'dabigatran', 'fondaparinux', 'argatroban', 'bivalirudin', 'dalteparin', 'edoxaban', 'tinzaparin', 'desirudin'],
  antiplatelets: ['aspirin', 'clopidogrel', 'ticagrelor', 'prasugrel', 'cilostazol', 'dipyridamole', 'eptifibatide', 'tirofiban', 'cangrelor'],
  insulins: ['insulin'],
  'beta-blockers': ['metoprolol', 'atenolol', 'carvedilol', 'propranolol', 'labetalol', 'esmolol', 'bisoprolol', 'nadolol', 'sotalol', 'nebivolol'],
  'ace-inhibitors-and-arbs': ['lisinopril', 'enalapril', 'captopril', 'ramipril', 'benazepril', 'losartan', 'valsartan', 'irbesartan', 'olmesartan', 'quinapril', 'fosinopril', 'moexipril', 'perindopril', 'trandolapril', 'candesartan', 'telmisartan', 'sacubitril'],
  diuretics: ['furosemide', 'bumetanide', 'torsemide', 'hydrochlorothiazide', 'spironolactone', 'chlorthalidone', 'metolazone', 'acetazolamide', 'ethacrynic', 'eplerenone', 'amiloride', 'triamterene', 'indapamide', 'chlorothiazide', 'mannitol'],
  antibiotics: ['vancomycin', 'cefazolin', 'cefepime', 'ceftriaxone', 'ceftazidime', 'cefuroxime', 'cephalexin', 'piperacillin', 'meropenem', 'ertapenem', 'imipenem', 'ciprofloxacin', 'levofloxacin', 'moxifloxacin', 'azithromycin', 'erythromycin', 'metronidazole', 'amoxicillin', 'ampicillin', 'nafcillin', 'penicillin', 'gentamicin', 'tobramycin', 'amikacin', 'doxycycline', 'clindamycin', 'linezolid', 'daptomycin', 'sulfameth', 'nitrofurantoin', 'aztreonam', 'cefoxitin', 'cefotaxime', 'cefpodoxime', 'cefdinir', 'cefadroxil', 'ceftaroline', 'cefotetan', 'oxacillin', 'dicloxacillin', 'rifampin', 'rifaximin', 'minocycline', 'tetracycline', 'tigecycline', 'clarithromycin', 'trimethoprim', 'colistin', 'polymyxin', 'fosfomycin', 'tedizolid', 'dalbavancin', 'unasyn'],
  benzodiazepines: ['lorazepam', 'midazolam', 'diazepam', 'alprazolam', 'clonazepam', 'temazepam', 'chlordiazepoxide', 'oxazepam', 'triazolam'],
  vasopressors: ['norepinephrine', 'epinephrine', 'vasopressin', 'phenylephrine', 'dopamine', 'dobutamine'],
  statins: ['atorvastatin', 'simvastatin', 'rosuvastatin', 'pravastatin', 'lovastatin', 'fluvastatin', 'pitavastatin'],
  sedatives: ['propofol', 'dexmedetomidine', 'ketamine'],
  corticosteroids: ['prednisone', 'prednisolone', 'methylprednisolone', 'hydrocortisone', 'dexamethasone', 'fludrocortisone', 'budesonide', 'triamcinolone', 'cortisone'],
  nsaids: ['ibuprofen', 'ketorolac', 'naproxen', 'celecoxib', 'indomethacin', 'diclofenac', 'meloxicam', 'nabumetone', 'etodolac', 'sulindac'],
  antiarrhythmics: ['amiodarone', 'lidocaine', 'diltiazem', 'verapamil', 'digoxin', 'adenosine', 'procainamide', 'flecainide', 'propafenone', 'dofetilide', 'dronedarone', 'mexiletine', 'ibutilide'],
};
const BRANDS = { dilaudid: 'hydromorphone', lopressor: 'metoprolol', toprol: 'metoprolol', lasix: 'furosemide', lovenox: 'enoxaparin', coumadin: 'warfarin', tylenol: 'acetaminophen', percocet: 'oxycodone', ativan: 'lorazepam', versed: 'midazolam', zofran: 'ondansetron', levophed: 'norepinephrine', 'neo-synephrine': 'phenylephrine', toradol: 'ketorolac', eliquis: 'apixaban', xarelto: 'rivaroxaban', plavix: 'clopidogrel', lipitor: 'atorvastatin', zosyn: 'piperacillin', ultram: 'tramadol', oxycontin: 'oxycodone', precedex: 'dexmedetomidine', cardizem: 'diltiazem', humalog: 'insulin', lantus: 'insulin', novolog: 'insulin' };
/** Query words to match a drug by: the text itself and, when it is a common brand name, the ingredient. */
export function drugAlternatives(query) { const q = norm(query); const out = [q]; for (const [brand, generic] of Object.entries(BRANDS)) { if (q === norm(brand)) out.push(generic); if (q === generic) out.push(norm(brand)); } return [...new Set(out)]; }
export function drugClassesOf(name) { const words = norm(name).split(' '); return Object.entries(DRUG_CLASSES).filter(([, list]) => list.some((frag) => words.some((w) => w.startsWith(frag)))).map(([cls]) => cls); }
// Salt and formulation words dropped (never the first word) so that "Metoprolol Tartrate" and "Metoprolol" group together.
const SALTS = new Set(['hcl', 'hydrochloride', 'tartrate', 'succinate', 'sulfate', 'sodium', 'potassium', 'maleate', 'besylate', 'mesylate', 'fumarate', 'bitartrate', 'bromide', 'er', 'xl', 'sr', 'xr', 'cr', 'la', 'ir', 'pf', 'inj', 'injection', 'oral', 'iv', 'tablet', 'tab', 'cap', 'capsule', 'solution', 'syringe', 'vial', 'bag', 'premix', 'human', 'drip', 'infusion']);
/** The grouping name of a drug: lower case, brackets removed, trailing salt and form words dropped. */
export function ingredientKey(name) {
  const words = norm(String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\b\d+(\.\d+)?\s*(mg|mcg|g|ml|unit|units|meq|%)\b.*$/i, ' ')).split(' ').filter(Boolean);
  if (!words.length) return norm(name) || 'unnamed';
  const kept = [words[0], ...words.slice(1).filter((w) => !SALTS.has(w))];
  return kept.join(' ');
}

// A clinical request and the tests it usually means. Used only to say which parts are orderable in this hospital's catalogue.
export const PANEL_CONCEPTS = [
  { name: 'Hepatic function panel', aliases: ['liver function', 'liver function tests', 'lft', 'lfts', 'hepatic panel', 'liver panel', 'hepatic function'], components: ['AST', 'ALT', 'Alkaline phosphatase', 'Bilirubin, total', 'Bilirubin, direct', 'Albumin', 'Total protein'] },
  { name: 'Basic metabolic panel', aliases: ['bmp', 'chem 7', 'chem7', 'basic metabolic', 'chemistry panel'], components: ['Sodium', 'Potassium', 'Chloride', 'Carbon dioxide', 'Urea nitrogen (BUN)', 'Creatinine', 'Glucose', 'Calcium'] },
  { name: 'Renal function panel', aliases: ['renal panel', 'kidney function', 'renal function', 'kidney panel'], components: ['Sodium', 'Potassium', 'Chloride', 'Carbon dioxide', 'Urea nitrogen (BUN)', 'Creatinine', 'Glucose', 'Calcium', 'Phosphate', 'Albumin'] },
  { name: 'Electrolytes', aliases: ['lytes', 'electrolyte panel'], components: ['Sodium', 'Potassium', 'Chloride', 'Carbon dioxide'] },
  { name: 'Coagulation panel', aliases: ['coags', 'coag panel', 'coagulation'], components: ['PT', 'INR', 'PTT'] },
  { name: 'Cardiac markers', aliases: ['cardiac enzymes', 'cardiac biomarkers', 'cardiac panel'], components: ['Troponin I', 'Troponin T', 'CK-MB'] },
  { name: 'Thyroid panel', aliases: ['thyroid function', 'tfts'], components: ['TSH', 'Free T4'] },
  { name: 'Iron studies', aliases: ['iron panel'], components: ['Iron', 'Ferritin', 'Transferrin', 'TIBC'] },
];
export const panelConcept = (query) => { const q = norm(query); return PANEL_CONCEPTS.find((p) => norm(p.name) === q || p.aliases.some((a) => norm(a) === q) || norm(p.name).startsWith(q) && q.length >= 5) || null; };
const COMPONENT_ALIASES = { ast: ['ast', 'aspartate aminotransferase', 'asparate aminotransferase'], alt: ['alt', 'alanine aminotransferase'], 'urea nitrogen (bun)': ['urea nitrogen', 'bun'], 'carbon dioxide': ['carbon dioxide', 'bicarbonate', 'co2'], 'bilirubin, total': ['bilirubin total', 'total bilirubin'], 'bilirubin, direct': ['bilirubin direct', 'direct bilirubin'], 'total protein': ['total protein', 'protein total'], inr: ['inr'], 'ck-mb': ['ck mb', 'creatine kinase mb'] };
/** Does a catalogue or record name denote this panel component? */
export function sameAnalyte(component, name) { const c = norm(component); const n = norm(name); if (c === n) return true; const alts = COMPONENT_ALIASES[component.toLowerCase()] || [c]; return alts.some((a) => { const na = norm(a); return n === na || n.startsWith(`${na} `) || n.endsWith(` ${na}`) || n.includes(` ${na} `); }); }
