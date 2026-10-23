import { SelectionError } from './chat-selection.mjs';

// Russian names often alternate е/ё; whitespace and case are not identity signals.
const normalize = (value) =>
  value.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function nonempty(input) {
  if (!normalize(input)) throw new SelectionError('EMPTY_PROFILE_SELECTOR', { input });
}

function catalogue(store) {
  return store.db
    .prepare(
      "SELECT id,json_extract(json,'$.name') name FROM entities WHERE kind='profile' ORDER BY id",
    )
    .all();
}

export function findProfiles(store, input, limit, offset) {
  nonempty(input);
  const needle = normalize(input);
  // Filter the complete lightweight catalogue before pagination, never just one page.
  return catalogue(store)
    .filter((row) => row.id === input || normalize(row.name ?? '').includes(needle))
    .slice(offset, offset + limit)
    .map(({ id }) => ({ id, ...store.getEntity('profile', id) }));
}

export function resolveProfile(store, input) {
  nonempty(input);
  const direct = store.getEntity('profile', input);
  if (direct || uuid.test(input))
    return { input, id: input, name: direct?.data.name ?? null, matchedBy: 'id' };
  const rows = catalogue(store);
  const needle = normalize(input);
  let matches = rows.filter((row) => normalize(row.name ?? '') === needle);
  let matchedBy = 'exact';
  if (!matches.length) {
    matches = rows.filter((row) => normalize(row.name ?? '').includes(needle));
    matchedBy = 'substring';
  }
  if (matches.length !== 1)
    throw new SelectionError(matches.length ? 'AMBIGUOUS_PROFILE' : 'PROFILE_NOT_FOUND', {
      input,
      candidates: matches.slice(0, 20),
      total: matches.length,
      truncated: matches.length > 20,
    });
  return { input, ...matches[0], matchedBy };
}
