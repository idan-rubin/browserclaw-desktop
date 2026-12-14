import assert from 'node:assert/strict';
import type { ElectronApplication, Page } from 'playwright-core';
import { eventually } from './eventually';

type MenuProbe = typeof globalThis & { tabPopup?: Electron.Menu };

export async function tabMenu(app: ElectronApplication, bar: Page, index: number, action?: string) {
  await app.evaluate(({ Menu }) => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const popup = Menu.prototype.popup;
    Menu.prototype.popup = function () {
      Menu.prototype.popup = popup;
      (globalThis as MenuProbe).tabPopup = this;
    };
  });
  await bar.getByRole('tab').nth(index).click({ button: 'right' });
  await eventually(() => app.evaluate(() => (globalThis as MenuProbe).tabPopup !== undefined), 'the tab menu opens');
  return app.evaluate((_, label) => {
    const menu = (globalThis as MenuProbe).tabPopup;
    delete (globalThis as MenuProbe).tabPopup;
    if (!menu) throw new Error('Missing tab menu.');
    const items = Object.fromEntries(menu.items.map((item) => [item.label, item.enabled]));
    if (label !== undefined) {
      const item = menu.items.find((entry) => entry.label === label);
      if (item?.enabled !== true) throw new Error(`Missing or disabled action: ${label}`);
      (item.click as () => void)();
    }
    return items;
  }, action);
}

export async function checkTabMenu(app: ElectronApplication, bar: Page, editor: Page): Promise<void> {
  const labels = await app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()?.items.flatMap((item) => [
      item.label,
      ...(item.submenu?.items.map((i) => i.label) ?? []),
    ]),
  );
  assert.ok(labels);
  assert.ok(labels.includes('About browserclaw desktop'));
  assert.ok(labels.includes('browserclaw desktop on GitHub'));
  if (process.platform === 'darwin') {
    for (const label of ['browserclaw desktop', 'Hide browserclaw desktop', 'Quit browserclaw desktop'])
      assert.ok(labels.includes(label), label);
  }

  const tabs = bar.getByRole('tab');
  const count = (n: number) => eventually(async () => (await tabs.count()) === n, `there are ${String(n)} tabs`);
  const single = await tabMenu(app, bar, 0, 'New Tab to the Right');
  assert.equal(single['Close Other Tabs'], false);
  assert.equal(single['Close Tabs to the Right'], false);
  await count(2);
  await Promise.all([editor.waitForEvent('load', { timeout: 5000 }), tabMenu(app, bar, 0, 'Reload')]);
  assert.equal(await tabs.last().getAttribute('aria-selected'), 'true');
  await tabMenu(app, bar, 0, 'Mute Tab');
  assert.equal(await tabs.last().getAttribute('aria-selected'), 'true');
  await tabMenu(app, bar, 0, 'Unmute Tab');
  await tabMenu(app, bar, 0, 'Duplicate');
  await count(3);
  await tabs.nth(1).filter({ hasText: 'My editor' }).waitFor();
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true');
  assert.equal(await tabs.last().getAttribute('title'), 'New Tab');
  await tabMenu(app, bar, 1, 'Close Tabs to the Right');
  await count(2);
  await tabMenu(app, bar, 1, 'Close Tab');
  await count(1);
  await tabMenu(app, bar, 0, 'Reopen Closed Tab');
  await count(2);
  await tabs.nth(1).filter({ hasText: 'My editor' }).waitFor();
  await tabMenu(app, bar, 0, 'Close Other Tabs');
  await count(1);
  assert.equal(await tabs.first().getAttribute('aria-selected'), 'true');
}
