import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuration } from '../net/config.mjs';
test('deployment settings come from external config, env overrides it, invalid origins fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'express-config-'));
  const names = [
    'EXPRESS_CONFIG',
    'EXPRESS_RTS_URL',
    'EXPRESS_CTS_URL',
    'EXPRESS_WEB_ORIGIN',
    'EXPRESS_CA_FILE',
    'EXPRESS_PLATFORM_PACKAGE_ID',
  ];
  const prior = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  try {
    for (const n of names) delete process.env[n];
    process.env.EXPRESS_CONFIG = join(dir, 'config.json');
    assert.equal(configuration().cts, undefined);
    assert.equal(configuration().platformPackageId, 'ru.perspective.onyx');
    writeFileSync(
      process.env.EXPRESS_CONFIG,
      JSON.stringify({
        cts: 'https://cts.example.test',
        rts: 'https://rts.example.test',
        platformPackageId: 'test.custom.client',
      }),
    );
    assert.equal(configuration().cts, 'https://cts.example.test');
    assert.equal(configuration().platformPackageId, 'test.custom.client');
    process.env.EXPRESS_PLATFORM_PACKAGE_ID = 'test.override.client';
    assert.equal(configuration().platformPackageId, 'test.override.client');
    process.env.EXPRESS_PLATFORM_PACKAGE_ID = ' ';
    assert.throws(() => configuration());
    delete process.env.EXPRESS_PLATFORM_PACKAGE_ID;
    process.env.EXPRESS_CTS_URL = 'https://other.example.test';
    assert.equal(configuration().cts, 'https://other.example.test');
    process.env.EXPRESS_CTS_URL = 'http://insecure.example.test';
    assert.throws(() => configuration());
  } finally {
    for (const n of names)
      if (prior[n] === undefined) delete process.env[n];
      else process.env[n] = prior[n];
    rmSync(dir, { recursive: true, force: true });
  }
});
