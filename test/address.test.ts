import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveAddress } from '../src/shared/address';

const search = (text: string): string => 'https://www.google.com/search?q=' + encodeURIComponent(text);

void test('opens what looks like an address', () => {
  assert.equal(resolveAddress('example.com'), 'https://example.com/');
  assert.equal(resolveAddress('  example.com/a?b=c#d  '), 'https://example.com/a?b=c#d');
  assert.equal(resolveAddress('sub.example.co.uk:8443/path'), 'https://sub.example.co.uk:8443/path');
  assert.equal(resolveAddress('https://example.com/a b'.replace(' ', '%20')), 'https://example.com/a%20b');
  assert.equal(resolveAddress('http://example.com'), 'http://example.com/');
  assert.equal(resolveAddress('devbox:3000/status'), 'https://devbox:3000/status');
  assert.equal(resolveAddress('about:blank'), 'about:blank');
  assert.equal(resolveAddress('file:///tmp/report.html'), 'file:///tmp/report.html');
});

void test('uses plain http for this computer and for numbered hosts', () => {
  assert.equal(resolveAddress('localhost'), 'http://localhost/');
  assert.equal(resolveAddress('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(resolveAddress('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(resolveAddress('[::1]:9000/x'), 'http://[::1]:9000/x');
});

void test('searches for everything else', () => {
  assert.equal(resolveAddress(''), undefined);
  assert.equal(resolveAddress('   '), undefined);
  assert.equal(resolveAddress('how tall is k2'), search('how tall is k2'));
  assert.equal(resolveAddress('keela'), search('keela'));
  assert.equal(resolveAddress('example.com is down'), search('example.com is down'));
  assert.equal(resolveAddress('javascript:alert(1)'), search('javascript:alert(1)'));
  assert.equal(resolveAddress('data:text/html,<p>'), search('data:text/html,<p>'));
  assert.equal(resolveAddress('999.999.999.999:99999'), search('999.999.999.999:99999'));
  assert.equal(resolveAddress('http://'), search('http://'));
  assert.equal(resolveAddress('devbox:99999'), search('devbox:99999'));
});
