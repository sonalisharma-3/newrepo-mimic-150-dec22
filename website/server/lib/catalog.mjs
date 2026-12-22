// Starter terminology catalogue: a small formulary (RxNorm ingredient codes),
// lab tests and panels (LOINC), imaging procedures (LOINC), problems
// (ICD-10-CM with SNOMED CT), allergy reactions (SNOMED CT) and vital signs.
// This is reference terminology, not patient data.
//
// UNVERIFIED STARTER SET. These codes were entered by hand and have not been
// checked against the official releases. To replace them with official codes:
//   LOINC (labs, panels, imaging, vitals, note types): https://loinc.org
//   RxNorm (medications): https://www.nlm.nih.gov/research/umls/rxnorm
// Keep the same object shapes and every app picks the new codes up.
export const SYSTEMS = {
  rxnorm: 'http://www.nlm.nih.gov/research/umls/rxnorm',
  loinc: 'http://loinc.org',
  cpt: 'http://www.ama-assn.org/go/cpt',
  localOrder: 'urn:hospital-desktop:order',
  icd10: 'http://hl7.org/fhir/sid/icd-10-cm',
  snomed: 'http://snomed.info/sct',
  drugClass: 'urn:hospital-desktop:drug-class',
  interpretation: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
  obsCategory: 'http://terminology.hl7.org/CodeSystem/observation-category',
};

