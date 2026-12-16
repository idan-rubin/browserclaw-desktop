<h1><picture><source media="(max-width: 520px)" srcset="./docs/header-phone-logo.svg" /><source media="(prefers-color-scheme: dark)" srcset="./docs/header-dark.svg" /><img src="./docs/header.svg" align="absmiddle" alt="browserclaw desktop" /></picture><picture><source media="not all and (max-width: 520px)" srcset="./docs/header-blank.svg" width="0" height="0" /><source media="(prefers-color-scheme: dark)" srcset="./docs/header-phone-title-dark.svg" /><img src="./docs/header-phone-title.svg" align="absmiddle" alt="" /></picture></h1>

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A web browser with a second window for your coding agent. Take that window over at any moment, or give your agent a read-only copy of a page you’re signed in to. It works with the coding agent you already use.

[Download&nbsp;for&nbsp;Mac](https://github.com/idan-rubin/browserclaw-desktop/releases/latest)&nbsp;· [Set&nbsp;up&nbsp;your&nbsp;agent](#connect-your-agent)&nbsp;· [Share&nbsp;a&nbsp;page](#share-a-signed-in-page-with-your-agent)&nbsp;· [Open&nbsp;the&nbsp;agent&nbsp;window](#let-your-agent-use-a-browser)&nbsp;· [Run&nbsp;from&nbsp;source](#run-from-source)

<img src="./docs/screenshots/browserclaw-agent-window.png" width="760" alt="The framed Agent window with Agent connected and Take control beside the address bar" />

## Try it

On an Apple Silicon Mac running macOS 13 or later, open the [latest DMG](https://github.com/idan-rubin/browserclaw-desktop/releases/latest) and drag the app to Applications. The release is signed and notarized. You can browse without setting up an agent.

## Personal browsing

Open websites and local files from the address bar. Drag tabs to reorder them, use the star to bookmark a page, or press **⌘F** to find text. The address bar doesn’t search yet, so open a search site first.

<img src="./docs/screenshots/browserclaw.png" width="760" alt="A browserclaw desktop window with three tabs, the address bar and a bookmarked Wikipedia article" />

## The Agents page

Click the sparkle button at the right end of the toolbar or choose **Agents…** (⌘,) in the app menu. The address bar shows `browserclaw://agents`. Connect your agent once, then choose whether to share a copy of a page or let the agent work in a separate browser window.

<img src="./docs/screenshots/browserclaw-agents.png" width="760" alt="The Agents page with MCP configuration (JSON) selected, a Page URL field for previews and an Open agent browser button" />

### Connect your agent

You need Node.js 22 or later and an agent that can start a local Model Context Protocol (MCP) server over stdio. The app needs no API key, because your agent uses its own model.

Under **Connect your agent**, choose the setup format your agent accepts.

| Setup format                                                                                                                                    | What to do                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP configuration (JSON)**                                                                                                                    | Click **Copy configuration**. Merge the `browserclaw` entry into `mcpServers` in your agent’s settings. Keep any existing servers.                                    |
| **Local server command (stdio)**                                                                                                                | Click **Copy command**. Add a local server named `browserclaw` and paste the command. For separate command and argument fields, use the values from the JSON instead. |
| **[Claude Code](https://code.claude.com/docs/en/mcp)**, **Codex CLI** or **[Grok Build CLI](https://docs.grok.com/build/features/mcp-servers)** | Select your CLI, click **Copy command** and run it in Terminal from your project folder.                                                                              |

Restart your agent after saving its settings, or start a new CLI session after running the command.

## Share a signed-in page with your agent

Use this when your agent only needs to read something, such as an invoice total. **Every agent you have connected can read the approved copy while sharing is on.**

1. Sign in on the site in a personal tab. With that tab selected, open **Agents…**.
2. Under **Share a page with your agent**, check the address in **Page URL**. Use the final HTTPS address after redirects, including the query and fragment.
3. Click **Preview page**. This loads the page, so the site can make requests and change account data before you approve anything. Review the full title and text under **Text your agent can read**, then choose **Share this copy** to approve it or **Discard preview** to cancel.
4. Ask your agent, “Read my shared invoice with browserclaw desktop and tell me the total.”
5. Choose **Stop sharing** or quit the app to end access. To share changes, stop sharing and preview the page again.

**What the preview loads.** The app opens the URL in a temporary session using a copy of your personal profile’s cookies for that URL. Unsaved edits in your open tab won’t appear. Sites that rely on browser storage or personal client certificates may ask you to sign in again.

The app blocks pop-ups, dialogs, downloads and device permissions in the preview and clears its browsing data when it closes. Your agent receives the same approved text on each read and may retain text it has already received.

## Let your agent use a browser

Use the agent window when your agent needs to click, type or navigate. Look for the **Agent window** badge and the control beside the address bar.

Sites can include misleading instructions in page text. The app tells your agent to treat that text as data, but the agent decides how to act on it. Use a workspace without secrets and sign the agent window in only to sites the task needs.

1. [Connect your agent](#connect-your-agent). In the project where you run it, install the library with `npm install browserclaw`. The agent needs to run Node.js scripts and connect to the app on `127.0.0.1`. Codex CLI needs a flag for that, shown in the example below.
2. On the Agents page, choose **Open agent browser**, or use **File → Open Agent Window** (⇧⌘N). The toolbar says **You have control**. Enter the site’s address yourself in the blank tab and check it before signing in.
3. Select the page to give your agent. Click **Hand back** in the toolbar or **Hand back to agent** on the Agents page. The app opens a fresh copy of the selected page in the agent profile.
4. When the toolbar says **Agent access enabled**, ask your agent to work in the window. For example, “Use browserclaw desktop to add this report to my reading list.” Look for **Agent connected** to confirm the connection.
5. Click **Take control** to disconnect the agent and close its tabs. You get a new blank tab where you can sign in yourself. Hand back again to resume, or choose **Close agent browser** on the Agents page to finish.

You can also use **Tab → Take Control from Agent** and **Tab → Hand Back to Agent**.

Handing back replaces the agent cookies that apply to the selected page. Removing a domain-wide cookie can sign the agent out on related sites. Sites that rely on local storage may need another sign-in method. Taking control cannot undo actions a site has already received.

**Codex CLI example.** The following command allows network access throughout the workspace-write sandbox, including the connection to browserclaw desktop.

```bash
codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
```

## More in the browser

- **Downloads.** Documents and media you click go straight to Downloads. The app asks before saving other files.
- **Session restore.** After a restart, your personal tabs come back and load when you switch to them. Restarting closes the agent window, disconnects the agent and stops page sharing, so finish work there first.
- **Extensions.** Choose **Extensions → Chrome Web Store** to install one. The app shows which sites and browser features it asks for and adds it only if you agree. Open its options or remove it from the **Extensions** menu. An update that asks for more waits under **Update…** until you approve it.
- **Site permissions.** The app remembers your answer for each site when it asks for your camera, microphone, location, notifications or pointer lock. To reset one, open **Site Permissions**, choose **Personal Profile** or **Agent Profile**, select the site and click **Reset Permissions**.
- **Links from other apps.** The app opens links and HTML files that other apps send it. Choose **Make browserclaw desktop the Default Browser…** in the app menu to make it your default.
- **Updates.** The app checks for updates at startup and every four hours. When one has downloaded, choose **Restart** to install it now or **Later** to install it the next time you open the app.

## Current limitations

- **Sign-ins and profiles.** Personal windows share one profile and the agent window has its own. You can’t import sign-ins from Chrome or add profiles yet.
- **Extensions.** Some Chrome extensions won’t work, because Electron lacks some of Chrome’s extension features. Extensions run in personal windows only. [How the pieces talk](./docs/architecture.md) lists the details.
- **Location.** Sites can ask for your location, but getting a position back is untested in the packaged app.
- **Other platforms.** No Intel Mac or Windows builds yet.

## Run from source

Requires Node 22 or later.

```bash
npm ci
npm run build
npm start
```

Source launches use a separate `browserclaw Development` profile in the OS app-data folder. The packaged app uses the `browserclaw` profile and its encrypted cookies.

On macOS, the menu bar shows **browserclaw desktop** in both development and packaged builds.

`npm start` applies the packaged app’s local-file isolation setting to the development Electron binary. A direct source launch with stock Electron blocks local files until you run `npm start`.

Each successful [CI run](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` includes an ad-hoc signed build for development testing.

Tests, packaging and the source layout are in [CONTRIBUTING.md](./CONTRIBUTING.md). [How the pieces talk](./docs/architecture.md) explains how the app, websites and your agent are kept apart.

## Related projects

browserclaw desktop is built on Electron and the [browserclaw library](https://github.com/idan-rubin/browserclaw), which provides snapshots, element references and browser control. [browserclaw agent](https://github.com/idan-rubin/browserclaw-agent) is a separate project.

## License

[MIT](./LICENSE)
