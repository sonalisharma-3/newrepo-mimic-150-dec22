import { checkPatient, getRecord, publicRecord, scan } from './access.mjs';
import { atPath, brief, digest, epoch, page, project, requireThat, source, timestamp } from './common.mjs';

const dates = [
  '/effectiveDateTime',
  '/effectiveInstant',
  '/effectivePeriod/start',
  '/performedDateTime',
  '/performedPeriod/start',
  '/collection/collectedDateTime',
  '/collection/collectedPeriod/start',
  '/whenHandedOver',
  '/whenPrepared',
  '/authoredOn',
  '/onsetDateTime',
  '/onsetPeriod/start',
  '/occurrenceDateTime',
  '/started',
  '/start',
  '/period/start',
  '/sent',
  '/date',
  '/issued',
  '/recordedDate',
  '/recorded',
  '/created',
  '/dateAsserted',
  '/authored',
];
function time(r) {
  const path = dates.find((p) => typeof atPath(r, p) === 'string' && atPath(r, p));
  const value = path ? atPath(r, path) : null;
  const ms = epoch(value);
  return {
    path: path ?? null,
    value,
    instant: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
    precision: !value
      ? 'not documented'
      : Number.isFinite(ms)
        ? 'offset timestamp'
        : /^\d{4}(-\d\d){0,2}$/.test(value)
          ? 'partial date'
          : 'unresolved time or offset',
  };
}
function references(r) {
  const refs = new Set();
  function visit(o) {
    if (!o || typeof o !== 'object') return;
    if (typeof o.reference === 'string') refs.add(o.reference);
    for (const child of Object.values(o)) if (typeof child === 'object') visit(child);
  }
  visit(r);
  return [...refs];
}
const display = (concept) =>
  concept?.text || concept?.coding?.find((c) => c.display)?.display || concept?.coding?.[0]?.code;
const concept = (r) => r.medicationCodeableConcept ?? r.code ?? r.type ?? r.vaccineCode ?? r.serviceType?.[0];
const label = (r) =>
  display(concept(r)) ||
  r.medicationReference?.display ||
  r.description ||
  r.title ||
  r.name?.[0]?.text ||
  r.class?.display ||
  r.resourceType;
const status = (r) => r.docStatus || r.status || r.clinicalStatus?.coding?.[0]?.code || r.lifecycleStatus || null;
const quantityPath = (r) => (r.dosage?.dose ? '/dosage/dose' : '/valueQuantity');

