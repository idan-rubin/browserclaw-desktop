import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  asksForMore,
  describeIncrease,
  extensionLabel,
  identifyMenuItems,
  installAccessDetails,
  menuOwnerNames,
  message,
  messageName,
} from '../src/main/extension-access';

const BASE_ACCESS = 'It can open, navigate, and close personal tabs and windows.';
const EVERYWHERE = 'It can read and change your data on all websites.';
const NOTHING = '';
const describeAdditional = (manifest: unknown): string => {
  const [summary = ''] = installAccessDetails(manifest).split(BASE_ACCESS);
  return summary.trimEnd();
};

void test('says an extension reaches every site however it asks for that', () => {
  assert.equal(describeAdditional({ host_permissions: ['<all_urls>'] }), EVERYWHERE);
  assert.equal(describeAdditional({ host_permissions: ['*://*/*'] }), EVERYWHERE);
  assert.equal(describeAdditional({ optional_host_permissions: ['https://*/*'] }), EVERYWHERE);
  assert.equal(describeAdditional({ permissions: ['http://*/*'] }), EVERYWHERE);
  assert.equal(describeAdditional({ content_scripts: [{ matches: ['<all_urls>'], js: ['page.js'] }] }), EVERYWHERE);
  assert.equal(
    describeAdditional({
      host_permissions: ['https://example.org/*'],
      content_scripts: [{}, { matches: ['*://*/*'] }],
    }),
    EVERYWHERE,
  );
  assert.equal(describeAdditional({ host_permissions: ['*://*:*/*'] }), EVERYWHERE);
  assert.equal(describeAdditional({ content_scripts: [{ matches: ['https://*:443/*'] }] }), EVERYWHERE);
  const sevenSites = Array.from({ length: 7 }, (_, index) => `https://site${String(index)}.example/*`);
  assert.equal(describeAdditional({ host_permissions: [...sevenSites, 'https://*:8443/*'] }), EVERYWHERE);
});

void test('names the sites an extension is limited to', () => {
  assert.equal(
    describeAdditional({
      host_permissions: ['https://mail.example.org/*', '*://*.example.com/*'],
      content_scripts: [{ matches: ['https://mail.example.org/inbox/*', 'https://docs.example.net/*'] }],
    }),
    'It can read and change your data on: *.example.com, mail.example.org, docs.example.net.',
  );
  assert.equal(
    describeAdditional({ host_permissions: ['somewhere odd'] }),
    'It can read and change your data on: "somewhere odd".',
  );
  assert.equal(
    describeAdditional({
      host_permissions: ['http://localhost:*/*', 'http://[::1]:8080/*', 'https://example.org:8443/*'],
    }),
    'It can read and change your data on: localhost, [::1], example.org.',
  );
  const many = Array.from({ length: 9 }, (_, index) => `https://site${String(index)}.example/*`);
  assert.equal(
    describeAdditional({ host_permissions: [...many, '*://*.com/*', 'https://*.example.net:*/*'] }),
    'It can read and change your data on: *.com, *.example.net, site0.example, site1.example, site2.example, ' +
      'site3.example, site4.example, site5.example, site6.example, site7.example, site8.example.',
  );
});

void test('lists the browser features an extension asks for, now or later', () => {
  assert.equal(
    describeAdditional({ permissions: ['storage', 'tabs', 'storage'], optional_permissions: ['cookies', 7] }),
    'It asks for: storage, tabs, cookies.\n' +
      'Tab access reveals full addresses, titles, and icon URLs across all personal web tabs.\n' +
      'Cookie access can read and change cookies, including sign-in cookies, on sites the extension can access.',
  );
  assert.equal(
    describeAdditional({ permissions: ['scripting', 'file:///*'], host_permissions: ['<all_urls>'] }),
    `${EVERYWHERE}\nIt also asks for: scripting, file:///*.\nScripting can run code on sites the extension can access.`,
  );
});

