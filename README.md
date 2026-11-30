# browserclaw keela

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A web browser with a window for your agent. You browse in keela. The coding agent you already use works in a second keela window, and you can take that window over at any moment. Mac first.

<img src="./docs/screenshots/keela.png" width="760" alt="A keela browser window with three tabs, the address bar, an extension’s button in the toolbar and a Wikipedia article" />

keela has tabs, an address bar, bookmarks, history and the usual browser menus. When you want an agent to do something on the web, keela opens an agent window: a browser window of its own, framed and labelled so you can tell it apart, where the agent clicks and types.

<img src="./docs/screenshots/keela-agent-window.png" width="760" alt="The keela agent window, framed and labelled Agent window, with an agent connected and a Take control button" />

Today the agent is Codex. Codex can also read one signed-in page that you share from keela.

## Where it fits

Three projects, each in its own repo:

- **[browserclaw](https://github.com/idan-rubin/browserclaw)** is the library: snapshots, element refs, browser control.
- **[browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent)** is our own agent, a separate product. keela does not include it.
- **browserclaw keela** (this repo) is the desktop app for people who bring their own agent: Codex today, Claude Code and Cursor to follow.

The app is built on Electron, so the browser inside keela is Chromium. Agents act through the browserclaw library.

## Status

Early. What works today:

- **Browse.** Tabs you can drag into a new order, an address bar that also searches, back, forward and reload, find in page, bookmarks, history, reopening a closed tab, zoom, full screen, downloads to your Downloads folder, and the File, Edit, View, History, Bookmarks, Tab and Window menus with their usual shortcuts.
- **Pick up where you left off.** keela reopens your windows and tabs after a restart. A tab loads again when you switch to it.
- **Extensions.** Install extensions from the Chrome Web Store. keela downloads the extension, tells you which sites and browser features it asks for, and adds it only if you agree. Its button goes in the toolbar, and the **Extensions** menu lists it, where you can open its options or remove it. Updates install on their own unless they ask for more than the version you have. Those wait under **Update…** in that menu, where keela tells you what the new version adds.
- **Site permissions.** When a site wants your camera, microphone, location or to send notifications, keela asks you and remembers the answer for that site.
- **Links from other apps.** keela opens links and HTML files that other apps send it, and the packaged app offers **Make keela the Default Browser…** in its app menu.
- **Agents that act.** Codex attaches through the browserclaw library to keela's agent window, so it can click and type as well as read. A tab that a page opens there stays blank until the library has checked its address against the agent's navigation rules, and a refused address is never requested.
- **Take control and resume.** Disconnect Codex while you use the agent window. When you hand it back, Codex makes a new connection and reads the page you left open.
- **Read a shared page.** Share one page you are signed in to in keela with a local Codex CLI session. keela loads it out of sight each time Codex asks and returns its title and visible text. Codex uses its own model access, and keela asks for no API key.

Not built yet:

- **Sign-ins and profiles.** Every keela window, the agent window included, uses one browsing profile. Bringing sign-ins over from Chrome, separate profiles and clearing a profile are not built.
- **Every extension.** Electron lacks some of the extension features Chrome has, so an extension that depends on them can fail. Extensions run in every keela window, the agent window included.
- **Location on a packaged Mac build.** keela asks per site and passes an allowed request to macOS. Getting a position back has not been checked on a packaged build.
- **More agents.** Claude Code and Cursor.
- **Releases.** Developer ID signing, notarization, auto-update, Intel Macs and Windows.

The [ego(lite) parity review](./docs/ego-lite-parity.md) tracks the remaining capabilities and the user workflows that will verify them.

## Try it

There are no releases yet. Every run of the [CI workflow](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` uploads an Apple Silicon build as the `browserclaw-mac-arm64` artifact (GitHub sign-in required to download).

You need an Apple Silicon Mac and the Codex CLI. To let Codex act in the agent window, you also need Node.js 22 or later, npm, and the browserclaw library in the project that runs the script.

The build is ad-hoc signed for now, so macOS will not open a downloaded copy on a double-click. After moving the app to Applications, either allow it under System Settings → Privacy & Security → Open Anyway, or run:

```bash
xattr -dr com.apple.quarantine /Applications/keela.app
```

## The Agents page

Everything that connects Codex lives on one page inside keela. Open it with the sparkle button at the right end of the toolbar, or with **Agents…** (⌘,) in the app menu.

<img src="./docs/screenshots/keela-agents.png" width="760" alt="The Agents page in a keela tab, with sections for connecting Codex, sharing a page and letting Codex act in a browser" />

## Let Codex act in a browser

1. On the Agents page, copy the Codex setup command and run it once in your terminal. Start a new Codex session so it loads the tool. In the project where you will start Codex, run `npm install browserclaw` so a Node.js script in that project can import the library.
2. Choose **Open agent browser** on the Agents page, or **File → Open Agent Window** (⇧⌘N). keela opens the agent window. It uses the same browsing profile as your other keela windows, apart from your everyday Chrome, so sites you are signed in to in keela are signed in there too. To sign in to something new, choose **Take control** first.
3. When the page is ready, choose **Hand back** if you took control. Start Codex with local network access, then ask it, for example, “Use the browserclaw keela browser to add the report to my reading list.”

   ```bash
   codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
   ```

   Codex drives the window from a script it writes with the [browserclaw](https://github.com/idan-rubin/browserclaw) library. The command enables network access throughout Codex’s workspace-write sandbox, including the script’s connection to keela on `127.0.0.1`.

4. Choose **Take control** in the agent window's toolbar whenever you want that window to yourself, to sign in or to correct a step. keela disconnects agent clients, revokes their credential, and blocks new connections while you have control. Work already started in the page can still finish, including a form submission or a timer. When you choose **Hand back**, Codex reads a new credential, connects again, and takes a fresh snapshot. It can then see what the page shows.
5. Close the agent window or quit keela to end access.

## Read a signed-in page from Codex

Open the page in keela and sign in to the site as usual.

1. With that page in front, open keela's Agents page. **Share a page with Codex** starts with the address of the page you came from. Check it, or enter the full URL of another report or page, and choose **Share page**. Pick a page whose visible text you want to send to Codex.
2. Run the Codex setup command once if you have not already, and start a new Codex session.
3. Ask Codex, for example, “Read my shared report with browserclaw keela and tell me the invoice total.” You can keep working in your tabs. **Stop sharing** or quit keela to end access.

Each read loads the approved address in a page keela keeps out of sight, with the sign-ins you have in keela, and closes it afterwards. That page cannot open windows, show dialogs, download files or use your camera, microphone or notifications. Unsaved edits in an already-open tab are outside the reader. The tool returns the page title and a bounded amount of visible text.

## Run from source

Requires Node 22 or later.

```bash
npm ci
npm run build
npm start
```

On macOS, `npm start` also names the local Electron app keela, so the menu bar reads keela while you develop.

Run from source, a local HTML file you open can read other files on your computer, because that is how Electron ships. The packaged app turns this off. Open HTML files you do not trust in the packaged app.

## Test

```bash
npm run lint && npm run format:check && npm run typecheck
npm run build && npm test
```

`npm test` runs the unit tests and fails if any file under test drops below 98% of lines, 95% of branches or 100% of functions. It covers everything in `src/main` that runs without Electron, and the tool Codex starts. The Electron wiring, the browser windows, keela's pages and the preload bridges are covered by the end-to-end tests instead.

The end-to-end tests launch the real app and drive Codex through a local model fixture, so they need the Codex CLI but no account:

- `npm run test:codex` signs in to a local site in a keela tab, shares its report and has Codex read it while a simulated person keeps typing in another tab.
- `npm run test:agent` opens the agent window, uses a BrowserClaw script to place an order, then takes control while a simulated person signs in. It checks that work already started in the page can finish, the old script loses access, and a fresh connection resumes on the same page. It also has a page open two tabs and checks that the one at a refused address is never requested. The test checks captured Codex inputs and script output for the password and connection tokens.

On Linux, run them under a display: `xvfb-run -a npm run test:agent`. To test a packaged build, point them at the binary:

```bash
BROWSERCLAW_KEELA_EXECUTABLE="$PWD/release/mac-arm64/keela.app/Contents/MacOS/keela" npm run test:agent
```

CI runs all of this on Linux. On macOS it runs the unit tests, builds the app, verifies its signature, and runs both end-to-end tests against the packaged app. There the agent in `test:agent` runs inside Codex's sandbox with the network setting shown above.

## Package

```bash
npm run dist:mac   # release/keela-<version>-arm64.dmg and .zip
```

## How the pieces talk

- **keela's own pages** (the toolbar of each window, the new tab page and the Agents page) have no Node access. They run sandboxed with context isolation and can only call the handful of functions in [`src/shared/api.ts`](./src/shared/api.ts). The main process answers those calls only for pages it loaded itself, never for a website. They are served from `keela://app/`, and a website cannot send a tab to them, open them or show them in a frame.
- **Websites** run sandboxed in their own views with no bridge to keela, in a browsing profile separate from the one the toolbar and the Agents page use.
- **The Codex connection** exists only while a page is shared or the agent window is open. It listens on `127.0.0.1`, on a port picked when it opens, and accepts only requests carrying a token generated at that moment. The port and token sit in a file only your user can read.
- **The agent window** is debugged from inside keela, so no debugging port is opened. The agent connects to keela’s authenticated address on `127.0.0.1`, and keela passes through only the web tabs of the agent window. keela's own pages and your other windows are out of its reach. Its script reads the address and current token from `agent-browser.json`, a file readable only by your user. Taking control ends existing client sessions. Handing back issues a fresh token.
- **One profile.** The agent window shares the browsing profile of your other keela windows, so an agent connected to it can act as you on any site you are signed in to in keela. keela refuses the debugger commands that read or change the cookie jar, whether sent to a tab or wrapped for one of its frames or workers, so an agent cannot export your sign-ins that way. It also ignores commands that change where downloads are saved. Sign in only to what you want the agent to reach.
- **Tabs a page opens** in the agent window start paused. keela holds their first request, tells the connected agent client a new tab is waiting, and sends the request only when that client allows it. With no client connected, such as while you have control, they load straight away.
- **Extensions** come from the Chrome Web Store through [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell) and are stored with the rest of your app data. Only the store’s own address can ask keela to add or remove an extension, and keela asks you each time. The install prompt is written from the package keela downloaded, including the sites its content scripts run on. The download waits outside the extensions folder until you agree, so quitting with the prompt open installs nothing.
- **Local HTML files** open the way they do in Chrome: in the packaged app, a page loaded from a file cannot read other files.
- **App data** lives in the OS app-data folder (`~/Library/Application Support/browserclaw` on macOS), including the browsing profile, extensions, bookmarks, history, your open tabs and your answers to site permission prompts. keela does not store the pages Codex reads.

## Layout

| Path                   | What it is                                          |
| ---------------------- | --------------------------------------------------- |
| `src/main`             | Main process: page sharing and the agent connection |
| `src/main/browser`     | Browser windows, tabs and menus                     |
| `src/preload`          | The bridges exposed to keela's own pages            |
| `src/renderer`         | keela's pages: plain HTML, CSS and TypeScript       |
| `src/shared`           | Types and address parsing shared by all three       |
| `scripts`              | Build helper and the tool Codex starts              |
| `test`                 | Unit tests and the two end-to-end tests             |
| `electron-builder.yml` | Packaging config                                    |

## License

[MIT](./LICENSE)
