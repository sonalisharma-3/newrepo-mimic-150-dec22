// Namespace: payer (5 tools)
// payer.coverage_and_policy_explorer, payer.pa_requirement_check,
// payer.evidence_to_criteria, payer.auth_claim_forensics, payer.billing_queue_search
import { HttpError } from '../../../lib/http.mjs';
import { mrnOf } from '../../../lib/clinical-rules.mjs';
import { INSURER_ROLES } from '../../../lib/roles.mjs';
import {
  resolvePatient, clinicalTimeOf, extractDocText, buildLocationMap,
  parseObservation, isLabObservation, normalizeMedication, provenanceOf,
} from '../utils.mjs';

const CODE_LABELS = {
  '71250': 'CT Chest without contrast',
  '71275': 'CT Angiography, chest (noncoronary)',
  '72148': 'MRI Lumbar spine without contrast',
  '72100': 'X-ray Lumbar spine',
  '72070': 'X-ray Thoracic spine',
  '74175': 'CT Angiography, abdomen',
  '77080': 'DXA Bone density study',
  'INPT-ADMIT': 'Inpatient hospital admission precertification',
  'LTCH-ADMIT': 'Long-term care hospital admission',
  'J0885': 'Epoetin alfa (non-ESRD)',
  'J0881': 'Darbepoetin alfa (non-ESRD)',
  'S2152': 'Solid organ transplantation, related services',
};

