import { ExpressError } from './net/errors.mjs';
import { readableChat } from './sync-scope.mjs';

const types = {
  personal: 'chat',
  group: 'group_chat',
  channel: 'channel',
  bot: 'botx',
  notes: 'notes',
};
const normalize = (value) => value.normalize('NFKC').trim().toLowerCase();
const list = (value) => {
  if (value === undefined) return [];
  const items = value.split(',').map((item) => item.trim());
  if (items.some((item) => !item)) throw new ExpressError('EMPTY_CHAT_SELECTOR');
  return items;
};

function catalogue(store) {
  return store.db
    .prepare(
      `
    SELECT kind,id,json_extract(json,'$.name') name,
      json_extract(json,'$.chat_type') chat_type,
      json_extract(json,'$.left') AS "left",
      json_extract(json,'$.parent_chat_id') parent_chat_id
    FROM entities WHERE kind IN ('chat','thread') ORDER BY kind,id
  `,
    )
    .all();
}

export class SelectionError extends ExpressError {
  constructor(code, details) {
    super(code);
    this.details = details;
  }
}

// Resolve once against the local catalogue: a refresh must never silently retarget a name.
export function resolveSelection(store, options) {
  const rows = catalogue(store);
  const resolve = (input) => {
    if (!input.trim()) throw new ExpressError('EMPTY_CHAT_SELECTOR');
    let matches = rows.filter((row) => row.id === input);
    let matchedBy = 'id';
    if (!matches.length) {
      matchedBy = 'exact';
      matches = rows.filter((row) => normalize(row.name ?? '') === normalize(input));
    }
    if (!matches.length) {
      matchedBy = 'substring';
      matches = rows.filter((row) => normalize(row.name ?? '').includes(normalize(input)));
    }
    if (matches.length !== 1)
      throw new SelectionError(matches.length ? 'AMBIGUOUS_CHAT' : 'CHAT_NOT_FOUND', {
        input,
        candidates: matches.slice(0, 20).map(({ id, name, kind, parent_chat_id }) => ({
          id,
          name: name ?? null,
          kind,
          ...(parent_chat_id ? { parentId: parent_chat_id } : {}),
        })),
        total: matches.length,
        truncated: matches.length > 20,
      });
    return { input, id: matches[0].id, name: matches[0].name ?? null, matchedBy };
  };
  const requestedTypes = list(options.types);
  for (const type of requestedTypes)
    if (!Object.hasOwn(types, type))
      throw new SelectionError('UNKNOWN_CHAT_TYPE', { input: type, allowed: Object.keys(types) });
  const inputs = [...(options.chat !== undefined ? [options.chat] : []), ...list(options.chats)];
  if (options.all && (inputs.length || requestedTypes.length))
    throw new ExpressError('CONFLICTING_CHAT_SELECTORS');
  return {
    matches: inputs.map(resolve),
    types: [...new Set(requestedTypes)],
    excluded: list(options.exclude).map(resolve),
    all: !inputs.length && !requestedTypes.length,
  };
}

// Types are evaluated again after catalogue refresh; explicit names stay pinned to IDs.
export function selectionIds(store, selection) {
  const rows = catalogue(store);
  const excluded = new Set(selection.excluded.map((match) => match.id));
  const selected = new Set(selection.matches.map((match) => match.id));
  for (const row of rows)
    if (
      row.kind === 'chat' &&
      readableChat(row) &&
      (selection.all || selection.types.some((type) => types[type] === row.chat_type))
    )
      selected.add(row.id);
  for (const row of rows)
    if (excluded.has(row.id) || excluded.has(row.parent_chat_id)) selected.delete(row.id);
  return [...selected];
}

export function selectionQuery(store, selection, { threads = false } = {}) {
  let chatIds = selection.all ? null : selectionIds(store, selection);
  const excludedIds = new Set(selection.excluded.map((match) => match.id));
  const parents = new Set(chatIds ?? []);
  for (const row of catalogue(store))
    if (row.kind === 'thread') {
      if (excludedIds.has(row.parent_chat_id)) excludedIds.add(row.id);
      if (threads && chatIds && parents.has(row.parent_chat_id)) chatIds.push(row.id);
    }
  if (chatIds) chatIds = [...new Set(chatIds)].filter((id) => !excludedIds.has(id));
  return { chatIds, excludedChatIds: [...excludedIds] };
}
