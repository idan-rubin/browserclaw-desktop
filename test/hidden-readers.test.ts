import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiddenReaderOn, hiddenReaderOpened } from '../src/main/hidden-readers';

void test('a hidden reader covers its whole site until every reader on it has closed', () => {
  assert.equal(hiddenReaderOn('https://site.example/inbox'), false);
  const first = hiddenReaderOpened('https://site.example/report');
  const second = hiddenReaderOpened('https://site.example/other');
  assert.equal(hiddenReaderOn('https://site.example/inbox'), true);
  assert.equal(hiddenReaderOn('https://site.example'), true);
  first();
  first();
  assert.equal(hiddenReaderOn('https://site.example/inbox'), true, 'Closing one reader twice must not release two.');
  second();
  assert.equal(hiddenReaderOn('https://site.example/inbox'), false);
});

void test('a check is refused when either the asking frame or the page embedding it has a hidden reader', () => {
  const close = hiddenReaderOpened('https://site.example/report');
  try {
    assert.equal(hiddenReaderOn('https://frame.example', 'https://site.example'), true);
    assert.equal(hiddenReaderOn('https://site.example', undefined), true);
    assert.equal(hiddenReaderOn('https://frame.example', 'https://top.example'), false);
    assert.equal(hiddenReaderOn('http://site.example'), false, 'Another scheme is another site.');
    assert.equal(hiddenReaderOn('https://site.example:8443'), false, 'Another port is another site.');
    assert.equal(hiddenReaderOn('not an address', undefined), false);
    assert.equal(hiddenReaderOn(), false);
  } finally {
    close();
  }
});
