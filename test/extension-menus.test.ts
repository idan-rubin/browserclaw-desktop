import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContextMenuParams, WebContents } from 'electron';
import {
  prepareMenuItem,
  protectMenuRendering,
  removeMenuChildren,
  type MenuRegistry,
} from '../src/main/browser/extension-menus';

function register(registry: MenuRegistry, owner: string, details: Record<string, unknown>) {
  const item = prepareMenuItem(registry, owner, details);
  const held = registry.menus.get(owner) ?? new Map<string, typeof item>();
  held.set(item.id, item);
  registry.menus.set(owner, held);
  return item;
}

void test('personal context menu items match the requested site and target and keep the original click selection', () => {
  const contextMenus = {
    menus: new Map() as MenuRegistry['menus'],
    buildMenuItem: (options: { props: { title: string }; params: ContextMenuParams }) => ({
      label: options.props.title,
      selection: options.params.selectionText,
    }),
    buildMenuItemsForParams(_contents: WebContents, params: ContextMenuParams) {
      return [...this.menus.values()].flatMap((items) =>
        [...items.values()].map((item) => this.buildMenuItem({ props: { title: item.title ?? '' }, params })),
      );
    },
    buildMenuItemsForExtension(id: string) {
      return [...(this.menus.get(id)?.values() ?? [])]
        .filter((item) => Array.isArray(item.contexts) && item.contexts.includes('browser_action'))
        .map((item) => ({ label: item.title }));
    },
  };
  const store = {
    getActiveTabOfCurrentWindow: () => ({ getURL: () => 'https://example.test/docs/index/chapter-1' }),
    buildMenuItems: (id: string, kind: string) => [id, kind],
  };
  protectMenuRendering({ api: { contextMenus }, ctx: { store } });
  register(contextMenus, 'first', { id: 'always', title: 'Always' });
  register(contextMenus, 'second', {
    id: 'read',
    title: 'Read %s',
    documentUrlPatterns: ['*://*.example.test/docs/*/chapter*'],
    targetUrlPatterns: ['https://files.example.test/*'],
  });
  const selectionText = 'A short selection';
  const render = (pageURL: string, linkURL = '', frameURL = '', srcURL = '') =>
    contextMenus.buildMenuItemsForParams(
      {} as unknown as WebContents,
      { pageURL, linkURL, frameURL, srcURL, selectionText } as ContextMenuParams,
    );
  const link = 'https://files.example.test/book';
  assert.deepEqual(render('file:///sample.html'), []);
  assert.deepEqual(render('file:///sample.html', '', 'https://example.test/frame'), []);
  assert.deepEqual(render('https://example.test/', '', 'about:blank'), []);
  const top = { origin: 'https://example.test', url: 'https://example.test/docs/index/chapter-1' };
  const editor = { url: 'about:blank', origin: top.origin, top, parent: top, isDestroyed: () => false };
  const editorMenu = (frame: typeof editor) =>
    contextMenus.buildMenuItemsForParams(
      { mainFrame: top, getURL: () => top.url } as unknown as WebContents,
      { pageURL: top.url, frameURL: editor.url, frame, linkURL: link, selectionText } as unknown as ContextMenuParams,
    );
  assert.deepEqual(
    editorMenu(editor).map((item) => item.selection),
    [selectionText, selectionText],
  );
  assert.deepEqual(editorMenu({ ...editor, origin: 'null' }), []);
  assert.deepEqual(editorMenu({ ...editor, origin: 'https://other.test' }), []);
  assert.deepEqual(
    render('https://example.test/docs/index/chapter-1', link).map((item) => item.label),
    ['Always', 'Read A short selection'],
  );
  assert.equal(render('https://site.example.test/docs/index/chapter-2', link).length, 2);
  assert.equal(render('https://unrelated.test/docs/index/chapter-1', link).length, 1);
  assert.equal(
    render('https://example.test/docs/index/chapter-1', link, 'https://frames.example.test/other').length,
    1,
  );
  assert.equal(render('https://example.test/docs/index/chapter-1').length, 2);
  assert.equal(render('https://example.test/docs/index/chapter-1', 'https://other.test/book').length, 1);
  const page = 'https://example.test/docs/index/chapter-1';
  const longLink = 'https://other.test/' + 'a'.repeat(8192);
  assert.equal(render(page, longLink).length, 1);
  assert.equal(render(page, link, '', longLink).length, 1);
  assert.equal(render(page, 'invalid URL').length, 1);
  assert.deepEqual(
    render('https://example.test/docs/index/chapter-1', link).map((item) => item.selection),
    [selectionText, selectionText],
  );
  assert.throws(() => register(contextMenus, 'second', { id: 'wrong', title: 'Reader', documentUrlPatterns: [42] }));
  assert.equal(render('https://example.test/docs/index/chapter-1', link).length, 2);
  register(contextMenus, 'second', {
    id: 'action',
    title: 'Read page',
    contexts: ['action'],
    documentUrlPatterns: ['https://example.test/*'],
  });
  assert.deepEqual(store.buildMenuItems('second', 'action'), [{ label: 'Extension command — Read page' }]);
  const ownMenu = (owner: string, origin = `chrome-extension://${owner}`, subframe = false) => {
    const url = `chrome-extension://${owner}/options.html`;
    const frame = { url, origin, isDestroyed: () => false };
    return contextMenus.buildMenuItemsForParams(
      { mainFrame: subframe ? { ...frame } : frame, getURL: () => url } as unknown as WebContents,
      { pageURL: url, frameURL: url, frame, selectionText } as unknown as ContextMenuParams,
    );
  };
  register(contextMenus, 'second', { id: 'manage', title: 'Manage' });
  assert.deepEqual(
    ownMenu('first').map((item) => item.label),
    ['Always'],
  );
  assert.deepEqual(
    ownMenu('second').map((item) => item.label),
    ['Manage'],
  );
  assert.deepEqual(ownMenu('first', 'chrome-extension://second'), []);
  assert.deepEqual(ownMenu('first', 'chrome-extension://first', true), []);
});

