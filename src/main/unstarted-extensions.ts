import type { MessageBoxOptions } from 'electron';
import { setTimeout as delay } from 'node:timers/promises';

const CHOICES = ['open', 'restart', 'show-folder', 'quit'] as const;
export const STILL_STARTING = 'An installed extension has not finished starting after one minute.';

function startPrompt(message: string, reasons: string): MessageBoxOptions {
  return {
    type: 'warning',
    message,
    detail: `${reasons}\n\nbrowserclaw desktop can open anyway. Pages will load without what could not start.`,
    buttons: ['Open Anyway', 'Restart', 'Show Extensions Folder and Quit', 'Quit'],
    defaultId: CHOICES.indexOf('open'),
    cancelId: CHOICES.indexOf('quit'),
  };
}

export function unstartedPrompt(unstarted: readonly string[]): MessageBoxOptions {
  const message =
    unstarted.length === 1 ? 'An installed extension could not start.' : 'Some installed extensions could not start.';
  return startPrompt(message, unstarted.join('\n'));
}

export const unloadedPrompt = (error: unknown): MessageBoxOptions =>
  startPrompt(
    'browserclaw desktop could not load your installed extensions.',
    error instanceof Error ? error.message : String(error),
  );

export const startChoice = (response: number): (typeof CHOICES)[number] => CHOICES[response] ?? 'quit';

export async function startedWithin(starting: Promise<string[]>, patienceMs: number): Promise<string[]> {
  const patience = new AbortController();
  try {
    return await Promise.race([starting, delay(patienceMs, [STILL_STARTING], { signal: patience.signal })]);
  } finally {
    patience.abort();
  }
}
