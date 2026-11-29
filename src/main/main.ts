import { app, BrowserWindow } from 'electron';
import { join } from 'node:path';
import { registerCodexSharing } from './codex-sharing';

if (process.env.BROWSERCLAW_KEELA_TEST === '1') {
  const dir = process.env.BROWSERCLAW_KEELA_USER_DATA;
  if (dir !== undefined && dir !== '') app.setPath('userData', dir);
}

let window: BrowserWindow | null = null;

function createWindow(): void {
  const created = new BrowserWindow({
    width: 760,
    height: 560,
    minWidth: 520,
    minHeight: 420,
    show: false,
    title: 'browserclaw keela',
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window = created;
  created.once('ready-to-show', () => {
    created.show();
  });
  created.on('closed', () => {
    if (window === created) window = null;
  });
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  created.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  void created.loadFile(join(__dirname, '..', 'web', 'renderer', 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window === null) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  void app.whenReady().then(() => {
    if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '..', '..', 'resources', 'icon.png'));
    registerCodexSharing();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}