void test('menu admission bounds each owner, allows normal nested commands and frees capacity on removal', () => {
  const registry: MenuRegistry = { menus: new Map() };
  const parent = register(registry, 'reader', { id: 0, title: 'Reader' });
  register(registry, 'reader', { id: 1, parentId: 0, title: 'Speak' });
  register(registry, 'reader', { id: 2, parentId: 1, title: 'Current paragraph', type: 'checkbox', checked: true });
  assert.throws(() => register(registry, 'reader', { id: 1, title: 'Another' }));
  assert.throws(() => register(registry, 'other', { id: 'child', parentId: 0, title: 'Other' }));
  for (let index = 3; index < 64; index++)
    register(registry, 'reader', { id: index, title: 'Language ' + String(index) });
  assert.throws(() => register(registry, 'reader', { id: 64, title: 'Language 64' }));
  register(registry, 'other', { id: 1, title: 'Other' });
  removeMenuChildren(registry, 'reader', parent.id);
  registry.menus.get('reader')?.delete(parent.id);
  register(registry, 'reader', { id: 64, title: 'Language 64' });
  assert.equal(registry.menus.get('reader')?.size, 62);
  assert.equal(registry.menus.get('other')?.size, 1);
  const documentUrlPatterns = Array.from({ length: 16 }, (_, i) => 'https://example.test/' + String(i) + '/*');
  for (let index = 0; index < 8; index++)
    register(registry, 'library', { id: index, title: 'Library', documentUrlPatterns });
  assert.throws(() => register(registry, 'library', { id: 9, title: 'Library', documentUrlPatterns }));
  register(registry, 'other', { id: 'filtered', title: 'Other', documentUrlPatterns });
});