// form: the dosage form the starter formulary stocks (see FORM_ROUTES). controlled: needs a second checker at dispense (part A.3).
const FORM_BY_ROUTE = {
  oral: 'tablet', intravenous: 'injection', subcutaneous: 'injection', intramuscular: 'injection',
  inhaled: 'inhaler', topical: 'topical', ophthalmic: 'drops', otic: 'drops', intranasal: 'spray',
  transdermal: 'patch', rectal: 'suppository', vaginal: 'suppository', sublingual: 'tablet', buccal: 'tablet', intradermal: 'injection',
};
const med = (code, name, classes, dose, unit, route, frequency, extra = {}) => ({ code, name, classes, dose, unit, route, frequency, form: FORM_BY_ROUTE[route] || 'other', ...extra });
export const MEDICATIONS = [
  med('723', 'Amoxicillin', ['penicillins'], 500, 'mg', 'oral', 'TID'),
  med('617', 'Amoxicillin / Clavulanate', ['penicillins'], 875, 'mg', 'oral', 'BID'),
  med('7984', 'Penicillin V', ['penicillins'], 500, 'mg', 'oral', 'QID'),
  med('2231', 'Cephalexin', ['cephalosporins'], 500, 'mg', 'oral', 'QID'),
  med('2193', 'Ceftriaxone', ['cephalosporins'], 1, 'g', 'intravenous', 'daily'),
  med('18631', 'Azithromycin', ['macrolides'], 500, 'mg', 'oral', 'daily'),
  med('21212', 'Clarithromycin', ['macrolides'], 500, 'mg', 'oral', 'BID'),
  med('3640', 'Doxycycline', ['tetracyclines'], 100, 'mg', 'oral', 'BID'),
  med('2551', 'Ciprofloxacin', ['fluoroquinolones'], 500, 'mg', 'oral', 'BID'),
  med('82122', 'Levofloxacin', ['fluoroquinolones'], 750, 'mg', 'oral', 'daily'),
  med('10831', 'Sulfamethoxazole / Trimethoprim', ['sulfonamides'], 1, 'tablet', 'oral', 'BID'),
  med('7454', 'Nitrofurantoin', ['nitrofurans'], 100, 'mg', 'oral', 'BID'),
  med('4550', 'Fosfomycin', ['phosphonic-acids'], 3, 'g', 'oral', 'once'),
  med('6922', 'Metronidazole', ['nitroimidazoles'], 500, 'mg', 'oral', 'BID'),
  med('2582', 'Clindamycin', ['lincosamides'], 300, 'mg', 'oral', 'TID'),
  med('11124', 'Vancomycin', ['glycopeptides'], 1, 'g', 'intravenous', 'BID'),
  med('4450', 'Fluconazole', ['azoles'], 150, 'mg', 'oral', 'once'),
  med('37801', 'Terbinafine', ['allylamines'], 250, 'mg', 'oral', 'daily'),
  med('281', 'Acyclovir', ['antivirals'], 400, 'mg', 'oral', 'TID'),
  med('73645', 'Valacyclovir', ['antivirals'], 1000, 'mg', 'oral', 'TID'),
  med('260101', 'Oseltamivir', ['antivirals'], 75, 'mg', 'oral', 'BID'),
  med('2587899', 'Nirmatrelvir / Ritonavir (Paxlovid)', ['antivirals'], 300, 'mg', 'oral', 'BID'),
  med('6038', 'Isoniazid', ['antimycobacterials'], 300, 'mg', 'oral', 'daily'),
  med('9384', 'Rifampin', ['antimycobacterials'], 600, 'mg', 'oral', 'daily'),
  med('6064', 'Ivermectin', ['antiparasitics'], 12, 'mg', 'oral', 'once'),
  med('430', 'Albendazole', ['antiparasitics'], 400, 'mg', 'oral', 'BID'),
  med('1741736', 'Emtricitabine / Tenofovir alafenamide (Descovy)', ['antiretrovirals'], 1, 'tablet', 'oral', 'daily'),
  med('29046', 'Lisinopril', ['ace-inhibitors'], 10, 'mg', 'oral', 'daily'),
  med('52175', 'Losartan', ['arbs'], 50, 'mg', 'oral', 'daily'),
  med('69749', 'Valsartan', ['arbs'], 80, 'mg', 'oral', 'daily'),
  med('83818', 'Irbesartan', ['arbs'], 150, 'mg', 'oral', 'daily'),
  med('17767', 'Amlodipine', ['calcium-channel-blockers'], 5, 'mg', 'oral', 'daily'),
  med('7417', 'Nifedipine', ['calcium-channel-blockers'], 30, 'mg', 'oral', 'daily'),
  med('3443', 'Diltiazem', ['calcium-channel-blockers'], 120, 'mg', 'oral', 'daily'),
  med('11170', 'Verapamil', ['calcium-channel-blockers'], 120, 'mg', 'oral', 'daily'),
  med('6918', 'Metoprolol', ['beta-blockers'], 25, 'mg', 'oral', 'BID'),
  med('8787', 'Propranolol', ['beta-blockers'], 40, 'mg', 'oral', 'BID'),
  med('20352', 'Carvedilol', ['beta-blockers'], 6.25, 'mg', 'oral', 'BID'),
  med('19484', 'Bisoprolol', ['beta-blockers'], 5, 'mg', 'oral', 'daily'),
  med('6185', 'Labetalol', ['beta-blockers'], 100, 'mg', 'oral', 'BID'),
  med('5487', 'Hydrochlorothiazide', ['thiazides', 'sulfonamides'], 25, 'mg', 'oral', 'daily'),
  med('2409', 'Chlorthalidone', ['thiazides', 'sulfonamides'], 25, 'mg', 'oral', 'daily'),
  med('4603', 'Furosemide', ['loop-diuretics'], 40, 'mg', 'oral', 'daily'),
  med('9997', 'Spironolactone', ['potassium-sparing-diuretics'], 25, 'mg', 'oral', 'daily'),
  med('5470', 'Hydralazine', ['vasodilators'], 25, 'mg', 'oral', 'TID'),
  med('2599', 'Clonidine', ['alpha-agonists'], 0.1, 'mg', 'oral', 'BID'),
  med('7426', 'Nitroglycerin', ['nitrates'], 0.4, 'mg', 'sublingual', 'PRN'),
  med('6054', 'Isosorbide mononitrate', ['nitrates'], 30, 'mg', 'oral', 'daily'),
  med('3407', 'Digoxin', ['cardiac-glycosides'], 0.125, 'mg', 'oral', 'daily'),
  med('703', 'Amiodarone', ['antiarrhythmics'], 200, 'mg', 'oral', 'daily'),
  med('83367', 'Atorvastatin', ['statins'], 40, 'mg', 'oral', 'nightly'),
  med('301542', 'Rosuvastatin', ['statins'], 20, 'mg', 'oral', 'nightly'),
  med('42463', 'Pravastatin', ['statins'], 40, 'mg', 'oral', 'nightly'),
  med('36567', 'Simvastatin', ['statins'], 20, 'mg', 'oral', 'nightly'),
  med('341248', 'Ezetimibe', ['lipid-lowering'], 10, 'mg', 'oral', 'daily'),
  med('6809', 'Metformin', ['biguanides'], 500, 'mg', 'oral', 'BID'),
  med('1545653', 'Empagliflozin', ['sglt2-inhibitors'], 10, 'mg', 'oral', 'daily'),
  med('1488564', 'Dapagliflozin', ['sglt2-inhibitors'], 10, 'mg', 'oral', 'daily'),
  med('1991302', 'Semaglutide', ['glp1-agonists'], 0.5, 'mg', 'subcutaneous', 'weekly'),
  med('475968', 'Liraglutide', ['glp1-agonists'], 1.2, 'mg', 'subcutaneous', 'daily'),
  med('593411', 'Sitagliptin', ['dpp4-inhibitors'], 100, 'mg', 'oral', 'daily'),
  med('4821', 'Glipizide', ['sulfonylureas'], 5, 'mg', 'oral', 'daily'),
  med('33738', 'Pioglitazone', ['thiazolidinediones'], 15, 'mg', 'oral', 'daily'),
  med('274783', 'Insulin glargine', ['insulins'], 10, 'units', 'subcutaneous', 'nightly', { highAlert: true }),
  med('1670007', 'Insulin degludec', ['insulins'], 10, 'units', 'subcutaneous', 'daily', { highAlert: true }),
  med('86009', 'Insulin lispro', ['insulins'], 4, 'units', 'subcutaneous', 'TID', { highAlert: true }),
  med('1191', 'Aspirin', ['nsaids', 'salicylates'], 81, 'mg', 'oral', 'daily'),
  med('5640', 'Ibuprofen', ['nsaids'], 400, 'mg', 'oral', 'TID'),
  med('7258', 'Naproxen', ['nsaids'], 500, 'mg', 'oral', 'BID'),
  med('35827', 'Ketorolac', ['nsaids'], 15, 'mg', 'intravenous', 'Q6H'),
  med('161', 'Acetaminophen', ['analgesics'], 650, 'mg', 'oral', 'Q6H'),
  med('7052', 'Morphine', ['opioids'], 2, 'mg', 'intravenous', 'Q4H', { controlled: true, highAlert: true }),
  med('7804', 'Oxycodone', ['opioids'], 5, 'mg', 'oral', 'Q6H', { controlled: true, highAlert: true }),
  med('2670', 'Codeine', ['opioids'], 30, 'mg', 'oral', 'Q6H'),
  med('10689', 'Tramadol', ['opioids'], 50, 'mg', 'oral', 'Q6H', { controlled: true }),
  med('1819', 'Buprenorphine / Naloxone', ['opioids'], 8, 'mg', 'sublingual', 'daily', { controlled: true }),
  med('7242', 'Naloxone', ['opioid-antagonists'], 4, 'mg', 'intranasal', 'PRN'),
  med('7243', 'Naltrexone', ['opioid-antagonists'], 50, 'mg', 'oral', 'daily'),
  med('201', 'Acamprosate', ['alcohol-dependence'], 666, 'mg', 'oral', 'TID'),
  med('11289', 'Warfarin', ['anticoagulants'], 5, 'mg', 'oral', 'daily'),
  med('1364430', 'Apixaban', ['anticoagulants'], 5, 'mg', 'oral', 'BID'),
  med('1114195', 'Rivaroxaban', ['anticoagulants'], 20, 'mg', 'oral', 'daily'),
  med('5224', 'Heparin', ['anticoagulants'], 5000, 'units', 'subcutaneous', 'TID', { highAlert: true }),
  med('67108', 'Enoxaparin', ['anticoagulants'], 40, 'mg', 'subcutaneous', 'daily'),
  med('32968', 'Clopidogrel', ['antiplatelets'], 75, 'mg', 'oral', 'daily'),
  med('435', 'Albuterol', ['beta-agonists'], 2, 'puffs', 'inhaled', 'Q4H'),
  med('41126', 'Fluticasone', ['corticosteroids'], 2, 'puffs', 'inhaled', 'BID'),
  med('19831', 'Budesonide / Formoterol', ['corticosteroids', 'beta-agonists'], 2, 'puffs', 'inhaled', 'BID'),
  med('274766', 'Tiotropium', ['anticholinergics'], 2, 'puffs', 'inhaled', 'daily'),
  med('88249', 'Montelukast', ['leukotriene-modifiers'], 10, 'mg', 'oral', 'nightly'),
  med('8640', 'Prednisone', ['corticosteroids'], 40, 'mg', 'oral', 'daily'),
  med('5492', 'Hydrocortisone', ['corticosteroids'], 20, 'mg', 'oral', 'daily'),
  med('4452', 'Fludrocortisone', ['corticosteroids'], 0.1, 'mg', 'oral', 'daily'),
  med('7646', 'Omeprazole', ['proton-pump-inhibitors'], 20, 'mg', 'oral', 'daily'),
  med('40790', 'Pantoprazole', ['proton-pump-inhibitors'], 40, 'mg', 'oral', 'daily'),
  med('4278', 'Famotidine', ['h2-blockers'], 20, 'mg', 'oral', 'BID'),
  med('26225', 'Ondansetron', ['antiemetics'], 4, 'mg', 'oral', 'Q8H'),
  med('6218', 'Lactulose', ['laxatives'], 30, 'mL', 'oral', 'TID'),
  med('8516', 'Polyethylene glycol 3350', ['laxatives'], 17, 'g', 'oral', 'daily'),
  med('25480', 'Gabapentin', ['anticonvulsants'], 300, 'mg', 'oral', 'TID'),
  med('187832', 'Pregabalin', ['anticonvulsants'], 75, 'mg', 'oral', 'BID'),
  med('38404', 'Topiramate', ['anticonvulsants'], 50, 'mg', 'oral', 'BID'),
  med('114477', 'Levetiracetam', ['anticonvulsants'], 500, 'mg', 'oral', 'BID'),
  med('28439', 'Lamotrigine', ['anticonvulsants'], 100, 'mg', 'oral', 'daily'),
  med('36437', 'Sertraline', ['ssris'], 50, 'mg', 'oral', 'daily'),
  med('321988', 'Escitalopram', ['ssris'], 10, 'mg', 'oral', 'daily'),
  med('4493', 'Fluoxetine', ['ssris'], 20, 'mg', 'oral', 'daily'),
  med('72625', 'Duloxetine', ['snris'], 30, 'mg', 'oral', 'daily'),
  med('39786', 'Venlafaxine', ['snris'], 75, 'mg', 'oral', 'daily'),
  med('15996', 'Mirtazapine', ['antidepressants'], 15, 'mg', 'oral', 'nightly'),
  med('42347', 'Bupropion', ['antidepressants'], 150, 'mg', 'oral', 'daily'),
  med('704', 'Amitriptyline', ['tcas'], 25, 'mg', 'oral', 'nightly'),
  med('7531', 'Nortriptyline', ['tcas'], 25, 'mg', 'oral', 'nightly'),
  med('10737', 'Trazodone', ['antidepressants'], 50, 'mg', 'oral', 'nightly'),
  med('1827', 'Buspirone', ['anxiolytics'], 10, 'mg', 'oral', 'BID'),
  med('6448', 'Lithium', ['mood-stabilizers'], 300, 'mg', 'oral', 'BID'),
  med('37418', 'Sumatriptan', ['triptans'], 50, 'mg', 'oral', 'PRN'),
  med('10582', 'Levothyroxine', ['thyroid-hormones'], 50, 'mcg', 'oral', 'daily'),
  med('6835', 'Methimazole', ['antithyroid'], 10, 'mg', 'oral', 'daily'),
  med('8794', 'Propylthiouracil', ['antithyroid'], 50, 'mg', 'oral', 'TID'),
  med('46041', 'Alendronate', ['bisphosphonates'], 70, 'mg', 'oral', 'weekly'),
  med('77655', 'Zoledronic acid', ['bisphosphonates'], 5, 'mg', 'intravenous', 'once'),
  med('993449', 'Denosumab', ['monoclonal-antibodies'], 60, 'mg', 'subcutaneous', 'once'),
  med('2418', 'Cholecalciferol (Vitamin D3)', ['vitamins'], 1000, 'IU', 'oral', 'daily'),
  med('11248', 'Cyanocobalamin (Vitamin B12)', ['vitamins'], 1000, 'mcg', 'oral', 'daily'),
  med('4511', 'Folic acid', ['vitamins'], 1, 'mg', 'oral', 'daily'),
  med('4331', 'Ferrous sulfate', ['iron'], 325, 'mg', 'oral', 'daily'),
  med('8591', 'Potassium chloride', ['electrolytes'], 20, 'mEq', 'oral', 'daily', { highAlert: true }),
  med('3160', 'Deferoxamine', ['chelators'], 1000, 'mg', 'subcutaneous', 'daily'),
  med('2683', 'Colchicine', ['antigout'], 0.6, 'mg', 'oral', 'BID'),
  med('519', 'Allopurinol', ['antigout'], 100, 'mg', 'oral', 'daily'),
  med('6851', 'Methotrexate', ['dmards'], 15, 'mg', 'oral', 'weekly'),
  med('5521', 'Hydroxychloroquine', ['dmards'], 200, 'mg', 'oral', 'BID'),
  med('2590', 'Clobetasol propionate 0.05%', ['corticosteroids'], 1, 'application', 'topical', 'BID'),
  med('10759', 'Triamcinolone acetonide 0.1%', ['corticosteroids'], 1, 'application', 'topical', 'BID'),
  med('1514', 'Azelaic acid 15%', ['dermatologics'], 1, 'application', 'topical', 'BID'),
  med('282446', 'Pimecrolimus 1%', ['dermatologics'], 1, 'application', 'topical', 'BID'),
  med('6387', 'Lidocaine / Prilocaine topical', ['anesthetics'], 1, 'application', 'topical', 'PRN'),
  med('7108', 'Mupirocin 2%', ['antibiotics'], 1, 'application', 'topical', 'TID'),
  med('6135', 'Ketoconazole 2%', ['antifungals'], 1, 'application', 'topical', 'daily'),
  med('20610', 'Cetirizine', ['antihistamines'], 10, 'mg', 'oral', 'daily'),
  med('28889', 'Loratadine', ['antihistamines'], 10, 'mg', 'oral', 'daily'),
  med('87636', 'Fexofenadine', ['antihistamines'], 180, 'mg', 'oral', 'daily'),
  med('3498', 'Diphenhydramine', ['antihistamines'], 25, 'mg', 'oral', 'Q6H'),
  med('136411', 'Sildenafil', ['pde5-inhibitors'], 50, 'mg', 'oral', 'PRN'),
  med('358263', 'Tadalafil', ['pde5-inhibitors'], 10, 'mg', 'oral', 'PRN'),
  med('77492', 'Tamsulosin', ['alpha-blockers'], 0.4, 'mg', 'oral', 'daily'),
  med('3423', 'Hydromorphone', ['opioids'], 0.5, 'mg', 'intravenous', 'Q4H', { controlled: true, highAlert: true }),
  med('4337', 'Fentanyl', ['opioids'], 25, 'mcg', 'intravenous', 'once', { controlled: true, highAlert: true }),
  med('6960', 'Midazolam', ['benzodiazepines'], 1, 'mg', 'intravenous', 'once', { controlled: true }),
  med('6470', 'Lorazepam', ['benzodiazepines'], 0.5, 'mg', 'oral', 'Q8H', { controlled: true }),
];
// highAlert: needs a second nurse as witness at administration (part A.5): insulins, heparin, opioids, potassium chloride.
export const isHighAlert = (code) => Boolean(MEDICATIONS.find((m) => m.code === code)?.highAlert);
export const isControlled = (code) => Boolean(MEDICATIONS.find((m) => m.code === code)?.controlled);

