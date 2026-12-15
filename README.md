# browserclaw desktop

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Browse in one window while your coding agent works in another. You can take control at any time, or share a copy of a signed-in page’s title and text for your agent to read.

[Download for Mac](https://github.com/idan-rubin/browserclaw-desktop/releases/latest) · [Tabs](#working-with-tabs) · [Set up your agent](#the-agents-page) · [Share a page](#share-a-signed-in-page-with-your-agent) · [Open the agent window](#let-your-agent-use-a-browser) · [Run from source](#run-from-source)

<img src="./docs/screenshots/browserclaw-agents.png" width="760" alt="The Agents page with MCP configuration (JSON) selected, a Page URL field for previews and an Open agent browser button" />

## Try it

On an Apple Silicon Mac running macOS 13 or later, open the [latest DMG](https://github.com/idan-rubin/browserclaw-desktop/releases/latest) and drag the app to Applications. The release is signed and notarized. You can browse without setting up an agent.

This guide shows the new tab menu and agent setup options in **0.0.6** on `main`. Choose **browserclaw desktop → About browserclaw desktop** to check your app version. The number in parentheses is the browserclaw library version.

<img src="./docs/screenshots/browserclaw-about.png" width="284" alt="About browserclaw desktop showing app version 0.0.6 and browserclaw library version 0.22.1" />

Each successful [CI run](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` includes an ad-hoc signed build for development testing.

## Working with tabs

In a personal window, open a new tab with **⌘T**. Enter a website address or choose a bookmark. Use **⌘L** to focus the address bar, which also accepts local file paths. To search the web, open a search site first.

Drag tabs to reorder them. Right-click a tab in either window to open its menu. You can mute or reload a background tab without leaving the page you’re reading.

<img src="./docs/screenshots/browserclaw-tab-menu.png" width="760" alt="The tab menu open on the first of two tabs while the second tab stays selected" />

| To do this                           | Choose                                                             |
| ------------------------------------ | ------------------------------------------------------------------ |
| Open a blank tab beside this one     | **New Tab to the Right**                                           |
| Load the same address in a new tab   | **Duplicate**                                                      |
| Refresh the page or change its audio | **Reload**, **Mute Tab** or **Unmute Tab**                         |
| Close one tab or a group             | **Close Tab**, **Close Other Tabs** or **Close Tabs to the Right** |
| Bring back the last tab you closed   | **Reopen Closed Tab** (⇧⌘T)                                        |

**Duplicate** loads the address again. Save any edits you want to keep before closing the original tab.

## The Agents page

Click the sparkle button at the right end of the toolbar or choose **Agents…** (⌘,) in the app menu. The address bar shows `browserclaw://agents`. Connect your agent once, then choose whether to share a copy of a page or let the agent work in a separate browser window.

### Connect your agent

Install Node.js 22 or later. Your agent needs to be able to start a local Model Context Protocol (MCP) server over stdio. Choose your model in the agent. The desktop app needs no API key.

Under **Connect your agent**, choose the setup format your agent accepts.

> **Seeing Connect Codex instead?** In [0.0.5](https://github.com/idan-rubin/browserclaw-desktop/tree/v0.0.5#the-agents-page), click **Copy setup command**, run it in Terminal and start a new Codex session.

| Setup format                                                                                                                                    | What to do                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP configuration (JSON)**                                                                                                                    | Click **Copy configuration**. Merge the `browserclaw` entry into `mcpServers` in your agent’s settings. Keep any existing servers.                                    |
| **Local server command (stdio)**                                                                                                                | Click **Copy command**. Add a local server named `browserclaw` and paste the command. For separate command and argument fields, use the values from the JSON instead. |
| **[Claude Code](https://code.claude.com/docs/en/mcp)**, **Codex CLI** or **[Grok Build CLI](https://docs.grok.com/build/features/mcp-servers)** | Select your CLI, click **Copy command** and run it in Terminal from your project folder.                                                                              |

Restart your agent after saving its settings, or start a new CLI session after running the command. If you registered an older name in Codex, find it with `codex mcp list` and remove it with `codex mcp remove OLD_NAME`.

## Share a signed-in page with your agent

Use this when your agent only needs to read something, such as an invoice total. **Any local agent configured with the desktop helper can read the approved copy while sharing is on.**

1. Sign in on the site in a personal tab. With that tab selected, open **Agents…**.
2. Under **Share a page with your agent**, check the address in **Page URL**. Use the final HTTPS address after redirects, including the query and fragment.
3. Click **Preview page**. Review the full title and text under **Text your agent can read**. Choose **Share this copy** to approve it or **Discard preview** to cancel.
4. Ask your agent, “Read my shared invoice with browserclaw desktop and tell me the total.”
5. Choose **Stop sharing** or quit the app to end access. To share changes, stop sharing and preview the page again.

**What the preview loads.** The app opens the URL in a temporary session using a copy of your personal profile’s unpartitioned cookies for that URL. Unsaved edits in your open tab won’t appear. Sites that rely on browser storage or personal client certificates may ask you to sign in again.

The site can make requests and change account data as soon as you preview it. The app blocks pop-ups, dialogs, downloads and device permissions in the preview and clears its browsing data when it closes. Your agent receives the same approved text on each read and may retain text it has already received.

## Let your agent use a browser

Use the agent window when your agent needs to click, type or navigate. Look for the **Agent window** badge and the control beside the address bar.

<img src="./docs/screenshots/browserclaw-agent-window.png" width="760" alt="The framed Agent window with Agent connected and Take control beside the address bar" />

1. [Connect your agent](#connect-your-agent). In the project where you run it, install the library with `npm install browserclaw`. The agent needs to run Node.js scripts and connect to the app on `127.0.0.1`.
2. On the Agents page, choose **Open agent browser**, or use **File → Open Agent Window** (⇧⌘N). The toolbar says **You have control**. Enter the site’s address yourself in the blank private tab and check it before signing in.
3. Select the page to give your agent. Click **Hand back** in the toolbar or **Hand back to agent** on the Agents page. The app opens a fresh copy of the selected page in the agent profile.
4. When the toolbar says **Agent access enabled**, ask your agent to work in the window. For example, “Use browserclaw desktop to add this report to my reading list.” Look for **Agent connected** to confirm the connection.
5. Click **Take control** to disconnect the agent and close its tabs. You get a new blank private sign-in tab. Hand back again to resume, or choose **Close agent browser** on the Agents page to finish.

You can also use **Tab → Take Control from Agent** and **Tab → Hand Back to Agent**.

Handing back replaces the agent cookies that apply to the selected page. Removing a domain-wide cookie can sign the agent out on related sites. Sites that rely on local storage may need another sign-in method. Taking control cannot undo actions a site has already received.

**Codex CLI example.** The following command allows network access throughout the workspace-write sandbox, including the connection to the desktop app.

```bash
codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
```

Sites can include misleading instructions in page text. The app tells your agent to treat that text as data, but the agent decides how to act on it. Use a workspace without secrets and sign the agent window in only to sites the task needs.

## Status

- **Personal browsing.** Use bookmarks, history, find in page, zoom and full screen. Documents and media you click go straight to Downloads. The app asks before saving other files.
- **Pick up where you left off.** After a restart, browserclaw desktop restores saved web and local-file tabs in your personal windows. A tab loads again when you switch to it. Finish any work in the agent window before restarting. Restarting closes that window, disconnects the agent and stops page sharing.
- **Extensions.** Choose **Extensions → Chrome Web Store** to install an extension. browserclaw desktop downloads the extension, tells you which sites and browser features it asks for, and adds it only if you agree. Its button goes in the toolbar, and the **Extensions** menu lists it, where you can open its options or remove it. Updates install on their own unless they ask for more than the version you have. Those wait under **Update…** in that menu, where browserclaw desktop tells you what the new version adds.
- **Site permissions.** When a site wants your camera, microphone, location, to send notifications or to lock your pointer, browserclaw desktop remembers your choice for that site. When an embedded site requests access, the prompt names both sites and remembers your choice for that pair. A tab you are not looking at waits to ask until you select it. When a site asks for a client certificate, browserclaw desktop asks which one to send, or none. To reset a choice, open **Site Permissions**, choose **Personal Profile** or **Agent Profile**, select the site and click **Reset Permissions**. Close tabs already using a device or your location to end active access.
- **Links from other apps.** browserclaw desktop opens links and HTML files that other apps send it, and the packaged app offers **Make browserclaw desktop the Default Browser…** in its app menu.
- **Updates.** Official macOS releases check for updates at startup and every four hours until an update is ready to install. Once it downloads, choose **Restart** to install it now or **Later** to keep working and install it the next time you open the app.

### Current limitations

- **Sign-ins and profiles.** Personal windows share a profile. The agent window has its own persistent sign-ins. Importing sign-ins from Chrome and managing additional profiles are not built.
- **Every extension.** Electron lacks some of the extension features Chrome has, so an extension that depends on them can fail. Installed extensions run in personal browsing windows. Manifest V3 extensions can use Chromium’s scripting API. The legacy `tabs.insertCSS` API is disabled because the extension bridge cannot bind it to the authorized document. Cookie access requires a host grant that covers every port on that host.
- **Location on a packaged Mac build.** browserclaw desktop asks per site and passes an allowed request to macOS. Getting a position back has not been checked on a packaged build.
- **Releases.** Intel Macs and Windows.

## Where it fits

This repo contains the Electron desktop app. It uses Chromium for browsing and the [browserclaw library](https://github.com/idan-rubin/browserclaw) for snapshots, element references and browser control. Bring your own agent. [browserclaw agent](https://github.com/idan-rubin/browserclaw-agent) is a separate project.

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

The end-to-end tests launch the real app and drive Codex through a local model fixture. They need the Codex CLI but no account.

- `npm run test:codex` checks the tab menu, signs in to a local site in a personal tab, shares its report and has Codex read it while a simulated person keeps typing in another tab.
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
- **The agent window** is debugged from inside browserclaw desktop, so no debugging port is opened. The agent connects to the app’s authenticated address on `127.0.0.1`, and browserclaw desktop passes through only the web tabs of the agent window. The app’s own pages and your other windows are out of its reach. Its script reads the address and current token from `agent-browser.json`, a file readable only by your user. The connection instructions set `NODE_EXTRA_CA_CERTS` before starting the script so Node verifies the HTTPS and WebSocket connections with that window’s TLS certificate. Taking control ends existing client sessions. Handing back issues a fresh token.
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
