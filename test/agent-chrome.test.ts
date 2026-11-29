import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { findChrome, launchAgentChrome } from '../src/main/agent-chrome';
import { eventually } from './eventually';

// Stands in for the Chrome binary. Its file name selects how it misbehaves.
const FAKE_CHROME = `
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const behaviour = process.argv[1].split('-').pop();
const profile = process.argv.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
const publish = (text) => writeFileSync(join(profile, 'DevToolsActivePort'), text);
writeFileSync(join(profile, 'launch.json'), JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
if (behaviour === 'exits') process.exit(0);
if (behaviour === 'stubborn') process.on('SIGTERM', () => writeFileSync(join(profile, 'asked-to-stop'), ''));
if (behaviour === 'garbled') publish('45');
if (behaviour !== 'silent') setTimeout(() => publish('45678\\n/devtools/browser/8f1c-browser'), 100);
setInterval(() => undefined, 1000);
`;

function fixture(t: TestContext, behaviour: string): { executable: string; profile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-chrome-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const executable = join(dir, `chrome-${behaviour}`);
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_CHROME}`, { mode: 0o755 });
  return { executable, profile: join(dir, 'profile') };
}

function launched(profile: string): { pid: number; args: string[] } {
  return JSON.parse(readFileSync(join(profile, 'launch.json'), 'utf8')) as { pid: number; args: string[] };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

void test('launches Chrome on its own profile and reports the port it publishes', async (t) => {
  const { executable, profile } = fixture(t, 'ready');
  mkdirSync(profile);
  writeFileSync(join(profile, 'DevToolsActivePort'), '1\n/devtools/browser/left-by-an-earlier-run');
  const chrome = await launchAgentChrome({ executable, profile, extraArgs: ['--use-mock-keychain'] });
  assert.equal(chrome.port, 45678);
  const { pid, args } = launched(profile);
  assert.deepEqual(args, [
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    'about:blank',
  ]);
  assert.ok(alive(pid));
  await Promise.all([chrome.stop(), chrome.stop()]);
  await chrome.exited;
  assert.ok(!alive(pid));
});

void test('creates a private profile and waits for a complete port file', async (t) => {
  const { executable, profile } = fixture(t, 'garbled');
  const chrome = await launchAgentChrome({ executable, profile });
  t.after(() => chrome.stop());
  assert.equal(chrome.port, 45678);
  if (process.platform !== 'win32') assert.equal(statSync(profile).mode & 0o777, 0o700);
});

void test('reports when Chrome quits on its own', async (t) => {
  const { executable, profile } = fixture(t, 'ready');
  const chrome = await launchAgentChrome({ executable, profile });
  process.kill(launched(profile).pid, 'SIGTERM');
  await chrome.exited;
  await chrome.stop();
});

void test('fails when Chrome closes before it is ready', async (t) => {
  const { executable, profile } = fixture(t, 'exits');
  await assert.rejects(launchAgentChrome({ executable, profile }), /Chrome closed before the agent browser was ready/);
  await assert.rejects(
    launchAgentChrome({ executable: executable + '-missing', profile }),
    /Chrome closed before the agent browser was ready/,
  );
});

void test('stops a Chrome that never becomes ready', async (t) => {
  const { executable, profile } = fixture(t, 'silent');
  await assert.rejects(
    launchAgentChrome({ executable, profile, startupTimeoutMs: 400 }),
    /Chrome took too long to open the agent browser/,
  );
  assert.ok(!alive(launched(profile).pid));
});

void test('kills a Chrome that ignores the request to close', async (t) => {
  const { executable, profile } = fixture(t, 'stubborn');
  const chrome = await launchAgentChrome({ executable, profile, stopTimeoutMs: 300 });
  const { pid } = launched(profile);
  await chrome.stop();
  assert.ok(existsSync(join(profile, 'asked-to-stop')), 'Chrome must be asked to close before it is killed.');
  await eventually(() => !alive(pid), 'the stubborn Chrome is gone');
});

void test('finds the first installed Chrome', (t) => {
  const { executable } = fixture(t, 'ready');
  assert.equal(findChrome([executable + '-missing', executable]), executable);
  assert.throws(() => findChrome([executable + '-missing']), /Install Google Chrome/);
});