// ---------- Pharmacy verification tables (part A.3) ----------
// Small starter set, not clinical reference. UNVERIFIED: entered by hand for the simulation only,
// never checked against a drug information source. Do not present these as clinical reference.
// An interaction pair names each side by RxNorm ingredient code ({ code }) or by catalogue drug class ({ class }).
export const INTERACTIONS = {
  unverified: true,
  pairs: [
    { a: { code: '11289', name: 'Warfarin' }, b: { code: '1191', name: 'Aspirin' }, severity: 'high', detail: 'Additive bleeding risk' },
    { a: { code: '11289', name: 'Warfarin' }, b: { class: 'nsaids', name: 'NSAIDs' }, severity: 'high', detail: 'Bleeding risk and gastric injury' },
    { a: { code: '11289', name: 'Warfarin' }, b: { code: '4450', name: 'Fluconazole' }, severity: 'high', detail: 'Warfarin levels rise (CYP2C9 inhibition)' },
    { a: { code: '6851', name: 'Methotrexate' }, b: { code: '10831', name: 'Sulfamethoxazole / Trimethoprim' }, severity: 'high', detail: 'Bone marrow suppression' },
    { a: { code: '8591', name: 'Potassium chloride' }, b: { code: '9997', name: 'Spironolactone' }, severity: 'high', detail: 'Hyperkalaemia' },
    { a: { code: '8591', name: 'Potassium chloride' }, b: { class: 'ace-inhibitors', name: 'ACE inhibitors' }, severity: 'moderate', detail: 'Hyperkalaemia; check potassium' },
    { a: { code: '36567', name: 'Simvastatin' }, b: { code: '21212', name: 'Clarithromycin' }, severity: 'high', detail: 'Myopathy risk (CYP3A4 inhibition)' },
    { a: { code: '6448', name: 'Lithium' }, b: { class: 'nsaids', name: 'NSAIDs' }, severity: 'moderate', detail: 'Lithium levels rise' },
    { a: { code: '136411', name: 'Sildenafil' }, b: { class: 'nitrates', name: 'Nitrates' }, severity: 'high', detail: 'Severe hypotension' },
    { a: { class: 'ssris', name: 'SSRIs' }, b: { code: '10689', name: 'Tramadol' }, severity: 'moderate', detail: 'Serotonin syndrome and seizure risk' },
    { a: { code: '3407', name: 'Digoxin' }, b: { code: '703', name: 'Amiodarone' }, severity: 'high', detail: 'Digoxin levels rise' },
    { a: { code: '32968', name: 'Clopidogrel' }, b: { code: '7646', name: 'Omeprazole' }, severity: 'moderate', detail: 'Reduced antiplatelet effect' },
    { a: { class: 'ace-inhibitors', name: 'ACE inhibitors' }, b: { class: 'arbs', name: 'ARBs' }, severity: 'moderate', detail: 'Dual RAAS blockade: hypotension, hyperkalaemia, renal injury' },
  ],
};

