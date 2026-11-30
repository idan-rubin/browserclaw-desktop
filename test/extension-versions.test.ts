import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNewer, offeredVersion } from '../src/main/extension-versions';

const ID = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
const OTHER = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const reply = (apps: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">${apps}</gupdate>`;
const offer = (id: string, version: string): string =>
  `<app appid="${id}" cohort="1::" status="ok"><updatecheck _esbAllowlist="true" codebase="https://example.org/${id}_9_9_9.crx" size="917" status="ok" version="${version}"/></app>`;

void test('orders extension versions by their numbers', () => {
  assert.equal(isNewer('2026.1124.1811', '2026.1110.1551'), true);
  assert.equal(isNewer('1.10', '1.9'), true);
  assert.equal(isNewer('1.0.1', '1.0'), true);
  assert.equal(isNewer('2', '1.9.9.9'), true);
  assert.equal(isNewer('1.0', '1.0.0'), false);
  assert.equal(isNewer('1.9', '1.10'), false);
  assert.equal(isNewer('1.0', '1.0.1'), false);
  assert.equal(isNewer('odd', '0'), false);
});

void test('reads the version the store offers for one extension', () => {
  assert.equal(offeredVersion(reply(offer(ID, '2026.1124.1811')), ID), '2026.1124.1811');
  assert.equal(offeredVersion(reply(offer(OTHER, '7.0') + offer(ID, '3.1')), ID), '3.1');
  assert.equal(offeredVersion(reply(offer(OTHER, '7.0')), ID), undefined);
  assert.equal(
    offeredVersion(reply(`<app appid="${ID}" status="ok"><updatecheck status="noupdate"/></app>`), ID),
    undefined,
  );
  assert.equal(
    offeredVersion(reply(`<app appid="${ID}" status="ok"><updatecheck status="ok" version="1.0 beta"/></app>`), ID),
    undefined,
  );
  assert.equal(offeredVersion(reply(`<app appid="${ID}" status="error-unknownApplication"/>`), ID), undefined);
  assert.equal(offeredVersion('', ID), undefined);
});
