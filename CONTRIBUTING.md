# Contributing

Start with [Run from source](./README.md#run-from-source). [How the pieces talk](./docs/architecture.md) explains how the app, websites and your agent are kept apart.

## Test

```bash
npm run lint && npm run format:check && npm run typecheck
npm run build && npm test
```

`npm test` runs the unit tests and fails if any file under test drops below 98% of lines, 95% of branches or 100% of functions. It covers everything in `src/main` that runs without Electron, and the local MCP helper. The Electron wiring, the browser windows, the app’s pages and the preload bridges are covered by the end-to-end tests instead.

The end-to-end tests launch the real app and drive Codex through a local model fixture. They need the Codex CLI but no account.

- `npm run test:codex` signs in to a local site in a personal tab, shares its report and has Codex read it while a simulated person keeps typing in another tab.
- `npm run test:agent` opens the agent window, uses a BrowserClaw script to place an order, then takes control while a simulated person signs in. It checks that the person signs in from a fresh tab, that the old connection loses access, and that the agent resumes on a newly loaded signed-in page. It also has a page open two tabs and checks that the one at a refused address is never requested. The test checks captured Codex inputs and script output for the password and connection tokens.

On Linux, run the tests under a display with `xvfb-run -a npm run test:agent`. On macOS, build the app with the inspector enabled for Playwright and run both packaged tests.

```bash
npm run dist:test
export BROWSERCLAW_EXECUTABLE="$PWD/release/e2e/mac-arm64/browserclaw.app/Contents/MacOS/browserclaw"
npm run test:codex
npm run test:agent
```

CI runs all of this on Linux. On macOS it runs the unit tests, builds the app, verifies its signature, and runs both end-to-end tests against the packaged app. There the agent in `test:agent` runs inside Codex's sandbox with the network setting shown in the [README](./README.md#let-your-agent-use-a-browser).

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