// Per RxNorm code, in mg (units, mEq, mcg stated per entry): maximum single dose, maximum daily dose,
// per-kilogram limits where sensible, and a renal flag with the eGFR threshold below which the dose needs review.
export const DOSE_RANGES = {
  unverified: true,
  byCode: {
    161: { name: 'Acetaminophen', unit: 'mg', maxSingle: 1000, maxDaily: 4000 },
    5640: { name: 'Ibuprofen', unit: 'mg', maxSingle: 800, maxDaily: 3200, renal: { egfrBelow: 30, note: 'avoid in severe renal impairment' } },
    7052: { name: 'Morphine', unit: 'mg', maxSingle: 10, maxDaily: 60, renal: { egfrBelow: 30, note: 'metabolites accumulate' } },
    7804: { name: 'Oxycodone', unit: 'mg', maxSingle: 30, maxDaily: 120, renal: { egfrBelow: 30, note: 'reduce dose' } },
    723: { name: 'Amoxicillin', unit: 'mg', maxSingle: 1000, maxDaily: 3000, renal: { egfrBelow: 30, note: 'extend the interval' } },
    2193: { name: 'Ceftriaxone', unit: 'mg', maxSingle: 2000, maxDaily: 4000 },
    11124: { name: 'Vancomycin', unit: 'mg', maxSingle: 2000, maxDaily: 4000, perKgSingle: 20, renal: { egfrBelow: 50, note: 'dose by levels' } },
    67108: { name: 'Enoxaparin', unit: 'mg', maxSingle: 150, maxDaily: 300, perKgSingle: 1.5, renal: { egfrBelow: 30, note: 'reduce to once daily' } },
    6809: { name: 'Metformin', unit: 'mg', maxSingle: 1000, maxDaily: 2000, renal: { egfrBelow: 30, note: 'contraindicated; review below 45' } },
    8591: { name: 'Potassium chloride', unit: 'mEq', maxSingle: 40, maxDaily: 100, renal: { egfrBelow: 30, note: 'hyperkalaemia risk' } },
    25480: { name: 'Gabapentin', unit: 'mg', maxSingle: 1200, maxDaily: 3600, renal: { egfrBelow: 60, note: 'reduce dose' } },
    29046: { name: 'Lisinopril', unit: 'mg', maxSingle: 40, maxDaily: 80, renal: { egfrBelow: 30, note: 'start low' } },
  },
};

// Which routes are valid for each dosage form stocked in the starter formulary.
export const FORM_ROUTES = {
  unverified: true,
  byForm: {
    tablet: ['oral', 'sublingual', 'buccal'], capsule: ['oral'], liquid: ['oral'], injection: ['intravenous', 'subcutaneous', 'intramuscular', 'intradermal'],
    inhaler: ['inhaled'], topical: ['topical'], drops: ['ophthalmic', 'otic'], spray: ['intranasal', 'topical'], patch: ['transdermal'], suppository: ['rectal', 'vaginal'],
    other: ['oral', 'intravenous', 'subcutaneous', 'intramuscular', 'inhaled', 'topical', 'ophthalmic', 'otic', 'intranasal', 'transdermal', 'rectal', 'vaginal', 'sublingual', 'buccal', 'intradermal'],
  },
};

