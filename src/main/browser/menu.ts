import { app, shell as desktop } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { APP_NAME } from '../../shared/brand';
import type { Visit } from '../library';
import { showAbout } from './about';
import { WEB_STORE } from './web-store';
import type { Installed } from './extensions';
import type { BrowserShell } from './shell';
import type { BrowserclawWindow } from './window';

const HISTORY_SHOWN = 15;
const BOOKMARKS_SHOWN = 40;
const LABEL_CHARS = 60;

function label(page: Visit): string {
  const text = page.title.trim() === '' ? page.url : page.title.trim();
  return text.length > LABEL_CHARS ? text.slice(0, LABEL_CHARS) + '…' : text;
}

export function menuTemplate(shell: BrowserShell): MenuItemConstructorOptions[] {
  const mac = process.platform === 'darwin';
  const inWindow =
    (action: (window: BrowserclawWindow) => void): (() => void) =>
    () => {
      const window = shell.current();
      if (window !== undefined) action(window);
    };
  const inAnyWindow =
    (action: (window: BrowserclawWindow) => void): (() => void) =>
    () => {
      action(shell.current() ?? shell.open());
    };
  const visit = (page: Visit): MenuItemConstructorOptions => ({
    label: label(page),
    click: () => {
      shell.openPersonalTab(page.url);
    },
  });
  const agent = shell.agent;
  const state = agent?.state() ?? { running: false };
  const pages = (list: Visit[], empty: string): MenuItemConstructorOptions[] =>
    list.length === 0 ? [{ label: empty, enabled: false }] : list.map(visit);

  const agents: MenuItemConstructorOptions[] = [
    {
      label: 'Agents…',
      accelerator: 'CmdOrCtrl+,',
      click: () => {
        shell.openAgents();
      },
    },
  ];
  const installed = shell.extensions.installed();
  const extension = ({ id, name, options, updateWaiting }: Installed): MenuItemConstructorOptions => ({
    label: name,
    submenu: [
      ...(updateWaiting
        ? [
            {
              label: 'Update…',
              click: () => {
                void shell.extensions.update(id, shell.current()?.window);
              },
            },
          ]
        : []),
      ...(options === undefined
        ? []
        : [
            {
              label: 'Options',
              click: () => {
                shell.openPersonalTab(options);
              },
            },
          ]),
      {
        label: 'Remove…',
        click: () => {
          void shell.extensions.remove(id, shell.current()?.window);
        },
      },
    ],
  });
  const defaultBrowser: MenuItemConstructorOptions[] =
    app.isPackaged && !app.isDefaultProtocolClient('https')
      ? [
          {
            label: `Make ${APP_NAME} the Default Browser…`,
            click: () => {
              app.setAsDefaultProtocolClient('http');
              app.setAsDefaultProtocolClient('https');
            },
          },
        ]
      : [];
  return [
    ...(mac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { label: `About ${APP_NAME}`, click: showAbout },
              ...defaultBrowser,
              { type: 'separator' as const },
              ...agents,
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const, label: `Hide ${APP_NAME}` },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const, label: `Quit ${APP_NAME}` },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Tab',
          accelerator: 'CmdOrCtrl+T',
          click: inAnyWindow((window) => {
            window.newTab();
          }),
        },
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            shell.open();
          },
        },
        {
          label: state.running ? 'Close Agent Window' : 'Open Agent Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          enabled: agent !== undefined,
          click: () => {
            void (state.running ? agent?.close() : agent?.open())?.catch(() => undefined);
          },
        },
        {
          label: 'Open Location…',
          accelerator: 'CmdOrCtrl+L',
          click: inWindow((window) => {
            window.focusAddress();
          }),
        },
        { type: 'separator' },
        {
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          click: inWindow((window) => {
            window.closeActiveTab();
          }),
        },
        {
          label: 'Close Window',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: inWindow((window) => {
            void window.close();
          }),
        },
        ...(mac ? [] : [{ type: 'separator' as const }, ...agents, { role: 'quit' as const }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Find…',
          accelerator: 'CmdOrCtrl+F',
          click: inWindow((window) => {
            window.openFind();
          }),
        },
        {
          label: 'Find Next',
          accelerator: 'CmdOrCtrl+G',
          click: inWindow((window) => {
            window.findAgain(true);
          }),
        },
        {
          label: 'Find Previous',
          accelerator: 'CmdOrCtrl+Shift+G',
          click: inWindow((window) => {
            window.findAgain(false);
          }),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload This Page',
          accelerator: 'CmdOrCtrl+R',
          click: inWindow((window) => {
            window.reload();
          }),
        },
        {
          label: 'Force Reload This Page',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: inWindow((window) => {
            window.reload(true);
          }),
        },
        {
          label: 'Stop',
          accelerator: 'CmdOrCtrl+.',
          click: inWindow((window) => {
            window.run({ type: 'stop' });
          }),
        },
        { type: 'separator' },
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          click: inWindow((window) => {
            window.zoom('reset');
          }),
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+Plus',
          click: inWindow((window) => {
            window.zoom(0.5);
          }),
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click: inWindow((window) => {
            window.zoom(-0.5);
          }),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        {
          label: 'Developer Tools',
          accelerator: mac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
          click: inWindow((window) => {
            window.inspect();
          }),
        },
      ],
    },
    {
      label: 'History',
      submenu: [
        {
          label: 'Back',
          accelerator: mac ? 'Command+[' : 'Alt+Left',
          click: inWindow((window) => {
            window.run({ type: 'back' });
          }),
        },
        {
          label: 'Forward',
          accelerator: mac ? 'Command+]' : 'Alt+Right',
          click: inWindow((window) => {
            window.run({ type: 'forward' });
          }),
        },
        { type: 'separator' },
        {
          id: 'reopen-closed-tab',
          label: 'Reopen Closed Tab',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: inAnyWindow((window) => {
            window.reopenClosedTab();
          }),
        },
        { type: 'separator' },
        { label: 'Recently Visited', submenu: pages(shell.library.history(HISTORY_SHOWN), 'No History') },
        { type: 'separator' },
        {
          id: 'clear-history',
          label: 'Clear History',
          click: () => {
            shell.clearHistory();
          },
        },
      ],
    },
    {
      label: 'Bookmarks',
      submenu: [
        {
          label: 'Bookmark This Tab',
          accelerator: 'CmdOrCtrl+D',
          click: inWindow((window) => {
            window.toggleBookmark();
          }),
        },
        { type: 'separator' },
        {
          label: 'Saved Bookmarks',
          submenu: pages(shell.library.bookmarks().slice(0, BOOKMARKS_SHOWN), 'No Bookmarks'),
        },
      ],
    },
    {
      label: 'Tab',
      submenu: [
        {
          label: 'Select Next Tab',
          accelerator: 'Ctrl+Tab',
          click: inWindow((window) => {
            window.cycle(1);
          }),
        },
        {
          label: 'Select Previous Tab',
          accelerator: 'Ctrl+Shift+Tab',
          click: inWindow((window) => {
            window.cycle(-1);
          }),
        },
        { type: 'separator' },
        ...Array.from({ length: 9 }, (_unused, index): MenuItemConstructorOptions => {
          const last = index === 8;
          return {
            label: last ? 'Select Last Tab' : `Select Tab ${String(index + 1)}`,
            accelerator: `CmdOrCtrl+${String(index + 1)}`,
            click: inWindow((window) => {
              window.selectAt(last ? Number.MAX_SAFE_INTEGER : index);
            }),
          };
        }),
        { type: 'separator' },
        {
          label: 'Take Control from Agent',
          enabled: state.running && state.control === 'agent',
          click: () => {
            agent?.takeControl();
          },
        },
        {
          label: 'Hand Back to Agent',
          enabled: state.running && state.control === 'user',
          click: () => {
            agent?.handBack();
          },
        },
      ],
    },
    {
      label: 'Site Permissions',
      submenu: (['Personal', 'Agent'] as const).map((profile) => {
        const sites = (profile === 'Personal' ? shell.permissions : shell.agentPermissions).origins();
        return {
          label: `${profile} Profile`,
          submenu:
            sites.length === 0
              ? [{ label: 'No Saved Permissions', enabled: false }]
              : sites.map((origin) => ({
                  label: origin,
                  click: () => {
                    void shell.resetSitePermissions(profile, origin);
                  },
                })),
        };
      }),
    },
    {
      label: 'Extensions',
      submenu: [
        {
          label: 'Chrome Web Store',
          click: () => {
            shell.openPersonalTab(WEB_STORE);
          },
        },
        { type: 'separator' },
        ...(installed.length === 0 ? [{ label: 'No Extensions', enabled: false }] : installed.map(extension)),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        ...(mac ? [] : [{ label: `About ${APP_NAME}`, click: showAbout }]),
        {
          label: `${APP_NAME} on GitHub`,
          click: () => {
            void desktop.openExternal('https://github.com/idan-rubin/browserclaw-desktop');
          },
        },
      ],
    },
  ];
}
