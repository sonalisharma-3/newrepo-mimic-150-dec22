// Safe writes. Two steps, always: write_preview builds exactly what would be written, checks it with the platform
// (a dry run where the platform has one) and returns a confirm token; write_commit with that token writes it once.
// Every write is an ordinary request to the platform's own routes with the caller's identity, so roles, state
// machines, safety alerts and the audit trail apply. Writes are refused on main.
import { createHash } from 'node:crypto';
import { transitionDoc, applyLifecycle, nextStates } from '../../../lib/state-machines.mjs';
import { branchNowIso, branchTimeMs } from '../../../lib/sim-clock.mjs';
import { ToolError, refOf, idOf, labelOf, codings, norm, matchesText, diffFields, textOf, epochOf, isIsoish, uniq, intArg, tagsOf } from '../util.mjs';
import { platformMessage } from '../context.mjs';
import { panelConcept } from '../vocab.mjs';
import { orderables } from './terminology.mjs';
import { findStudy } from './imaging.mjs';

const pending = new Map(); // token -> { key, action, branch, role, userId, steps, plan, at, result, running }
const TTL_MS = 30 * 60e3;
const now = (ctx) => branchNowIso(ctx?.branch);
const slugCode = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
const author = (ctx) => ({ display: ctx.userId });
const need = (v, name, hint = '') => { if (v == null || v === '' || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)) throw new ToolError('invalid-input', `"${name}" is required for this action.${hint ? ` ${hint}` : ''}`); return v; };
const splitRef = (ref, types) => { const [type, id] = String(ref || '').split('/'); if (!type || !id) throw new ToolError('invalid-input', `"target" must be a record reference of the form Type/id; got "${ref}".`); if (types && !types.includes(type)) throw new ToolError('invalid-input', `This action applies to ${types.join(' or ')}; "${ref}" is a ${type}.`); return { type, id }; };
const fhirPath = (type, id) => `/fhir/R4/${type}${id ? `/${encodeURIComponent(id)}` : ''}`;
const stateOf = (r) => (r.resourceType === 'DocumentReference' ? r.docStatus : r.status) ?? null;
const alertsOf = (body) => (body?.issue || []).map((i) => ({ code: i.details?.coding?.[0]?.code ?? null, message: i.diagnostics ?? null, existing: i.extension?.find((e) => e.url === 'existing')?.valueReference?.reference ?? null, existing_date: i.extension?.find((e) => e.url === 'existingDate')?.valueDateTime ?? null, override_url: i.extension?.find((e) => e.url === 'overrideExtension')?.valueUri ?? null })).filter((a) => a.code);
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

function pickOne(items, query, what, label = (x) => x.name) {
  const q = norm(query); const exact = items.filter((i) => norm(i.code) === q || norm(i.name) === q || norm(i.label || '') === q || (i.short && norm(i.short) === q)); if (exact.length === 1) return exact[0];
  const loose = exact.length ? exact : items.filter((i) => matchesText(i.name, query) || matchesText(i.label || '', query));
  if (loose.length === 1) return loose[0];
  if (!loose.length) throw new ToolError('not-in-catalogue', `No ${what} matches "${query}". Nothing was guessed.`, { hint: 'terminology_search lists what exists and its exact labels.', ...(panelConcept(query) ? { group: `"${query}" is a group of tests; terminology_search shows which components are orderable.` } : {}) });
  throw new ToolError('ambiguous', `"${query}" matches ${loose.length} ${what}s. Name one exactly (label or code).`, { candidates: loose.slice(0, 20).map((i) => ({ code: i.code, name: label(i), label: i.label ?? null })) });
}

