import { app, BrowserWindow } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_NAME } from '../../shared/brand';
import { ownPage } from './own-pages';

const ABOUT_PAGE = 'renderer/about/index.html';

let shown: BrowserWindow | undefined;

export function showAbout(): void {
  if (shown !== undefined) {
    shown.focus();
    return;
  }
  const browserclaw = readFileSync(join(__dirname, '..', 'browserclaw-version.txt'), 'utf8').trim();
  const window = new BrowserWindow({
    width: 300,
    height: 264,
    useContentSize: true,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: `About ${APP_NAME}`,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  shown = window;
  window.removeMenu();
  const page = window.webContents;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', (event) => {
    event.preventDefault();
  });
  page.on('before-input-event', (event, input) => {
    const closes = input.key === 'Escape' || (input.key.toLowerCase() === 'w' && (input.meta || input.control));
    if (input.type !== 'keyDown' || !closes) return;
    event.preventDefault();
    window.close();
  });
  window.once('closed', () => {
    shown = undefined;
  });
  window.once('ready-to-show', () => {
    window.show();
  });
  void page.loadURL(ownPage(ABOUT_PAGE, { version: `Version ${app.getVersion()} (browserclaw ${browserclaw})` }));
}