async function medication(r, env, cache) {
  const ref = r.medicationReference?.reference;
  if (env.perm.id === 'patient' || !/^Medication\/[A-Za-z0-9.-]{1,64}$/.test(ref)) return null;
  if (!cache.has(ref)) {
    const med = await env.store.get('Medication', ref.slice(11), env.ctx);
    cache.set(
      ref,
      med && !med._patient
        ? { source: source(med, env.ctx), code: med.code, identifiers: med.identifier }
        : { ref, state: 'unavailable' }
    );
  }
  return cache.get(ref);
}
export async function select(s, env) {
  await checkPatient(s.patient, env);
  if (s.day) timestamp(s.day + 'T00:00:00Z');
  const start = s.from ? Date.parse(timestamp(s.from)) : -Infinity;
  const end = s.until ? Date.parse(timestamp(s.until)) : Infinity;
  requireThat(start < end, 'from must precede until');
  requireThat(!s.system || s.code, 'system requires code');
  const rows = [],
    meds = new Map();
  let targets;
  if (s.linkedTo) {
    requireThat(
      s.patient && (!s.linkedTo.patient || s.linkedTo.patient === s.patient),
      'Linked selectors require one common patient'
    );
    const inner = await select({ ...s.linkedTo, patient: s.patient }, env);
    targets = new Map(inner.rows.map(({ r }) => [r.resourceType + '/' + r.id, source(r, env.ctx)]));
    requireThat(
      !inner.uncertainTimeExcluded,
      'Linked selector excludes records with unresolved event times. Review that population first.',
      422
    );
  }
  let uncertainTimeExcluded = 0;
  for (const type of new Set(s.types)) {
    for (const raw of await scan(type, s.patient, env, s.identifier)) {
      const r = publicRecord(raw, env),
        c = concept(r);
      if (s.status && status(r) !== s.status) continue;
      const refs = references(r);
      if (s.link && !refs.includes(s.link)) continue;
      const matchedLinks = targets
        ? refs.filter((ref) => targets.has(ref)).map((ref) => targets.get(ref))
        : undefined;
      if (targets && !matchedLinks.length) continue;
      const med = await medication(r, env, meds);
      const codes = [...(c?.coding || []), ...(med?.code?.coding || [])];
      if (s.code && !codes.some((k) => k.code === s.code && (!s.system || s.system === k.system))) continue;
      if (s.terms) {
        const text = JSON.stringify([
          label(r),
          c,
          r.identifier,
          r.category,
          r.modality,
          r.description,
          r.conclusion,
          r.note,
          r.interpretation,
          r.type,
          r.content?.map((x) => x.attachment?.title),
          r.extension?.map((x) => x.valueString),
          med,
        ]).toLowerCase();
        if (!s.terms.some((t) => text.includes(t.toLowerCase()))) continue;
      }
      const when = time(r);
      if (s.from || s.until) {
        if (!when.instant) {
          uncertainTimeExcluded++;
          continue;
        }
        const ms = Date.parse(when.instant);
        if (ms < start || ms >= end) continue;
      }
      if (s.day) {
        if (!when.value || when.value.length < 10) {
          if (!when.value || s.day.startsWith(when.value)) uncertainTimeExcluded++;
          continue;
        }
        if (!when.value.startsWith(s.day)) continue;
      }
      rows.push({ r, refs, when, med, matchedLinks });
    }
  }
  const sign = s.order === 'oldest' ? 1 : -1;
  rows.sort((a, b) => {
    if (Boolean(a.when.instant) !== Boolean(b.when.instant)) return a.when.instant ? -1 : 1;
    return (
      sign * (a.when.instant || '').localeCompare(b.when.instant || '') ||
      a.r.resourceType.localeCompare(b.r.resourceType) ||
      a.r.id.localeCompare(b.r.id)
    );
  });
  return { rows, uncertainTimeExcluded };
}

function summary({ r, refs, when, med, matchedLinks }, ctx) {
  const valueField = Object.keys(r).find((k) => k.startsWith('value'));
  const v = r.dosage?.dose ?? (valueField ? r[valueField] : null);
  return {
    source: source(r, ctx),
    when,
    recorded: r.meta?.lastUpdated,
    status: status(r),
    label: brief(label(r)),
    ...(concept(r) ? { concept: brief(concept(r)) } : {}),
    ...(r.identifier ? { identifiers: brief(r.identifier) } : {}),
    ...(med ? { referencedMedication: med } : {}),
    value: brief(v),
    ...(v == null && r.resourceType === 'Observation'
      ? { valueState: r.dataAbsentReason || 'not documented at top level' }
      : {}),
    ...(r.referenceRange ? { range: brief(r.referenceRange) } : {}),
    ...(r.interpretation ? { interpretation: brief(r.interpretation) } : {}),
    ...(r.conclusion != null ? { conclusion: brief(r.conclusion) } : {}),
    ...(r.meta?.tag ? { flags: r.meta.tag } : {}),
    ...(matchedLinks ? { matchedLinks } : {}),
    links: refs.slice(0, 12),
    linkCount: refs.length,
  };
}
export async function query(a, env) {
  const selected = await select(a.select, env);
  const viewToken = digest([
    env.ctx.branch,
    env.ctx.asOf,
    env.ctx.actor,
    a.select,
    selected.uncertainTimeExcluded,
    selected.rows.map(({ r, med, matchedLinks }) => [
      r.resourceType,
      r.id,
      r.meta.versionId,
      med?.source?.version,
      matchedLinks,
    ]),
  ]);
  requireThat(
    !a.viewToken || a.viewToken === viewToken,
    'Query view has changed. Restart paging with the first page.',
    409
  );
  const result = page(selected.rows, a.offset, a.limit);
  return {
    selector: a.select,
    viewToken,
    uncertainTimeExcluded: selected.uncertainTimeExcluded,
    ...result,
    items: result.items.map((row) => summary(row, env.ctx)),
    scope: 'Visible versions matching this selector. Equal or unresolved times have no inferred sequence.',
  };
}
export async function inspect(a, env) {
  await checkPatient(a.patient, env);
  const records = [];
  for (const ref of a.refs) {
    const r = publicRecord(await getRecord(ref, env, a.patient), env);
    const fields = (a.paths || ['']).map((p) => {
      if (!a.decodeText || !p.endsWith('/data')) return project(r, p, a.offset, a.limit);
      const att = atPath(r, p.slice(0, -5));
      if (!att?.data) return project(r, p, a.offset, a.limit);
      requireThat(
        /^text\/plain(?:;\s*charset=utf-8)?$/i.test(att.contentType || '') && typeof att.data === 'string',
        'Decoding requires a text/plain UTF-8 attachment',
        422
      );
      const encoded = att.data.replace(/\s/g, '');
      const bytes = Buffer.from(encoded, 'base64');
      requireThat(
        bytes.toString('base64').replace(/=+$/, '') === encoded.replace(/=+$/, ''),
        'Malformed base64 text attachment',
        422
      );
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        requireThat(false, 'Attachment is not valid UTF-8', 422);
      }
      return { ...project(text, '', a.offset, a.limit), path: p, decoded: 'UTF-8 text/plain' };
    });
    records.push({ source: source(r, env.ctx), fields });
  }
  return { records };
}