// Doses per day for each frequency code, used by the daily-dose check. PRN has no fixed count.
export const DOSES_PER_DAY = {
  daily: 1, BID: 2, TID: 3, QID: 4, nightly: 1, Q4H: 6, Q6H: 4, Q8H: 3, Q12H: 2, Q24H: 1,
  weekly: 0.143, 'twice weekly': 0.286, 'every 2 weeks': 0.071, monthly: 0.033, 'every 3 months': 0.011,
  'every other day': 0.5, 'before meals': 3, 'with meals': 3, once: 1, PRN: null,
};

// Classes where an allergy to one member is treated as a conflict for all.
export const CROSS_REACTIVE_CLASSES = ['penicillins', 'cephalosporins', 'sulfonamides', 'nsaids', 'opioids', 'fluoroquinolones', 'macrolides', 'statins', 'ace-inhibitors'];
export const DRUG_CLASSES = Object.fromEntries(CROSS_REACTIVE_CLASSES.map((c) => [c, c.replace(/-/g, ' ').replace(/^\w/, (m) => m.toUpperCase())]));

export const FREQUENCIES = {
  daily: 'once daily', BID: 'twice daily', TID: 'three times daily', QID: 'four times daily', nightly: 'at bedtime',
  Q4H: 'every 4 hours', Q6H: 'every 6 hours', Q8H: 'every 8 hours', Q12H: 'every 12 hours', Q24H: 'every 24 hours',
  weekly: 'once weekly', 'twice weekly': 'twice weekly', 'every 2 weeks': 'every 2 weeks', monthly: 'once monthly',
  'every 3 months': 'every 3 months', 'every other day': 'every other day', 'before meals': 'before meals',
  'with meals': 'with meals', PRN: 'as needed', once: 'once',
};
export const ROUTES = {
  oral: 'by mouth', intravenous: 'intravenously', subcutaneous: 'subcutaneously', intramuscular: 'intramuscularly',
  inhaled: 'by inhalation', topical: 'topically', ophthalmic: 'ophthalmic', otic: 'otic', intranasal: 'intranasally',
  transdermal: 'transdermally', rectal: 'rectally', vaginal: 'vaginally', sublingual: 'sublingually', buccal: 'buccally', intradermal: 'intradermally',
};

const lab = (code, name, unit, low, high, critLow = null, critHigh = null) => ({ code, name, unit, low, high, critLow, critHigh });
export const LABS = [
  lab('2345-7', 'Glucose', 'mg/dL', 70, 99, 50, 400),
  lab('3094-0', 'Urea nitrogen (BUN)', 'mg/dL', 7, 20, null, 100),
  lab('2160-0', 'Creatinine', 'mg/dL', 0.6, 1.3, null, 5),
  lab('2951-2', 'Sodium', 'mmol/L', 136, 145, 120, 160),
  lab('2823-3', 'Potassium', 'mmol/L', 3.5, 5.1, 2.8, 6.2),
  lab('2075-0', 'Chloride', 'mmol/L', 98, 107, 80, 120),
  lab('2028-9', 'Carbon dioxide', 'mmol/L', 22, 29, 10, 40),
  lab('17861-6', 'Calcium', 'mg/dL', 8.6, 10.3, 6.5, 13),
  lab('2885-2', 'Total protein', 'g/dL', 6.0, 8.3),
  lab('1751-7', 'Albumin', 'g/dL', 3.5, 5.2),
  lab('1975-2', 'Bilirubin, total', 'mg/dL', 0.1, 1.2, null, 15),
  lab('6768-6', 'Alkaline phosphatase', 'U/L', 44, 147),
  lab('1920-8', 'AST', 'U/L', 10, 40),
  lab('1742-6', 'ALT', 'U/L', 7, 56),
  lab('6690-2', 'White blood cells', '10*3/uL', 4.5, 11.0, 2.0, 30),
  lab('789-8', 'Red blood cells', '10*6/uL', 4.2, 5.9),
  lab('718-7', 'Hemoglobin', 'g/dL', 12.0, 17.5, 7.0, 20),
  lab('4544-3', 'Hematocrit', '%', 36, 52, 20, 60),
  lab('787-2', 'MCV', 'fL', 80, 100),
  lab('777-3', 'Platelets', '10*3/uL', 150, 450, 20, 1000),
  lab('2093-3', 'Cholesterol, total', 'mg/dL', 0, 199),
  lab('2571-8', 'Triglycerides', 'mg/dL', 0, 149),
  lab('2085-9', 'HDL cholesterol', 'mg/dL', 40, 100),
  lab('13457-7', 'LDL cholesterol (calculated)', 'mg/dL', 0, 99),
  lab('10839-9', 'Troponin I', 'ng/mL', 0, 0.04, null, 0.4),
  lab('2524-7', 'Lactate', 'mmol/L', 0.5, 2.2, null, 4),
  lab('4548-4', 'Hemoglobin A1c', '%', 4.0, 5.6),
  lab('3016-3', 'TSH', 'mIU/L', 0.4, 4.0),
  lab('3024-7', 'Free T4 (thyroxine, free)', 'ng/dL', 0.8, 1.8),
  lab('3051-0', 'Free T3', 'pg/mL', 2.3, 4.2),
  lab('6301-6', 'INR', '{ratio}', 0.8, 1.2, null, 5),
  lab('30934-4', 'BNP', 'pg/mL', 0, 100),
  lab('48065-7', 'D-dimer', 'ug/mL{FEU}', 0, 0.5),
  lab('2276-4', 'Ferritin', 'ng/mL', 15, 300),
  lab('2502-3', 'Transferrin saturation (TSAT) / Iron panel', '%', 20, 50),
  lab('2132-9', 'Vitamin B12 (Cobalamin)', 'pg/mL', 200, 900),
  lab('2284-8', 'Folate', 'ng/mL', 3, 20),
  lab('1989-3', '25-Hydroxyvitamin D', 'ng/mL', 30, 100),
  lab('2731-8', 'Parathyroid hormone (PTH)', 'pg/mL', 15, 65),
  lab('19123-9', 'Magnesium', 'mg/dL', 1.7, 2.4),
  lab('2777-1', 'Phosphorus', 'mg/dL', 2.5, 4.5),
  lab('3084-1', 'Uric acid', 'mg/dL', 3.5, 7.2),
  lab('3040-3', 'Lipase', 'U/L', 10, 140),
  lab('2324-2', 'GGT', 'U/L', 9, 48),
  lab('4679-7', 'Reticulocyte count', '%', 0.5, 2.0),
  lab('4542-7', 'Haptoglobin', 'mg/dL', 30, 200),
  lab('2532-0', 'LDH (Lactate dehydrogenase)', 'U/L', 140, 280),
  lab('1007-4', 'Direct antiglobulin test (Direct Coombs)', '', null, null),
  lab('34994-4', 'Peripheral blood smear', '', null, null),
  lab('24351-9', 'Serum protein electrophoresis (SPEP) & Serum free light chains', '', null, null),
  lab('2465-3', 'Quantitative immunoglobulins (IgG, IgA, IgM)', 'mg/dL', null, null),
  lab('1988-5', 'C-reactive protein (CRP)', 'mg/L', 0, 10),
  lab('4537-7', 'ESR (Erythrocyte sedimentation rate)', 'mm/h', 0, 20),
  lab('2143-6', 'Morning serum cortisol', 'ug/dL', 6, 23),
  lab('2141-0', 'Plasma ACTH', 'pg/mL', 7, 63),
  lab('1763-2', 'Aldosterone / Renin ratio', '', null, null),
  lab('46722-5', 'Plasma free metanephrines', 'nmol/L', 0, 0.5),
  lab('56888-1', 'HIV 1/2 Ag/Ab 4th-generation screen', '', null, null),
  lab('16128-1', 'Hepatitis C virus (HCV) antibody with reflex RNA', '', null, null),
  lab('5196-1', 'Hepatitis B surface antigen / serology panel', '', null, null),
  lab('20507-0', 'Syphilis screen (RPR / treponemal)', '', null, null),
  lab('24356-8', 'Urinalysis with microscopy', '', null, null),
  lab('630-4', 'Urine culture', '', null, null),
  lab('14959-1', 'Urine albumin-to-creatinine ratio (UACR)', 'mg/g', 0, 30),
  lab('2118-8', 'Urine / serum beta-hCG (pregnancy test)', '', null, null),
  lab('600-7', 'Blood cultures (2 sets)', '', null, null),
  lab('543-9', 'AFB / Mycobacterial smear and culture', '', null, null),
  lab('71773-6', 'QuantiFERON-TB Gold (IGRA)', '', null, null),
  lab('31147-2', 'Celiac serology (tTG-IgA & total IgA)', '', null, null),
  lab('17780-8', 'H. pylori stool antigen', '', null, null),
  lab('10704-5', 'Daytime microfilaria blood smear / quantification', '', null, null),
  lab('29660-8', 'Parvovirus B19 IgM/IgG serology', '', null, null),
  lab('5631-7', 'Serum copper and ceruloplasmin', 'ug/dL', 70, 140),
  lab('2800-1', 'Plasma / urine porphyrins', '', null, null),
  lab('94265-6', 'Enhanced Liver Fibrosis (ELF) blood test', '', null, null),
  lab('2857-1', 'PSA (Prostate-specific antigen)', 'ng/mL', 0, 4.0),
];

