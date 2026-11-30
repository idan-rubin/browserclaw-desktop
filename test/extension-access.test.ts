import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeAccess, message, messageName } from '../src/main/extension-access';

const EVERYWHERE = 'It can read and change your data on all websites.';
const NOTHING = 'It asks for no access to websites or browser features.';

void test('says an extension reaches every site however it asks for that', () => {
  assert.equal(describeAccess({ host_permissions: ['<all_urls>'] }), EVERYWHERE);
  assert.equal(describeAccess({ host_permissions: ['*://*/*'] }), EVERYWHERE);
  assert.equal(describeAccess({ optional_host_permissions: ['https://*/*'] }), EVERYWHERE);
  assert.equal(describeAccess({ permissions: ['http://*/*'] }), EVERYWHERE);
  assert.equal(describeAccess({ content_scripts: [{ matches: ['<all_urls>'], js: ['page.js'] }] }), EVERYWHERE);
  assert.equal(
    describeAccess({ host_permissions: ['https://example.org/*'], content_scripts: [{}, { matches: ['*://*/*'] }] }),
    EVERYWHERE,
  );
});

void test('names the sites an extension is limited to', () => {
  assert.equal(
    describeAccess({
      host_permissions: ['https://mail.example.org/*', '*://*.example.com/*'],
      content_scripts: [{ matches: ['https://mail.example.org/inbox/*', 'https://docs.example.net/*'] }],
    }),
    'It can read and change your data on: mail.example.org, *.example.com, docs.example.net.',
  );
  assert.equal(
    describeAccess({ host_permissions: ['somewhere odd'] }),
    'It can read and change your data on: somewhere odd.',
  );
  const many = Array.from({ length: 9 }, (_, index) => `https://site${String(index)}.example/*`);
  assert.equal(
    describeAccess({ host_permissions: many }),
    'It can read and change your data on: site0.example, site1.example, site2.example, site3.example, ' +
      'site4.example, site5.example and 3 more.',
  );
});

void test('lists the browser features an extension asks for, now or later', () => {
  assert.equal(
    describeAccess({ permissions: ['storage', 'tabs', 'storage'], optional_permissions: ['cookies', 7] }),
    'It asks for: storage, tabs, cookies.',
  );
  assert.equal(
    describeAccess({ permissions: ['scripting', 'file:///*'], host_permissions: ['<all_urls>'] }),
    `${EVERYWHERE}\nIt also asks for: scripting, file:///*.`,
  );
});

void test('says so when an extension asks for nothing', () => {
  assert.equal(describeAccess({}), NOTHING);
  assert.equal(describeAccess({ permissions: 'storage', content_scripts: 'everything' }), NOTHING);
  assert.equal(describeAccess(undefined), NOTHING);
  assert.equal(describeAccess(['<all_urls>']), NOTHING);
});

void test('finds an extension’s translated name', () => {
  assert.equal(messageName('__MSG_extName__'), 'extName');
  assert.equal(messageName('Plain Name'), undefined);
  assert.equal(messageName(undefined), undefined);

  const catalog = { EXTNAME: { message: 'Reader' }, empty: { message: '' }, odd: 'text' };
  assert.equal(message(catalog, 'extName'), 'Reader');
  assert.equal(message(catalog, 'empty'), undefined);
  assert.equal(message(catalog, 'odd'), undefined);
  assert.equal(message(catalog, 'missing'), undefined);
  assert.equal(message(undefined, 'extName'), undefined);
});
