import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { resolveSelection, selectionIds, selectionQuery } from '../chat-selection.mjs';

function fixture(t) {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'fixture' });
  t.after(() => store.close());
  for (const [id, name, chat_type] of [
    ['a', 'Проект Альфа', 'group_chat'],
    ['b', 'Команда Бета', 'group_chat'],
    ['c', 'Иван', 'chat'],
    ['d', 'Иванов', 'chat'],
    ['e', 'a', 'channel'],
    ['f', 'Duplicate', 'group_chat'],
    ['g', 'Duplicate', 'group_chat'],
  ])
    store.entity('chat', id, { name, chat_type });
  store.entity('thread', 't', { name: 'Статус недели', parent_chat_id: 'a' });
  store.entity('chat', 'left', { name: 'Ушли', chat_type: 'chat', left: true });
  for (const id of ['a', 'b', 'c', 'd', 't'])
    store.putRecord(
      id,
      { event: { sync_id: id }, body: { body: 'needle' }, message: { at: 1000, text: 'needle' } },
      new Date().toISOString(),
    );
  store.reindex();
  return store;
}
test('resolution prioritizes ID, exact title, then unique normalized substring', (t) => {
  const s = fixture(t);
  for (const [input, id, matchedBy] of [
    ['a', 'a', 'id'],
    [' ИВАН ', 'c', 'exact'],
    ['АЛЬФА', 'a', 'substring'],
    ['Статус недели', 't', 'exact'],
  ]) {
    const plan = resolveSelection(s, { chat: input });
    assert.equal(plan.matches[0].id, id);
    assert.equal(plan.matches[0].matchedBy, matchedBy);
  }
});
test('ambiguous, missing, empty and unknown types fail explicitly', (t) => {
  const s = fixture(t);
  for (const input of ['Duplicate', 'Ива'])
    assert.throws(
      () => resolveSelection(s, { chat: input }),
      (e) =>
        e.code === 'AMBIGUOUS_CHAT' && e.details.total === 2 && e.details.candidates.length === 2,
    );
  assert.throws(() => resolveSelection(s, { chat: 'nothing' }), { code: 'CHAT_NOT_FOUND' });
  assert.throws(() => resolveSelection(s, { chats: 'a,' }), { code: 'EMPTY_CHAT_SELECTOR' });
  assert.throws(() => resolveSelection(s, { types: 'bogus' }), { code: 'UNKNOWN_CHAT_TYPE' });
});
test('types and named chats form a union; exclusions remove parents and explicit children', (t) => {
  const s = fixture(t);
  const plan = resolveSelection(s, {
    types: 'personal',
    chats: 'альфа,Команда Бета,t',
    exclude: 'альфа,Иванов',
  });
  assert.deepEqual(selectionIds(s, plan).sort(), ['b', 'c']);
  assert.deepEqual(
    s
      .query(selectionQuery(s, plan))
      .map((r) => r.chat_id)
      .sort(),
    ['b', 'c'],
  );
});
test('empty selection cannot expand to all; excluding a parent excludes its cached replies', (t) => {
  const s = fixture(t);
  const empty = resolveSelection(s, { types: 'bot' });
  assert.deepEqual(selectionIds(s, empty), []);
  assert.deepEqual(s.query(selectionQuery(s, empty)), []);
  const other = resolveSelection(s, { exclude: 'альфа' });
  assert.deepEqual(
    s
      .query(selectionQuery(s, other))
      .map((r) => r.chat_id)
      .sort(),
    ['b', 'c', 'd'],
  );
});
test('parent replies are opt-in; type selection sees new catalogue rows while names stay pinned', (t) => {
  const s = fixture(t);
  const plan = resolveSelection(s, { chat: 'альфа', types: 'personal' });
  s.entity('chat', 'new', { name: 'New person', chat_type: 'chat' });
  s.entity('chat', 'a', { name: 'Renamed', chat_type: 'group_chat' });
  assert.ok(selectionIds(s, plan).includes('new'));
  assert.ok(selectionIds(s, plan).includes('a'));
  assert.equal(
    s.query(selectionQuery(s, plan)).some((r) => r.chat_id === 't'),
    false,
  );
  assert.equal(
    s.query(selectionQuery(s, plan, { threads: true })).some((r) => r.chat_id === 't'),
    true,
  );
});