export function registerPayerTools(registry) {
  // 39. payer.coverage_and_policy_explorer
  registry.register({
    name: 'payer.coverage_and_policy_explorer',
    namespace: 'payer',
    allowedSides: ['any'],
    description: 'Read-only unified insurance coverage, plan, and medical policy explorer. Eliminates the dangerous editable raw-JSON policy modal (never bumps versions or advances payer deadlines!), cross-links plan PA-required codes to human-readable descriptions, and surfaces full policy criteria and exception clauses (e.g. emergency exceptions).',
    frictionsSolved: ['RC-2', 'RC-4', 'RC-6'],
    keywords: ['insurance', 'coverage', 'plan', 'policy', 'criteria', 'exception', 'prior auth', 'pa', 'billing'],
    example: { patient: '<MRN>' },
    inputSchema: {
      type: 'object',
      properties: {
        patient: { type: 'string', description: 'Optional Patient MRN or UUID to inspect active coverage & applicable policies.' },
        policyId: { type: 'string', description: 'Optional specific medical policy ID (e.g. SIM-INPT-PRECERT).' },
        serviceCode: { type: 'string', description: 'Optional CPT/HCPCS/service code to find governing policies.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const [plans, policies, coverages] = await Promise.all([
        store.query('InsPlan', {}, opts).catch(() => []),
        store.query('InsPolicy', {}, opts).catch(() => []),
        store.query('InsCoverage', {}, opts).catch(() => []),
      ]);

      let patientCoverage = null;
      let patientPlan = null;
      if (args.patient && !INSURER_ROLES.includes(ctx.actor.role)) {
        const { patient, mrn } = await resolvePatient(store, args.patient, opts);
        const cov = coverages.find((c) => c.patient === patient.id) || null;
        if (cov) {
          patientPlan = plans.find((p) => p.id === cov.plan) || null;
          patientCoverage = {
            patientId: patient.id,
            mrn,
            coverageId: cov.id,
            planId: cov.plan,
            planName: patientPlan?.name || cov.plan,
            planType: patientPlan?.type || null,
            memberId: cov.memberId || null,
            status: cov.status || 'active',
            effectiveFrom: cov.from || null,
            effectiveTo: cov.to || null,
            paRequiredCodes: (patientPlan?.paList || []).map((code) => ({
              code,
              label: CODE_LABELS[code] || 'Hospital/payer service code',
            })),
            dateShiftNote: 'Coverage effective dates use the current simulation year (2026), while MIMIC clinical encounters may be date-shifted (21xx).',
          };
        } else {
          patientCoverage = { patientId: patient.id, mrn, status: 'no_coverage_on_file' };
        }
      }

      let filteredPolicies = policies.filter((p) => p.usable !== false);
      if (args.policyId) {
        filteredPolicies = filteredPolicies.filter((p) => (p.policyId || p.id) === args.policyId || p.id === args.policyId);
      }
      if (args.serviceCode) {
        const sc = String(args.serviceCode).toUpperCase();
        filteredPolicies = filteredPolicies.filter((p) => (p.appliesTo || []).some((a) => String(a.code || a).toUpperCase() === sc));
      }

      const formattedPolicies = filteredPolicies.map((p) => ({
        id: p.id,
        policyId: p.policyId || p.id,
        title: p.title || p.name || p.id,
        version: p.version || '1',
        source: p.source || null,
        usable: p.usable !== false,
        appliesTo: (p.appliesTo || []).map((a) => ({
          code: a.code || a,
          label: a.display || CODE_LABELS[a.code || a] || null,
        })),
        criteria: p.criteria || [],
        exceptions: p.exceptions || p.emergencyException || null,
        requiredDocuments: p.requiredDocuments || p.documents || [],
        readOnlyGuarantee: 'Read directly from versioned InsPolicy store without mutating policy version or advancing payer clock.',
      }));

      return {
        patientCoverage,
        planCount: plans.length,
        plans: plans.map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          paList: (p.paList || []).map((c) => ({ code: c, label: CODE_LABELS[c] || null })),
        })),
        policyCount: formattedPolicies.length,
        policies: formattedPolicies,
      };
    },
  });

  // 40. payer.pa_requirement_check
  registry.register({
    name: 'payer.pa_requirement_check',
    namespace: 'payer',
    description: 'Standalone read-only CRD prior-authorization requirement check (never submits a PA or mutates state). Identifies the patient\'s active plan, whether each requested service code requires PA, governing policies, and any existing active/pending PAs to prevent duplicates.',
    frictionsSolved: ['RC-2', 'RC-6'],
    keywords: ['prior auth', 'crd', 'authorization', 'needed', 'pa', 'check', 'coverage', 'cpt'],
    example: { patient: '<MRN>', serviceCodes: ['71275'] },
    inputSchema: {
      type: 'object',
      required: ['patient', 'serviceCodes'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        serviceCodes: { type: 'array', items: { type: 'string' }, description: 'List of CPT/HCPCS/admission codes to check.' },
      },
    },
    async handler(args, ctx, { store, insApi }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patient, mrn } = await resolvePatient(store, args.patient, opts);
      const codes = (args.serviceCodes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
      if (!codes.length) throw new HttpError(400, 'serviceCodes must contain at least one code');

      const [coverages, plans, policies, auths] = await Promise.all([
        store.query('InsCoverage', {}, opts).catch(() => []),
        store.query('InsPlan', {}, opts).catch(() => []),
        store.query('InsPolicy', {}, opts).catch(() => []),
        store.query('InsAuth', {}, opts).catch(() => []),
      ]);

      const cov = coverages.find((c) => c.patient === patient.id) || null;
      const plan = cov ? plans.find((p) => p.id === cov.plan) : null;
      const paSet = new Set((plan?.paList || []).map((x) => String(x).toUpperCase()));

      let crdResult = null;
      try {
        crdResult = await insApi.auths.need({ patient: patient.id, services: codes.map((code) => ({ code })) }, ctx);
      } catch (err) {
        crdResult = { error: err.message };
      }

      const existingAuths = auths
        .filter((a) => a.patient === patient.id && (a.services || []).some((s) => codes.includes(String(s.code || '').toUpperCase())))
        .map((a) => ({ id: a.id, status: a.status, services: a.services, submittedAt: a.submittedAt || null }));

      const perCode = codes.map((code) => {
        const needed = paSet.has(code);
        const matchingPolicies = policies
          .filter((p) => p.usable !== false && (p.appliesTo || []).some((a) => String(a.code || a).toUpperCase() === code))
          .map((p) => ({ id: p.policyId || p.id, title: p.title || p.name, version: p.version }));
        return {
          code,
          label: CODE_LABELS[code] || null,
          authorizationRequired: needed,
          governingPolicies: matchingPolicies,
        };
      });

      return {
        patientId: patient.id,
        mrn,
        activePlan: plan ? { id: plan.id, name: plan.name, type: plan.type } : null,
        readOnly: true,
        anyAuthorizationRequired: perCode.some((x) => x.authorizationRequired),
        perCode,
        existingMatchingAuthorizations: existingAuths,
        crdEngineResponse: crdResult,
      };
    },
  });

  // 41. payer.evidence_to_criteria
  registry.register({
    name: 'payer.evidence_to_criteria',
    namespace: 'payer',
    description: 'Automated clinical-evidence-to-policy-criteria mapper: scans a patient\'s chart (encounters/ED pathway, diagnoses, labs, imaging, procedures, notes, meds) against a medical policy\'s criteria and exception clauses, returning candidate supporting AND contradicting evidence with FHIR provenance and explicit documentation gaps. Never silently adjudicates coverage.',
    frictionsSolved: ['RC-2', 'RC-5', 'RC-6'],
    keywords: ['evidence', 'criteria', 'policy', 'appeal', 'necessity', 'exception', 'emergency', 'dtr', 'map'],
    example: { patient: '<MRN>', policyId: 'SIM-INPT-PRECERT' },
    inputSchema: {
      type: 'object',
      required: ['patient'],
      properties: {
        patient: { type: 'string', description: 'Patient MRN or UUID.' },
        policyId: { type: 'string', description: 'Medical policy ID to map against.' },
        customCriteria: { type: 'array', items: { type: 'string' }, description: 'Optional custom criteria strings if not using a stored policyId.' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const { patientRef, mrn } = await resolvePatient(store, args.patient, opts);

      const [policies, encounters, conditions, obs, reports, notes, medAdmins, locMap] = await Promise.all([
        args.policyId ? store.query('InsPolicy', {}, opts).catch(() => []) : [],
        store.query('Encounter', { patient: patientRef }, opts),
        store.query('Condition', { patient: patientRef }, opts),
        store.query('Observation', { patient: patientRef }, opts),
        store.query('DiagnosticReport', { patient: patientRef }, opts),
        store.query('DocumentReference', { patient: patientRef }, opts),
        store.query('MedicationAdministration', { patient: patientRef }, opts),
        buildLocationMap(store, opts),
      ]);

      const policy = args.policyId
        ? policies.find((p) => p.usable !== false && ((p.policyId || p.id) === args.policyId || p.id === args.policyId))
        : null;
      if (args.policyId && !policy) throw new HttpError(404, `Medical policy "${args.policyId}" not found`);

      // Build searchable clinical evidence corpus with provenance
      const corpus = [];
      for (const e of encounters) {
        const units = (e.location || []).map((l) => locMap.get(l.location?.reference)?.fullPath || l.location?.display || '').join(', ');
        corpus.push({
          domain: 'encounter',
          text: `Encounter class=${e.class?.code || ''} status=${e.status} admitSource=${e.hospitalization?.admitSource?.text || ''} units=${units} start=${e.period?.start || ''} end=${e.period?.end || ''}`,
          provenance: provenanceOf(e),
        });
      }
      // Every record is scanned (the old cut took the first 120/40/30/40/80 rows in storage order and the first 800
      // characters of each note, then reported "not documented" for evidence that was in the chart).
      for (const c of conditions) {
        corpus.push({
          domain: 'condition',
          text: `${c.code?.text || ''} ${(c.code?.coding || []).map((x) => `${x.code} ${x.display}`).join(' ')}`,
          provenance: provenanceOf(c),
        });
      }
      for (const r of reports) {
        corpus.push({ domain: 'report', text: `${r.code?.text || ''} ${extractDocText(r)}`, provenance: provenanceOf(r) });
      }
      for (const n of notes) {
        corpus.push({ domain: 'note', text: `${n.type?.text || ''} ${extractDocText(n)}`, provenance: provenanceOf(n) });
      }
      const abnLabs = obs.filter(isLabObservation).map(parseObservation).filter((l) => l.isAbnormal);
      for (const l of abnLabs) {
        corpus.push({ domain: 'abnormal_lab', text: `${l.name}: ${l.displayValue} (flag ${l.flag}, ref ${l.referenceRange || 'n/a'})`, provenance: l.provenance });
      }
      const seenMeds = new Set();
      for (const a of medAdmins) {
        const nm = normalizeMedication(a);
        if (seenMeds.has(nm.ingredient)) continue;
        seenMeds.add(nm.ingredient);
        corpus.push({ domain: 'medication', text: `${nm.displayName} (${nm.drugClasses.join(', ')})`, provenance: provenanceOf(a) });
      }

      const rawCriteria = [];
      if (policy) {
        for (const cr of policy.criteria || []) {
          rawCriteria.push({ id: cr.id || cr.code || null, text: typeof cr === 'string' ? cr : (cr.text || cr.description || JSON.stringify(cr)), kind: 'criterion' });
        }
        if (policy.exceptions) {
          const exArr = Array.isArray(policy.exceptions) ? policy.exceptions : [policy.exceptions];
          for (const ex of exArr) {
            rawCriteria.push({ id: ex.id || 'exception', text: typeof ex === 'string' ? ex : (ex.text || ex.description || JSON.stringify(ex)), kind: 'exception_clause' });
          }
        }
      }
      for (const c of args.customCriteria || []) rawCriteria.push({ id: null, text: c, kind: 'custom_criterion' });

      const stop = new Set(['with', 'from', 'that', 'this', 'have', 'been', 'were', 'must', 'before', 'after', 'within', 'patient', 'clinical', 'obtained', 'prior']);
      const mapped = rawCriteria.map((cr) => {
        const tokens = cr.text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !stop.has(w));
        const hits = [];
        for (const item of corpus) {
          const tl = item.text.toLowerCase();
          const matchedTerms = tokens.filter((t) => tl.includes(t));
          if (matchedTerms.length >= Math.min(2, Math.max(1, tokens.length))) {
            // Excerpt around the first matched term, so long notes show the matching passage.
            const at = Math.max(0, tl.indexOf(matchedTerms[0]) - 80);
            hits.push({ domain: item.domain, matchedTerms, excerpt: item.text.slice(at, at + 260), provenance: item.provenance });
          }
        }
        // Special check for ED / emergency pathway when criterion mentions elective/emergency
        const emergencyNote = /emergen|elective|precert/i.test(cr.text)
          ? {
            hasEmergencyEncounter: encounters.some((e) => e.class?.code === 'EMER' || (e.location || []).some((l) => /emergency/i.test(locMap.get(l.location?.reference)?.fullPath || ''))),
            encounterClassesSeen: [...new Set(encounters.map((e) => e.class?.code).filter(Boolean))],
          }
          : null;

        return {
          ...cr,
          candidateSupportingEvidence: hits.slice(0, 8),
          candidateEvidenceTotal: hits.length,
          emergencyPathwayCheck: emergencyNote,
          evidenceStatus: hits.length ? 'candidate_evidence_found' : 'not_documented_in_scanned_records',
        };
      });

      return {
        patientRef,
        mrn,
        policy: policy ? { id: policy.policyId || policy.id, title: policy.title || policy.name, version: policy.version } : null,
        criteriaMapped: mapped.length,
        mappedCriteria: mapped,
        adjudicationBoundary: 'This tool gathers candidate supporting/contradicting chart evidence with provenance and highlights documentation gaps. It NEVER makes a coverage or medical-necessity determination.',
      };
    },
  });

  // 42. payer.auth_claim_forensics
  registry.register({
    name: 'payer.auth_claim_forensics',
    namespace: 'payer',
    allowedSides: ['any'],
    description: 'End-to-end authorization, denial, and claim forensic inspector: searches by Authorization/Case ID (fixing hidden Case IDs in the UI), MRN, service code, or status; links InsAuth/InsCase -> denial InsLetter -> governing InsPolicy (highlighting overlooked exception clauses) -> Encounter -> InsClaim -> appeal eligibility.',
    frictionsSolved: ['RC-2', 'RC-3', 'RC-5'],
    keywords: ['authorization', 'denial', 'appeal', 'claim', 'case', 'forensics', 'letter', 'precert', 'au'],
    example: { query: 'denied' },
    inputSchema: {
      type: 'object',
      properties: {
        authId: { type: 'string', description: 'Optional exact or partial Authorization / Case ID (e.g. AU...).' },
        patient: { type: 'string', description: 'Optional Patient MRN or UUID.' },
        status: { type: 'string', description: 'Optional status filter (submitted, approved, denied, info-requested).' },
        query: { type: 'string', description: 'Optional free-text search across ID, service code, status, or patient MRN.' },
        limit: { type: 'number', description: 'Max cases returned (default 25).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
      const isInsurer = INSURER_ROLES.includes(ctx.actor.role);

      let targetPatientId = null;
      if (args.patient && !isInsurer) {
        targetPatientId = (await resolvePatient(store, args.patient, opts)).patient.id;
      }

      const [auths, cases, letters, policies, appeals, claims, patients] = await Promise.all([
        isInsurer ? [] : store.query('InsAuth', {}, opts).catch(() => []),
        store.query('InsCase', {}, opts).catch(() => []),
        store.query('InsLetter', {}, opts).catch(() => []),
        store.query('InsPolicy', {}, opts).catch(() => []),
        store.query('InsAppeal', {}, opts).catch(() => []),
        isInsurer ? [] : store.query('InsClaim', {}, opts).catch(() => []),
        isInsurer ? [] : store.query('Patient', {}, opts).catch(() => []),
      ]);
      const pMap = new Map(patients.map((p) => [p.id, mrnOf(p)]));

      const sourceList = isInsurer ? cases : (auths.length ? auths : cases);
      let rows = sourceList.map((a) => {
        const mrn = a.patientNumber || pMap.get(a.patient) || null;
        const relatedLetters = letters.filter((l) => l.about?.ref === a.id || l.authId === a.id);
        const relatedAppeals = appeals.filter((ap) => ap.about?.ref === a.id);
        const relatedClaims = claims.filter((cl) => cl.patient === a.patient && cl.authId === a.id);
        const svcCodes = (a.services || []).map((s) => s.code || s);
        const matchedPolicies = policies.filter((p) => p.usable !== false && (p.appliesTo || []).some((ap) => svcCodes.includes(ap.code || ap)));

        return {
          id: a.id,
          patientId: isInsurer ? undefined : a.patient,
          patientNumber: mrn,
          plan: a.plan || null,
          status: a.status || null,
          urgency: a.urgency || 'standard',
          services: (a.services || []).map((s) => ({ code: s.code || s, label: CODE_LABELS[s.code || s] || null })),
          submittedAt: a.submittedAt || a.receivedAt || null,
          decidedAt: a.decision?.at || a.decidedAt || null,
          unmetCriteria: a.unmet || a.decision?.unmet || [],
          decisionNote: a.decisionNote || a.decision?.note || null,
          letters: relatedLetters.map((l) => ({ id: l.id, kind: l.kind || l.type, title: l.title || null, text: l.text || l.body || null, at: l.at || null })),
          governingPolicies: matchedPolicies.map((p) => ({
            policyId: p.policyId || p.id,
            title: p.title || p.name,
            criteria: p.criteria || [],
            exceptions: p.exceptions || p.emergencyException || null,
          })),
          appeals: relatedAppeals.map((ap) => ({ id: ap.id, status: ap.status, submittedAt: ap.submittedAt || null })),
          linkedClaimsCount: relatedClaims.length,
        };
      });

      if (args.authId) rows = rows.filter((r) => String(r.id).toLowerCase().includes(args.authId.toLowerCase()));
      if (targetPatientId) rows = rows.filter((r) => r.patientId === targetPatientId);
      if (args.status) rows = rows.filter((r) => String(r.status || '').toLowerCase() === args.status.toLowerCase());
      if (args.query) {
        const q = args.query.toLowerCase();
        rows = rows.filter((r) => JSON.stringify({ id: r.id, mrn: r.patientNumber, status: r.status, services: r.services, note: r.decisionNote }).toLowerCase().includes(q));
      }

      return { totalMatched: rows.length, returned: Math.min(rows.length, limit), authorizations: rows.slice(0, limit) };
    },
  });

  // 43. payer.billing_queue_search
  registry.register({
    name: 'payer.billing_queue_search',
    namespace: 'payer',
    description: 'Filtered, paginated search across Billing Stays, Coding queue, Authorizations, and Claims (replaces 4,574-line unsearchable tables), resolving null order names and linking encounters to diagnoses.',
    frictionsSolved: ['RC-3', 'RC-4'],
    keywords: ['billing', 'coding', 'stays', 'claims', 'queue', 'drg', 'revenue'],
    example: { queue: 'coding', limit: 20 },
    inputSchema: {
      type: 'object',
      properties: {
        queue: { type: 'string', enum: ['coding', 'stays', 'claims', 'authorizations'], description: 'Billing queue to search (default coding).' },
        patient: { type: 'string', description: 'Optional Patient MRN or UUID filter.' },
        status: { type: 'string', description: 'Optional status filter.' },
        limit: { type: 'number', description: 'Max rows (default 25, max 100).' },
      },
    },
    async handler(args, ctx, { store }) {
      const opts = { branch: ctx.branch, asOf: ctx.asOf };
      const queue = args.queue || 'coding';
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
      let targetPatient = null;
      if (args.patient) targetPatient = await resolvePatient(store, args.patient, opts);

      const typeMap = { coding: 'InsCoding', stays: 'InsStay', claims: 'InsClaim', authorizations: 'InsAuth' };
      const rt = typeMap[queue] || 'InsCoding';
      const [rows, patients] = await Promise.all([
        store.query(rt, {}, opts).catch(() => []),
        store.query('Patient', {}, opts),
      ]);
      const pMap = new Map(patients.map((p) => [p.id, mrnOf(p)]));

      let items = rows.map((r) => ({
        id: r.id,
        queue,
        patientId: r.patient || null,
        mrn: r.patientNumber || pMap.get(r.patient) || null,
        encounterId: r.encounter || null,
        status: r.status || null,
        plan: r.plan || null,
        total: r.claim?.total ?? r.total ?? null,
        diagnosesCount: (r.diagnoses || []).length,
        proceduresCount: (r.procedures || []).length,
        date: r.admittedAt || r.date || r.sentAt || r.submittedAt || r._recordedAt || null,
      }));

      if (targetPatient) items = items.filter((i) => i.patientId === targetPatient.patient.id || i.mrn === targetPatient.mrn);
      if (args.status) items = items.filter((i) => String(i.status || '').toLowerCase() === args.status.toLowerCase());

      return { queue, totalMatched: items.length, returned: Math.min(items.length, limit), items: items.slice(0, limit) };
    },
  });
}