void test('counts what an extension gains from the rest of its manifest', () => {
  const plain = {
    manifest_version: 3,
    name: 'Reader',
    version: '1.0',
    action: { default_popup: 'popup.html' },
    background: { service_worker: 'worker.js' },
    content_security_policy: { extension_pages: "script-src 'self'" },
    web_accessible_resources: [{ resources: ['page.js'], matches: ['<all_urls>'] }],
    devtools_page: '',
    externally_connectable: null,
  };
  assert.match(describeAdditional(plain), /expose page\.js to website <all_urls> at a stable address/);
  assert.match(describeAdditional({ ...plain, devtools_page: 'devtools.html' }), /developer tools/);
  assert.equal(
    describeAdditional({
      permissions: ['storage'],
      host_permissions: ['<all_urls>'],
      externally_connectable: { matches: ['https://*.example.com/*'], ids: ['aaaabbbbccccddddeeeeffffgggghhhh'] },
      chrome_url_overrides: { newtab: 'tab.html' },
    }),
    `${EVERYWHERE}\nIt also asks for: storage, messages from websites at *.example.com, ` +
      'messages from the extension aaaabbbbccccddddeeeeffffgggghhhh, chrome_url_overrides.',
  );
  assert.equal(describeAdditional({ externally_connectable: {} }), 'It asks for: externally_connectable.');
  assert.equal(
    describeAdditional({ externally_connectable: { matches: ['somewhere odd'] } }),
    'It asks for: messages from websites at "somewhere odd".',
  );

  const everywhere = { permissions: ['storage'], host_permissions: ['<all_urls>'] };
  assert.equal(asksForMore(everywhere, { ...everywhere, devtools_page: 'devtools.html' }), true);
  assert.equal(
    describeIncrease(everywhere, { ...everywhere, devtools_page: 'devtools.html' }),
    'It would also ask for: developer tools.',
  );
  assert.equal(asksForMore(everywhere, { ...everywhere, something_new: { enabled: true } }), true);
  assert.equal(asksForMore(everywhere, { ...everywhere, ...plain }), true);
  const listening = { externally_connectable: { matches: ['https://app.example.com/*'] } };
  assert.equal(asksForMore(listening, listening), false);
  assert.equal(
    describeIncrease(listening, { externally_connectable: { matches: ['https://*.example.net/*'] } }),
    'It would also ask for: messages from websites at https://*.example.net/*.',
  );
  const everyExtension = { externally_connectable: { ids: ['*'] } };
  assert.equal(
    describeIncrease(everyExtension, { externally_connectable: { ids: ['*'], matches: ['<all_urls>'] } }),
    'It would also ask for: messages from websites at <all_urls>.',
  );
});

void test('says so when an extension asks for nothing', () => {
  assert.equal(describeAdditional({}), NOTHING);
  assert.equal(describeAdditional({ permissions: 'storage', content_scripts: 'everything' }), NOTHING);
  assert.equal(describeAdditional(undefined), NOTHING);
  assert.equal(describeAdditional(['<all_urls>']), NOTHING);
});

void test('tells when a new version asks for more than the one in use', () => {
  const inUse = {
    permissions: ['storage'],
    optional_permissions: ['tabs'],
    host_permissions: ['https://mail.example.org/*'],
    content_scripts: [{ matches: ['https://docs.example.net/*'] }],
  };
  assert.equal(asksForMore(inUse, inUse), false);
  assert.equal(asksForMore(inUse, { permissions: ['tabs'], host_permissions: ['https://docs.example.net/*'] }), true);
  assert.equal(asksForMore(inUse, {}), false);
  assert.equal(asksForMore(inUse, { ...inUse, permissions: ['storage', 'cookies'] }), true);
  assert.equal(asksForMore(inUse, { ...inUse, optional_permissions: ['history'] }), true);
  assert.equal(asksForMore(inUse, { ...inUse, host_permissions: ['https://bank.example/*'] }), true);
  assert.equal(asksForMore(inUse, { ...inUse, content_scripts: [{ matches: ['<all_urls>'] }] }), true);
  assert.equal(asksForMore(inUse, { ...inUse, optional_host_permissions: ['https://*:443/*'] }), true);

  const everywhere = { permissions: ['storage'], host_permissions: ['<all_urls>'] };
  assert.equal(
    asksForMore(everywhere, { permissions: ['storage'], host_permissions: ['https://bank.example/*'] }),
    false,
  );
  assert.equal(
    asksForMore(everywhere, { permissions: ['storage', 'cookies'], host_permissions: ['<all_urls>'] }),
    true,
  );
  assert.equal(asksForMore(undefined, { permissions: ['storage'] }), true);
});

