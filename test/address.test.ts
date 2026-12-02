import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayAddress, isAgentAddress, redactUrlText, resolveAddress } from '../src/shared/address';

const search = (text: string): string => 'https://www.google.com/search?q=' + encodeURIComponent(text);

void test('opens what looks like an address', () => {
  assert.equal(resolveAddress('example.com'), 'https://example.com/');
  assert.equal(resolveAddress('  example.com/a?b=c#d  '), 'https://example.com/a?b=c#d');
  assert.equal(resolveAddress('sub.example.co.uk:8443/path'), 'https://sub.example.co.uk:8443/path');
  assert.equal(resolveAddress('https://example.com/a%20b'), 'https://example.com/a%20b');
  assert.equal(resolveAddress('http://example.com'), 'http://example.com/');
  assert.equal(resolveAddress('devbox:3000/status'), 'https://devbox:3000/status');
  assert.equal(resolveAddress('about:blank'), 'about:blank');
  assert.equal(resolveAddress('file:///tmp/report.html'), 'file:///tmp/report.html');
  assert.equal(
    resolveAddress('https://example.com/team report?key=private#section'),
    'https://example.com/team%20report?key=private#section',
  );
  assert.equal(resolveAddress('file:///tmp/team report.html'), 'file:///tmp/team%20report.html');
  assert.equal(resolveAddress('https://bad host/private'), undefined);
});

void test('uses plain http for this computer and the local network, and https for other numbered hosts', () => {
  assert.equal(resolveAddress('localhost'), 'http://localhost/');
  assert.equal(resolveAddress('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(resolveAddress('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(resolveAddress('[::1]:9000/x'), 'http://[::1]:9000/x');
  for (const router of [
    '192.168.0.1',
    '10.0.0.5:8123',
    '172.16.4.2/admin',
    '169.254.1.1',
    '100.64.0.1',
    '100.127.255.254:8080',
    '[fd12:3456::1]',
    '[fe80::1]',
  ]) {
    assert.match(resolveAddress(router) ?? '', /^http:\/\//, router);
  }
  for (const nearby of ['172.32.0.1', '11.0.0.1', '192.169.0.1', '100.63.0.1', '100.128.0.1']) {
    assert.match(resolveAddress(nearby) ?? '', /^https:\/\//, nearby);
  }
  assert.equal(resolveAddress('[2001:db8::1]/status'), 'https://[2001:db8::1]/status');
});

void test('searches for everything else', () => {
  assert.equal(resolveAddress(''), undefined);
  assert.equal(resolveAddress('   '), undefined);
  assert.equal(resolveAddress('how tall is k2'), search('how tall is k2'));
  assert.equal(resolveAddress('browserclaw'), search('browserclaw'));
  assert.equal(resolveAddress('example.com is down'), search('example.com is down'));
  for (const question of ['site:example.org', 'javascript: how to sort an array', 'todo: // tidy up']) {
    assert.equal(resolveAddress(question), search(question), question);
  }
  for (const uri of [
    'mailto:me@example.org',
    'data:text/plain,a sample note',
    'javascript:alert(1)',
    'sample://db.example/team report',
    'fixture-user:fixture-secret@db.example',
  ]) {
    assert.equal(resolveAddress(uri), undefined, uri);
  }
  assert.equal(resolveAddress('999.999.999.999:99999'), undefined);
  assert.equal(resolveAddress('http://'), undefined);
  assert.equal(resolveAddress('devbox:99999'), undefined);
});

void test('limits inspectable agent documents to web pages and the empty page', () => {
  for (const address of ['https://example.com/', 'HTTP://localhost:8000', 'about:blank']) {
    assert.ok(isAgentAddress(address), address);
  }
  for (const address of [
    'not an address',
    'about:settings',
    'file:///tmp/report.html',
    'browserclaw://app/',
    'chrome-extension://id/page.html',
  ]) {
    assert.equal(isAgentAddress(address), false, address);
  }
});

void test('browser labels redact parsed userinfo and URL-shaped text while preserving ordinary addresses', () => {
  assert.equal(displayAddress('https://sample:p%40ss@example.test/a?q=1#b'), 'https://example.test/a?q=1#b');
  assert.equal(displayAddress('https://sample@example.test/'), 'https://example.test/');
  assert.equal(displayAddress('https:/sample:two words@example.test/'), 'https://example.test/');
  assert.equal(displayAddress('https://example.test/u@site?q=x@y'), 'https://example.test/u@site?q=x@y');
  assert.equal(displayAddress('https://user:fixture@'), 'https://');
  assert.equal(redactUrlText('Report (https://sample:fixture@example.test/a)'), 'Report (https://example.test/a)');
});

void test('redacts browser-accepted userinfo in URL tokens without changing surrounding title text', () => {
  for (const prefix of ['HTTP:', 'https:/', 'http:\\', 'https:/\\', 'https:////']) {
    assert.equal(
      redactUrlText(`Inbox (${prefix}sample:two%20words@team@example.test:8080/a@b?q=x@y) — mail me@example.test`),
      `Inbox (${prefix}example.test:8080/a@b?q=x@y) — mail me@example.test`,
    );
  }
  assert.equal(
    redactUrlText('See https://example.test and ask me@example.test about https:/sample@other.test'),
    'See https://example.test and ask me@example.test about https:/other.test',
  );
  assert.equal(
    redactUrlText('Issue https://one.test,https:/sample@two.test'),
    'Issue https://one.test,https:/two.test',
  );
});
