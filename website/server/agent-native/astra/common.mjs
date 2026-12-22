import { createHash } from 'node:crypto';
import { HttpError } from '../../lib/http.mjs';

export function requireThat(test, message, status = 400) {
  if (!test) throw new HttpError(status, message);
}

export const refPattern = '^([A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$';
export const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : plain(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])])
        )
      : v;
export const digest = (v) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(v)))
    .digest('hex');

export function atPath(value, path) {
  if (path === '') return value;
  for (const step of path.slice(1).split('/')) {
    const key = step.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

export function page(rows, offset = 0, limit = 20) {
  const items = rows.slice(offset, offset + limit);
  return {
    total: rows.length,
    offset,
    returned: items.length,
    nextOffset: offset + items.length < rows.length ? offset + items.length : null,
    items,
  };
}

export function brief(value) {
  if (typeof value === 'string' && value.length > 640)
    return { preview: value.slice(0, 640), characters: value.length, truncated: true };
  if (value && typeof value === 'object' && JSON.stringify(value).length > 1800) {
    return Array.isArray(value)
      ? { length: value.length, expand: 'Select this array by JSON pointer.' }
      : { keys: Object.keys(value), expand: 'Select individual fields by JSON pointer.' };
  }
  return value;
}

export function project(body, path, offset = 0, limit = 20) {
  const v = atPath(body, path);
  if (v == null || v === '') return { path, state: 'not documented', value: v ?? null };
  if (Array.isArray(v)) {
    const window = page(v, offset, limit);
    return { path, ...window, items: window.items.map(brief) };
  }
  if (plain(v))
    return {
      path,
      ...page(
        Object.entries(v).map(([key, value]) => ({ key, value: brief(value) })),
        offset,
        limit
      ),
    };
  if (typeof v === 'string') {
    const width = limit * 128;
    const value = v.slice(offset, offset + width);
    return {
      path,
      value,
      characters: v.length,
      offset,
      nextOffset: offset + value.length < v.length ? offset + value.length : null,
    };
  }
  return { path, value: v };
}

export function source(resource, ctx) {
  const ref = resource.resourceType + '/' + resource.id;
  const params = new URLSearchParams({ _branch: ctx.branch });
  const asOf = ctx.asOf || resource.meta?.lastUpdated;
  if (asOf) params.set('_asOf', asOf);
  return { ref, version: resource.meta?.versionId ?? null, href: '/fhir/R4/' + ref + '?' + params };
}

const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i;
export function epoch(s) {
  if (!instant.test(s)) return NaN;
  const day = s.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(s);
}
export function timestamp(s) {
  requireThat(Number.isFinite(epoch(s)), 'Use a full timestamp with an explicit UTC offset.');
  return new Date(epoch(s)).toISOString();
}
