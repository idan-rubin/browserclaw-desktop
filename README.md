# browserclaw keela

[![CI](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml/badge.svg)](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A desktop app that runs [browserclaw](https://github.com/idan-rubin/browserclaw) agents in your own Chrome. Mac first.

You describe a task. The agent opens a Chrome window, works through it step by step while you watch, and asks you when it needs something only you have.

![keela with a task paused on a question for the user](./docs/screenshots/task-question.png)

## Where it fits

Three layers, each in its own repo:

- **[browserclaw](https://github.com/idan-rubin/browserclaw)** is the library: snapshots, element refs, browser control.
- **[browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent)** is the agent: it reads the snapshot, asks a model for the next action, and checks that it worked.
- **browserclaw keela** (this repo) is the app: a window, your model key, and the agent running locally.

The app is an Electron shell. It starts the agent service as a child process on its own Node runtime and talks to it over the same HTTP and SSE API the web playground uses. No Docker, no MinIO and no VNC.

## Status

Early. What works today:

- Start a task with a prompt and an optional start page. The agent drives a visible Chrome window.
- Watch the steps live, stop a task, and answer the agent when it asks a question. Enter passwords and verification codes directly in the browser.
- Run one task at a time. On macOS, closing and reopening the keela window restores recent task cards and any pending question while the app stays running.
- See tasks grouped under **Needs attention**, **Running** and **Done**. The Dock icon shows a badge while a task waits for you, and **Clean up** clears finished tasks.
- Pick a provider and model: Anthropic, OpenAI or Google Gemini. Your API key is encrypted with the system keychain and never reaches the page that draws the UI.
- Share one signed-in Chrome page with a local Codex CLI session. Codex reads it in a background tab using its own model access.

Not built yet:

- **Profile selection.** Normal tasks use the default BrowserClaw-managed profile, which can retain site logins across launches and can also be used by other BrowserClaw tools. The signed-in reader uses the existing Chrome connection you approve. keela does not yet import your everyday browser profile or let you select or clear a managed profile.
- **Skills.** The agent's skill, lesson and trajectory stores speak S3 only, so the app runs without a skill catalog and skips post-processing. Local-disk stores come next.
- **External agent actions.** The Codex integration currently reads one shared page. Interactive actions, multi-page tasks and integrations tested with Claude Code and Cursor remain open.
- **Releases.** Developer ID signing, notarization, auto-update, Intel Macs and Windows.

The [ego(lite) parity review](./docs/ego-lite-parity.md) tracks the remaining capabilities and the user workflows that will verify them.

## Try it

There are no releases yet. Every run of the [CI workflow](https://github.com/idan-rubin/browserclaw-desktop/actions/workflows/ci.yml) on `main` uploads an Apple Silicon build as the `browserclaw-mac-arm64` artifact (GitHub sign-in required to download).

You need an Apple Silicon Mac, Chrome, Brave or Edge, and an API key from Anthropic, OpenAI or Google.

The build is ad-hoc signed for now, so macOS will not open a downloaded copy on a double-click. After moving the app to Applications, either allow it under System Settings → Privacy & Security → Open Anyway, or run:

```bash
xattr -dr com.apple.quarantine /Applications/browserclaw.app
```

## Read a signed-in page from Codex

You need the local Codex CLI and Chrome 144 or later. Start Chrome and sign in to the site as usual.

1. In Chrome, open `chrome://inspect/#remote-debugging` and enable remote debugging. Chrome will ask you to allow the keela connection when you share a page.
2. Open keela and use **Share a page with Codex**. Enter the full URL of a report or other page and approve the Chrome prompt. Pick a page whose visible text you want to send to Codex.
3. Copy the Codex setup command from keela and run it once in your terminal. Start a new Codex session so it loads the tool.
4. Ask Codex, for example, “Read my shared report with browserclaw keela and tell me the invoice total.” You can keep typing in your usual tab. **Stop sharing** or quit keela to end access.

<img src="./docs/screenshots/codex-sharing.png" width="728" alt="The Share a page with Codex card while a page is shared" />

Each read opens the approved address in a temporary background tab with your existing site session. Unsaved edits in an already-open tab are outside the reader. The tool returns the page title and a bounded amount of visible text. The built-in agent's model key is optional for this workflow.

## Run from source

Requires Node 22 or later, git, and Chrome, Brave or Edge.

```bash
npm ci
npm run build   # fetches and builds the agent service, then builds the app
npm start
```

`npm run build:service` fetches the pinned browserclaw-agent commit, builds it, and stages a production copy in `.stage/service`. `npm run build:app` rebuilds only the app.

## The agent service

The app ships browserclaw-agent 0.8.9 with browserclaw 0.21.1. [`agent-service.json`](./agent-service.json) pins the agent by commit:

```json
{
  "repository": "https://github.com/idan-rubin/browserclaw-agent.git",
  "version": "0.8.9",
  "commit": "4d4c0af64936dd453e0c1e997dceaa00ef78aab7"
}
```

To move to a newer agent, change the commit (and the version label), then run `npm run build` and `npm run test:e2e`.

To build against a local checkout while you work on the agent:

```bash
BROWSERCLAW_AGENT_DIR=../browserclaw-agent npm run build:service
```

## Test

```bash
npm run lint && npm run format:check && npm run typecheck && npm run test:unit
npm run test:e2e
```

The end-to-end test launches the real app, saves a key through the UI, runs one task against a local page in a real Chrome window, and checks the answer the app shows. It also checks that the agent service answers on loopback and on no other network interface. A local stub stands in for the model, so it needs no API key.

After building, `npm run test:sharing` checks the signed-in reader and Codex bridge. With Codex CLI installed, `npm run test:codex` exercises a signed-in report using a disposable Chrome profile and a local model fixture. CI runs it in the packaged Mac app and from source on Linux.

On Linux, run it under a display: `xvfb-run -a npm run test:e2e`.

To test a packaged build, point it at the binary:

```bash
BROWSERCLAW_KEELA_EXECUTABLE="$PWD/release/mac-arm64/browserclaw.app/Contents/MacOS/browserclaw" npm run test:e2e
```

CI runs all of this on Linux, then builds the macOS app, verifies its signature, and runs the same end-to-end test against the packaged app.

## Package

```bash
npm run dist:mac   # release/browserclaw-<version>-arm64.dmg and .zip
```

## How the pieces talk

- **The agent service** listens on `127.0.0.1` only, on a port picked at launch, and accepts only requests carrying a token generated for that launch.
- **The page** that draws the UI has no Node access. It runs sandboxed with context isolation and can only call the handful of functions in [`src/shared/api.ts`](./src/shared/api.ts).
- **Your API key** is encrypted with the system keychain, stays in the main process, and is sent only to the local agent service when a task starts.
- **App data** lives in the OS app-data folder (`~/Library/Application Support/browserclaw` on macOS). It includes settings, a service lifecycle log and the pinned agent’s prompt logs. Prompt logs can contain the original task text and URLs. Task cards stay in memory until the app quits.

## Layout

| Path                   | What it is                                                           |
| ---------------------- | -------------------------------------------------------------------- |
| `src/main`             | Main process: window, service lifecycle, runs, settings              |
| `src/preload`          | The bridge exposed to the page as `window.browserclaw`               |
| `src/renderer`         | The page: plain HTML, CSS and TypeScript                             |
| `src/shared`           | Types shared by all three                                            |
| `scripts`              | Build helpers                                                        |
| `test`                 | End-to-end test                                                      |
| `agent-service.json`   | The pinned browserclaw-agent version                                 |
| `electron-builder.yml` | Packaging config                                                     |
| `.stage`               | Fetched agent source and its staged build (generated, not committed) |

## License

[MIT](./LICENSE)