export const PANELS = [
  { code: '24323-8', name: 'Comprehensive metabolic panel (CMP)', short: 'CMP', components: ['2345-7', '3094-0', '2160-0', '2951-2', '2823-3', '2075-0', '2028-9', '17861-6', '2885-2', '1751-7', '1975-2', '6768-6', '1920-8', '1742-6'] },
  { code: '24321-2', name: 'Basic metabolic panel (BMP)', short: 'BMP', components: ['2345-7', '3094-0', '2160-0', '2951-2', '2823-3', '2075-0', '2028-9', '17861-6'] },
  { code: '58410-2', name: 'Complete blood count (CBC)', short: 'CBC', components: ['6690-2', '789-8', '718-7', '4544-3', '787-2', '777-3'] },
  { code: '57698-3', name: 'Lipid panel', short: 'Lipid', components: ['2093-3', '2571-8', '2085-9', '13457-7'] },
  { code: '24325-3', name: 'Hepatic function panel (LFTs)', short: 'LFTs', components: ['2885-2', '1751-7', '1975-2', '6768-6', '1920-8', '1742-6'] },
  { code: '24326-1', name: 'Iron studies panel (Iron, TIBC, TSAT, Ferritin)', short: 'Iron', components: ['2276-4', '2502-3'] },
];

export const IMAGING = [
  { code: '36643-5', system: SYSTEMS.loinc, name: 'XR Chest 2 views', modality: 'DX', bodySite: 'Chest' },
  { code: '36554-4', system: SYSTEMS.loinc, name: 'XR Chest single view', modality: 'DX', bodySite: 'Chest' },
  { code: '24725-4', system: SYSTEMS.loinc, name: 'CT Head', modality: 'CT', bodySite: 'Head' },
  { code: '30602-7', system: SYSTEMS.loinc, name: 'High-resolution CT Temporal bones', modality: 'CT', bodySite: 'Temporal bones' },
  { code: '37338-1', system: SYSTEMS.loinc, name: 'CTA Head and neck (cerebrovascular angiography)', modality: 'CT', bodySite: 'Head/Neck' },
  { code: '24627-2', system: SYSTEMS.loinc, name: 'CT Chest', modality: 'CT', bodySite: 'Chest' },
  { code: '71250', system: SYSTEMS.cpt, name: 'CT Chest without contrast (CPT 71250)', modality: 'CT', bodySite: 'Chest' },
  { code: '71271', system: SYSTEMS.cpt, name: 'Low-dose CT Chest lung cancer screening (LDCT)', modality: 'CT', bodySite: 'Chest' },
  { code: '44115-4', system: SYSTEMS.loinc, name: 'CT Abdomen and pelvis', modality: 'CT', bodySite: 'Abdomen' },
  { code: '24815-3', system: SYSTEMS.loinc, name: 'Multiphase CT / MRI Liver (triple-phase)', modality: 'MR', bodySite: 'Liver' },
  { code: '24590-2', system: SYSTEMS.loinc, name: 'MR Brain', modality: 'MR', bodySite: 'Head' },
  { code: '72148', system: SYSTEMS.cpt, name: 'MR Lumbar spine without contrast (CPT 72148)', modality: 'MR', bodySite: 'Lumbar spine' },
  { code: '72100', system: SYSTEMS.cpt, name: 'XR Lumbar spine (CPT 72100)', modality: 'DX', bodySite: 'Lumbar spine' },
  { code: '72070', system: SYSTEMS.cpt, name: 'XR Thoracic spine (CPT 72070)', modality: 'DX', bodySite: 'Thoracic spine' },
  { code: '77080', system: SYSTEMS.cpt, name: 'DXA Bone density scan (CPT 77080)', modality: 'DX', bodySite: 'Spine/Hip' },
  { code: '24558-9', system: SYSTEMS.loinc, name: 'US Abdomen', modality: 'US', bodySite: 'Abdomen' },
  { code: '39046-8', system: SYSTEMS.loinc, name: 'US Lower extremity veins', modality: 'US', bodySite: 'Leg' },
  { code: '24921-9', system: SYSTEMS.loinc, name: 'US Thyroid / Neck', modality: 'US', bodySite: 'Neck' },
  { code: '24869-0', system: SYSTEMS.loinc, name: 'US Pelvis / Transvaginal', modality: 'US', bodySite: 'Pelvis' },
  { code: '42148-7', system: SYSTEMS.loinc, name: 'Transthoracic echocardiogram (TTE)', modality: 'US', bodySite: 'Heart' },
  { code: '24606-6', system: SYSTEMS.loinc, name: 'Screening / Diagnostic Mammogram', modality: 'MG', bodySite: 'Breast' },
  { code: '91200', system: SYSTEMS.cpt, name: 'Liver transient elastography (FibroScan)', modality: 'US', bodySite: 'Liver' },
];

