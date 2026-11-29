import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultModel } from '../src/main/catalog';

void test('a run keeps its provider and model while the keychain is busy', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'browserclaw-settings-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const model = defaultModel('anthropic');
  writeFileSync(
    join(directory, 'settings.json'),
    JSON.stringify({ provider: 'anthropic', model, apiKeys: { anthropic: Buffer.from('fixture').toString('base64') } }),
  );

  const keychain = new EventEmitter();
  const decryption = once(keychain, 'unlock').then(() => ({ result: 'anthropic-fixture', shouldReEncrypt: false }));
  t.mock.module('electron', {
    namedExports: {
      app: { getPath: () => directory },
      safeStorage: {
        isAsyncEncryptionAvailable: () => Promise.resolve(true),
        decryptStringAsync: () => decryption,
      },
    },
  });
  const { SettingsStore } = await import('../src/main/settings.js');
  const settings = new SettingsStore();
  const pendingRun = settings.getLlmConfig();
  await settings.update({ provider: 'openai', model: defaultModel('openai') });
  keychain.emit('unlock');

  assert.deepEqual(await pendingRun, { provider: 'anthropic', model, api_key: 'anthropic-fixture' });
  assert.equal(await settings.getLlmConfig(), null);
});
