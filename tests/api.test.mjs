import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createAPI } from '../api.mjs';
import { ExpressClient, validateRequest } from '../client.mjs';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';

async function withAPI(client, fn, options = {}) {
  const token = 't'.repeat(64),
    server = createAPI({ client, token, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    await fn(call, base);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test(
  'HTTP auth, origin checks, path restrictions and validation happen before CLI execution',
  { timeout: 10000 },
  async () => {
    let calls = 0;
    await withAPI(
      {
        request: async () => {
          calls++;
          return { result: {} };
        },
      },
      async (call) => {
        assert.equal(
          (await call('/health', undefined, { Authorization: 'Bearer wrong' })).status,
          401,
        );
        assert.equal(
          (await call('/health', undefined, { Origin: 'https://example.test' })).status,
          403,
        );
        assert.equal((await call('/health')).body.ok, true);
        for (const request of [
          { command: ['auth', 'login'], options: { 'qr-file': '/tmp/code' } },
          { command: ['messages'], options: { db: '/private/file' } },
          { command: ['export', '/tmp/file'] },
          { command: ['draft', 'create'], options: { chat: 'c', 'body-file': '/private/file' } },
          { command: ['messages', 'extra'] },
          { command: ['messages'], options: { limit: {} } },
          { command: ['messages'], options: { format: 'jsonl' } },
        ])
          assert.equal((await call('/v1/commands', request)).status, 400);
        assert.equal(calls, 0);
        assert.equal(
          (await call('/v1/commands', { command: ['messages'], options: { limit: 5 } })).status,
          200,
        );
        assert.equal(calls, 1);
        assert.equal((await call('/missing')).status, 404);
      },
    );
  },
);

test(
  'HTTP draft routes preserve approval hash and uncertainty without automatic retries',
  { timeout: 10000 },
  async () => {
    const calls = [];
    const client = {
      createDraft: async (data) => ({ result: { id: 'draft-id', ...data } }),
      request: async (command, options) => {
        calls.push({ command, options });
        if (command[1] === 'send') return { error: 'OUTBOX_DELIVERY_UNCERTAIN' };
        return { result: { status: command[1] } };
      },
    };
    await withAPI(client, async (call) => {
      const d = await call('/v1/drafts', { action: 'delete', chatId: 'c', targetId: 'm' });
      assert.equal(d.body.result.targetId, 'm');
      await call('/v1/drafts/draft-id/approve', { hash: 'digest' });
      assert.deepEqual(calls.at(-1), {
        command: ['draft', 'approve'],
        options: { id: 'draft-id', hash: 'digest' },
      });
      const sent = await call('/v1/drafts/draft-id/send', {});
      assert.equal(sent.status, 409);
      assert.equal(calls.filter((c) => c.command[1] === 'send').length, 1);
      assert.equal((await call('/v1/drafts/draft-id/approve', { hash: 123 })).status, 400);
    });
  },
);

test(
  'real Node client and HTTP API create, inspect, approve and rewrite nothing during reads',
  { timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'express-sdk-')),
      key = randomBytes(32),
      vault = new Vault(key);
    const db = new Store(join(dir, 'history.sqlite'), { vault, account: 'test' });
    db.close();
    vault.destroy();
    await writeFile(join(dir, 'archive.key'), key, { mode: 0o600 });
    const client = new ExpressClient({
      db: join(dir, 'history.sqlite'),
      session: join(dir, 'session.json'),
      vaultKey: join(dir, 'archive.key'),
      config: join(dir, 'absent.json'),
      timeout: 5000,
    });
    try {
      await withAPI(client, async (call) => {
        for (const action of [
          'message',
          'edit',
          'delete',
          'thread',
          'reaction',
          'remove-reaction',
        ]) {
          const data = {
            action,
            chatId: 'c',
            ...(action === 'message' ? {} : { targetId: 'm' }),
            ...(['message', 'edit'].includes(action)
              ? { body: 'Synthetic text with $(literal) and `literal`' }
              : {}),
            ...(['reaction', 'remove-reaction'].includes(action) ? { emoji: '👍' } : {}),
          };
          const created = await call('/v1/drafts', data);
          assert.equal(created.status, 200, JSON.stringify(created.body));
          const d = created.body.result;
          assert.equal(d.action, action);
          const shown = await call(`/v1/drafts/${d.id}`);
          assert.equal(shown.body.result.hash, d.hash);
          const approved = await call(`/v1/drafts/${d.id}/approve`, { hash: d.hash });
          assert.equal(approved.body.result.status, 'approved');
          assert.equal((await call(`/v1/drafts/${d.id}`)).body.result.status, 'approved');
        }
        assert.equal(
          (await call('/v1/drafts', { action: 'edit', chatId: 'c', targetId: 'm' })).status,
          422,
        );
      });
      assert.throws(() => validateRequest(['messages'], { session: 'elsewhere' }), {
        code: 'API_OPTION_NOT_ALLOWED',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('oversized HTTP body is rejected before executing a command', { timeout: 10000 }, async () => {
  let calls = 0;
  await withAPI(
    {
      request: async () => {
        calls++;
        return {};
      },
    },
    async (call) => {
      const response = await call('/v1/commands', {
        command: ['messages'],
        options: { chat: 'x'.repeat(100) },
      });
      assert.equal(response.status, 413);
      assert.equal(calls, 0);
    },
    { maxBytes: 64 },
  );
});

test(
  'concurrent command capacity is bounded without retrying rejected requests',
  { timeout: 10000 },
  async () => {
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    let calls = 0;
    await withAPI(
      {
        request: async () => {
          calls++;
          started.resolve();
          await release.promise;
          return { result: {} };
        },
      },
      async (call) => {
        const first = call('/v1/commands', { command: ['status'] });
        try {
          await started.promise;
          assert.equal((await call('/v1/commands', { command: ['status'] })).status, 503);
          assert.equal(calls, 1);
        } finally {
          release.resolve();
          await first;
        }
      },
      { maxConcurrent: 1 },
    );
  },
);
