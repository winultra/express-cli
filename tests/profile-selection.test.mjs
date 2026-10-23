import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { randomBytes } from 'node:crypto';
import { findProfiles, resolveProfile } from '../profile-selection.mjs';
import { validateInvocation } from '../cli-contract.mjs';
function fixture(t) {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  t.after(() => store.close());
  for (const [id, name] of [
    ['a', 'Иван Соловьёв'],
    ['b', 'Пётр Иванов'],
    ['c', 'Иван'],
    ['d', 'Иван Петров'],
  ])
    store.entity('profile', id, { name });
  return store;
}
test('profile resolution prefers IDs then exact names then unique normalized substrings', (t) => {
  const store = fixture(t);
  assert.equal(resolveProfile(store, 'a').matchedBy, 'id');
  assert.equal(resolveProfile(store, 'ИВАН').id, 'c');
  assert.equal(resolveProfile(store, '  соловьев ').id, 'a');
  assert.equal(resolveProfile(store, 'Иван   Соловьев').matchedBy, 'exact');
  assert.equal(resolveProfile(store, '00000000-0000-0000-0000-000000000001').matchedBy, 'id');
  assert.throws(
    () => resolveProfile(store, 'ив'),
    (e) => e.code === 'AMBIGUOUS_PROFILE' && e.details.total === 4,
  );
  assert.throws(() => resolveProfile(store, 'Absent'), { code: 'PROFILE_NOT_FOUND' });
  assert.throws(() => resolveProfile(store, '  '), { code: 'EMPTY_PROFILE_SELECTOR' });
});
test('profile search filters the whole catalogue before paging and keeps empty results empty', (t) => {
  const store = fixture(t);
  assert.deepEqual(
    findProfiles(store, 'ив', 2, 2).map((p) => p.id),
    ['c', 'd'],
  );
  assert.deepEqual(
    findProfiles(store, 'соловьев', 1, 0).map((p) => p.id),
    ['a'],
  );
  assert.deepEqual(findProfiles(store, 'Absent', 50, 0), []);
  assert.throws(() => findProfiles(store, '', 50, 0), { code: 'EMPTY_PROFILE_SELECTOR' });
  validateInvocation(['profiles', 'Иван'], { limit: '2' });
  assert.throws(() => validateInvocation(['profiles', 'Иван'], { id: 'a' }), {
    code: 'CONFLICTING_PROFILE_SELECTORS',
  });
});
