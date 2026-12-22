// Namespace: meds (5 tools)
// meds.reconcile, meds.exposure_summary, meds.mar_history, meds.safety_screen, meds.dispense_audit
import { INTERACTIONS, DOSE_RANGES, CROSS_REACTIVE_CLASSES, isHighAlert, isControlled } from '../../../lib/catalog.mjs';
import {
  resolvePatient, normalizeMedication, extractDose, clinicalTimeOf,
  provenanceOf, cleanFloat, parseObservation, isLabObservation, inWindow, utcIso, lifecycleOf,
} from '../utils.mjs';

// Approximate oral/IV morphine milligram equivalents (unverified educational factors; flagged explicitly)
const OPIOID_MME_FACTORS = {
  morphine: { oral: 1, iv: 3, defaultFactor: 1 },
  hydromorphone: { oral: 4, iv: 20, defaultFactor: 4 },
  oxycodone: { oral: 1.5, defaultFactor: 1.5 },
  tramadol: { oral: 0.2, defaultFactor: 0.2 },
  codeine: { oral: 0.15, defaultFactor: 0.15 },
  fentanyl: { ivMcg: 0.3, defaultFactor: 0.3 }, // per mcg IV
};

export function registerMedTools(registry) {
  // 14. meds.reconcile
  registry.register({
    name: 'meds.reconcile',
    namespace: 'meds',
    description: '3-way Order (MedicationRequest) <-> MAR Administration (MedicationAdministration) <-> Dispense (MedicationDispense) reconciliation engine. Resolves blank/formulation-only names, expands local formulary codes (HYDR2, HEPA5I, ACET325, H1B1ED), cleans IEEE-754 float doses, and flags unadministered "completed" orders, unmatched administrations, and missing routes.',
    frictionsSolved: ['RC-2', 'RC-4', 'RC-5'],
    keywords: ['medication', 'reconcile', 'order', 'mar', 'dispense', 'discrepancy', 'unadministered', 'formulary'],
    example: { patient: '<MRN>', filter: 'opioid' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        filter: { type: 'string', description: 'Optional drug name, local code, or drug class filter.' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const q = args.filter ? String(args.filter).toLowerCase() : null;

      const [orders, admins, dispenses] = await Promise.all([
        store.query('MedicationRequest', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        store.query('MedicationDispense', { patient: patientRef }, opts),
      ]);

      const inWin = (t) => inWindow(t, args.from, args.to);
      const matchesQ = (nm) => !q || `${nm.rawName} ${nm.displayName} ${nm.ingredient} ${nm.drugClasses.join(' ')}`.toLowerCase().includes(q);

      const byIngredient = new Map();
      const ensure = (nm) => {
        const key = nm.ingredient;
        if (!byIngredient.has(key)) {
          byIngredient.set(key, {
            ingredient: key,
            drugClasses: new Set(nm.drugClasses),
            rawLabelsSeen: new Set(),
            localCodesExpanded: new Set(),
            orders: [],
            administrations: [],
            dispenses: [],
          });
        }
        const g = byIngredient.get(key);
        for (const c of nm.drugClasses) g.drugClasses.add(c);
        g.rawLabelsSeen.add(nm.rawName);
        if (nm.isLocalCode) g.localCodesExpanded.add(`${nm.rawName} -> ${nm.displayName}`);
        return g;
      };

      for (const o of orders) {
        const ct = clinicalTimeOf(o).clinicalTime;
        if (!inWin(ct)) continue;
        const nm = normalizeMedication(o);
        if (!matchesQ(nm)) continue;
        const d = extractDose(o);
        ensure(nm).orders.push({
          id: o.id, ref: `MedicationRequest/${o.id}`, status: o.status, chartStatus: lifecycleOf(o),
          rawName: nm.rawName, displayName: nm.displayName, isFormulationOnly: nm.isFormulationOnly,
          dose: d.value, unit: d.unit, route: d.route || 'not_documented', clinicalTime: ct,
        });
      }

      for (const a of admins) {
        const ct = clinicalTimeOf(a).clinicalTime;
        if (!inWin(ct)) continue;
        const nm = normalizeMedication(a);
        if (!matchesQ(nm)) continue;
        const d = extractDose(a);
        ensure(nm).administrations.push({
          id: a.id, ref: `MedicationAdministration/${a.id}`, status: a.status,
          rawName: nm.rawName, displayName: nm.displayName,
          dose: d.value, unit: d.unit, route: d.route || 'not_documented', clinicalTime: ct,
        });
      }

      for (const dp of dispenses) {
        const ct = clinicalTimeOf(dp).clinicalTime;
        if (!inWin(ct)) continue;
        const nm = normalizeMedication(dp);
        if (!matchesQ(nm)) continue;
        ensure(nm).dispenses.push({
          id: dp.id, ref: `MedicationDispense/${dp.id}`, status: dp.status,
          rawName: nm.rawName, displayName: nm.displayName,
          quantity: dp.quantity?.value != null ? cleanFloat(dp.quantity.value) : null,
          unit: dp.quantity?.unit || null,
          authorizingPrescription: dp.authorizingPrescription?.[0]?.reference || null,
          clinicalTime: ct,
        });
      }

      const discrepancies = [];
      const reconciled = [...byIngredient.values()].map((g) => {
        const completedUnadministered = g.orders.filter((o) => o.status === 'completed' && g.administrations.length === 0);
        const missingRouteAdmins = g.administrations.filter((a) => a.route === 'not_documented').length;
        const flags = [];
        if (completedUnadministered.length) {
          flags.push('ordered_completed_but_zero_administrations');
          discrepancies.push({
            type: 'unadministered_completed_order',
            ingredient: g.ingredient,
            orderCount: completedUnadministered.length,
            note: `${completedUnadministered.length} MedicationRequest(s) marked "completed" with 0 MedicationAdministration records.`,
          });
        }
        if (g.administrations.length > 0 && g.orders.length === 0) {
          flags.push('administered_without_matching_order');
        }
        if (missingRouteAdmins > 0) flags.push(`route_not_documented_on_${missingRouteAdmins}_admins`);

        return {
          ingredient: g.ingredient,
          drugClasses: [...g.drugClasses],
          rawLabelsSeen: [...g.rawLabelsSeen],
          localCodesExpanded: [...g.localCodesExpanded],
          orderCount: g.orders.length,
          administrationCount: g.administrations.length,
          dispenseCount: g.dispenses.length,
          flags,
          // Most recent rows (the old cut kept the 30 EARLIEST administrations); say when rows were cut.
          orders: g.orders.sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || ''))).slice(0, 20),
          administrations: g.administrations.sort((a, b) => String(a.clinicalTime || '').localeCompare(String(b.clinicalTime || ''))).slice(-30),
          dispenses: g.dispenses.sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || ''))).slice(0, 15),
          truncated: g.orders.length > 20 || g.administrations.length > 30 || g.dispenses.length > 15,
          truncationNote: g.orders.length > 20 || g.administrations.length > 30 || g.dispenses.length > 15
            ? `Lists cut to the latest 20 orders / 30 administrations / 15 dispenses (counts above are complete); use meds.mar_history or meds.dispense_audit for every row.`
            : null,
        };
      }).sort((a, b) => (b.administrationCount + b.orderCount) - (a.administrationCount + a.orderCount));

      return {
        patientRef,
        mrn,
        filter: args.filter || null,
        distinctIngredients: reconciled.length,
        discrepancyCount: discrepancies.length,
        discrepancies,
        reconciled,
      };
    },
  });

  // 15. meds.exposure_summary
  registry.register({
    name: 'meds.exposure_summary',
    namespace: 'meds',
    description: 'Cumulative & windowed medication exposure calculator: groups administrations across inconsistent ICU/ward naming conventions by normalized active ingredient & drug class, computes total doses, dose counts, 24h rolling peak, inter-dose intervals, and approximate opioid MME / acetaminophen daily-max flags.',
    frictionsSolved: ['RC-3', 'RC-4', 'RC-5'],
    keywords: ['exposure', 'cumulative', 'total', 'mme', 'opioid', 'acetaminophen', 'heparin', 'insulin', 'doses', 'count'],
    example: { patient: '<MRN>', filter: 'opioid' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        filter: { type: 'string', description: 'Optional medication name, local code, or class (e.g. opioid, Morphine, Hydromorphone, Insulin, Heparin, Metoprolol).' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
        excludeFluids: { type: 'boolean', description: 'Exclude IV fluids/diluents/PO intake (default true).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const q = args.filter ? String(args.filter).toLowerCase() : null;
      const excludeFluids = args.excludeFluids !== false;

      const admins = await store.query('MedicationAdministration', { patient: patientRef }, opts);
      const groups = new Map();
      let excludedFluidCount = 0;

      for (const a of admins) {
        const ct = clinicalTimeOf(a).clinicalTime;
        if (!inWindow(ct, args.from, args.to)) continue;
        const nm = normalizeMedication(a);
        if (excludeFluids && !q && nm.drugClasses.includes('fluids-and-diluents')) { excludedFluidCount += 1; continue; }
        if (q && !`${nm.rawName} ${nm.displayName} ${nm.ingredient} ${nm.drugClasses.join(' ')}`.toLowerCase().includes(q)) continue;

        const d = extractDose(a);
        if (!groups.has(nm.ingredient)) {
          groups.set(nm.ingredient, { ingredient: nm.ingredient, drugClasses: new Set(nm.drugClasses), labels: new Set(), events: [] });
        }
        const g = groups.get(nm.ingredient);
        for (const c of nm.drugClasses) g.drugClasses.add(c);
        g.labels.add(nm.rawName);
        g.events.push({
          id: a.id, ref: `MedicationAdministration/${a.id}`, clinicalTime: ct,
          rawName: nm.rawName, displayName: nm.displayName, dose: d.value, unit: d.unit, route: d.route || 'not_documented', status: a.status,
        });
      }

      const exposures = [...groups.values()].map((g) => {
        g.events.sort((a, b) => String(a.clinicalTime || '').localeCompare(String(b.clinicalTime || '')));
        // Totals by unit
        const totalsByUnit = {};
        for (const e of g.events) {
          if (e.dose != null) {
            const u = e.unit || 'unspecified_unit';
            totalsByUnit[u] = cleanFloat((totalsByUnit[u] || 0) + e.dose);
          }
        }
        // Rolling 24h peak (for dominant unit)
        const primaryUnit = Object.keys(totalsByUnit)[0] || null;
        let peak24h = null;
        if (primaryUnit) {
          const pts = g.events.filter((e) => e.dose != null && (e.unit || 'unspecified_unit') === primaryUnit && e.clinicalTime);
          let best = 0; let bestStart = null;
          for (let i = 0; i < pts.length; i += 1) {
            const t0 = Date.parse(pts[i].clinicalTime);
            let sum = 0;
            for (let j = i; j < pts.length; j += 1) {
              if (Date.parse(pts[j].clinicalTime) - t0 <= 86400000) sum += pts[j].dose;
            }
            if (sum > best) { best = sum; bestStart = pts[i].clinicalTime; }
          }
          if (best > 0) peak24h = { total: cleanFloat(best), unit: primaryUnit, windowStart: bestStart };
        }

        // Inter-dose intervals
        const intervalsMin = [];
        for (let i = 1; i < g.events.length; i += 1) {
          const t1 = Date.parse(g.events[i - 1].clinicalTime || '');
          const t2 = Date.parse(g.events[i].clinicalTime || '');
          if (!Number.isNaN(t1) && !Number.isNaN(t2) && t2 >= t1) intervalsMin.push(Math.round((t2 - t1) / 60000));
        }

        // Approximate MME for opioids
        let approxMme = null;
        const ingLower = g.ingredient.toLowerCase();
        for (const [opKey, fac] of Object.entries(OPIOID_MME_FACTORS)) {
          if (ingLower.includes(opKey) && primaryUnit && /^(mg|mcg)$/i.test(primaryUnit)) {
            const hasUnknownRoute = g.events.some((e) => e.route === 'not_documented');
            const totalQty = totalsByUnit[primaryUnit] || 0;
            const factor = (primaryUnit.toLowerCase() === 'mcg' && fac.ivMcg) ? fac.ivMcg : fac.defaultFactor;
            approxMme = {
              estimatedTotalMme: cleanFloat(totalQty * factor),
              factorUsed: factor,
              routeUncertainty: hasUnknownRoute ? 'Route not documented on >=1 dose; oral/default factor used — IV potency is substantially higher.' : null,
            };
          }
        }

        const missingDoseCount = g.events.filter((e) => e.dose == null).length;
        const missingRouteCount = g.events.filter((e) => e.route === 'not_documented').length;

        return {
          ingredient: g.ingredient,
          drugClasses: [...g.drugClasses],
          rawLabelsCombined: [...g.labels],
          doseCount: g.events.length,
          totalsByUnit,
          peak24h,
          firstDoseAt: g.events[0]?.clinicalTime || null,
          lastDoseAt: g.events.at(-1)?.clinicalTime || null,
          minIntervalMinutes: intervalsMin.length ? Math.min(...intervalsMin) : null,
          approxMme,
          dataQualityNotes: [
            missingDoseCount ? `${missingDoseCount} dose(s) had no numeric quantity` : null,
            missingRouteCount ? `${missingRouteCount} dose(s) had route not documented` : null,
          ].filter(Boolean),
          doses: g.events,
        };
      }).sort((a, b) => b.doseCount - a.doseCount);

      return {
        patientRef,
        mrn,
        filter: args.filter || null,
        totalAdministrationsMatched: exposures.reduce((n, x) => n + x.doseCount, 0),
        excludedFluidAdministrations: excludedFluidCount,
        excludedFluidNote: excludedFluidCount ? `${excludedFluidCount} administration(s) classed as IV fluids/diluents/dextrose/PO intake were left out (excludeFluids defaults to true); pass excludeFluids=false or a filter to include them.` : null,
        distinctIngredients: exposures.length,
        exposures,
      };
    },
  });

  // 16. meds.mar_history
  registry.register({
    name: 'meds.mar_history',
    namespace: 'meds',
    description: 'Encounter-aware and date-aware historical MAR grid (replaces the 2026-locked empty MAR tab). Groups all administrations by clinical date and shift (Day 07:00-19:00 / Night 19:00-07:00) with exact HH:MM timestamps, cleaned doses, expanded local codes, and routes.',
    frictionsSolved: ['RC-1', 'RC-2', 'RC-3'],
    keywords: ['mar', 'administration', 'shift', 'history', 'nurse', 'given', 'schedule'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        from: { type: 'string', description: 'Optional start ISO clinicalTime.' },
        to: { type: 'string', description: 'Optional end ISO clinicalTime.' },
        filter: { type: 'string', description: 'Optional medication name/code/class filter.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const q = args.filter ? String(args.filter).toLowerCase() : null;
      const admins = await store.query('MedicationAdministration', { patient: patientRef }, opts);

      const byDay = new Map();
      let total = 0;
      for (const a of admins) {
        const ct = clinicalTimeOf(a).clinicalTime;
        if (!inWindow(ct, args.from, args.to)) continue;
        const nm = normalizeMedication(a);
        if (q && !`${nm.rawName} ${nm.displayName} ${nm.ingredient} ${nm.drugClasses.join(' ')}`.toLowerCase().includes(q)) continue;
        const d = extractDose(a);
        // Day and shift in UTC, the clock every chart screen shows (a raw offset string would put late-evening doses on another day).
        const ctUtc = utcIso(ct);
        const day = ctUtc ? ctUtc.slice(0, 10) : 'unknown_date';
        const hour = ctUtc ? Number(ctUtc.slice(11, 13)) : null;
        const shift = hour == null ? 'unknown' : (hour >= 7 && hour < 19 ? 'day (07:00-19:00)' : 'night (19:00-07:00)');
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push({
          time: ct,
          shift,
          ingredient: nm.ingredient,
          displayName: nm.displayName,
          rawName: nm.rawName,
          dose: d.value,
          unit: d.unit,
          route: d.route || 'not_documented',
          status: a.status,
          ref: `MedicationAdministration/${a.id}`,
        });
        total += 1;
      }

      const days = [...byDay.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, entries]) => ({
          date,
          count: entries.length,
          entries: entries.sort((a, b) => String(a.time || '').localeCompare(String(b.time || ''))),
        }));

      return { patientRef, mrn, totalAdministrations: total, dayCount: days.length, days };
    },
  });

  // 17. meds.safety_screen
  registry.register({
    name: 'meds.safety_screen',
    namespace: 'meds',
    description: 'Comprehensive medication safety screener: checks active, recent, or proposed medications against documented allergies (with cross-reactive class matching and explicit warning if allergies are "not documented"), drug-drug interactions, catalog dose ranges, high-alert/controlled flags, and latest renal/hepatic labs.',
    frictionsSolved: ['RC-4', 'RC-5', 'RC-6'],
    keywords: ['safety', 'allergy', 'interaction', 'dose', 'high-alert', 'controlled', 'renal', 'prescribe', 'verify'],
    example: { patient: '<MRN>', proposedMedication: 'Vancomycin' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        proposedMedication: { type: 'string', description: 'Optional proposed drug name or RxNorm code to screen against current chart.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const [allergies, orders, obs] = await Promise.all([
        store.query('AllergyIntolerance', { patient: patientRef }, opts),
        store.query('MedicationRequest', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
      ]);

      orders.sort((a, b) => String(clinicalTimeOf(b).clinicalTime || '').localeCompare(String(clinicalTimeOf(a).clinicalTime || '')));
      const activeOrRecent = orders
        .slice(0, 40)
        .map((o) => ({ doc: o, norm: normalizeMedication(o) }));

      if (args.proposedMedication) {
        activeOrRecent.unshift({
          doc: { id: 'proposed', status: 'proposed' },
          norm: normalizeMedication({ medicationCodeableConcept: { text: args.proposedMedication } }),
        });
      }

      // Allergy checks
      const allergyAlerts = [];
      const allergyStatus = allergies.length === 0 ? 'not_documented' : 'documented';
      for (const al of allergies) {
        const sub = (al.code?.text || al.code?.coding?.[0]?.display || '').toLowerCase();
        for (const item of activeOrRecent) {
          const hitDirect = sub && item.norm.displayName.toLowerCase().includes(sub);
          const hitClass = CROSS_REACTIVE_CLASSES.some((cls) => sub.includes(cls.replace(/-/g, ' ')) && item.norm.drugClasses.includes(cls));
          if (hitDirect || hitClass) {
            allergyAlerts.push({
              severity: 'high',
              medication: item.norm.displayName,
              allergy: sub,
              matchType: hitDirect ? 'direct' : 'cross_reactive_class',
              allergyRef: `AllergyIntolerance/${al.id}`,
            });
          }
        }
      }

      // Drug-drug interaction checks from starter table
      const interactionAlerts = [];
      const seenPairs = new Set();
      for (let i = 0; i < activeOrRecent.length; i += 1) {
        for (let j = i + 1; j < activeOrRecent.length; j += 1) {
          const A = activeOrRecent[i].norm;
          const B = activeOrRecent[j].norm;
          for (const pair of INTERACTIONS.pairs) {
            const matchSide = (nm, side) => (side.code && nm.rxnorm === side.code) || (side.class && nm.drugClasses.includes(side.class)) || (side.name && nm.ingredient.toLowerCase() === side.name.toLowerCase());
            if ((matchSide(A, pair.a) && matchSide(B, pair.b)) || (matchSide(A, pair.b) && matchSide(B, pair.a))) {
              const key = [A.ingredient, B.ingredient, pair.detail].sort().join('|');
              if (!seenPairs.has(key)) {
                seenPairs.add(key);
                interactionAlerts.push({ severity: pair.severity, drugA: A.ingredient, drugB: B.ingredient, detail: pair.detail });
              }
            }
          }
        }
      }

      // High-alert / controlled / renal dose range notes
      // Serum creatinine first (a bare /creatinine/ also takes urine creatinine and creatinine clearance).
      const crs = obs.filter(isLabObservation).map(parseObservation)
        .filter((l) => /creatinine/i.test(l.name) && l.numeric != null)
        .sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));
      const latestCr = crs.find((l) => /^creatinine$/i.test(l.name.trim())) || crs.find((l) => !/urine|clearance|ratio|body fluid|ascites|pleural/i.test(l.name)) || crs[0] || null;

      const medFlags = [];
      const seenIng = new Set();
      for (const { norm } of activeOrRecent) {
        if (seenIng.has(norm.ingredient)) continue;
        seenIng.add(norm.ingredient);
        const dr = norm.rxnorm ? DOSE_RANGES.byCode[norm.rxnorm] : null;
        const hi = norm.rxnorm ? isHighAlert(norm.rxnorm) : false;
        const ctrl = norm.rxnorm ? isControlled(norm.rxnorm) : false;
        if (hi || ctrl || dr?.renal) {
          medFlags.push({
            ingredient: norm.ingredient,
            highAlert: hi,
            controlled: ctrl,
            doseRange: dr || null,
          });
        }
      }

      return {
        patientRef,
        mrn,
        proposedMedication: args.proposedMedication || null,
        allergyStatus,
        allergyWarning: allergyStatus === 'not_documented' ? 'Allergies are NOT DOCUMENTED (do not assume No Known Allergies).' : null,
        allergyAlerts,
        interactionAlerts,
        medFlags,
        latestCreatinine: latestCr ? { name: latestCr.name, value: latestCr.displayValue, clinicalTime: latestCr.clinicalTime, ref: latestCr.ref } : null,
        ordersScreened: Math.min(orders.length, 40),
        ordersInChart: orders.length,
        screeningScopeNote: orders.length > 40 ? `Only the 40 most recent of ${orders.length} medication orders were screened.` : null,
        starterTableDisclaimer: 'Starter interaction and dose-range tables are unverified simulation references; confirm with official clinical drug references.',
      };
    },
  });

  // 18. meds.dispense_audit
  registry.register({
    name: 'meds.dispense_audit',
    namespace: 'meds',
    description: 'Patient-scoped Pharmacy Dispense & verification audit (solves the unreadable Pharmacy Dispense queue showing generic "medication" placeholders). Resolves actual drug names, linked prescriptions, quantities, and dispense timestamps.',
    frictionsSolved: ['RC-2', 'RC-4'],
    keywords: ['dispense', 'pharmacy', 'audit', 'verification', 'controlled', 'prescription'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        filter: { type: 'string', description: 'Optional medication name or class filter.' },
        limit: { type: 'number', description: 'Max dispense rows (default 100).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);
      const q = args.filter ? String(args.filter).toLowerCase() : null;
      const limit = Math.min(300, Math.max(1, Number(args.limit) || 100));

      const [dispenses, orders] = await Promise.all([
        store.query('MedicationDispense', { patient: patientRef }, opts),
        store.query('MedicationRequest', { patient: patientRef }, opts),
      ]);
      const orderByRef = new Map(orders.map((o) => [`MedicationRequest/${o.id}`, o]));

      let rows = dispenses.map((d) => {
        const authRef = d.authorizingPrescription?.[0]?.reference || null;
        const linkedOrder = authRef ? orderByRef.get(authRef) : null;
        const nm = normalizeMedication(d.medicationCodeableConcept ? d : (linkedOrder || d));
        const clocks = clinicalTimeOf(d);
        return {
          id: d.id,
          ref: `MedicationDispense/${d.id}`,
          status: d.status,
          displayName: nm.displayName,
          ingredient: nm.ingredient,
          drugClasses: nm.drugClasses,
          quantity: d.quantity?.value != null ? cleanFloat(d.quantity.value) : null,
          unit: d.quantity?.unit || null,
          authorizingPrescription: authRef,
          whenPrepared: d.whenPrepared || null,
          whenHandedOver: d.whenHandedOver || null,
          clinicalTime: clocks.clinicalTime,
          provenance: provenanceOf(d),
        };
      });

      if (q) rows = rows.filter((r) => `${r.displayName} ${r.ingredient} ${r.drugClasses.join(' ')}`.toLowerCase().includes(q));
      rows.sort((a, b) => String(b.clinicalTime || '').localeCompare(String(a.clinicalTime || '')));

      return {
        patientRef,
        mrn,
        totalMatched: rows.length,
        returned: Math.min(rows.length, limit),
        truncated: rows.length > limit,
        dispenses: rows.slice(0, limit),
      };
    },
  });
}
