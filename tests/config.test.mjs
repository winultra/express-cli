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
    'EXPRESS_USER_AGENT',
    'EXPRESS_APP_VERSION',
    'EXPRESS_PLATFORM_PACKAGE_ID',
  ];
  const prior = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  try {
    for (const n of names) delete process.env[n];
    process.env.EXPRESS_CONFIG = join(dir, 'config.json');
    assert.equal(configuration().cts, undefined);
    assert.equal(configuration().userAgent, 'ExpressCLI/0.2.0');
    assert.equal(configuration().platformPackageId, 'ru.perspective.onyx');
    writeFileSync(
      process.env.EXPRESS_CONFIG,
      JSON.stringify({
        cts: 'https://cts.example.test',
        rts: 'https://rts.example.test',
        platformPackageId: 'test.custom.client',
        userAgent: 'TestClient/1.0',
        appVersion: '3.70.53',
      }),
    );
    assert.equal(configuration().cts, 'https://cts.example.test');
    assert.equal(configuration().platformPackageId, 'test.custom.client');
    assert.equal(configuration().userAgent, 'TestClient/1.0');
    assert.equal(configuration().appVersion, '3.70.53');
    process.env.EXPRESS_APP_VERSION = '3.76.75';
    assert.equal(configuration().appVersion, '3.76.75');
    process.env.EXPRESS_APP_VERSION = 'invalid';
    assert.throws(() => configuration(), { code: 'INVALID_CONFIG' });
    delete process.env.EXPRESS_APP_VERSION;
    process.env.EXPRESS_USER_AGENT = 'Mozilla/5.0';
    assert.equal(configuration().userAgent, 'Mozilla/5.0');
    for (const invalid of ['', ' ', 'bad\r\nHeader: value']) {
      process.env.EXPRESS_USER_AGENT = invalid;
      assert.throws(() => configuration(), { code: 'INVALID_CONFIG' });
    }
    delete process.env.EXPRESS_USER_AGENT;
    const base = { cts: 'https://cts.example.test', rts: 'https://rts.example.test' };
    writeFileSync(
      process.env.EXPRESS_CONFIG,
      JSON.stringify({
        ...base,
        authDevice: {
          device: 'Test browser',
          deviceSoftware: 'Test OS',
          manufacturer: 'Test vendor',
          platform: 'web',
        },
      }),
    );
    assert.equal(configuration().authDevice.device, 'Test browser');
    for (const authDevice of [
      [],
      'browser',
      { token: 'secret' },
      { platform: 'mobile' },
      { manufacturer: ' ' },
      { device: 'bad\nlabel' },
    ]) {
      writeFileSync(process.env.EXPRESS_CONFIG, JSON.stringify({ ...base, authDevice }));
      assert.throws(() => configuration(), { code: 'INVALID_CONFIG' });
    }
    writeFileSync(process.env.EXPRESS_CONFIG, JSON.stringify(base));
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
