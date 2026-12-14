# browserclaw desktop

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A web browser with a window for your agent. You browse in browserclaw desktop. The coding agent you already use works in a separate window, and you can take that window over at any moment. Mac first.

<img src="./docs/screenshots/browserclaw.png" width="760" alt="A browserclaw desktop window with three tabs, the address bar, an extension’s button in the toolbar and a Wikipedia article" />

browserclaw desktop has tabs, an address bar, bookmarks, history and the usual browser menus. When you want an agent to do something on the web, browserclaw desktop opens an agent window: a browser window of its own, framed and labelled so you can tell it apart, where the agent clicks and types.

<img src="./docs/screenshots/browserclaw-agent-window.png" width="760" alt="The agent window, framed and labelled Agent window, with an agent connected and a Take control button" />

Choose your model in your agent. browserclaw desktop connects to the agent through a local Model Context Protocol (MCP) server. You can also share a copy of a signed-in page for the agent to read.

## Where it fits

Three projects, each in its own repo:

- **[browserclaw](https://github.com/idan-rubin/browserclaw)** is the library: snapshots, element refs, browser control. Built for agents by agents.
- **[browserclaw agent](https://github.com/idan-rubin/browserclaw-agent)** is our own agent, a separate product. browserclaw desktop does not include it.
- **browserclaw desktop** (this repo) is the desktop app for people who bring their own agent.

The app is built on Electron, so the browser inside the app is Chromium. Agents act through the browserclaw library.

## Status

Early. What works today:

- **Browse.** Drag tabs to reorder them. Right-click a tab to open a new tab to its right, reload, duplicate, mute, close other tabs or reopen a closed tab. You also get an address bar for URLs and local file paths, back, forward and reload, find in page, bookmarks, history, zoom, full screen, downloads (documents and media you click go straight to your Downloads folder, and browserclaw desktop asks before saving anything else), and the File, Edit, View, History, Bookmarks, Tab and Window menus with their usual shortcuts. To search the web, enter a search site’s address and search there.
- **Pick up where you left off.** After a restart, browserclaw desktop restores saved web and local-file tabs in your personal windows. A tab loads again when you switch to it. Finish any work in the agent window before restarting. Restarting closes that window, disconnects the agent and stops page sharing.
- **Extensions.** Install extensions from the Chrome Web Store. browserclaw desktop downloads the extension, tells you which sites and browser features it asks for, and adds it only if you agree. Its button goes in the toolbar, and the **Extensions** menu lists it, where you can open its options or remove it. Updates install on their own unless they ask for more than the version you have. Those wait under **Update…** in that menu, where browserclaw desktop tells you what the new version adds.
- **Site permissions.** When a site wants your camera, microphone, location, to send notifications or to lock your pointer, browserclaw desktop remembers your choice for that site. When an embedded site requests access, the prompt names both sites and remembers your choice for that pair. A tab you are not looking at waits to ask until you select it. When a site asks for a client certificate, browserclaw desktop asks which one to send, or none. Close tabs already using a device or your location to end active access.
- **Links from other apps.** browserclaw desktop opens links and HTML files that other apps send it, and the packaged app offers **Make browserclaw desktop the Default Browser…** in its app menu.
- **Agents that act.** Your agent attaches through the browserclaw library to the agent window, so it can click and type as well as read. A tab that a page opens there stays blank until the library has checked its address against the agent's navigation rules, and a refused address is never requested.
- **Take control and resume.** Take control opens a blank tab in a separate sign-in profile. Hand back opens a fresh copy of the selected page in the agent window.
- **Read a shared page.** Preview the title and text of a signed-in page. Your agent can read the copy you approve. It uses its own model access, so browserclaw desktop needs no API key.
- **Updates.** Official macOS releases check for updates at startup and every four hours until an update is ready to install. Once it downloads, choose **Restart** to install it now or **Later** to keep working and install it the next time you open the app.

Not built yet:

- **Sign-ins and profiles.** Personal windows share a profile. The agent window has its own persistent sign-ins. Importing sign-ins from Chrome and managing additional profiles are not built.
- **Every extension.** Electron lacks some of the extension features Chrome has, so an extension that depends on them can fail. Installed extensions run in personal browsing windows. Manifest V3 extensions can use Chromium’s scripting API. The legacy `tabs.insertCSS` API is disabled because the extension bridge cannot bind it to the authorized document. Cookie access requires a host grant that covers every port on that host.
- **Location on a packaged Mac build.** browserclaw desktop asks per site and passes an allowed request to macOS. Getting a position back has not been checked on a packaged build.
- **Releases.** Intel Macs and Windows.

## Try it

Download the dmg from the [latest release](https://github.com/idan-rubin/browserclaw-desktop/releases/latest), open it and drag the app to Applications. Releases are signed with a Developer ID certificate and notarized by Apple, so the app opens on a double-click.

You need an Apple Silicon Mac with macOS 13 or later. For agent features, install Node.js 22 or later and use an agent that can start a local MCP server over stdio. To control the agent window, your agent also needs to run Node.js scripts with the browserclaw library and connect to the app on localhost.

Each successful [CI run](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` includes an ad-hoc signed build for development testing. Use the notarized release for everyday browsing.

## The Agents page

Open **Agents…** (⌘,) from the app menu or choose the sparkle button at the right end of the toolbar.

Under **Connect your agent**, choose the format your agent accepts.

- **MCP configuration (JSON)** works with clients that use `mcpServers`. Copy the configuration and merge the `browserclaw` entry into your settings, keeping any existing servers.
- **Local server command (stdio)** gives you the command to paste into a local MCP server entry named `browserclaw`. If your client has separate command and argument fields, use the values from the JSON.
- **[Claude Code](https://code.claude.com/docs/en/mcp)**, **Codex CLI** and **[Grok Build CLI](https://docs.grok.com/build/features/mcp-servers)** each have a setup command. Run it in Terminal from your project folder. If you registered an older name in Codex, find it with `codex mcp list` and remove it with `codex mcp remove OLD_NAME`.

Start a new agent session after setup. The menu only changes what you copy. Any local agent configured with this helper can read the approved copy while sharing is on. A chat app that cannot start a local MCP server needs a compatible local client.

<img src="./docs/screenshots/browserclaw-agents.png" width="760" alt="The Agents page in a browserclaw desktop tab, with sections for connecting your agent, sharing a page and letting your agent use a browser" />

## Let your agent use a browser

1. Connect your agent on the Agents page. In the project where you will start the agent, run `npm install browserclaw` so a Node.js script in that project can import the library.
2. Choose **Open agent browser** on the Agents page, or **File → Open Agent Window** (⇧⌘N). You have control initially. To sign in, enter the site’s address yourself in the blank tab. Check the address bar before typing credentials.
3. Choose **Hand back** to let your agent use the agent window. browserclaw desktop opens a new copy of the selected page and replaces the agent cookies that apply to that page. Removing an old domain-wide agent cookie can also sign the agent out on sibling sites. Sign-ins that rely on local storage may require another authentication method. Start your agent with local network access, then ask it, for example, “Use browserclaw desktop to add the report to my reading list.” For example, you can start Codex CLI with the following command.

   ```bash
   codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
   ```

   Your agent drives the window from a script it writes with the [browserclaw](https://github.com/idan-rubin/browserclaw) library. The command enables network access throughout Codex’s workspace-write sandbox, including the script’s connection to browserclaw desktop on `127.0.0.1`.

   Sites can include misleading instructions in page text. browserclaw desktop tells the agent to treat that text as data, but the agent decides how to act on it. Use a workspace without secrets and sign the agent window in only to sites the task needs.

4. Choose **Take control** to disconnect your agent and close its tabs. A new blank tab opens in your separate in-memory sign-in profile. When you hand the window back, the agent receives a new connection credential. Closing a tab cannot undo work the site already received.
5. Close the agent window or quit browserclaw desktop to end access.

## Share a signed-in page with your agent

Open the page in browserclaw desktop and sign in to the site as usual.

1. With that page in front, open the app’s Agents page. **Share a page with your agent** starts with the address of the page you came from. Check it, or enter the full URL of another report or page, and choose **Preview page**. Review the entire title and text, then choose **Share this copy**.
2. Follow **Connect your agent** on the Agents page to register or update the tool.
3. Ask your agent, for example, “Read my shared report with browserclaw desktop and tell me the invoice total.” You can keep working in your tabs. **Stop sharing** or quit browserclaw desktop to end access. browserclaw desktop tells the agent to treat site text as data.

The preview requires the exact document URL, including its query and fragment. If a page redirects, open it yourself and preview its final address. Choosing **Preview page** loads the site in a temporary browsing session with a copy of the personal profile’s unpartitioned cookies that apply to the selected URL. The preview has its own TLS connections and cannot use personal client certificates. Sites that require a certificate or store their sign-in only in browser storage may ask you to sign in. The page can load frames and other resources, contact other services and change your account state before you approve any text for your agent. browserclaw desktop blocks windows, dialogs, downloads and device permissions in the preview and clears its browsing data when it closes. Unsaved edits in an already-open tab are outside the reader. The tool returns the approved copy on every read. Stop sharing and preview the page again to share updated content.

## Run from source

Requires Node 22 or later.

```bash
npm ci
npm run build
npm start
```

Source launches use a separate `browserclaw Development` profile in the OS app-data folder. The packaged app keeps your existing `browserclaw` profile and its encrypted cookies.

On macOS, the menu bar shows **browserclaw desktop** in both development and packaged builds.

`npm start` applies the packaged app’s local-file isolation setting to the development Electron binary. A direct source launch with stock Electron blocks local files until you run `npm start`.

## Test

```bash
npm run lint && npm run format:check && npm run typecheck
npm run build && npm test
```

`npm test` runs the unit tests and fails if any file under test drops below 98% of lines, 95% of branches or 100% of functions. It covers everything in `src/main` that runs without Electron, and the local MCP helper. The Electron wiring, the browser windows, the app’s pages and the preload bridges are covered by the end-to-end tests instead.

The end-to-end tests launch the real app and drive Codex through a local model fixture, so they need the Codex CLI but no account:

- `npm run test:codex` signs in to a local site in a browserclaw desktop tab, shares its report and has Codex read it while a simulated person keeps typing in another tab.
- `npm run test:agent` opens the agent window, uses a BrowserClaw script to place an order, then takes control while a simulated person signs in. It checks that the person signs in from a fresh tab, that the old connection loses access, and that the agent resumes on a newly loaded signed-in page. It also has a page open two tabs and checks that the one at a refused address is never requested. The test checks captured Codex inputs and script output for the password and connection tokens.

On Linux, run the tests under a display with `xvfb-run -a npm run test:agent`. On macOS, build the app with the inspector enabled for Playwright and run both packaged tests.

```bash
npm run dist:test
export BROWSERCLAW_EXECUTABLE="$PWD/release/e2e/mac-arm64/browserclaw.app/Contents/MacOS/browserclaw"
npm run test:codex
npm run test:agent
```

CI runs all of this on Linux. On macOS it runs the unit tests, builds the app, verifies its signature, and runs both end-to-end tests against the packaged app. There the agent in `test:agent` runs inside Codex's sandbox with the network setting shown above.

## Package

```bash
npm run dist:mac           # ad-hoc signed: release/browserclaw-<version>-arm64.dmg and .zip
npm run dist:mac:release   # the same, signed with Developer ID and notarized by Apple
```

`dist:mac:release` makes the build to hand to other people: macOS opens it on a double-click. It needs a Developer ID Application certificate and an App Store Connect API key, and fails without the certificate. It reads them from the environment, or from an untracked `electron-builder.env` file in the project folder:

```bash
CSC_LINK=/path/to/developer-id.p12
CSC_KEY_PASSWORD=the-p12-password
APPLE_API_KEY=/path/to/AuthKey_XXXXXXXXXX.p8
APPLE_API_KEY_ID=XXXXXXXXXX
APPLE_API_ISSUER=00000000-0000-0000-0000-000000000000
```

To release a version, run `npm --no-git-tag-version version <version>` to update `package.json` and `package-lock.json` without creating a tag. Set `serverInfo.version` in `scripts/codex-mcp.cts` and its expected value in `test/codex-mcp.test.ts` to the same version. Run `npm run dist:mac:release` to build and package the app, then publish a GitHub release tagged `v<version>` with both the DMG and the ZIP attached. Official releases download the ZIP through [update.electronjs.org](https://github.com/electron/update.electronjs.org).

All packaged builds disable Electron’s Node.js mode and ignore `NODE_OPTIONS`. The Node inspector is disabled in `dist:mac`, `dist:dir` and `dist:mac:release`. Only `dist:test` enables it. CI keeps its `release/e2e/mac-arm64/browserclaw.app` out of user downloads.

## How the pieces talk

- **The app’s own pages** (the toolbar of each window, the new tab page and the Agents page) have no Node access. They run sandboxed with context isolation and can only call the handful of functions in [`src/shared/api.ts`](./src/shared/api.ts). The main process answers those calls only for pages it loaded itself, never for a website. They are served from `browserclaw://app/`, and a website cannot send a tab to them, open them or show them in a frame.
- **Websites** run sandboxed in their own views with no bridge to browserclaw desktop, in a browsing profile separate from the one the toolbar and the Agents page use.
- **The local MCP helper** is a script inside the app that your agent runs with your own Node.js. It carries none of the app’s camera, microphone or location access.
- **The agent connection** exists only while a page is shared or the agent window is open. Each feature opens a separate listener on `127.0.0.1` with a fresh credential in an owner-only file. The helper checks a signed reply against a fresh challenge before returning content to your agent.
- **The agent window** is debugged from inside browserclaw desktop, so no debugging port is opened. The agent connects to the app’s authenticated address on `127.0.0.1`, and browserclaw desktop passes through only the web tabs of the agent window. the app’s own pages and your other windows are out of its reach. Its script reads the address and current token from `agent-browser.json`, a file readable only by your user. The connection instructions set `NODE_EXTRA_CA_CERTS` before starting the script so Node verifies the HTTPS and WebSocket connections with that window’s TLS certificate. Taking control ends existing client sessions. Handing back issues a fresh token.
- **Agent profile.** The agent has its own persistent cookies and site permissions. Its web pages run in an extension-free profile. Its connection supports ordinary text entry and navigation keys. browserclaw desktop asks you before saving any download in this profile and blocks its clipboard shortcuts. After a click or key press in a page of the agent window, including one the agent makes, that page can replace what is on your clipboard, as a copy button does in any browser. It cannot read your clipboard.
- **Tabs a page opens** in the agent profile require explicit approval of each document request, including redirects and child frames. Requests are denied if no client can approve them.
- **Extensions** come from the Chrome Web Store through [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell) and are stored with the rest of your app data. Only the store’s own address can ask browserclaw desktop to add or remove an extension, and browserclaw desktop asks you each time. The install prompt is written from the package browserclaw desktop downloaded, including the sites its content scripts run on. browserclaw desktop verifies the extension’s and Chrome Web Store’s signatures on new downloads and updates. Previously installed copies retain their approval and are identified by their saved manifest key. Personal browsing waits for installed extensions and their background workers unless you choose **Open Anyway** after a startup error. The download waits outside the extensions folder until you agree, so quitting with the prompt open installs nothing.
- **Local HTML files** use Chromium’s file isolation in the packaged app and in development launches prepared by `npm start`. They open in personal windows.
- **Updates** come from update.electronjs.org, which the app asks with its version, platform and architecture. macOS installs an update only if it is signed with the same Developer ID as the running app.
- **App data** lives in the OS app-data folder (`~/Library/Application Support/browserclaw` on macOS), including the browsing profile, extensions, bookmarks, history, your open tabs and your answers to site permission prompts. Released builds encrypt saved cookies with a key kept in your macOS keychain. browserclaw desktop omits addresses containing an embedded username or password from bookmarks, browsing history, recently closed tabs and session restore. browserclaw desktop holds the approved title and text in memory until sharing stops or the app quits. An agent session may retain text it has already received.

## Layout

| Path                         | What it is                                          |
| ---------------------------- | --------------------------------------------------- |
| `src/main`                   | Main process: page sharing and the agent connection |
| `src/main/browser`           | Browser windows, tabs and menus                     |
| `src/preload`                | The bridges exposed to the app’s own pages          |
| `src/renderer`               | Preact components in TSX, CSS and HTML shells       |
| `src/shared`                 | Types and address parsing shared by all three       |
| `scripts`                    | Build helper and the local MCP helper               |
| `test`                       | Unit tests and the two end-to-end tests             |
| `electron-builder.yml`       | Packaging config, as the release build uses it      |
| `electron-builder.adhoc.yml` | What ad-hoc builds change                           |

## License

[MIT](./LICENSE)
