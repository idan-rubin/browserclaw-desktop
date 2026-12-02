import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from 'electron';
import { hiddenReaderOn, hiddenReaderOpened } from '../src/main/hidden-readers';

const personal = {} as unknown as Session;
const agent = {} as unknown as Session;

void test('a hidden reader covers its whole site until every reader on it has closed', () => {
  assert.equal(hiddenReaderOn(personal, 'https://site.example/inbox'), false);
  const first = hiddenReaderOpened(personal, 'https://site.example/report');
  const second = hiddenReaderOpened(personal, 'https://site.example/other');
  assert.equal(hiddenReaderOn(personal, 'https://site.example/inbox'), true);
  assert.equal(hiddenReaderOn(personal, 'https://site.example'), true);
  first();
  first();
  assert.equal(
    hiddenReaderOn(personal, 'https://site.example/inbox'),
    true,
    'Closing one reader twice must not release two.',
  );
  second();
  assert.equal(hiddenReaderOn(personal, 'https://site.example/inbox'), false);
});

void test('a check is refused when either the asking frame or the page embedding it has a hidden reader', () => {
  const close = hiddenReaderOpened(personal, 'https://site.example/report');
  try {
    assert.equal(hiddenReaderOn(personal, 'https://frame.example', 'https://site.example'), true);
    assert.equal(hiddenReaderOn(agent, 'https://frame.example', 'https://site.example'), false);
    assert.equal(hiddenReaderOn(agent, 'https://site.example', undefined), false);
    assert.equal(hiddenReaderOn(personal, 'https://site.example', undefined), true);
    assert.equal(hiddenReaderOn(personal, 'https://frame.example', 'https://top.example'), false);
    assert.equal(hiddenReaderOn(personal, 'http://site.example'), false, 'Another scheme is another site.');
    assert.equal(hiddenReaderOn(personal, 'https://site.example:8443'), false, 'Another port is another site.');
    assert.equal(hiddenReaderOn(personal, 'not an address', undefined), false);
    assert.equal(hiddenReaderOn(personal), false);
  } finally {
    close();
  }
});