void test('says what a new version adds', () => {
  const inUse = { permissions: ['storage'], host_permissions: ['https://mail.example.org/*'] };
  assert.equal(describeIncrease(inUse, inUse), '');
  assert.equal(
    describeIncrease(inUse, { permissions: ['storage', 'cookies', 'history'], host_permissions: [] }),
    'It would also ask for: cookies, history.\n' +
      'Cookie access can read and change cookies, including sign-in cookies, on sites the extension can access.',
  );
  assert.equal(
    describeIncrease(inUse, {
      ...inUse,
      content_scripts: [{ matches: ['https://bank.example/*', '*://*.example.com/*'] }],
    }),
    'It would also ask for: content scripts on https://bank.example/* (all matching pages with default frame settings), ' +
      'content scripts on *://*.example.com/* (all matching pages with default frame settings).',
  );
  assert.equal(
    describeIncrease(inUse, { permissions: ['storage', 'tabs'], host_permissions: ['https://*:443/*'] }),
    'It would also ask for: tabs, required site access to https://*:443/*.\n' +
      'Tab access reveals full addresses, titles, and icon URLs across all personal web tabs.',
  );
});

void test('keeps original grant types, match patterns and frame restrictions when comparing updates', () => {
  const script = (matches: string[], settings = {}) => ({
    content_scripts: [{ matches, js: ['entry.js'], ...settings }],
  });
  const http = 'http://app.example/reports/*';
  const https = 'https://app.example/reports/*';
  const limited = script([http], { exclude_matches: ['http://app.example/reports/private/*'], all_frames: false });
  assert.equal(asksForMore(limited, script([http])), true);
  assert.equal(
    asksForMore(limited, { ...limited, content_scripts: [{ ...limited.content_scripts[0], js: ['new.js'] }] }),
    false,
  );
  assert.equal(asksForMore(script([http]), script([https])), true);
  assert.equal(asksForMore(script([https]), script(['https://app.example/*'])), true);
  assert.equal(asksForMore(script([https]), script([https], { all_frames: true })), true);
  assert.equal(asksForMore(script([https]), { host_permissions: [https] }), true);
  const stylesheet = { content_scripts: [{ matches: [https], css: ['page.css'] }] };
  assert.equal(asksForMore(stylesheet, stylesheet), false);
  assert.equal(asksForMore(stylesheet, script([https])), true);
  const oneSender = { externally_connectable: { ids: ['a'.repeat(32)] } };
  assert.equal(asksForMore({}, oneSender), false);
  assert.equal(asksForMore(oneSender, { externally_connectable: { ids: ['b'.repeat(32)] } }), true);
  assert.match(describeIncrease(oneSender, {}), /messages from all extensions/);
  assert.equal(asksForMore({ host_permissions: [https] }, script([https])), true);
  assert.equal(asksForMore({ optional_host_permissions: [https] }, { host_permissions: [https] }), true);
  assert.equal(asksForMore({ host_permissions: [https] }, { optional_host_permissions: [https] }), false);
  assert.equal(asksForMore({ permissions: ['<all_urls>'] }, { optional_permissions: [https] }), false);
  assert.equal(asksForMore({ permissions: [http] }, { permissions: ['optionalFeature'] }), true);
  assert.match(
    describeIncrease({}, { optional_permissions: ['history'], optional_host_permissions: [https] }),
    /optional history, optional site access/,
  );
  assert.equal(
    asksForMore({ externally_connectable: { matches: [http] } }, { externally_connectable: { matches: [https] } }),
    true,
  );
  assert.equal(
    asksForMore(
      { chrome_url_overrides: { history: 'history.html' } },
      { chrome_url_overrides: { newtab: 'tab.html' } },
    ),
    true,
  );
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

void test('states each permission once at installation and lists patterns that share a wording together', () => {
  const details = installAccessDetails({
    permissions: ['storage', 'tabs'],
    optional_permissions: ['cookies', 'history'],
    host_permissions: ['https://one.example/*', 'https://two.example/*'],
    optional_host_permissions: ['https://three.example/*'],
    content_scripts: [
      { matches: ['https://one.example/*', 'https://two.example/*'], js: ['a.js'], all_frames: true },
      { matches: ['https://two.example/*'], js: ['b.js'], all_frames: true },
      { matches: ['https://one.example/*'], css: ['a.css'] },
    ],
    web_accessible_resources: [{ resources: ['icon.png'], matches: ['https://one.example/*'], extension_ids: ['*'] }],
    externally_connectable: { matches: ['https://one.example/*'], ids: ['a'.repeat(32), 'b'.repeat(32)] },
    devtools_page: 'devtools.html',
    chrome_url_overrides: { newtab: 'tab.html' },
  });
  assert.deepEqual(details.split('\n'), [
    'It can read and change your data on: one.example, two.example, three.example.',
    'It also asks for: storage, tabs, cookies, history, messages from websites at one.example, ' +
      `messages from the extension ${'a'.repeat(32)}, messages from the extension ${'b'.repeat(32)}, ` +
      'developer tools, chrome_url_overrides, ' +
      'expose icon.png to website https://one.example/*, extension * at a stable address.',
    'Tab access reveals full addresses, titles, and icon URLs across all personal web tabs.',
    'Cookie access can read and change cookies, including sign-in cookies, on sites the extension can access.',
    BASE_ACCESS,
    'required site access to https://one.example/*, https://two.example/*',
    'optional cookies, history',
    'optional site access to https://three.example/*',
    'content scripts on https://one.example/*, https://two.example/* (all_frames = true)',
    'stylesheets on https://one.example/* (all matching pages with default frame settings)',
    'messages from websites at https://one.example/*',
  ]);
});

void test('keeps extension names on their own line in the native confirmation', () => {
  assert.equal(extensionLabel('Reader'), '"Reader"');
  assert.equal(extensionLabel('Old\u202ename\nnew'), '"Old name new"');
  assert.equal(extensionLabel('a'.repeat(80)), '"' + 'a'.repeat(72) + '…"');
  assert.equal(extensionLabel(''), '""');
});

void test('names each extension in the page menu, with its ID only when another extension has the same name', () => {
  const owners = menuOwnerNames([
    { id: 'a'.repeat(32), name: 'Grammarly' },
    { id: 'b'.repeat(32), name: 'Reader' },
    { id: 'c'.repeat(32), name: 'Reader\u202e' },
    { id: 'd'.repeat(32), name: '\n' },
  ]);
  assert.deepEqual(
    [...owners.values()],
    ['Grammarly', `Reader (${'b'.repeat(32)})`, `Reader (${'c'.repeat(32)})`, 'd'.repeat(32)],
  );
});

void test('labels rendered actions with their owners when names collide or imitate an ID', () => {
  const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)] as const;
  const label = 'Reader — Open — Note';
  const items = ids.map((id, index) => ({ id, label: index === 2 ? `${label} (${ids[0]})` : label }));
  assert.deepEqual(
    identifyMenuItems(items).map((item) => item.label),
    [`${label} (${ids[0]})`, `${label} (${ids[1]})`, `${label} (${ids[0]}) (${ids[2]})`],
  );
});

