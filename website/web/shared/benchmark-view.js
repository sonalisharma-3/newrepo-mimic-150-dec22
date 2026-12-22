export function chartTime(branch, wall = Date.now()) {
  const stamp = /^(?:hcua|pb|sim)-v\d+-(?:an|gui)-[\w-]+-at(\d{12,13})$/.exec(String(branch || ''));
  return stamp ? Number(stamp[1]) : wall;
}

export async function findPatients(search, query) {
  const raw = query.trim();
  const id = raw.replace(/^Patient\//i, '');
  const explicit = raw !== id;
  const matches = explicit ? [] : await search('Patient', {identifier: raw.toUpperCase()});
  if (/^[a-z\d.-]{1,64}$/i.test(id)) {
    const rows = await search('Patient', {_id: id});
    for (const patient of rows) {
      if (patient.id === id && !matches.some(m => m.id === id)) matches.push(patient);
    }
  }
  return matches;
}