// ---------- the actions ----------
// Each returns { steps, summary, final_state, reverse, warnings?, context? }. A step is { label, method, path, body?, dry?, ifMatch? }
// or a function of the earlier step results that returns one.
const ACTIONS = {
  note_create: {
    about: 'A clinical note, as a draft or signed. Needs patient and note { type, text, title?, sign? }.',
    async plan(a, ctx) {
      const p = await ctx.patient(need(a.patient, 'patient')); const n = need(a.note, 'note', 'Give { "type", "text" }.'); const text = need(n.text, 'note.text'); const cat = await ctx.catalog();
      const type = pickOne((cat.noteTypes || []).map((t) => ({ ...t, label: `${t.name} · LOINC ${t.code}` })), need(n.type, 'note.type', `One of: ${(cat.noteTypes || []).map((t) => t.name).join(', ')}.`), 'note type');
      const body = { resourceType: 'DocumentReference', status: 'current', docStatus: 'preliminary', subject: { reference: `Patient/${p.id}` }, date: now(ctx), author: [author(ctx)], type: { coding: [{ system: cat.systems?.loinc || 'http://loinc.org', code: type.code, display: type.name }] }, description: n.title ? String(n.title).slice(0, 200) : type.name, ...(a.encounter ? { context: { encounter: [{ reference: `Encounter/${idOf(String(a.encounter))}` }] } } : {}), content: [{ attachment: { contentType: 'text/plain', data: b64(text) } }] };
      const steps = [{ label: 'create the note as a draft', method: 'POST', path: fhirPath('DocumentReference'), body, dry: true }];
      if (n.sign === true) steps.push((prev) => ({ label: 'sign the note', method: 'POST', path: `${fhirPath('DocumentReference', prev[0].id)}/$transition`, body: { to: 'final' } }));
      return { steps, summary: `${n.sign === true ? 'Signed' : 'Draft'} ${type.name} for Patient/${p.id} (${text.length} characters)${a.encounter ? ` on Encounter/${idOf(String(a.encounter))}` : ', not linked to an encounter'}.`, final_state: n.sign === true ? 'A signed note (docStatus final). A signed note cannot be edited; it can only be amended or marked entered-in-error.' : 'A draft note (docStatus preliminary): visible in the chart as unsigned, not released to the patient. It is NOT signed.', reverse: n.sign === true ? 'status_transition on the new DocumentReference to "entered-in-error" (the text stays in the history).' : 'status_transition on the new DocumentReference to "entered-in-error", or note_sign to sign it.', warnings: [...(text.trim().length < 20 ? ['The note text is very short.'] : []), ...(!a.encounter ? ['No encounter was given: the note will not appear under a visit.'] : [])], context: { text_preview: text.slice(0, 600) } };
    },
  },
  note_sign: {
    about: 'Signs an existing draft note. Needs target (DocumentReference/<id>).',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target'), ['DocumentReference']); const cur = await ctx.read(`${type}/${id}`); checkTransition(cur, 'final'); const t = textOf(cur); return { steps: [{ label: 'sign the note', method: 'POST', path: `${fhirPath(type, id)}/$transition`, body: { to: 'final' } }], summary: `Sign ${type}/${id} ("${cur.description || labelOf(cur.type)}", now ${stateOf(cur)}, written by ${cur.author?.[0]?.display ?? 'author not recorded'}).`, final_state: 'docStatus final: the note is signed and can no longer be edited.', reverse: 'A signature cannot be undone; the note can be amended or marked entered-in-error.', warnings: cur.author?.[0]?.display && cur.author[0].display !== ctx.userId ? [`The draft was written by "${cur.author[0].display}", not by you ("${ctx.userId}").`] : [], context: { current_status: stateOf(cur), text_preview: (t.text || '').slice(0, 600) } }; },
  },
  order_create: {
    about: 'One or more orders from the catalogue (lab test, panel, imaging, pathology, procedure). Needs patient and orders [{ item, priority?, reason? }].',
    async plan(a, ctx) {
      const p = await ctx.patient(need(a.patient, 'patient')); const list = need(a.orders, 'orders', 'Give [{ "item": "<catalogue label, name or code>", "priority": "routine|urgent|stat", "reason": "..." }].'); if (!Array.isArray(list) || !list.length) throw new ToolError('invalid-input', '"orders" must be a non-empty list.');
      const cat = await ctx.catalog(); const items = orderables(cat); const chosen = []; const steps = [];
      for (const o of list.slice(0, 20)) {
        const rawItem = need(typeof o === 'string' ? o : o.item, 'orders[].item');
        let item;
        try { item = pickOne(items, rawItem, 'orderable item', (x) => x.label); } catch (err) {
          if (err?.code !== 'not-in-catalogue') throw err;
          const c = slugCode(rawItem);
          if (!c) throw err;
          const catCode = (typeof o === 'object' && o.category && o.category !== 'auto') ? o.category : (/\b(referral|consult)\b/i.test(rawItem) ? 'referral' : 'laboratory');
          item = { code: c, system: 'urn:hospital-desktop:custom-order', name: String(rawItem).trim(), label: String(rawItem).trim(), category: catCode, kind: 'custom' };
        }
        const priority = (typeof o === 'object' && o.priority) || 'routine'; if (!['routine', 'urgent', 'stat'].includes(priority)) throw new ToolError('invalid-input', `priority must be routine, urgent or stat; got "${priority}".`);
        const rawOcc = typeof o === 'object' && o.occurrenceDateTime ? String(o.occurrenceDateTime).trim() : null;
        const occIso = rawOcc ? (/^\d{4}-\d{2}-\d{2}$/.test(rawOcc) ? `${rawOcc}T12:00:00.000Z` : new Date(rawOcc).toISOString()) : undefined;
        let body = { resourceType: 'ServiceRequest', status: 'active', intent: 'order', subject: { reference: `Patient/${p.id}` }, authoredOn: now(ctx), priority, requester: author(ctx), ...(occIso ? { occurrenceDateTime: occIso } : {}), ...(a.encounter ? { encounter: { reference: `Encounter/${idOf(String(a.encounter))}` } } : {}), category: [{ coding: [{ system: 'urn:hospital-desktop:order-category', code: (typeof o === 'object' && o.category && o.category !== 'auto') ? o.category : item.category }] }], code: { text: item.name, coding: [{ system: item.system || cat.systems?.loinc || 'http://loinc.org', code: item.code, display: item.name }] }, ...(item.modality ? { bodySite: [{ text: item.body_site }], orderDetail: [{ coding: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', code: item.modality }] }] } : {}), ...(typeof o === 'object' && o.reason ? { reasonCode: [{ text: String(o.reason).slice(0, 300) }] } : {}) };
        chosen.push({ asked: rawItem, resolved_to: item.label, kind: item.kind, priority, ...(item.components ? { includes: item.components } : {}) }); steps.push({ label: `order ${item.name}`, method: 'POST', path: fhirPath('ServiceRequest'), body, dry: true });
      }
      const dup = chosen.map((c) => c.resolved_to).filter((x, i, arr) => arr.indexOf(x) !== i);
      return { steps, summary: `${steps.length} order(s) for Patient/${p.id}: ${chosen.map((c) => `${c.resolved_to} [${c.priority}]`).join('; ')}.`, final_state: 'Each order is active and appears on the Orders tab and in the performing department\'s worklist. Results are not created by ordering.', reverse: 'order_cancel on each new ServiceRequest (the order stays in the history as revoked).', warnings: [...(dup.length ? [`The same item appears twice in this request: ${uniq(dup).join(', ')}.`] : []), ...(list.length > 20 ? ['Only the first 20 orders were planned.'] : []), ...(!a.encounter ? ['No encounter was given: the orders are not tied to a visit.'] : [])], context: { resolved: chosen } };
    },
  },
  order_cancel: {
    about: 'Cancels an order. Needs target (ServiceRequest/<id> or MedicationRequest/<id>) and reason.',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target'), ['ServiceRequest', 'MedicationRequest']); const cur = await ctx.read(`${type}/${id}`); const to = a.transition?.to || (type === 'ServiceRequest' ? 'revoked' : 'cancelled'); const reason = need(a.reason ?? a.transition?.reason, 'reason', 'Say why the order is cancelled.'); checkTransition(cur, to, reason); return { steps: [{ label: `set the order to ${to}`, method: 'POST', path: `${fhirPath(type, id)}/$transition`, body: { to, reason } }], summary: `Cancel ${type}/${id} (${labelOf(cur.code) || labelOf(cur.medicationCodeableConcept) || 'order'}, now ${cur.status}) with reason "${reason}".`, final_state: `status ${to}: the order stops; results or doses already recorded stay in the chart.`, reverse: 'A cancelled order is not reopened; place a new order.', context: { current_status: cur.status } }; },
  },
  message_send: {
    about: 'A message on the patient\'s record (portal thread). Needs patient and message { text, topic?, thread? }.',
    async plan(a, ctx) {
      const p = await ctx.patient(need(a.patient, 'patient')); const m = need(a.message, 'message', 'Give { "topic", "text" }.'); const text = need(m.text, 'message.text'); const subject = { reference: `Patient/${p.id}` };
      const body = { resourceType: 'Communication', status: 'completed', subject, sent: now(ctx), sender: author(ctx), recipient: [subject], topic: { text: m.topic ? String(m.topic).slice(0, 120) : 'Message' }, payload: [{ contentString: String(text) }], ...(m.thread ? { identifier: [{ system: 'urn:hospital-desktop:thread', value: String(m.thread) }] } : {}) };
      const steps = [{ label: 'send the message', method: 'POST', path: fhirPath('Communication'), body, dry: true }];
      if (!m.thread) steps.push((prev) => ({ label: 'start a new thread for it', method: 'PUT', path: fhirPath('Communication', prev[0].id), body: { ...prev[0], identifier: [{ system: 'urn:hospital-desktop:thread', value: prev[0].id }] } }));
      return { steps, summary: `Message to Patient/${p.id}${m.thread ? ` in thread ${m.thread}` : ' in a new thread'}: "${String(text).slice(0, 120)}${String(text).length > 120 ? '…' : ''}"`, final_state: 'The message is sent (status completed) and is visible to the patient in the portal and to staff in the inbox.', reverse: 'A sent message cannot be recalled; send a correction in the same thread.', warnings: ['The patient can read this message. Check it carries nothing meant only for staff.'] };
    },
  },
  task_create: {
    about: 'A care-coordination task. Needs patient and task { description, priority?, owner? }.',
    async plan(a, ctx) { const p = await ctx.patient(need(a.patient, 'patient')); const t = need(a.task, 'task', 'Give { "description" }.'); const body = { resourceType: 'Task', status: 'requested', intent: 'order', priority: ['routine', 'urgent', 'asap', 'stat'].includes(t.priority) ? t.priority : 'routine', code: { coding: [{ system: 'urn:hospital-desktop:task', code: 'care-coordination' }], text: 'Care coordination' }, description: String(need(t.description, 'task.description')).slice(0, 1000), for: { reference: `Patient/${p.id}` }, requester: author(ctx), ...(t.owner ? { owner: { display: String(t.owner) } } : {}), ...(t.focus ? { focus: { reference: String(t.focus) } } : {}), authoredOn: now(ctx) }; return { steps: [{ label: 'create the task', method: 'POST', path: fhirPath('Task'), body, dry: true }], summary: `Task for Patient/${p.id}: "${body.description.slice(0, 120)}"${t.owner ? ` assigned to ${t.owner}` : ' (unassigned)'}.`, final_state: 'status requested: the task is open on the care team\'s list.', reverse: 'status_transition on the new Task to "cancelled".' }; },
  },
  appointment_book: {
    about: 'Books an appointment. Needs patient and appointment { start (ISO with zone), minutes, provider, location, type?, description? }.',
    async plan(a, ctx) {
      const p = await ctx.patient(need(a.patient, 'patient')); const ap = need(a.appointment, 'appointment', 'Give { "start", "minutes", "provider", "location" }.'); const start = String(need(ap.start, 'appointment.start'));
      if (!isIsoish(start) || !/T\d{2}:\d{2}/.test(start) || !/(Z|[+-]\d{2}:?\d{2})$/.test(start)) throw new ToolError('invalid-input', 'appointment.start must be an ISO date-time with a zone, for example 2030-01-15T09:30:00-05:00. A time without a zone is ambiguous and is not accepted.');
      const s = epochOf(start); const minutes = intArg(ap.minutes, 30, 5, 720); const e = s + minutes * 60e3;
      const body = { resourceType: 'Appointment', status: 'booked', appointmentType: { text: ap.type ? String(ap.type) : 'Follow-up' }, ...(ap.description ? { description: String(ap.description).slice(0, 300) } : {}), start: new Date(s).toISOString(), end: new Date(e).toISOString(), minutesDuration: minutes, participant: [{ actor: { reference: `Patient/${p.id}` }, status: 'accepted' }, { type: [{ text: 'provider' }], actor: { display: String(need(ap.provider, 'appointment.provider')) }, status: 'accepted' }, { type: [{ text: 'location' }], actor: { display: String(need(ap.location, 'appointment.location')) }, status: 'accepted' }] };
      const { rows } = await ctx.search('Appointment', {}); const clash = rows.filter((x) => !['cancelled', 'noshow', 'entered-in-error'].includes(x.status) && epochOf(x.start) != null && epochOf(x.start) < e && (epochOf(x.end) ?? epochOf(x.start) + (x.minutesDuration || 30) * 60e3) > s).filter((x) => (x.participant || []).some((pp) => pp.actor?.reference === `Patient/${p.id}` || (pp.actor?.display && [norm(ap.provider), norm(ap.location)].includes(norm(pp.actor.display)))));
      return { steps: [{ label: 'book the appointment', method: 'POST', path: fhirPath('Appointment'), body, dry: true }], summary: `Appointment for Patient/${p.id} with ${ap.provider} at ${ap.location}: ${body.start} to ${body.end} (${minutes} min, UTC).`, final_state: 'status booked: on the schedule and visible to the patient in the portal.', reverse: 'appointment_cancel on the new Appointment.', blocks: clash.length ? [{ code: 'appointment-overlap', message: `${clash.length} appointment(s) on record overlap this time for the same patient, provider or location. The platform itself would accept the double booking without comment.`, existing: clash.map((x) => ({ ref: refOf(x), start: x.start, end: x.end, status: x.status })) }] : [], warnings: [...(s < branchTimeMs(ctx?.branch) ? ['The start time is in the past (simulation clock).'] : []), ...(!ap.type ? ['No type was given: "Follow-up" is used.'] : [])], context: { start_as_given: start, overlapping: clash.map(refOf) } };
    },
  },
  appointment_cancel: {
    about: 'Cancels an appointment. Needs target (Appointment/<id>) and reason.',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target'), ['Appointment']); const cur = await ctx.read(`${type}/${id}`); const reason = need(a.reason, 'reason'); checkTransition(cur, 'cancelled', reason); return { steps: [{ label: 'cancel the appointment', method: 'POST', path: `${fhirPath(type, id)}/$transition`, body: { to: 'cancelled', reason } }], summary: `Cancel ${type}/${id} (${cur.start}, now ${cur.status}) with reason "${reason}".`, final_state: 'status cancelled: the time is free again; the appointment stays in the history.', reverse: 'Book a new appointment (appointment_book).', context: { current_status: cur.status } }; },
  },
  allergy_record: {
    about: 'Records an allergy, or "no known allergies". Needs patient and allergy { substance, reaction?, severity?, criticality?, type? } or { none: true }.',
    async plan(a, ctx) {
      const p = await ctx.patient(need(a.patient, 'patient')); const al = need(a.allergy, 'allergy', 'Give { "substance": "..." } or { "none": true }.'); const cat = await ctx.catalog(); const subject = { reference: `Patient/${p.id}` }; const status = (code) => ({ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code }] });
      const { rows: existing } = await ctx.search('AllergyIntolerance', { patient: p.id }); const active = existing.filter((x) => (x.clinicalStatus?.coding?.[0]?.code ?? 'active') === 'active'); const nka = cat.noKnownAllergy; const isNka = (x) => codings(x.code).some((c) => c.code === nka?.code); const real = active.filter((x) => !isNka(x)); const steps = []; const warnings = [];
      if (al.none === true) {
        if (real.length) throw new ToolError('conflict', `The chart lists ${real.length} active allergy(ies) (${real.map((x) => labelOf(x.code)).join(', ')}). "No known allergies" would contradict them and was not planned. Resolve the existing entries first if they are wrong.`, { existing: real.map(refOf) });
        if (active.some(isNka)) throw new ToolError('conflict', '"No known allergies" is already recorded and active.', { existing: active.filter(isNka).map(refOf) });
        steps.push({ label: 'record no known allergies', method: 'POST', path: fhirPath('AllergyIntolerance'), body: { resourceType: 'AllergyIntolerance', patient: subject, recordedDate: now(ctx), clinicalStatus: status('active'), code: { coding: [nka] } }, dry: true });
        return { steps, summary: `Record "no known allergies" for Patient/${p.id}.`, final_state: 'An active "No known allergy" entry: the chart now states that allergies were asked about and none are known (different from an empty list).', reverse: 'fhir_update the new AllergyIntolerance with clinicalStatus inactive.' };
      }
      const allergens = [...(cat.medications || []).map((m) => ({ name: m.name, code: m.code, label: `${m.name} (medication)`, coding: { system: cat.systems.rxnorm, code: m.code, display: m.name }, category: 'medication' })), ...Object.entries(cat.drugClasses || {}).map(([code, name]) => ({ name, code, label: `${name} (drug class)`, coding: { system: cat.systems.drugClass, code, display: name }, category: 'medication' })), ...(cat.otherAllergens || []).map((o) => ({ name: o.name, code: o.code, label: `${o.name} (${o.category})`, coding: { system: o.system, code: o.code, display: o.name }, category: o.category }))];
      const rawSub = need(al.substance, 'allergy.substance');
      let item;
      try { item = pickOne(allergens, rawSub, 'allergen', (x) => x.label); } catch (err) {
        if (err?.code !== 'not-in-catalogue') throw err;
        const c = slugCode(rawSub);
        if (!c) throw err;
        item = { name: String(rawSub).trim(), code: c, label: String(rawSub).trim(), category: 'medication', coding: { system: 'urn:hospital-desktop:custom-allergen', code: c, display: String(rawSub).trim() } };
      }
      const reaction = al.reaction ? pickOne((cat.reactions || []).map((r) => ({ ...r, label: r.name })), al.reaction, 'reaction') : null;
      if (real.some((x) => codings(x.code).some((c) => c.code === item.coding.code))) warnings.push(`An active allergy to ${item.name} is already on the chart; this would add a second entry.`);
      for (const old of active.filter(isNka)) steps.push({ label: 'retire the "no known allergies" entry', method: 'PUT', path: fhirPath('AllergyIntolerance', old.id), body: { ...old, clinicalStatus: status('inactive') }, dry: true, ifMatch: old.meta?.versionId });
      steps.push({ label: `record the allergy to ${item.name}`, method: 'POST', path: fhirPath('AllergyIntolerance'), body: { resourceType: 'AllergyIntolerance', patient: subject, recordedDate: now(ctx), clinicalStatus: status('active'), verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: al.verification === 'unconfirmed' ? 'unconfirmed' : 'confirmed' }] }, type: al.type === 'intolerance' ? 'intolerance' : 'allergy', category: [item.category], criticality: ['low', 'high', 'unable-to-assess'].includes(al.criticality) ? al.criticality : 'unable-to-assess', code: { text: item.name, coding: [item.coding] }, ...(reaction ? { reaction: [{ manifestation: [{ coding: [{ system: cat.systems.snomed, code: reaction.code, display: reaction.name }] }], severity: ['mild', 'moderate', 'severe'].includes(al.severity) ? al.severity : undefined }] } : {}) }, dry: true });
      if (!reaction) warnings.push('No reaction was given: the entry will not say what happened.'); if (!al.criticality) warnings.push('No criticality was given: "unable-to-assess" is recorded.');
      return { steps, summary: `Record ${al.type === 'intolerance' ? 'intolerance' : 'allergy'} to ${item.label} for Patient/${p.id}${reaction ? ` (reaction: ${reaction.name}${al.severity ? `, ${al.severity}` : ''})` : ''}.`, final_state: 'An active allergy entry: ordering checks will alert on matching drugs.', reverse: 'fhir_update the new AllergyIntolerance with clinicalStatus inactive, or verificationStatus entered-in-error.', warnings };
    },
  },
  measurement_save: {
    about: 'Saves an image measurement with a study. Needs study and measurement (as returned in imaging_measure "to_save").',
    async plan(a, ctx) { const study = await findStudy(ctx, need(a.study, 'study')); const m = need(a.measurement, 'measurement'); const KINDS = { length: 'mm', angle: 'degrees', roi: 'areaMm2', cobb: 'degrees', ellipse: 'areaMm2', freehand: 'areaMm2', probe: 'hu', bidirectional: 'mm', arrow: null }; if (!(m.kind in KINDS)) throw new ToolError('invalid-input', `measurement.kind must be one of ${Object.keys(KINDS).join(', ')}.`); const min = m.kind === 'probe' ? 1 : 2; if (!Array.isArray(m.points) || m.points.length < min) throw new ToolError('invalid-input', `A ${m.kind} needs at least ${min} point(s).`); const v = KINDS[m.kind]; if (v && !Number.isFinite(Number(m[v]))) throw new ToolError('invalid-input', `A ${m.kind} measurement needs its value in "${v}". imaging_measure computes it and returns ready arguments.`); if (!m.series) throw new ToolError('invalid-input', 'measurement.series (the series UID) is required so the measurement is tied to its image.'); return { steps: [{ label: 'save the measurement', method: 'POST', path: `/api/pacs/studies/${encodeURIComponent(study.id)}/annotations`, body: { space: 'image', plane: 'axial', frame: 0, ...m } }], summary: `Save a ${m.kind} measurement${v ? ` of ${m[v]} ${v === 'mm' ? 'mm' : v === 'degrees' ? 'degrees' : v === 'hu' ? 'HU' : 'mm2'}` : ''}${m.label ? ` labelled "${m.label}"` : ''} on ${refOf(study)}, series ${m.series}, image ${Number(m.frame || 0) + 1}.`, final_state: 'A preliminary Observation derived from the study, shown in the viewer\'s measurements panel under your name. It is not part of the report until a report cites it.', reverse: 'measurement_remove with the new Observation as target and the same study.', warnings: ['The value is stored as given: the platform does not recompute it from the points.'] }; },
  },
  measurement_remove: {
    about: 'Removes a saved image measurement. Needs study and target (Observation/<id>).',
    async plan(a, ctx) { const study = await findStudy(ctx, need(a.study, 'study')); const { id } = splitRef(need(a.target, 'target'), ['Observation']); const list = await ctx.get(`/api/pacs/studies/${encodeURIComponent(study.id)}/annotations`); const cur = (list.annotations || []).find((x) => x.id === id); if (!cur) throw new ToolError('not-found', `Observation/${id} is not a saved measurement of ${refOf(study)}.`); return { steps: [{ label: 'remove the measurement', method: 'DELETE', path: `/api/pacs/studies/${encodeURIComponent(study.id)}/annotations/${encodeURIComponent(id)}` }], summary: `Remove the ${cur.kind} measurement (${cur.value ?? ''} ${cur.unit ?? ''}) saved by ${cur.by ?? 'unknown'} at ${cur.at} from ${refOf(study)}.`, final_state: 'The measurement is cancelled and no longer shown; it stays in the record history.', reverse: 'measurement_save with the same values.', warnings: cur.by && cur.by !== ctx.userId ? [`This measurement was saved by "${cur.by}", not by you.`] : [] }; },
  },
  slide_annotation_save: {
    about: 'Saves an annotation on a pathology slide. Needs slide and annotation (as returned in pathology_slides "to_save").',
    async plan(a, ctx) { const slide = String(need(a.slide, 'slide')).replace(/^ImagingStudy\//, ''); const an = need(a.annotation, 'annotation'); const KINDS = { ruler: [2, 2, 'microns'], area: [3, 400, 'areaUm2'], count: [1, 400, 'count'], arrow: [2, 2, null], text: [1, 1, null], rect: [2, 2, 'areaUm2'], freehand: [3, 400, 'areaUm2'], ellipse: [2, 2, 'areaUm2'], polygon: [3, 2000, 'areaUm2'], line: [2, 400, 'microns'], point: [1, 1, null] }; const k = KINDS[an.kind]; if (!k) throw new ToolError('invalid-input', `annotation.kind must be one of ${Object.keys(KINDS).join(', ')}.`); if (!Array.isArray(an.points) || an.points.length < k[0] || an.points.length > k[1]) throw new ToolError('invalid-input', `A ${an.kind} takes ${k[0] === k[1] ? k[0] : `${k[0]} to ${k[1]}`} point(s) in level-0 pixels.`); if (an.kind === 'text' && !an.text) throw new ToolError('invalid-input', 'A text note needs "text".'); const info = await ctx.call('GET', `/pathology/slides/${encodeURIComponent(slide)}/info`); if (info.status !== 200) throw new ToolError(info.status === 404 ? 'not-found' : 'not-permitted', `Slide "${slide}" could not be opened (${info.status}).`); return { steps: [{ label: 'save the annotation', method: 'POST', path: `/api/pathology/slides/${encodeURIComponent(slide)}/annotations`, body: an }], summary: `Save a ${an.kind} annotation${k[2] && an[k[2]] != null ? ` (${an[k[2]]} ${k[2] === 'microns' ? 'microns' : k[2] === 'count' ? 'points' : 'square microns'})` : ''}${an.label ? ` labelled "${an.label}"` : ''} on slide ImagingStudy/${slide}.`, final_state: 'A preliminary Observation derived from the slide, shown in the slide viewer under your name. It is not part of a pathology report.', reverse: 'slide_annotation_remove with the new Observation as target.', warnings: [...(k[2] && an[k[2]] == null ? [`No value ("${k[2]}") was given: the annotation is saved as a shape without a size.`] : []), 'The value is stored as given: the platform does not recompute it from the points.'] }; },
  },
  slide_annotation_remove: {
    about: 'Removes a slide annotation. Needs slide and target (Observation/<id>).',
    async plan(a, ctx) { const slide = String(need(a.slide, 'slide')).replace(/^ImagingStudy\//, ''); const { id } = splitRef(need(a.target, 'target'), ['Observation']); const list = await ctx.get(`/api/pathology/slides/${encodeURIComponent(slide)}/annotations`); const cur = (list.annotations || []).find((x) => x.id === id); if (!cur) throw new ToolError('not-found', `Observation/${id} is not an annotation of slide ${slide}.`); return { steps: [{ label: 'remove the annotation', method: 'DELETE', path: `/api/pathology/slides/${encodeURIComponent(slide)}/annotations/${encodeURIComponent(id)}` }], summary: `Remove the ${cur.kind} annotation saved by ${cur.by ?? 'unknown'} at ${cur.at} from slide ${slide}.`, final_state: 'The annotation is cancelled and no longer shown; it stays in the record history.', reverse: 'slide_annotation_save with the same shape.', warnings: cur.by && cur.by !== ctx.userId ? [`This annotation was saved by "${cur.by}", not by you.`] : [] }; },
  },
  ecg_interpret: {
    about: 'Saves a clinician interpretation of an ECG (draft unless sign is true). Needs ecg and interpretation { text, measurements?, critical?, sign? }.',
    async plan(a, ctx) { const id = String(need(a.ecg, 'ecg')).replace(/^Observation\//, ''); const it = need(a.interpretation, 'interpretation', 'Give { "text": "..." }.'); const cur = await ctx.get(`/api/ecg/${encodeURIComponent(id)}`); const body = { ...(it.measurements ? { measurements: it.measurements } : {}), ...(it.text ? { text: String(it.text) } : {}), ...(it.critical ? { critical: String(it.critical) } : {}), ...(it.sign === true ? { sign: true } : {}) }; if (!it.text && !it.measurements) throw new ToolError('invalid-input', 'An interpretation needs "text", "measurements" or both.'); const changed = Object.entries(it.measurements || {}).filter(([k, v]) => cur.measurements?.[k] !== v).map(([k, v]) => `${k}: ${cur.measurements?.[k] ?? 'not recorded'} -> ${v}`); return { steps: [{ label: it.sign === true ? 'save and sign the interpretation' : 'save the interpretation as a draft', method: 'POST', path: `/api/ecg/${encodeURIComponent(id)}/interpret`, body }], summary: `${it.sign === true ? 'Signed' : 'Draft'} interpretation of ECG Observation/${id} (recorded ${cur.at}, now ${cur.status}).${changed.length ? ` Measurements changed from the device values: ${changed.join('; ')}.` : ''}${it.critical ? ` Flagged critical: "${it.critical}".` : ''}`, final_state: it.sign === true ? 'A signed ECG report: the tracing shows as read by you; a signed interpretation cannot be edited, only addended.' : 'A draft ECG report (preliminary): the tracing is NOT yet shown as read.', reverse: it.sign === true ? 'A signed interpretation is not undone; add an addendum.' : 'Save again with corrected content; the draft is replaced.', warnings: [...(cur.status === 'final' ? ['This ECG already has a signed interpretation: the platform will refuse and ask for an addendum.'] : []), ...(it.critical ? ['A critical flag starts the critical-result acknowledgement process.'] : [])], context: { device_measurements: cur.measurements, device_statements: cur.machine?.statements || [] } }; },
  },
  result_acknowledge: {
    about: 'Acknowledges a critical result. Needs target (Observation/<id> or DiagnosticReport/<id>); comment optional.',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target')); const cur = await ctx.read(`${type}/${id}`); return { steps: [{ label: 'acknowledge the critical result', method: 'POST', path: `${fhirPath(type, id)}/$acknowledge`, body: a.comment ? { comment: String(a.comment) } : {} }], summary: `Acknowledge ${type}/${id} (${labelOf(cur.code) || type}, status ${stateOf(cur)}) as seen by ${ctx.userId}.`, final_state: 'The result is marked acknowledged with your identity and the time. Only critical results can be acknowledged; the platform refuses others.', reverse: 'An acknowledgement is not withdrawn.', warnings: tagsOf(cur).includes('critical') ? [] : ['This record does not carry the critical flag; the platform is likely to refuse.'] }; },
  },
  portal_release: {
    about: 'Releases a final result or note to the patient portal, or hides it. Needs target; release false hides.',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target')); const cur = await ctx.read(`${type}/${id}`); const released = a.release !== false; const st = stateOf(cur); return { steps: [{ label: released ? 'release to the portal' : 'hide from the portal', method: 'POST', path: `${fhirPath(type, id)}/$release`, body: { released } }], summary: `${released ? 'Release' : 'Hide'} ${type}/${id} (${labelOf(cur.code) || labelOf(cur.type) || cur.description || type}, status ${st}) ${released ? 'to' : 'from'} the patient portal.`, final_state: released ? 'The patient can read this item in the portal.' : 'The patient can no longer see this item in the portal.', reverse: `portal_release with release ${released ? 'false' : 'true'}.`, warnings: [...(released && !['final', 'amended', 'corrected', 'appended'].includes(st) ? [`The item is "${st}": the platform releases only final items and will refuse.`] : []), ...(released ? ['The patient will see this. Releasing is a clinical communication decision.'] : [])], context: { currently_released: tagsOf(cur).includes('released') } }; },
  },
  status_transition: {
    about: 'Moves any record with a lifecycle to another status. Needs target and transition { to, reason? }.',
    async plan(a, ctx) { const { type, id } = splitRef(need(a.target, 'target')); const tr = need(a.transition, 'transition', 'Give { "to": "<status>", "reason": "..." }.'); const to = String(need(tr.to, 'transition.to')); const cur = await ctx.read(`${type}/${id}`); checkTransition(cur, to, tr.reason); return { steps: [{ label: `set status to ${to}`, method: 'POST', path: `${fhirPath(type, id)}/$transition`, body: { to, ...(tr.reason ? { reason: String(tr.reason) } : {}) } }], summary: `Move ${type}/${id} from "${stateOf(cur)}" to "${to}"${tr.reason ? ` with reason "${tr.reason}"` : ''}.`, final_state: `status ${to}. What that status means for this record type is defined by the platform's lifecycle.`, reverse: 'Depends on the lifecycle: many end states cannot be left.', context: { current_status: stateOf(cur) } }; },
  },
  fhir_create: {
    about: 'Creates any record the role may create, when no named action fits. Needs resource (a FHIR R4 resource with resourceType).',
    async plan(a) { const r = need(a.resource, 'resource'); if (!r.resourceType || typeof r.resourceType !== 'string') throw new ToolError('invalid-input', 'resource.resourceType is required.'); if (r.id) throw new ToolError('invalid-input', 'A new record must not carry an id. Use fhir_update to change an existing record.'); return { steps: [{ label: `create a ${r.resourceType}`, method: 'POST', path: fhirPath(r.resourceType), body: r, dry: true }], summary: `Create a ${r.resourceType}${r.subject?.reference || r.patient?.reference ? ` for ${r.subject?.reference || r.patient?.reference}` : ''}.`, final_state: `A new ${r.resourceType} with status "${stateOf(r) ?? 'not set'}".`, reverse: 'status_transition to entered-in-error or cancelled where the lifecycle allows.', warnings: ['A generic write: none of the checks a named action adds (catalogue resolution, conflicts) were applied beyond the platform\'s own validation.'] }; },
  },
  fhir_update: {
    about: 'Replaces an existing record with an edited copy, guarded against concurrent change. Needs resource (complete, with resourceType and id).',
    async plan(a, ctx) { const r = need(a.resource, 'resource'); if (!r.resourceType || !r.id) throw new ToolError('invalid-input', 'resource.resourceType and resource.id are required.'); const cur = await ctx.read(`${r.resourceType}/${r.id}`); const { meta: m1, ...before } = cur; const { meta: m2, ...after } = r; const changes = diffFields(before, after); if (!changes.length) throw new ToolError('no-change', 'The resource given is identical to the record: there is nothing to write.'); if (r.meta?.versionId && String(r.meta.versionId) !== String(cur.meta?.versionId)) throw new ToolError('version-conflict', `Your copy is version ${r.meta.versionId}; the record is now version ${cur.meta?.versionId}. Read it again and reapply the change.`); return { steps: [{ label: `update ${r.resourceType}/${r.id}`, method: 'PUT', path: fhirPath(r.resourceType, r.id), body: after, dry: true, ifMatch: cur.meta?.versionId }], summary: `Update ${r.resourceType}/${r.id} (version ${cur.meta?.versionId}): ${changes.length} field(s) change.`, final_state: `Version ${Number(cur.meta?.versionId) + 1 || 'next'} of the record; the previous version stays in its history.`, reverse: 'fhir_update with the previous version\'s content (record_get lists versions).', warnings: ['A whole-record replace: any field missing from your copy is removed. The change list shows exactly what differs.', 'If the record changes before commit, the commit is refused (version guard) instead of overwriting.'], context: { changes: changes.slice(0, 60), changes_total: changes.length } }; },
  },
};
/** A lifecycle check with the platform's own state machine, before anything is sent. Role permission is checked by the platform at commit. */
function checkTransition(cur, to, reason) {
  if (stateOf(cur) === to) throw new ToolError('transition-not-allowed', `${refOf(cur)} is already "${to}": there is nothing to change.`, { current_status: stateOf(cur) });
  // The platform's own lifecycle rules, run on a copy: the same check its $transition route makes, with nothing stored.
  try { const copy = JSON.parse(JSON.stringify(cur)); applyLifecycle(cur.resourceType, copy, transitionDoc(JSON.parse(JSON.stringify(cur)), to, reason)); }
  catch (err) { let allowed = null; try { allowed = nextStates(cur); } catch { /* no lifecycle */ } throw new ToolError('transition-not-allowed', `${refOf(cur)} is "${stateOf(cur)}" and cannot be moved to "${to}": ${err.message}`, { current_status: stateOf(cur), allowed_next: allowed, issues: err.issues || null }); }
}

const tokenOf = (ctx, action, args) => createHash('sha256').update(JSON.stringify([ctx.branch, ctx.role, ctx.userId, action, args])).digest('hex').slice(0, 32);
const showStep = (s, i) => (typeof s === 'function' ? { step: i + 1, action: 'follows from the step before (it needs the id of the record created there)' } : { step: i + 1, action: s.label, request: `${s.method} ${s.path}`, ...(s.body !== undefined ? { would_write: s.body } : {}), ...(s.ifMatch ? { guarded_by_version: String(s.ifMatch) } : {}) });
function sweep() { const t = Date.now(); for (const [k, v] of pending) if (t - v.at > TTL_MS && !v.running) pending.delete(k); }

async function writePreview(args, ctx) {
  ctx.assertWritable(); const branch = await ctx.branchInfo(); if (branch.droppedAt) throw new ToolError('branch-dropped', `Branch "${ctx.branch}" was dropped at ${branch.droppedAt}: nothing can be written to it.`);
  // The shared "reason" input is taken by the registry for the audit trail; actions that need a reason read the same words.
  const { action, override_reasons: overrides = {}, ...rest } = { ...args, ...(args.reason == null && ctx.reason ? { reason: ctx.reason } : {}) }; const def = ACTIONS[action]; if (!def) throw new ToolError('invalid-input', `Unknown action "${action}".`, { actions: Object.fromEntries(Object.entries(ACTIONS).map(([k, v]) => [k, v.about])) });
  const plan = await def.plan(rest, ctx); const checks = []; const blocking = []; const applied = [];
  for (const [i, s] of plan.steps.entries()) {
    if (typeof s === 'function') { checks.push({ step: i + 1, checked: 'not checked in advance: it depends on the record created by the step before' }); continue; }
    if (!s.dry) { checks.push({ step: i + 1, checked: 'checked against the current record and the platform\'s rules known to this layer; the platform has no dry run for this route, so role permission is confirmed only at commit' }); continue; }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const r = await ctx.call(s.method, s.path, { params: { dry: 'true' }, body: s.body, extraHeaders: s.ifMatch ? { 'if-match': `W/"${s.ifMatch}"` } : {} });
      if (r.status < 400) { checks.push({ step: i + 1, checked: 'dry run accepted by the platform (validation, role permission and safety checks passed; nothing was written)' }); if (r.body?.wouldWrite && s.method === 'POST') s.preview = r.body.wouldWrite; break; }
      const alerts = alertsOf(r.body); const can = alerts.filter((al) => al.override_url && overrides[al.code]);
      if (alerts.length && can.length === alerts.length && attempt < 3) { for (const al of can) { s.body = { ...s.body, extension: [...(s.body.extension || []).filter((e) => e.url !== al.override_url), { url: al.override_url, valueString: String(overrides[al.code]).slice(0, 300) }] }; applied.push({ step: i + 1, alert: al.code, message: al.message, existing: al.existing, overridden_with_reason: String(overrides[al.code]) }); } continue; }
      blocking.push({ step: i + 1, action: s.label, status: r.status, platform_says: platformMessage(r.body) || `HTTP ${r.status}`, ...(alerts.length ? { safety_alerts: alerts.map((al) => ({ code: al.code, message: al.message, existing_record: al.existing, existing_date: al.existing_date, can_be_overridden: Boolean(al.override_url), how: al.override_url ? `If, having looked at the existing record, the write is still intended, call write_preview again with override_reasons: { "${al.code}": "<your reason>" }. The reason is stored on the record.` : null })) } : {}) }); break;
    }
  }
  for (const bl of plan.blocks || []) { if (overrides[bl.code]) { applied.push({ check: bl.code, message: bl.message, existing: bl.existing, overridden_with_reason: String(overrides[bl.code]) }); plan.auditReason = `${bl.code} overridden: ${String(overrides[bl.code]).slice(0, 200)}`; } else blocking.push({ check: bl.code, raised_by: 'the agent-native layer (the platform has no such check)', says: bl.message, existing_records: bl.existing, can_be_overridden: true, how: `If the write is still intended, call write_preview again with override_reasons: { "${bl.code}": "<your reason>" }. The reason goes into the audit trail.` }); }
  const base = { action, branch: ctx.branch, acting_as: { role: ctx.role, user: ctx.userId }, summary: plan.summary, steps: plan.steps.map(showStep), checks, final_state_if_committed: plan.final_state, how_to_reverse: plan.reverse, warnings: plan.warnings || [], ...(applied.length ? { safety_overrides_applied: applied } : {}), ...(plan.context ? { context: plan.context } : {}) };
  if (blocking.length) return { ...base, ready: false, refused: blocking, confirm_token: null, note: 'Nothing was written. This write would be refused, or needs an explicit override, as listed under "refused"; no token was issued.' };
  sweep(); const token = tokenOf(ctx, action, [rest, overrides, plan.steps.map((s) => (typeof s === 'function' ? 'f' : [s.method, s.path, { ...s.body, authoredOn: undefined, date: undefined, sent: undefined, recordedDate: undefined }]))]);
  const had = pending.get(token); if (!had || (!had.result && !had.running)) pending.set(token, { action, branch: ctx.branch, role: ctx.role, userId: ctx.userId, plan, at: Date.now(), result: null, running: false });
  return { ...base, ready: true, confirm_token: token, token_expires_in_minutes: TTL_MS / 60e3, ...(had?.result ? { already_committed: 'This exact write was already committed with this token; write_commit will return that result and write nothing more.' } : {}), note: 'Nothing has been written yet. Read the steps and warnings; if this is what you intend, call write_commit with confirm_token. The token works once: repeating the commit returns the first result.' };
}

async function writeCommit(args, ctx) {
  ctx.assertWritable(); sweep(); const token = String(args.confirm_token || ''); const e = pending.get(token);
  if (!e) throw new ToolError('unknown-token', 'This confirm token is unknown or has expired (tokens last 30 minutes and do not survive a server restart). Nothing was written. Call write_preview again.');
  if (e.branch !== ctx.branch || e.role !== ctx.role || e.userId !== ctx.userId) throw new ToolError('token-mismatch', `This token was issued for branch "${e.branch}" as ${e.role}/${e.userId}; this call is on branch "${ctx.branch}" as ${ctx.role}/${ctx.userId}. Nothing was written.`);
  if (e.result) return { ...e.result, replayed: true, note: 'This token was already committed. The first result is returned; nothing was written again.' };
  if (e.running) throw new ToolError('in-progress', 'A commit with this token is running now. Nothing more was written; call again in a moment for its result.');
  e.running = true; const done = []; const written = []; if (e.plan.auditReason) ctx.reason = [ctx.reason, e.plan.auditReason].filter(Boolean).join('; ');
  try {
    for (const [i, s0] of e.plan.steps.entries()) {
      const s = typeof s0 === 'function' ? s0(done) : s0;
      const r = await ctx.call(s.method, s.path, { body: s.body, extraHeaders: { 'idempotency-key': `an-${token}-${i}`, ...(s.ifMatch ? { 'if-match': `W/"${s.ifMatch}"` } : {}) } });
      if (r.status >= 400) {
        const failure = { committed: done.length ? 'partly' : false, action: e.action, branch: ctx.branch, failed_step: { step: i + 1, action: s.label, status: r.status, platform_says: platformMessage(r.body) || `HTTP ${r.status}`, safety_alerts: alertsOf(r.body) }, written_before_the_failure: written, not_done: e.plan.steps.slice(i).map((x, k) => (typeof x === 'function' ? `step ${i + k + 1}` : x.label)), note: done.length ? 'Earlier steps were written and stay written; the failed and later steps were not. Decide whether to finish with a new preview or to reverse the earlier steps.' : 'Nothing was written. After fixing the cause, call write_preview again.' };
        if (done.length) e.result = failure; else pending.delete(token);
        ctx.invalidate(); return failure;
      }
      const b = r.body && typeof r.body === 'object' ? r.body : {}; done.push(b);
      written.push({ step: i + 1, action: s.label, ref: b.resourceType && b.id ? `${b.resourceType}/${b.id}` : b.report?.id ? `DiagnosticReport/${b.report.id}` : b.id ? `${s.path.includes('/annotations') ? 'Observation' : 'record'}/${b.id}` : s.method === 'DELETE' ? 'removed' : null, version: b.meta?.versionId ?? null, status: b.resourceType ? stateOf(b) : b.report?.status ?? b.status ?? null, http_status: r.status });
    }
    e.result = { committed: true, action: e.action, branch: ctx.branch, acted_as: { role: ctx.role, user: ctx.userId }, written, final_state: e.plan.final_state, how_to_reverse: e.plan.reverse, audit: 'Each step is in the platform audit trail under your identity; write_log lists it.' };
    ctx.invalidate(); return { ...e.result, note: 'Written once. Repeating this call returns this result and writes nothing more.' };
  } finally { e.running = false; }
}

async function writeLog(args, ctx) {
  const branch = await ctx.branchInfo(); const limit = intArg(args.limit, 50, 1, 500);
  const { rows, total, truncated } = await ctx.search('AuditEvent', { _sort: '-_lastUpdated', _count: 1000 }); const since = branch.forkedAt && ctx.branch !== 'main' ? epochOf(branch.forkedAt) : null; let p = null; if (args.patient) p = await ctx.patient(args.patient);
  const WRITE = new Set(['C', 'U', 'D', 'E']);
  let ev = rows.map((x) => ({ at: x.recorded, action: { C: 'create', U: 'update', D: 'delete', R: 'read', E: 'execute' }[x.action] || x.action, operation: x.subtype?.[0]?.code || x.subtype?.[0]?.display || null, outcome: x.outcome === '0' ? 'success' : x.outcome ?? null, description: x.outcomeDesc ?? null, who: x.agent?.[0]?.who?.identifier?.value ?? x.agent?.[0]?.who?.display ?? null, who_kind: x.agent?.[0]?.type?.text ?? null, records: (x.entity || []).map((en) => (en.what?.reference ? `${en.what.reference}${en.detail?.find((d) => d.type === 'versionId') ? ` (version ${en.detail.find((d) => d.type === 'versionId').valueString})` : ''}` : null)).filter(Boolean), trace_step: (x.entity || []).map((en) => en.what?.identifier).find((idn) => idn?.system === 'urn:hospital-desktop:trace-step')?.value ?? null, _raw: x, _a: x.action }))
    .filter((x) => (since == null || (epochOf(x.at) ?? 0) >= since) && (args.include_reads === true || WRITE.has(x._a)) && (args.mine !== true || x.who === ctx.userId) && (!p || x.records.some((r) => r.startsWith(`Patient/${p.id}`)) || JSON.stringify(x._raw).includes(p.id)));
  const shown = ev.slice(0, limit).map(({ _raw, _a, ...x }) => x);
  return {
    branch: { id: ctx.branch, kind: branch.kind ?? null, forked_at: branch.forkedAt ?? null }, scope: { since: since != null ? `the branch was forked (${branch.forkedAt})` : 'the newest audit events (main has no fork time)', writes_only: args.include_reads !== true, only_mine: args.mine === true, patient: p ? `Patient/${p.id}` : null },
    completeness: { total_matching: ev.length, returned: shown.length, truncated: shown.length < ev.length, audit_events_scanned: rows.length, audit_events_on_record: total, older_events_not_scanned: truncated },
    events: shown, notes: ['Newest first. Times are wall-clock record times.', 'The audit event names the user, not the role, and does not carry the reason given with a call; both are kept in the platform\'s action trace under trace_step.', ...(truncated ? ['Only the newest 1000 audit events were scanned; older writes on this branch are not listed here.'] : []), ...(ev.length === 0 ? ['No write is recorded in this scope. On a fresh practice copy that means nothing has been written yet.'] : [])],
  };
}

const ACTION_LIST = Object.keys(ACTIONS);
export const tools = [
  {
    name: 'write_preview', namespace: 'write', readOnly: true,
    title: 'Show exactly what a write would do, and get a confirm token',
    description: `Builds a write without performing it: resolves names against the catalogue (an ambiguous or unknown item is an error, never a guess), shows each request and the exact record that would be written, runs the platform's own dry run where one exists (validation, role permission, duplicate-order and allergy alerts), states the final state in plain words (for example draft against signed), how to reverse it, and warnings (overlapping appointments, missing encounter, someone else's draft). Returns a confirm token for write_commit. Refused on main. Actions: ${ACTION_LIST.join(', ')}.`,
    input: { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ACTION_LIST, description: Object.entries(ACTIONS).map(([k, v]) => `${k}: ${v.about}`).join(' | ') },
      patient: { type: 'string', description: 'Patient id or MRN.' }, encounter: { type: 'string', description: 'Encounter id to tie a note or order to.' }, target: { type: 'string', description: 'An existing record, as Type/id.' }, reason: { type: 'string', description: 'Reason for a cancellation.' },
      note: { type: 'object', description: '{ "type": "<note type name or LOINC code>", "title", "text", "sign": false }' }, orders: { type: 'array', items: { type: ['object', 'string'] }, description: '[{ "item": "<catalogue label, name or code>", "priority": "routine|urgent|stat", "reason" }]' },
      message: { type: 'object', description: '{ "topic", "text", "thread" }' }, task: { type: 'object', description: '{ "description", "priority", "owner", "focus" }' }, appointment: { type: 'object', description: '{ "start": ISO date-time with zone, "minutes", "provider", "location", "type", "description" }' },
      allergy: { type: 'object', description: '{ "substance", "reaction", "severity", "criticality", "type" } or { "none": true }' }, study: { type: 'string' }, measurement: { type: 'object', description: 'As returned by imaging_measure in "to_save".' }, slide: { type: 'string' }, annotation: { type: 'object', description: 'As returned by pathology_slides in "to_save".' },
      ecg: { type: 'string' }, interpretation: { type: 'object', description: '{ "text", "measurements": { rate, pr, qrs, qt, qtc, axis }, "critical": "<reason>", "sign": false }' }, transition: { type: 'object', description: '{ "to": "<status>", "reason" }' }, release: { type: 'boolean' }, comment: { type: 'string' }, resource: { type: 'object', description: 'A FHIR R4 resource (fhir_create, fhir_update).' },
      override_reasons: { type: 'object', description: '{ "<alert code>": "<reason>" } to proceed past a safety alert the platform allows to be overridden. The reason is stored on the record.' },
    } },
    removes: 'RC9. Practice frictions: S11 F2 (template signs on one click), S02 P1, S20 F8 (no confirmation), S05 F8, S11 F10, S12 F10, S02 F12, S07 F6 (draft, preliminary or signed?), S12 F4 (one order at a time), S14 F3, S16 F13, S10 F7, S03 F13, S04 F10, S18 F9 (clear-all next to save), S17 F6 (wrong default patient).',
    example: { action: 'order_create', patient: '<MRN>', orders: [{ item: '<catalogue item>', priority: 'routine', reason: '<why>' }] },
    handler: writePreview,
  },
  {
    name: 'write_commit', namespace: 'write', readOnly: false,
    title: 'Perform a previewed write, once',
    description: 'Performs the write that write_preview described, through the platform\'s own audited routes with the caller\'s identity, on the connection\'s branch. Needs the confirm token. Idempotent: calling again with the same token returns the first result and writes nothing more. If a later step of a multi-step write is refused, it reports exactly what was written and what was not. Refused on main.',
    input: { type: 'object', required: ['confirm_token'], properties: { confirm_token: { type: 'string', description: 'From write_preview.' } } },
    removes: 'RC9. Practice frictions: S11 F2 (template signs on one click), S02 P1, S20 F8 (no confirmation), S05 F8, S11 F10, S12 F10, S02 F12, S07 F6 (draft, preliminary or signed?), S12 F4 (one order at a time), S14 F3, S16 F13, S10 F7, S03 F13, S04 F10, S18 F9 (clear-all next to save), S17 F6 (wrong default patient).',
    example: { confirm_token: '<token from write_preview>' },
    handler: writeCommit,
  },
  {
    name: 'write_log', namespace: 'write', readOnly: true,
    title: 'What has been written on this branch',
    description: 'Lists audit events on the connection\'s branch since it was forked, newest first: what was written, when, by whom and in which role, the records touched and the stated reason. Filter to your own writes or one patient; reads can be included. Use it to verify a write landed once and on the right branch, and to report what a run changed.',
    input: { type: 'object', properties: { patient: { type: 'string' }, mine: { type: 'boolean', description: 'Only events by the calling user.' }, include_reads: { type: 'boolean' }, limit: { type: 'integer' } } },
    removes: 'RC10, RC9. Practice frictions: S01 F3 (a read left a state change), S02 P4 (what was persisted?), S18 F5, S03 F4.',
    example: { mine: true },
    handler: writeLog,
  },
];