const dx = (code, name, snomed) => ({ code, name, snomed });
// Procedures orderable from the chart that are neither labs nor imaging (part A.8).
// Pathology orders (plan E.1). LOINC codes unverified against the current release.
export const PATHOLOGY = [
  { code: '11529-5', system: SYSTEMS.loinc, name: 'Surgical pathology / Punch skin biopsy', specimen: 'Biopsy' },
  { code: '47527-7', system: SYSTEMS.loinc, name: 'Cytology, non-gynaecological', specimen: 'Cytology' },
];
export const PROCEDURES = [
  { code: '11524-6', system: SYSTEMS.loinc, name: '12-lead ECG', category: 'ecg' },
  { code: '93224', system: SYSTEMS.cpt, name: 'Ambulatory ECG / Holter / Zio patch monitor', category: 'procedure' },
  { code: '94010', system: SYSTEMS.cpt, name: 'Pulmonary function tests (PFTs / Spirometry)', category: 'procedure' },
  { code: '92557', system: SYSTEMS.cpt, name: 'Comprehensive audiogram', category: 'procedure' },
  { code: '95810', system: SYSTEMS.cpt, name: 'Polysomnography (Sleep study)', category: 'procedure' },
  { code: '45378', system: SYSTEMS.cpt, name: 'Colonoscopy', category: 'procedure' },
  { code: '43235', system: SYSTEMS.cpt, name: 'Upper endoscopy (EGD)', category: 'procedure' },
  { code: '99195', system: SYSTEMS.cpt, name: 'Therapeutic phlebotomy', category: 'procedure' },
  { code: '97161', system: SYSTEMS.cpt, name: 'Physical therapy referral / conservative care (CPT 97161)', category: 'referral' },
  { code: 'REF-CARD', system: SYSTEMS.localOrder, name: 'Cardiology / Electrophysiology referral', category: 'referral' },
  { code: 'REF-NEURO', system: SYSTEMS.localOrder, name: 'Neurology / Neurointerventional referral', category: 'referral' },
  { code: 'REF-ENDO', system: SYSTEMS.localOrder, name: 'Endocrinology referral', category: 'referral' },
  { code: 'REF-GI', system: SYSTEMS.localOrder, name: 'Gastroenterology / Hepatology referral', category: 'referral' },
  { code: 'REF-PULM', system: SYSTEMS.localOrder, name: 'Pulmonology referral', category: 'referral' },
  { code: 'REF-NEPH', system: SYSTEMS.localOrder, name: 'Nephrology referral', category: 'referral' },
  { code: 'REF-HEME', system: SYSTEMS.localOrder, name: 'Hematology / Oncology referral', category: 'referral' },
  { code: 'REF-RHEUM', system: SYSTEMS.localOrder, name: 'Rheumatology referral', category: 'referral' },
  { code: 'REF-ID', system: SYSTEMS.localOrder, name: 'Infectious Disease referral', category: 'referral' },
  { code: 'REF-IMMUNO', system: SYSTEMS.localOrder, name: 'Allergy / Immunology referral', category: 'referral' },
  { code: 'REF-DERM', system: SYSTEMS.localOrder, name: 'Dermatology referral', category: 'referral' },
  { code: 'REF-OPHTH', system: SYSTEMS.localOrder, name: 'Ophthalmology referral', category: 'referral' },
  { code: 'REF-ENT', system: SYSTEMS.localOrder, name: 'ENT / Otolaryngology referral', category: 'referral' },
  { code: 'REF-URO', system: SYSTEMS.localOrder, name: 'Urology referral', category: 'referral' },
  { code: 'REF-GYN', system: SYSTEMS.localOrder, name: 'Obstetrics / Gynecology referral', category: 'referral' },
  { code: 'REF-PSYCH', system: SYSTEMS.localOrder, name: 'Psychiatry / Behavioral Health referral', category: 'referral' },
  { code: 'REF-SURG', system: SYSTEMS.localOrder, name: 'General / Vascular / Orthopedic Surgery referral', category: 'referral' },
];

export const PROBLEMS = [
  dx('I10', 'Essential (primary) hypertension', '59621000'),
  dx('E11.9', 'Type 2 diabetes mellitus without complications', '44054006'),
  dx('E10.10', 'Type 1 diabetes mellitus with ketoacidosis without coma', '420422005'),
  dx('E78.5', 'Hyperlipidemia, unspecified', '55822004'),
  dx('J18.9', 'Pneumonia, unspecified organism', '233604007'),
  dx('J45.909', 'Unspecified asthma, uncomplicated', '195967001'),
  dx('J44.9', 'Chronic obstructive pulmonary disease, unspecified', '13645005'),
  dx('I26.99', 'Other pulmonary embolism without acute cor pulmonale', '59282003'),
  dx('I21.3', 'ST elevation (STEMI) myocardial infarction of unspecified site', '401303003'),
  dx('I48.91', 'Unspecified atrial fibrillation', '49436004'),
  dx('I50.9', 'Heart failure, unspecified', '84114007'),
  dx('N17.9', 'Acute kidney failure, unspecified', '14669001'),
  dx('N18.30', 'Chronic kidney disease, stage 3 unspecified', '433144002'),
  dx('E87.5', 'Hyperkalemia', '14140009'),
  dx('K92.2', 'Gastrointestinal hemorrhage, unspecified', '74474003'),
  dx('K21.9', 'Gastro-esophageal reflux disease without esophagitis', '235595009'),
  dx('A41.9', 'Sepsis, unspecified organism', '91302008'),
  dx('R07.9', 'Chest pain, unspecified', '29857009'),
  dx('M54.50', 'Low back pain, unspecified', '279039007'),
  dx('F32.A', 'Depression, unspecified', '35489007'),
];