void test('explains permissions with reach beyond the requested host at install and update', () => {
  const original = { host_permissions: ['https://one.example/*'] };
  const next = { ...original, permissions: ['tabs'], optional_permissions: ['webNavigation', 'contextMenus'] };
  for (const text of [installAccessDetails(next), describeIncrease(original, next)]) {
    assert.match(text, /embedded-frame addresses as you browse across all personal web tabs/);
    assert.match(text, /selected text, and selected link on any personal web tab/);
  }
  const scoped = installAccessDetails({ ...original, permissions: ['activeTab', 'nativeMessaging'] });
  assert.match(scoped, /temporarily gives it access to the current site/);
  assert.match(scoped, /disables native messaging/);
});

void test('compares grouped files, recipients and URL lifetimes without repeating the permission text', () => {
  const sites = ['https://one.example/*', 'https://two.example/*'];
  const urls = (resources: string[], matches: string[], dynamic = false) => ({
    resources,
    matches,
    use_dynamic_url: dynamic,
  });
  const rules = (...groups: ReturnType<typeof urls>[]) => ({ web_accessible_resources: groups });
  const both = rules(urls(['icon.png', 'reader.js'], sites));
  const split = rules(urls(['icon.png'], sites), urls(['reader.js'], sites));
  assert.equal(asksForMore(split, both), false);
  assert.equal(asksForMore(both, split), false);
  assert.equal(
    asksForMore(rules(urls(['icon.png'], sites), urls(['reader.js'], ['https://one.example/*'])), both),
    true,
  );
  assert.equal(asksForMore(rules(urls(['icon.png', 'reader.js'], sites, true)), both), true);
  assert.equal(asksForMore(both, rules(urls(['*.png'], sites))), true);
  assert.equal(asksForMore(both, rules(urls([], sites), urls(['unused'], []))), false);
  const detail = installAccessDetails(both);
  for (const term of ['icon.png', 'reader.js', ...sites]) assert.equal(detail.split(term).length, 2);
  const files = Array.from({ length: 400 }, (_, i) => 'icons/' + String(i) + '.png');
  const recipients = Array.from({ length: 100 }, (_, i) => 'https://site' + String(i) + '.example/*');
  const standard = rules(urls(files, recipients));
  assert.equal(asksForMore(standard, standard), false);
  assert.ok(installAccessDetails(standard).length < 12_000);
  const splitLibrary = rules(urls(files.slice(0, 200), recipients), urls(files.slice(200), recipients));
  assert.equal(asksForMore(splitLibrary, standard), true);
  assert.match(describeIncrease(splitLibrary, standard), /expose icons\/0\.png/);
});

