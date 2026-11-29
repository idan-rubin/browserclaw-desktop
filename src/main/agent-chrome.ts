import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ChromePipe } from './chrome-transport';
import type { ChromeTransport } from './chrome-transport';

const MAC_CHROME = 'Google Chrome.app/Contents/MacOS/Google Chrome';

export interface ChromeLaunch {
  executable: string;
  profile: string;
  extraArgs?: readonly string[];
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export interface AgentChrome {
  readonly pid: number;
  readonly transport: ChromeTransport;
  exited: Promise<void>;
  stop(): Promise<void>;
}

export function findChrome(
  candidates: readonly string[] = [
    join('/Applications', MAC_CHROME),
    join(homedir(), 'Applications', MAC_CHROME),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ],
): string {
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error('Install Google Chrome to open the agent browser.');
  return found;
}

export async function launchAgentChrome({
  executable,
  profile,
  extraArgs = [],
  startupTimeoutMs = 20_000,
  stopTimeoutMs = 5_000,
}: ChromeLaunch): Promise<AgentChrome> {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const chrome = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      ...extraArgs,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const life = { over: false };
  const exited = new Promise<void>((resolve) => {
    const end = (): void => {
      life.over = true;
      resolve();
    };
    chrome.once('exit', end);
    chrome.once('error', end);
  });
  // A failed spawn reports its error asynchronously and has no process to signal.
  const pid = chrome.pid;
  if (pid === undefined) {
    await exited;
    throw new Error('Google Chrome could not be started. Check that it is installed and try again.');
  }

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopping ??= shutdown();
    return stopping;
  }

  async function shutdown(): Promise<void> {
    if (!life.over) chrome.kill('SIGTERM');
    const patience = new AbortController();
    try {
      await Promise.race([exited, delay(stopTimeoutMs, undefined, { signal: patience.signal })]);
    } finally {
      patience.abort();
    }
    if (!life.over) chrome.kill('SIGKILL');
    await exited;
  }

  // Chrome reads fd 3 and writes fd 4. These inherited pipes have no address another process can dial.
  const transport = new ChromePipe(chrome.stdio[4] as Readable, chrome.stdio[3] as Writable, () => {
    void stop();
  });
  void exited.then(() => {
    transport.close();
  });
  try {
    await transport.query('Browser.getVersion', startupTimeoutMs);
    return { pid, transport, exited, stop };
  } catch (error) {
    await stop();
    throw new Error('Chrome did not become ready. Quit any remaining agent browser instance and try again.', {
      cause: error,
    });
  }
}
