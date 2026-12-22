// Orders, dispenses and administrations joined per drug: what was ordered, what was recorded as given, and what the
// record cannot tell.
import { refOf, idOf, labelOf, codings, clinicalTime, epochOf, bound, hoursBetween, norm, matchesText, clean, round, uniq, groupBy, countBy, completeness, intArg, profileOf } from '../util.mjs';
import { drugAlternatives, drugClassesOf, ingredientKey, DRUG_CLASSES, VOCAB_NOTE } from '../vocab.mjs';
import { encounterOf } from './record.mjs';

const FEEDS = { 'mimic-medication-administration': 'hospital eMAR (bedside administration record)', 'mimic-medication-administration-icu': 'ICU infusion and intake chart', 'mimic-medication-dispense': 'pharmacy dispense', 'mimic-medication-dispense-ed': 'emergency department dispensing cabinet', 'mimic-medication-statement-ed': 'emergency department medication reconciliation', 'mimic-medication-request': 'hospital order entry' };
const feedOf = (r) => FEEDS[profileOf(r)] || (profileOf(r) ? profileOf(r) : 'entered in this platform');
const ORDER_STATUS = { completed: 'the order ran to its end (says nothing about doses given)', stopped: 'the order was discontinued', active: 'the order is in force', draft: 'entered, not yet verified by pharmacy', cancelled: 'cancelled or rejected', 'on-hold': 'on hold', 'entered-in-error': 'entered in error', unknown: 'status not recorded' };
const NOT_GIVEN = new Set(['not-done', 'entered-in-error', 'stopped', 'cancelled', 'on-hold']);

/** formulary code and Medication id -> names, from the Medication records (the hospital's own drug file). */
export const medicationDictionary = (ctx) => ctx.shared('medication-dictionary', 900e3, async () => {
  const { rows, total, truncated } = await ctx.search('Medication', {}); const byFormulary = new Map(); const byId = new Map();
  for (const m of rows) {
    const idv = (re) => (m.identifier || []).find((i) => re.test(i.system || ''))?.value || null;
    const name = idv(/medication-name/i) || m.code?.text || codings(m.code).find((c) => c.display)?.display || null; const formulary = idv(/formulary/i); const ndc = idv(/ndc/i);
    byId.set(m.id, { name, formulary, ndc });
    if (formulary && name) { if (!byFormulary.has(formulary)) byFormulary.set(formulary, new Set()); byFormulary.get(formulary).add(name); }
  }
  return { byFormulary, byId, total, truncated };
});

function nameOf(r, chart, dict) {
  const mc = r.medicationCodeableConcept; const cs = codings(mc); const recorded = mc?.text || cs.find((c) => c.display)?.display || cs[0]?.code || r.medicationReference?.reference || null;
  const linked = r.request?.reference || r.authorizingPrescription?.[0]?.reference || null; const order = linked ? chart.byRef.get(linked) : null;
  if (r.resourceType !== 'MedicationRequest' && order) { const n = order.medicationCodeableConcept?.text || codings(order.medicationCodeableConcept).find((c) => c.display)?.display; if (n) return { name: n, recorded_as: recorded, resolved_by: 'the order this record points to' }; }
  if (mc?.text) return { name: mc.text, recorded_as: recorded, resolved_by: null };
  const disp = cs.find((c) => c.display); if (disp) return { name: disp.display, recorded_as: recorded, resolved_by: null };
  const byName = cs.find((c) => /medication-name/i.test(c.system || '')); if (byName) return { name: byName.code, recorded_as: recorded, resolved_by: null };
  const form = cs.find((c) => /formulary/i.test(c.system || '')); if (form && dict.byFormulary.has(form.code)) { const names = [...dict.byFormulary.get(form.code)]; return { name: names[0], recorded_as: recorded, resolved_by: `hospital drug file (formulary code ${form.code}${names.length > 1 ? `; also listed as ${names.slice(1, 4).join(', ')}` : ''})` }; }
  const med = r.medicationReference?.reference ? dict.byId.get(idOf(r.medicationReference.reference)) : null; if (med?.name) return { name: med.name, recorded_as: recorded, resolved_by: 'the Medication record it references' };
  return { name: recorded || 'unnamed', recorded_as: recorded, resolved_by: null, undecoded: true };
}

