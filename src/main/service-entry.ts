// Entry point of the agent service's child process. It runs on the app's Node runtime
// (ELECTRON_RUN_AS_NODE), not in Electron's main process, so it must not import 'electron'.
import { Server } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK = '127.0.0.1';

type Listen = (this: Server, ...args: unknown[]) => Server;

function isPortOptions(value: unknown): value is { port: number } {
  return typeof value === 'object' && value !== null && 'port' in value && !('path' in value);
}

/**
 * The agent service listens on every network interface, which suits the Docker setup it
 * was written for. On a desktop that would expose the local agent API to the network and
 * raise the macOS firewall prompt. Every TCP listener in this process is therefore bound
 * to loopback. Remove this once the service takes a bind address of its own.
 */
function listenOnLoopbackOnly(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- always re-bound with call/apply below
  const original = Server.prototype.listen as unknown as Listen;
  const patched: Listen = function (...args) {
    const [first, ...rest] = args;
    if (typeof first === 'number') {
      const callback = rest.find((arg) => typeof arg === 'function');
      return original.call(this, first, LOOPBACK, ...(callback === undefined ? [] : [callback]));
    }
    if (isPortOptions(first)) return original.call(this, { ...first, host: LOOPBACK }, ...rest);
    return original.apply(this, args);
  };
  Server.prototype.listen = patched;
}

async function main(): Promise<void> {
  const dist = process.env.BROWSERCLAW_SERVICE_DIST;
  if (dist === undefined || dist === '') throw new Error('BROWSERCLAW_SERVICE_DIST is not set.');

  listenOnLoopbackOnly();

  // Test seam: the end-to-end test loads one extra ES module before the service starts,
  // to point the service at a stub model. Honored only when BROWSERCLAW_DESKTOP_TEST=1.
  const preload =
    process.env.BROWSERCLAW_DESKTOP_TEST === '1' ? process.env.BROWSERCLAW_DESKTOP_SERVICE_PRELOAD : undefined;
  if (preload !== undefined && preload !== '') await import(pathToFileURL(preload).href);

  await import(pathToFileURL(join(dist, 'server.js')).href);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
