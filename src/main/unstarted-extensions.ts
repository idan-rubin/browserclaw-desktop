import type { MessageBoxOptions } from 'electron';

export type StartChoice = 'open' | 'restart' | 'show-folder' | 'quit';

const CHOICES: readonly StartChoice[] = ['open', 'restart', 'show-folder', 'quit'];
export const STILL_STARTING = 'An installed extension has not finished starting after one minute.';

function startPrompt(message: string, reasons: string): MessageBoxOptions {
  return {
    type: 'warning',
    message,
    detail: `${reasons}\n\nkeela can open anyway. Pages will load without what could not start.`,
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
    'keela could not load your installed extensions.',
    error instanceof Error ? error.message : String(error),
  );

export const startChoice = (response: number): StartChoice => CHOICES[response] ?? 'quit';

export async function startedWithin(starting: Promise<string[]>, patienceMs: number): Promise<string[]> {
  let timeout: NodeJS.Timeout | undefined;
  const slow = new Promise<string[]>((resolve) => {
    timeout = setTimeout(() => {
      resolve([STILL_STARTING]);
    }, patienceMs);
  });
  try {
    return await Promise.race([starting, slow]);
  } finally {
    clearTimeout(timeout);
  }
}