async function medicationLedger(args, ctx) {
  const p = await ctx.patient(args.patient); const chart = await ctx.chart(p.id); const dict = await medicationDictionary(ctx);
  const from = bound(args.from, 'from'); const to = bound(args.to, 'to'); const enc = args.encounter ? idOf(String(args.encounter)) : null; const limit = intArg(args.limit, 100, 1, 2000);
  const alts = args.drug ? drugAlternatives(args.drug) : null; const cls = args.drug_class ? String(args.drug_class).toLowerCase() : null;
  if (cls && !DRUG_CLASSES[cls]) return { error: `Unknown drug_class "${cls}".`, available_classes: Object.keys(DRUG_CLASSES), note: VOCAB_NOTE };
  const rows = [];
  for (const type of ['MedicationRequest', 'MedicationAdministration', 'MedicationDispense', 'MedicationStatement']) for (const r of chart.of(type)) {
    const n = nameOf(r, chart, dict); let t = clinicalTime(r); let basis = t.basis;
    if (t.epoch == null && type === 'MedicationDispense') { const o = chart.byRef.get(r.authorizingPrescription?.[0]?.reference); if (o?.authoredOn) { t = { at: o.authoredOn, end: null, epoch: epochOf(o.authoredOn) }; basis = 'time of the order it fills (the dispense has no time of its own)'; } }
    rows.push({ r, type, ...n, t, basis, product: r.dosageInstruction?.[0]?.text || null, feed: feedOf(r) });
  }
  const inScope = (x) => { if (enc && encounterOf(x.r) !== enc) return false; if (from != null && (x.t.epoch == null || x.t.epoch < from)) return false; if (to != null && (x.t.epoch == null || x.t.epoch > to)) return false; return true; };
  const scoped = rows.filter(inScope);
  const wanted = scoped.filter((x) => { const hay = [x.name, x.recorded_as, x.product].filter(Boolean).join(' | '); if (alts && !alts.some((a) => matchesText(hay, a))) return false; if (cls && !drugClassesOf(hay).includes(cls)) return false; return true; });
  // What each feed captured in this scope, across all drugs: the yardstick for "no record" against "not captured".
  const admScoped = scoped.filter((x) => x.type === 'MedicationAdministration' && x.t.epoch != null);
  const capture = [...groupBy(admScoped, (x) => x.feed)].map(([feed, xs]) => ({ feed, administration_records: xs.length, first: xs.reduce((a, b) => (a.t.epoch < b.t.epoch ? a : b)).t.at, last: xs.reduce((a, b) => (a.t.epoch > b.t.epoch ? a : b)).t.at }));
  const lastCapture = admScoped.length ? Math.max(...admScoped.map((x) => x.t.end ? epochOf(x.t.end) ?? x.t.epoch : x.t.epoch)) : null;

  const groups = [...groupBy(wanted, (x) => ingredientKey(x.name))].map(([key, xs]) => {
    const orders = xs.filter((x) => x.type === 'MedicationRequest'); const adms = xs.filter((x) => x.type === 'MedicationAdministration').sort((a, b) => (a.t.epoch ?? 0) - (b.t.epoch ?? 0)); const disp = xs.filter((x) => x.type === 'MedicationDispense'); const stmts = xs.filter((x) => x.type === 'MedicationStatement');
    const given = adms.filter((x) => !NOT_GIVEN.has(x.r.status)); const notGiven = adms.filter((x) => NOT_GIVEN.has(x.r.status));
    const isInfusion = (x) => Boolean(x.r.effectivePeriod || x.r.dosage?.rateQuantity);
    const totals = [...groupBy(given.filter((x) => x.r.dosage?.dose?.value != null), (x) => `${x.r.dosage.dose.unit || 'no unit'}|${isInfusion(x) ? 'infusion segments' : 'discrete doses'}`)].map(([k, v]) => ({ unit: k.split('|')[0], kind: k.split('|')[1], records: v.length, total: clean(v.reduce((s, x) => s + Number(x.r.dosage.dose.value), 0)), distinct_doses: uniq(v.map((x) => clean(x.r.dosage.dose.value))).slice(0, 12) }));
    const linkedCount = new Map(); for (const a of adms) if (a.r.request?.reference) linkedCount.set(a.r.request.reference, (linkedCount.get(a.r.request.reference) || 0) + 1);
    const dupes = []; for (let i = 0; i < given.length; i += 1) for (let j = i + 1; j < given.length && given[j].t.epoch - given[i].t.epoch <= 5 * 60e3; j += 1) if (given[i].feed !== given[j].feed) dupes.push({ first: refOf(given[i].r), second: refOf(given[j].r), minutes_apart: round((given[j].t.epoch - given[i].t.epoch) / 60e3, 1), feeds: [given[i].feed, given[j].feed] });
    const orderTimes = orders.map((o) => epochOf(o.r.dispenseRequest?.validityPeriod?.end) ?? o.t.epoch).filter((e) => e != null); const lastOrder = orderTimes.length ? Math.max(...orderTimes) : null; const lastAdm = given.length ? given.at(-1) : null;
    const event = (x) => {
      const d = x.r.dosage || {}; const di = x.r.dosageInstruction?.[0];
      const base = { ref: refOf(x.r), time: x.t.at, ...(x.t.end ? { time_end: x.t.end } : {}), time_basis: x.basis, name: x.name, ...(x.recorded_as && x.recorded_as !== x.name ? { recorded_as: x.recorded_as, name_resolved_by: x.resolved_by } : {}), ...(x.undecoded ? { name_note: 'This code could not be decoded to a drug name.' } : {}), status: x.r.status, feed: x.feed, encounter: encounterOf(x.r) ? `Encounter/${encounterOf(x.r)}` : null };
      if (x.type === 'MedicationAdministration') return { ...base, kind: isInfusion(x) ? 'infusion segment' : 'discrete dose', dose: d.dose?.value != null ? { value: clean(d.dose.value), unit: d.dose.unit ?? null, ...(clean(d.dose.value) !== d.dose.value ? { as_stored: d.dose.value } : {}) } : 'not recorded', ...(d.rateQuantity ? { rate: { value: clean(d.rateQuantity.value), unit: d.rateQuantity.unit } } : {}), route: labelOf(d.route) ?? 'not recorded', method: labelOf(d.method), category: labelOf(x.r.category), order: x.r.request?.reference ?? 'no link to an order on this record', given_by: x.r.performer?.[0]?.actor?.display ?? 'not recorded' };
      if (x.type === 'MedicationRequest') return { ...base, status_meaning: ORDER_STATUS[x.r.status] || null, product: x.product, dose: di?.doseAndRate?.[0]?.doseQuantity ? { value: clean(di.doseAndRate[0].doseQuantity.value), unit: di.doseAndRate[0].doseQuantity.unit } : 'not recorded', route: labelOf(di?.route), frequency: labelOf(di?.timing?.code), valid_from: x.r.dispenseRequest?.validityPeriod?.start ?? null, valid_until: x.r.dispenseRequest?.validityPeriod?.end ?? null, administrations_linked_to_it: linkedCount.get(refOf(x.r)) || 0, as_needed: di?.asNeededBoolean ?? null };
      if (x.type === 'MedicationDispense') return { ...base, order: x.r.authorizingPrescription?.[0]?.reference ?? null, route: labelOf(di?.route), frequency: labelOf(di?.timing?.code), quantity: x.r.quantity?.value ?? null };
      return { ...base, classes_on_record: codings(x.r.medicationCodeableConcept).filter((c) => c.display).map((c) => c.display) };
    };
    return {
      drug: key, names_on_record: uniq(xs.map((x) => x.name)).slice(0, 12), codes_on_record: uniq(xs.filter((x) => x.recorded_as && x.recorded_as !== x.name).map((x) => x.recorded_as)).slice(0, 12), classes: drugClassesOf(xs.map((x) => x.name).join(' ')),
      summary: {
        administrations_recorded_as_given: given.length, discrete_doses: given.filter((x) => !isInfusion(x)).length, infusion_segments: given.filter(isInfusion).length, administrations_not_given_or_in_error: notGiven.length,
        totals_by_unit: totals, doses_without_an_amount: given.filter((x) => x.r.dosage?.dose?.value == null).length,
        first_administration: given[0] ? { time: given[0].t.at, ref: refOf(given[0].r) } : null, last_administration: lastAdm ? { time: lastAdm.t.end || lastAdm.t.at, ref: refOf(lastAdm.r), dose: lastAdm.r.dosage?.dose?.value != null ? `${clean(lastAdm.r.dosage.dose.value)} ${lastAdm.r.dosage.dose.unit || ''}`.trim() : 'not recorded' } : null,
        feeds: countBy(adms, (x) => x.feed), orders: { total: orders.length, by_status: countBy(orders, (o) => o.r.status || 'none'), with_no_linked_administration: orders.filter((o) => !linkedCount.get(refOf(o.r))).length, first: orders.length ? orders.reduce((a, b) => ((a.t.epoch ?? Infinity) < (b.t.epoch ?? Infinity) ? a : b)).t.at : null, last: orders.length ? orders.reduce((a, b) => ((a.t.epoch ?? 0) > (b.t.epoch ?? 0) ? a : b)).t.at : null }, dispenses: disp.length, home_medication_statements: stmts.length,
      },
      what_the_record_cannot_tell: [
        ...(orders.length && !given.length ? ['Orders exist but no administration is on file in this scope. The record cannot tell "not given" from "given but not captured by a feed" (see capture_by_feed).'] : []),
        ...(lastOrder != null && lastCapture != null && lastOrder > lastCapture + 6 * 36e5 ? [`Orders for this drug run to ${new Date(lastOrder).toISOString()}, after the last administration record of ANY drug in this scope (${new Date(lastCapture).toISOString()}). Administration capture appears to stop before the orders do.`] : []),
        ...(given.some((x) => !x.r.request?.reference) && orders.length ? ['Some administrations carry no link to an order (the ICU chart never links). Which order they belong to is an inference by drug name and time.'] : []),
        ...(dupes.length ? [`${dupes.length} pair(s) of administrations from different feeds lie within 5 minutes of each other. They may be one event recorded twice; counts and totals above include both.`] : []),
        ...(totals.length > 1 ? ['Totals are per unit and per kind. They were not added across units or across infusions and discrete doses.'] : []),
      ],
      ...(dupes.length ? { possible_duplicates_across_feeds: dupes.slice(0, 50) } : {}),
      _events: { administrations: adms.map(event), orders: orders.sort((a, b) => (a.t.epoch ?? 0) - (b.t.epoch ?? 0)).map(event), dispenses: disp.map(event), statements: stmts.map(event) },
    };
  }).sort((a, b) => b.summary.administrations_recorded_as_given - a.summary.administrations_recorded_as_given || b.summary.orders.total - a.summary.orders.total);

  const wantEvents = args.detail === 'events' || (args.detail !== 'summary' && (alts || cls) && groups.length <= 3);
  const out = groups.slice(0, alts || cls ? 100 : intArg(args.group_limit, 150, 1, 1000)).map(({ _events, ...g }) => (wantEvents ? { ...g, administrations: _events.administrations.slice(-limit), administrations_shown: _events.administrations.length > limit ? `the ${limit} most recent of ${_events.administrations.length}` : 'all', orders: _events.orders.slice(-limit), ...(_events.orders.length > limit ? { orders_shown: `the ${limit} most recent of ${_events.orders.length}` } : {}), dispenses: _events.dispenses.slice(-limit), ...(_events.dispenses.length > limit ? { dispenses_shown: `the ${limit} most recent of ${_events.dispenses.length}` } : {}), ...(_events.statements.length ? { statements: _events.statements } : {}) } : g));
  return {
    patient: { ref: `Patient/${p.id}`, mrn: p.mrn }, branch: ctx.branch,
    scope: { drug: args.drug ?? null, drug_words_matched: alts, drug_class: cls, encounter: enc ? `Encounter/${enc}` : null, from: args.from ?? null, to: args.to ?? null },
    completeness: completeness(groups.length, out.length, { medication_records_in_chart: rows.length, in_scope: scoped.length, matching: wanted.length, events_listed: Boolean(wantEvents), drug_file_entries: dict.total, drug_file_truncated: dict.truncated }),
    capture_by_feed: capture.length ? capture : 'No administration record of any drug exists in this scope.',
    how_to_read: { orders: 'An order status of completed or stopped describes the order, not the doses.', administrations: 'Each administration is a record that a dose or infusion segment was charted. Time is the administration time on the record.', totals: 'Totals count records with status completed or in-progress and a recorded amount.', order: 'Events are oldest first.' },
    drugs: out, ...(!wantEvents ? { events: 'not listed: pass detail "events" (with a drug filter) for every order, dose and dispense' } : {}),
    notes: [...(wanted.length === 0 ? [`Nothing matched${args.drug ? ` "${args.drug}"` : ''} in this scope. ${scoped.length} medication records are in scope under other names; ${rows.length} in the whole chart. No record here is not proof that nothing was given: compare the period asked about with capture_by_feed, and try another name or the drug class.`] : []), 'Names shown as "recorded_as" are the codes on the record; "name" is decoded through the linked order or the hospital drug file.', VOCAB_NOTE],
  };
}

