import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MAC_CHROME = 'Google Chrome.app/Contents/MacOS/Google Chrome';
const POLL_MS = 50;

export interface ChromeLaunch {
  executable: string;
  profile: string;
  extraArgs?: readonly string[];
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export interface AgentChrome {
  port: number;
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

function publishedPort(profile: string): number | undefined {
  let published: string;
  try {
    published = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8');
  } catch {
    return undefined;
  }
  const [port, path] = published.trim().split('\n');
  if (port === undefined || path === undefined || !/^\d{1,5}$/.test(port)) return undefined;
  return Number(port);
}

export async function launchAgentChrome({
  executable,
  profile,
  extraArgs = [],
  startupTimeoutMs = 20_000,
  stopTimeoutMs = 5_000,
}: ChromeLaunch): Promise<AgentChrome> {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  rmSync(join(profile, 'DevToolsActivePort'), { force: true });
  const chrome = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      ...extraArgs,
      'about:blank',
    ],
    { stdio: 'ignore' },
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

  async function stop(): Promise<void> {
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

  const deadline = Date.now() + startupTimeoutMs;
  for (;;) {
    const port = publishedPort(profile);
    if (port !== undefined && !life.over) return { port, exited, stop };
    if (life.over) {
      // A second Chrome on the same profile hands off to the first one and exits.
      throw new Error(
        'Chrome closed before the agent browser was ready. If an agent browser window is still open, close it and try again.',
      );
    }
    if (Date.now() >= deadline) {
      await stop();
      throw new Error('Chrome took too long to open the agent browser. Try again.');
    }
    await delay(POLL_MS);
  }
}