export const REACTIONS = [
  { code: '39579001', name: 'Anaphylaxis' }, { code: '126485001', name: 'Urticaria (hives)' },
  { code: '271807003', name: 'Rash' }, { code: '41291007', name: 'Angioedema' },
  { code: '422587007', name: 'Nausea' }, { code: '267036007', name: 'Shortness of breath' },
  { code: '418290006', name: 'Itching' },
];
export const NO_KNOWN_ALLERGY = { system: SYSTEMS.snomed, code: '716186003', display: 'No known allergy' };
export const OTHER_ALLERGENS = [
  { system: SYSTEMS.snomed, code: '91935009', name: 'Peanut', category: 'food' },
  { system: SYSTEMS.snomed, code: '300913006', name: 'Shellfish', category: 'food' },
  { system: SYSTEMS.snomed, code: '1003755004', name: 'Latex', category: 'environment' },
  { system: SYSTEMS.snomed, code: '293637006', name: 'Iodinated contrast media', category: 'medication' },
];

const vital = (key, code, name, unit, low, high) => ({ key, code, name, unit, low, high });
export const VITALS = [
  vital('hr', '8867-4', 'Heart rate', '/min', 60, 100),
  vital('rr', '9279-1', 'Respiratory rate', '/min', 12, 20),
  vital('sbp', '8480-6', 'Systolic blood pressure', 'mm[Hg]', 90, 139),
  vital('dbp', '8462-4', 'Diastolic blood pressure', 'mm[Hg]', 60, 89),
  vital('temp', '8310-5', 'Body temperature', 'Cel', 36.1, 37.9),
  vital('spo2', '59408-5', 'Oxygen saturation (SpO2)', '%', 94, 100),
  vital('weight', '29463-7', 'Body weight', 'kg', null, null),
  vital('height', '8302-2', 'Body height', 'cm', null, null),
  vital('bmi', '39156-5', 'Body mass index', 'kg/m2', 18.5, 24.9),
];

export const NOTE_TYPES = [
  { code: '34117-2', name: 'History and physical' }, { code: '11506-3', name: 'Progress note' },
  { code: '18842-5', name: 'Discharge summary' }, { code: '28570-0', name: 'Procedure note' },
  { code: '11488-4', name: 'Consult note' }, { code: '34111-5', name: 'Emergency department note' },
  { code: '34746-8', name: 'Nursing note', nursing: true },
];
export const NURSING_NOTE_CODES = ['34746-8'];

// Nursing assessments recorded on the flowsheet beside the vitals (part A.4). LOINC where a code is known,
// otherwise a local code; an unverified starter set like the rest of this catalogue.
export const ASSESSMENT_SYSTEM = 'urn:hospital-desktop:assessment';
export const ASSESSMENTS = [
  { key: 'pain', code: '72514-3', system: SYSTEMS.loinc, name: 'Pain score (0 to 10)', kind: 'number', unit: '{score}', min: 0, max: 10 },
  { key: 'consciousness', code: 'acvpu', system: ASSESSMENT_SYSTEM, name: 'Consciousness (ACVPU)', kind: 'choice', options: ['A', 'C', 'V', 'P', 'U'] },
  { key: 'o2device', code: 'o2-device', system: ASSESSMENT_SYSTEM, name: 'Oxygen device', kind: 'choice', options: ['Room air', 'Nasal cannula', 'Simple mask', 'Venturi mask', 'Non-rebreather', 'High-flow nasal', 'NIV'] },
  { key: 'o2flow', code: '3151-8', system: SYSTEMS.loinc, name: 'Oxygen flow (L/min)', kind: 'number', unit: 'L/min', min: 0, max: 60 },
  { key: 'fallrisk', code: 'fall-risk', system: ASSESSMENT_SYSTEM, name: 'Fall risk (0 to 20)', kind: 'number', unit: '{score}', min: 0, max: 20 },
  { key: 'skin', code: 'skin', system: ASSESSMENT_SYSTEM, name: 'Skin', kind: 'choice', options: ['Intact', 'Redness', 'Blister', 'Open wound', 'Pressure injury'] },
];
export const ASSESSMENT_BY_CODE = new Map(ASSESSMENTS.map((a) => [a.code, a]));

// Intake and output items (part A.4). Volumes in mL; category intake-output.
export const IO_SYSTEM = 'urn:hospital-desktop:intake-output';
export const IO_ITEMS = [
  { code: 'oral', name: 'Oral', direction: 'in' }, { code: 'iv', name: 'IV', direction: 'in' }, { code: 'tube', name: 'Tube feed', direction: 'in' },
  { code: 'urine', name: 'Urine', direction: 'out' }, { code: 'drain', name: 'Drain', direction: 'out' }, { code: 'emesis', name: 'Emesis', direction: 'out' }, { code: 'stool', name: 'Stool', direction: 'out' },
];
export const EDUCATION_TOPICS = ['Medication use', 'Wound care', 'Diet', 'Activity and falls', 'Device use', 'Discharge plan', 'Disease process', 'Pain management'];
export const EDUCATION_METHODS = ['Explanation', 'Demonstration', 'Written material', 'Video', 'Teach-back'];
export const UNDERSTANDING = ['Verbalised understanding', 'Return demonstration', 'Needs reinforcement', 'Unable to assess'];

export const byCode = (list) => new Map(list.map((x) => [x.code, x]));
export const LAB_BY_CODE = byCode(LABS);
export const VITAL_BY_CODE = byCode(VITALS);
export const MED_BY_CODE = byCode(MEDICATIONS);

export function catalog() {
  return {
    procedures: PROCEDURES, pathology: PATHOLOGY, assessments: ASSESSMENTS, ioItems: IO_ITEMS, educationTopics: EDUCATION_TOPICS, educationMethods: EDUCATION_METHODS, understanding: UNDERSTANDING, highAlert: MEDICATIONS.filter((m) => m.highAlert).map((m) => m.code),
    verified: false,
    sources: { loinc: 'https://loinc.org', rxnorm: 'https://www.nlm.nih.gov/research/umls/rxnorm' },
    systems: SYSTEMS, medications: MEDICATIONS, drugClasses: DRUG_CLASSES, frequencies: FREQUENCIES, routes: ROUTES,
    labs: LABS, panels: PANELS, imaging: IMAGING, problems: PROBLEMS, reactions: REACTIONS,
    otherAllergens: OTHER_ALLERGENS, noKnownAllergy: NO_KNOWN_ALLERGY, vitals: VITALS, noteTypes: NOTE_TYPES,
    // Pharmacy starter tables (part A.3): small, hand-entered, unverified; shown as such.
    interactions: INTERACTIONS, doseRanges: DOSE_RANGES, formRoutes: FORM_ROUTES, dosesPerDay: DOSES_PER_DAY,
  };
}

/** N / L / H / LL / HH from a value and a range with optional critical bounds. */
export function interpret(value, { low, high, critLow = null, critHigh = null }) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  if (critLow != null && value < critLow) return 'LL';
  if (critHigh != null && value > critHigh) return 'HH';
  if (low != null && value < low) return 'L';
  if (high != null && value > high) return 'H';
  return 'N';
}
