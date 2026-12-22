import { FHIR_TYPES } from '../../store.mjs';
import { stripInternal } from '../../lib/fhir-api.mjs';
import { createConsent } from '../../lib/interop/consent.mjs';
import { scopeBody } from '../../lib/patient-scope.mjs';
import { requireThat, refPattern } from './common.mjs';

export const directory = [
  'Practitioner',
  'PractitionerRole',
  'Organization',
  'Location',
  'Schedule',
  'Slot',
  'Medication',
];
const tabs = {
  Patient: ['summary', 'encounters'],
  Encounter: ['encounters'],
  Observation: ['results', 'vitals', 'ecg'],
  DiagnosticReport: ['results', 'imaging'],
  ImagingStudy: ['imaging'],
  MedicationRequest: ['orders', 'medications'],
  MedicationAdministration: ['mar'],
  ServiceRequest: ['orders'],
  DocumentReference: ['notes'],
  Condition: ['problems'],
  AllergyIntolerance: ['allergies'],
  Communication: ['messages'],
  Appointment: ['encounters'],
  Task: ['worklist'],
  Coverage: ['coverage'],
  CarePlan: ['careplan'],
};
const portal = [
  'Patient',
  'Observation',
  'MedicationRequest',
  'Condition',
  'AllergyIntolerance',
  'DocumentReference',
  'DiagnosticReport',
  'Appointment',
  'Communication',
  'Task',
  'Encounter',
];
export const types = [...FHIR_TYPES].filter((t) => !['AuditEvent', 'Consent', 'Subscription'].includes(t));
const signed = ['final', 'amended', 'corrected', 'appended'];

export function checkType(type, env) {
  const { perm } = env;
  requireThat(types.includes(type), 'Unsupported record type');
  if (perm.id === 'patient') return requireThat(portal.includes(type), 'Unavailable in the portal', 403);
  const chart = perm.chartTabs;
  const scheduling =
    ['Patient', 'Appointment', 'Slot', 'Schedule', 'Practitioner', 'PractitionerRole', 'Location'].includes(type) &&
    perm.nav.some((k) => ['schedule', 'frontdesk'].includes(k));
  const allowed =
    perm.apps.includes('ehr') &&
    (chart.includes('review') ||
      scheduling ||
      (tabs[type] || []).some((k) => chart.includes(k)) ||
      (type === 'Patient' && perm.nav.includes('patients')));
  requireThat(allowed, 'This record is outside the role’s chart access', 403);
}

function visible(r, env) {
  if (env.perm.id !== 'patient') return true;
  const pid = env.req.person?.patientId;
  if (!pid || r._patient !== 'Patient/' + pid || scopeBody(r, pid, { fhir: true }).refused) return false;
  if (r.resourceType === 'Observation')
    return (
      r._released &&
      signed.includes(r.status) &&
      r.category?.some((c) => c.coding?.some((x) => ['laboratory', 'vital-signs'].includes(x.code)))
    );
  if (r.resourceType === 'DocumentReference') return r._released && ['amended', 'final'].includes(r.docStatus);
  if (r.resourceType === 'DiagnosticReport') return r._released && signed.includes(r.status);
  return true;
}

export async function checkPatient(patient, env) {
  if (env.perm.id === 'patient')
    requireThat(patient && patient === env.req.person?.patientId, 'A linked own-patient session is required', 403);
  if (!patient) return;
  requireThat(!(await createConsent(env.store).blocked(patient, env.ctx)), 'Consent restricts access', 403);
  requireThat(await env.store.get('Patient', patient, env.ctx), 'Patient record unavailable in this view', 404);
}

export function publicRecord(r, env) {
  let doc = stripInternal(r);
  if (env.perm.id === 'patient') {
    const out = scopeBody(doc, env.req.person.patientId, { fhir: true });
    requireThat(!out.refused, 'Record unavailable', 403);
    doc = out.body;
  }
  return doc;
}

export async function scan(type, patient, env, identifier) {
  checkType(type, env);
  requireThat(
    patient || directory.includes(type) || (type === 'Patient' && identifier),
    'Supply a patient id, or an exact identifier for patient lookup'
  );
  const filters = patient ? { patient: 'Patient/' + patient } : {};
  if (identifier)
    filters.where = (r) =>
      r.identifier?.some((i) => i.value === identifier || i.system + '|' + i.value === identifier);
  let rows;
  if (['MedicationRequest', 'MedicationAdministration'].includes(type)) {
    // query() enriches matched medication rows from a main-only cache. Capture
    // the version the branch actually returned before that enrichment runs.
    rows = [];
    const match = filters.where;
    await env.store.query(
      type,
      {
        ...filters,
        where(r) {
          if (!match || match(r)) rows.push(r);
          return false;
        },
      },
      env.ctx
    );
  } else {
    rows = await env.store.query(type, filters, env.ctx);
  }
  const permitted = patient ? rows : await createConsent(env.store).filter(rows, env.ctx);
  return permitted.filter((r) => visible(r, env));
}

export async function getRecord(ref, env, patient) {
  const match = new RegExp(refPattern).exec(ref);
  requireThat(match, 'Expected a Type/id reference');
  const [, type, id] = match;
  checkType(type, env);
  const r = await env.store.get(type, id, env.ctx);
  requireThat(
    r && (!patient || r._patient === 'Patient/' + patient) && visible(r, env),
    'Record unavailable in this view',
    404
  );
  requireThat(
    !(await createConsent(env.store).blocked(r._patient?.slice(8), env.ctx)),
    'Consent restricts access',
    403
  );
  return r;
}
