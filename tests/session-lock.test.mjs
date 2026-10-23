import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { lockSession } from '../net/session.mjs';

async function temporary(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'express-session-lock-'));
  try {
    await fn(join(dir, 'session.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  'default session wait acquires only after another process releases its lock',
  { timeout: 5000 },
  () =>
    temporary(async (file) => {
      const moduleUrl = new URL('../net/session.mjs', import.meta.url).href;
      const source = `import {lockSession} from ${JSON.stringify(moduleUrl)};const release=await lockSession(process.argv[1]);console.log('locked');process.stdin.once('data',async()=>{await release();process.exit(0)});`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', source, file], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const exited = once(child, 'exit');
      let release;
      try {
        assert.equal(String((await once(child.stdout, 'data'))[0]).trim(), 'locked');
        let acquired = false;
        const waiting = lockSession(file, { pollMs: 10 }).then((value) => {
          acquired = true;
          return value;
        });
        await delay(60);
        assert.equal(acquired, false, 'must not overlap the owner');
        child.stdin.end('release\n');
        release = await waiting;
        assert.equal(acquired, true);
        assert.equal((await exited)[0], 0);
        assert.equal(JSON.parse(await readFile(file + '.lock', 'utf8')).pid, process.pid);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        await release?.();
      }
    }),
);

test('busy timeout preserves the existing owner lock', () =>
  temporary(async (file) => {
    const release = await lockSession(file);
    try {
      const original = await readFile(file + '.lock', 'utf8');
      await assert.rejects(lockSession(file, { timeoutMs: 60, pollMs: 10 }), {
        code: 'SESSION_BUSY',
      });
      assert.equal(await readFile(file + '.lock', 'utf8'), original);
    } finally {
      await release();
    }
  }));

test('cancelling a waiting command leaves the owner lock intact', () =>
  temporary(async (file) => {
    const release = await lockSession(file);
    const controller = new AbortController();
    try {
      const original = await readFile(file + '.lock', 'utf8');
      const rejected = assert.rejects(lockSession(file, { signal: controller.signal }), {
        code: 'CANCELLED',
      });
      await delay(20);
      controller.abort();
      await rejected;
      assert.equal(await readFile(file + '.lock', 'utf8'), original);
    } finally {
      await release();
    }
    await (
      await lockSession(file, { timeoutMs: 0 })
    )();
  }));