export const tools = [
  {
    name: 'medication_ledger', namespace: 'medication', readOnly: true,
    title: 'Ordered against given, per drug',
    description: 'Joins medication orders, pharmacy dispenses, administrations (ward eMAR and ICU infusion chart) and home-medication statements for one patient and groups them by drug. Per drug: how many administrations are on record, discrete doses against infusion segments, totals per unit, first and last administration with full times, which feed recorded them, which order each is linked to, and orders with no administration. Decodes local formulary codes to names, removes floating-point noise (the stored value is kept), flags likely double recording across feeds, and states what the record cannot tell (for example orders that continue after administration capture stops). Filter by drug text, drug class, encounter or time window; works for any past admission.',
    input: { type: 'object', required: ['patient'], properties: {
      patient: { type: 'string' }, drug: { type: 'string', description: 'Drug name or part of it (generic or a common brand). Omit to summarise every drug.' }, drug_class: { type: 'string', description: `One of: ${Object.keys(DRUG_CLASSES).join(', ')}.` },
      encounter: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, detail: { type: 'string', enum: ['summary', 'events'], description: 'events lists every order, dose and dispense. Default: events when a drug or class filter leaves 3 or fewer drugs, else summary.' }, limit: { type: 'integer', description: 'Most recent events per drug. Default 100.' },
    } },
    removes: 'RC3, RC4, RC7. Orders, dispenses and administrations joined per drug. Practice frictions: S05 F1, S08 F1, S09 F1, S13 F1 (MAR only for today), S05 F2, S08 F2, S09 F9 (no order-to-dose link), S08 F9 ("completed" order read as given), S09 F2, S09 F3 (opaque codes), S05 F5, S08 F4, S09 F6, S13 F4 (float noise), S05 F6, S08 F10 (records stop: not given or not captured?), S13 F11 (double-counted sources), S05 F12, S13 F13.',
    example: { patient: '<MRN>', drug_class: 'anticoagulants', encounter: '<encounter id>' },
    handler: medicationLedger,
  },
];