export async function measure(a, env) {
  requireThat(Boolean(a.select) !== Boolean(a.operands), 'Supply one selector or an ordered list of operands');
  const pair = ['difference', 'ratio'].includes(a.operation);
  requireThat(!pair || a.operands?.length === 2, 'Pair operations require two ordered operands');
  let inputs = [],
    uncertainTimeExcluded = 0;
  if (a.select) {
    const selected = await select(a.select, env);
    uncertainTimeExcluded = selected.uncertainTimeExcluded;
    inputs = selected.rows.map(({ r, med, matchedLinks }) => ({
      r,
      path: a.path || quantityPath(r),
      referencedMedication: med?.source,
      matchedLinks,
    }));
  } else {
    for (const op of a.operands) {
      const r = publicRecord(await getRecord(op.ref, env), env);
      requireThat(r.meta.versionId === op.version, 'Operand version changed. Inspect it again.', 409);
      inputs.push({ r, path: op.path || a.path || quantityPath(r) });
    }
  }
  const ledger = inputs.map(({ r, path, referencedMedication, matchedLinks }) => {
    const q = atPath(r, path);
    const parent = atPath(r, path.slice(0, path.lastIndexOf('/')));
    return {
      source: source(r, env.ctx),
      ...(referencedMedication ? { referencedMedication } : {}),
      ...(matchedLinks ? { matchedLinks } : {}),
      identifiers: r.identifier ?? [],
      patient: r.subject?.reference || r.patient?.reference || r.for?.reference || null,
      concept: parent?.code ?? concept(r) ?? r.medicationReference ?? null,
      status: status(r),
      path,
      quantity:
        q && typeof q === 'object'
          ? {
              value: q.value ?? null,
              unit: q.unit ?? null,
              system: q.system ?? null,
              code: q.code ?? null,
              comparator: q.comparator ?? null,
            }
          : null,
    };
  });
  const scope = 'Each visible record counts separately. Verify duplicate events and comparability.';
  if (a.groupBy) {
    requireThat(!pair, 'Grouping supports count or sum');
    const groups = new Map();
    inputs.forEach(({ r }, i) => {
      const entry = ledger[i];
      const values = {
        type: r.resourceType,
        concept: entry.concept,
        status: entry.status,
        unit: entry.quantity && [entry.quantity.system, entry.quantity.code, entry.quantity.unit],
        day: time(r).value?.slice(0, 10) ?? null,
        encounter: r.encounter?.reference || r.context?.reference || r.context?.encounter?.[0]?.reference || null,
      };
      const key = Object.fromEntries(a.groupBy.map((k) => [k, values[k]]));
      const hash = JSON.stringify(key);
      if (!groups.has(hash)) groups.set(hash, { key, entries: [] });
      groups.get(hash).entries.push(entry);
    });
    const groupPage = page([...groups.values()], a.offset, a.limit);
    return {
      operation: a.operation,
      selector: a.select,
      groupBy: a.groupBy,
      scope,
      uncertainTimeExcluded,
      groups: {
        ...groupPage,
        items: groupPage.items.map(({ key, entries }) => ({
          key,
          ...calculate(a.operation, entries, uncertainTimeExcluded),
          ledger: page(entries, a.groupOffset, 5),
        })),
      },
    };
  }
  requireThat(a.groupOffset === undefined, 'groupOffset requires groupBy');
  return {
    operation: a.operation,
    selector: a.select,
    ...calculate(a.operation, ledger, uncertainTimeExcluded),
    uncertainTimeExcluded,
    ledger: page(ledger, a.offset, a.limit),
    scope,
  };
}

