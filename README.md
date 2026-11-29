# browserclaw keela

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A desktop app that lets the coding agent you already use work with pages in your own Chrome. Mac first.

Today it does one thing: you share one signed-in page, and Codex reads it. Letting an agent act in the browser, and letting you take control and hand it back, come next.

<img src="./docs/screenshots/codex-sharing.png" width="760" alt="keela while a page is shared with Codex" />

## Where it fits

Three projects, each in its own repo:

- **[browserclaw](https://github.com/idan-rubin/browserclaw)** is the library: snapshots, element refs, browser control.
- **[browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent)** is our own agent, a separate product. keela does not include it.
- **browserclaw keela** (this repo) is the desktop app for people who bring their own agent: Codex today, Claude Code and Cursor to follow.

The app is an Electron window. It works with the Chrome you already have; no browser is embedded.

## Status

Early. What works today:

- Share one signed-in Chrome page with a local Codex CLI session. Codex reads its title and visible text in a background tab, using its own model access. keela asks for no API key.

Not built yet:

- **Agents that act.** An agent attaching through the browserclaw library to a Chrome window that keela owns, so it can click and type as well as read.
- **Take control and resume.** Stepping in at any moment, with the agent stopped until you hand the browser back.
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
npm run build && npm run test:sharing
```

`npm run test:sharing` checks the signed-in reader and the Codex connection. With the Codex CLI installed, `npm run test:codex` launches the real app, shares a signed-in report from a disposable Chrome profile, and has Codex read it through a local model fixture, so it needs no account. On Linux, run it under a display: `xvfb-run -a npm run test:codex`.

To test a packaged build, point it at the binary:

```bash
BROWSERCLAW_KEELA_EXECUTABLE="$PWD/release/mac-arm64/browserclaw.app/Contents/MacOS/browserclaw" npm run test:codex
```

CI runs all of this on Linux, then builds the macOS app, verifies its signature, and runs the Codex test against the packaged app.

## Package

```bash
npm run dist:mac   # release/browserclaw-<version>-arm64.dmg and .zip
```

## How the pieces talk

- **The page** that draws the UI has no Node access. It runs sandboxed with context isolation and can only call the handful of functions in [`src/shared/api.ts`](./src/shared/api.ts).
- **The Codex connection** exists only while a page is shared. It listens on `127.0.0.1`, on a port picked when sharing starts, and accepts only requests carrying a token generated for that share. The port and token sit in a file only your user can read.
- **App data** lives in the OS app-data folder (`~/Library/Application Support/browserclaw` on macOS). keela does not store the pages Codex reads.

## Layout

| Path                   | What it is                                               |
| ---------------------- | -------------------------------------------------------- |
| `src/main`             | Main process: window, page sharing, the Codex connection |
| `src/preload`          | The bridge exposed to the page as `window.browserclaw`   |
| `src/renderer`         | The page: plain HTML, CSS and TypeScript                 |
| `src/shared`           | Types shared by all three                                |
| `scripts`              | Build helper and the tool Codex starts                   |
| `test`                 | Sharing tests and the Codex end-to-end test              |
| `electron-builder.yml` | Packaging config                                         |

## License

[MIT](./LICENSE)
