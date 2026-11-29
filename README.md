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
- **Take control and resume.** Step in at any moment. Codex is stopped until you hand the browser back, then continues on the page you left open.

Not built yet:

- **Sign-ins and profiles.** Bringing chosen sign-ins over from Chrome, and choosing or clearing a profile.
- **More agents.** Claude Code and Cursor.
- **Releases.** Developer ID signing, notarization, auto-update, Intel Macs and Windows.

The [ego(lite) parity review](./docs/ego-lite-parity.md) tracks the remaining capabilities and the user workflows that will verify them.

## Try it

There are no releases yet. Every run of the [CI workflow](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` uploads an Apple Silicon build as the `browserclaw-mac-arm64` artifact (GitHub sign-in required to download).

You need an Apple Silicon Mac, Chrome 144 or later, and the Codex CLI.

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

1. Copy the Codex setup command from keela and run it once in your terminal, as above.
2. In keela, choose **Open agent browser**. keela opens a Chrome window with its own profile, apart from your everyday Chrome. Sign in there to whatever Codex should use.
3. Start Codex with local network access, then ask it, for example, “Use the browserclaw keela browser to add the report to my reading list.”

   ```bash
   codex --sandbox workspace-write -c sandbox_workspace_write.network_access=true
   ```

   Codex drives the window from a script it writes with the [browserclaw](https://github.com/idan-rubin/browserclaw) library. The script reaches keela on `127.0.0.1`, which Codex's sandbox blocks unless network access is on.

4. Choose **Take control** whenever you want the browser to yourself, to sign in or to correct a step. Codex is cut off, even in the middle of an action, and kept out until you choose **Hand back to Codex**. It then carries on with the page you left open. Codex does not see what you type while you have control; after you hand back, it can read whatever the page shows.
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
- `npm run test:agent` opens the agent browser, has an agent place an order with the browserclaw library, takes control while a person signs in, hands back, and checks that the agent resumes on the same page without ever receiving the password.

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
- **The agent browser** is Chrome, started by keela on its own profile. An agent reaches it through a second address on `127.0.0.1` that keela serves, with its own token, and keela passes the traffic on to Chrome. That is where **Take control** acts: keela closes the agent's connections and refuses new ones until you hand back. The address and token sit in `agent-browser.json`, readable only by your user, and the agent's script reads them there, so the token stays out of the model's input.
- **What take control does not cover.** Chrome's own debugging port is open on `127.0.0.1` without a token while the agent browser runs; Chrome offers no way to protect it. Take control stops an agent that connects the way keela tells it to. It is not a barrier against other software running under your account.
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
