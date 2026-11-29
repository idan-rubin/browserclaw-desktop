# browserclaw keela

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A desktop app that lets the coding agent you already use work with pages in your own Chrome. Mac first.

Today it does two things with Codex. Codex can read one signed-in page that you share from your own Chrome. And Codex can click and type in a separate Chrome window that keela opens, where you can take control at any moment and hand it back.

<img src="./docs/screenshots/keela.png" width="760" alt="keela with the agent browser open and Codex connected" />

## Where it fits

Three projects, each in its own repo:

- **[browserclaw](https://github.com/idan-rubin/browserclaw)** is the library: snapshots, element refs, browser control.
- **[browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent)** is our own agent, a separate product. keela does not include it.
- **browserclaw keela** (this repo) is the desktop app for people who bring their own agent: Codex today, Claude Code and Cursor to follow.

The app is an Electron window. It works with the Chrome you already have; no browser is embedded. Agents act through the browserclaw library.

## Status

Early. What works today:

- **Read a shared page.** Share one signed-in Chrome page with a local Codex CLI session. Codex reads its title and visible text in a background tab, using its own model access. keela asks for no API key.
- **Agents that act.** Codex attaches through the browserclaw library to a Chrome window that keela owns, so it can click and type as well as read.
- **Take control and resume.** Disconnect Codex while you use the window. When you hand it back, Codex makes a new connection and reads the page you left open.

Not built yet:

- **Sign-ins and profiles.** Bringing chosen sign-ins over from Chrome, and choosing or clearing a profile.
- **More agents.** Claude Code and Cursor.
- **Releases.** Developer ID signing, notarization, auto-update, Intel Macs and Windows.

The [ego(lite) parity review](./docs/ego-lite-parity.md) tracks the remaining capabilities and the user workflows that will verify them.

## Try it

There are no releases yet. Every run of the [CI workflow](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` uploads an Apple Silicon build as the `browserclaw-mac-arm64` artifact (GitHub sign-in required to download).

You need an Apple Silicon Mac, Chrome 144 or later, and the Codex CLI. To let Codex act in the agent browser, you also need Node.js 22 or later, npm, and the browserclaw library in the project that runs the script.

The build is ad-hoc signed for now, so macOS will not open a downloaded copy on a double-click. After moving the app to Applications, either allow it under System Settings → Privacy & Security → Open Anyway, or run:

```bash
xattr -dr com.apple.quarantine /Applications/browserclaw.app
```

## Read a signed-in page from Codex

Start Chrome and sign in to the site as usual.

1. In Chrome, open `chrome://inspect/#remote-debugging` and enable remote debugging. Chrome will ask you to allow the keela connection when you share a page.
2. Open keela and use **Share a page with Codex**. Enter the full URL of a report or other page and approve the Chrome prompt. Pick a page whose visible text you want to send to Codex.
3. Copy the Codex setup command from keela and run it once in your terminal. Start a new Codex session so it loads the tool.
4. Ask Codex, for example, “Read my shared report with browserclaw keela and tell me the invoice total.” You can keep typing in your usual tab. **Stop sharing** or quit keela to end access.

Each read opens the approved address in a temporary background tab with your existing site session. Unsaved edits in an already-open tab are outside the reader. The tool returns the page title and a bounded amount of visible text.

## Let Codex act in a browser

1. Copy the Codex setup command from keela and run it once in your terminal, as above. In the project where you will start Codex, run `npm install browserclaw` so a Node.js script in that project can import the library.
2. In keela, choose **Open agent browser**. keela opens a Chrome window with its own profile, apart from your everyday Chrome. Choose **Take control** before signing in.
3. When the page is ready, choose **Hand back to Codex** if you took control. Start Codex with local network access, then ask it, for example, “Use the browserclaw keela browser to add the report to my reading list.”

   ```bash
   codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
   ```

   Codex drives the window from a script it writes with the [browserclaw](https://github.com/idan-rubin/browserclaw) library. The command enables network access throughout Codex’s workspace-write sandbox, including the script’s connection to keela on `127.0.0.1`.

4. Choose **Take control** whenever you want the browser to yourself, to sign in or to correct a step. keela disconnects agent clients, revokes their credential, and blocks new connections while you have control. Work already started in the page can still finish, including a form submission or a timer. When you choose **Hand back to Codex**, Codex reads a new credential, connects again, and takes a fresh snapshot. It can then see what the page shows.
5. **Close agent browser** or quit keela to end access.

## Run from source

Requires Node 22 or later and Chrome 144 or later.

```bash
npm ci
npm run build
npm start
```

## Test

```bash
npm run lint && npm run format:check && npm run typecheck
npm run build && npm test
```

`npm test` runs the unit tests and fails if any file under test drops below 98% of lines, 95% of branches or 100% of functions. It covers everything in `src/main` that runs without Electron, and the tool Codex starts. The Electron wiring, the page and the preload bridge are covered by the end-to-end tests instead.

The end-to-end tests launch the real app and drive Codex through a local model fixture, so they need the Codex CLI and Chrome but no account:

- `npm run test:codex` shares a signed-in report from a disposable Chrome profile and has Codex read it.
- `npm run test:agent` opens the agent browser, uses a BrowserClaw script to place an order, then takes control while a simulated person signs in. It checks that work already started in the page can finish, the old script loses access, and a fresh connection resumes on the same page. The test checks captured Codex inputs and script output for the password and connection tokens.

On Linux, run them under a display: `xvfb-run -a npm run test:agent`. To test a packaged build, point them at the binary:

```bash
BROWSERCLAW_KEELA_EXECUTABLE="$PWD/release/mac-arm64/browserclaw.app/Contents/MacOS/browserclaw" npm run test:agent
```

CI runs all of this on Linux. On macOS it runs the unit tests, builds the app, verifies its signature, and runs both end-to-end tests against the packaged app. There the agent in `test:agent` runs inside Codex's sandbox with the network setting shown above.

## Package

```bash
npm run dist:mac   # release/browserclaw-<version>-arm64.dmg and .zip
```

## How the pieces talk

- **The page** that draws the UI has no Node access. It runs sandboxed with context isolation and can only call the handful of functions in [`src/shared/api.ts`](./src/shared/api.ts).
- **The Codex connection** exists only while a page is shared or the agent browser is open. It listens on `127.0.0.1`, on a port picked when it opens, and accepts only requests carrying a token generated at that moment. The port and token sit in a file only your user can read.
- **The agent browser** runs Chrome with its own profile. Chrome exchanges debugging messages with keela through a private pipe. The agent connects to keela’s authenticated address on `127.0.0.1`. Its script reads the address and current token from `agent-browser.json`, a file readable only by your user. Taking control ends existing client sessions. Handing back issues a fresh token.
- **App data** lives in the OS app-data folder (`~/Library/Application Support/browserclaw` on macOS), including the agent browser's profile. keela does not store the pages Codex reads.

## Layout

| Path                   | What it is                                             |
| ---------------------- | ------------------------------------------------------ |
| `src/main`             | Main process: window, page sharing, the agent browser  |
| `src/preload`          | The bridge exposed to the page as `window.browserclaw` |
| `src/renderer`         | The page: plain HTML, CSS and TypeScript               |
| `src/shared`           | Types shared by all three                              |
| `scripts`              | Build helper and the tool Codex starts                 |
| `test`                 | Unit tests and the two end-to-end tests                |
| `electron-builder.yml` | Packaging config                                       |

## License

[MIT](./LICENSE)
