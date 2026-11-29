import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writePrivateFile } from '../src/main/private-file';

void test('writes a file only its owner can read, replacing it in one step', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-private-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const folder = join(dir, 'data');
  const file = join(folder, 'secret.json');
  writePrivateFile(file, 'first');
  writePrivateFile(file, 'second');
  assert.equal(readFileSync(file, 'utf8'), 'second');
  assert.deepEqual(readdirSync(folder), ['secret.json']);
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
  }
});

void test('leaves nothing behind when the file cannot be put in place', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-private-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const taken = join(dir, 'taken');
  writePrivateFile(join(taken, 'inside'), 'occupied');
  assert.throws(() => {
    writePrivateFile(taken, 'cannot replace a folder');
  });
  assert.deepEqual(readdirSync(dir), ['taken']);
});