function calculate(operation, ledger, uncertainTimeExcluded) {
  const pair = ['difference', 'ratio'].includes(operation);
  const gaps = [];
  const seen = new Map(),
    overlapping = new Set();
  for (const entry of ledger) {
    for (const identifier of entry.identifiers) {
      if (!identifier.system || !identifier.value) continue;
      const key = JSON.stringify([
        entry.source.ref.split('/')[0],
        entry.patient,
        identifier.system,
        identifier.value,
      ]);
      const prior = seen.get(key);
      if (prior && prior !== entry.source.ref) overlapping.add(key);
      seen.set(key, entry.source.ref);
    }
  }
  const sharedIdentifiers = overlapping.size;
  let result = null,
    unit = null;
  if (operation === 'count') {
    result = ledger.length;
    unit = 'records';
  } else {
    if (sharedIdentifiers && operation === 'sum')
      gaps.push('Distinct records share a source identifier. Review possible duplicates before summing.');
    if (!ledger.length) gaps.push('No documented operands.');
    if (uncertainTimeExcluded) gaps.push('Some otherwise matching records lack a comparable timestamp.');
    if (
      ledger.some(
        (x) =>
          !Number.isFinite(x.quantity?.value) || !(x.quantity?.unit || x.quantity?.code) || x.quantity?.comparator
      )
    )
      gaps.push('Missing, censored or uncalibrated quantity.');
    if (
      new Set(ledger.map((x) => JSON.stringify([x.quantity?.system, x.quantity?.code, x.quantity?.unit]))).size > 1
    )
      gaps.push('Unit metadata differ.');
    if (new Set(ledger.map((x) => x.patient)).size > 1) gaps.push('Operands refer to different patients.');
    if (new Set(ledger.map((x) => x.source.ref + '#' + x.path)).size < ledger.length)
      gaps.push('Repeated operand.');
    if (ledger.some((x) => ['entered-in-error', 'cancelled', 'not-done', 'stopped'].includes(x.status)))
      gaps.push('Review excluded or stopped statuses.');
    if (!pair && ledger.some((x) => !x.concept)) gaps.push('Quantity concept is undocumented.');
    if (
      !pair &&
      new Set(ledger.map((x) => JSON.stringify([x.concept, x.path, x.status, x.source.ref.split('/')[0]]))).size > 1
    )
      gaps.push('Select a single concept, field, record type and status to sum.');
    if (operation === 'ratio' && ledger[1]?.quantity?.value === 0) gaps.push('Zero denominator.');
    if (!gaps.length) {
      const values = ledger.map((x) => x.quantity.value);
      if (operation === 'sum') result = values.reduce((s, v) => s + v, 0);
      if (operation === 'difference') result = values[0] - values[1];
      if (operation === 'ratio') result = values[0] / values[1];
      if (!Number.isFinite(result)) {
        gaps.push('Numeric overflow.');
        result = null;
      } else unit = operation === 'ratio' ? '1' : ledger[0].quantity.unit || ledger[0].quantity.code;
    }
  }
  return { result, unit, gaps, sharedIdentifiers };
}