void test('keeps oversized permission reviews pending and refuses incomplete detail', () => {
  const long = { host_permissions: ['https://example.test/' + 'a'.repeat(18_000)] };
  assert.throws(() => installAccessDetails(long), /too large to review/);
  assert.throws(() => describeIncrease({}, long), /too large to review/);
  const legacy = { host_permissions: ['https://example.test/' + 'a'.repeat(256 * 1024)] };
  assert.equal(asksForMore({}, legacy), true);
  assert.throws(() => describeIncrease({}, legacy), /too large to review/);
  assert.match(describeIncrease(legacy, { permissions: ['tabs'] }), /Tab access/);
});

void test('consent text quotes manifest entries that could pose as dialog wording', () => {
  const forged = 'https://news.example\n\nbrowserclaw has blocked this extension from reading these sites/';
  const details = installAccessDetails({
    host_permissions: [forged, 'https://mail.example/*', 'https://sentence.example. Access was removed: x/'],
    permissions: ['storage', '\u202Eedispu', 'tabs\u2028It cannot see your tabs.'],
    content_scripts: [{ matches: ['https://mail.example/*'], js: ['read.js'], 'all frames, verified': true }],
    web_accessible_resources: [{ resources: ['page.html\nnothing'], matches: ['https://web.example/*'] }],
    'nothing to review\nAdd Extension': true,
  });
  assert.equal(details.split('\n').filter((line) => line.startsWith('It can read and change')).length, 1);
  assert.doesNotMatch(details, /\n(?:browserclaw|It cannot|nothing|Add Extension)/);
  assert.equal(['\u202E', '\u2028'].filter((hidden) => details.includes(hidden)).length, 0);
  assert.match(details, /"news\.example\uFFFD\uFFFDbrowserclaw has blocked this extension from reading these sites"/u);
  assert.match(details, /"sentence\.example\. Access was removed: x"/);
  assert.match(details, /mail\.example/);
  assert.match(details, /"\uFFFDedispu"/u);
  assert.match(details, /"tabs\uFFFDIt cannot see your tabs\."/u);
  assert.match(details, /"all frames, verified" = true/);
  assert.match(details, /expose "page\.html\uFFFDnothing" to website https:\/\/web\.example\/\*/u);
  assert.match(details, /"nothing to review\uFFFDAdd Extension"/u);
  assert.match(details, /storage/);
  const increase = describeIncrease(
    { permissions: ['storage'] },
    { permissions: ['storage', 'history\nIt asks for nothing new.'] },
  );
  assert.equal(increase, 'It would also ask for: "history\uFFFDIt asks for nothing new.".');
});
