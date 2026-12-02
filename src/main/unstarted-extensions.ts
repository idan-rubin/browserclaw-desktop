import type { MessageBoxOptions } from 'electron';

export type StartChoice = 'open' | 'restart' | 'show-folder' | 'quit';

const CHOICES: readonly StartChoice[] = ['open', 'restart', 'show-folder', 'quit'];
export const STILL_STARTING = 'An installed extension has not finished starting after one minute.';

// Asked before any window opens, so nobody browses without an extension they count on unless they choose to.
export function unstartedPrompt(unstarted: readonly string[]): MessageBoxOptions {
  const one = unstarted.length === 1;
  return {
    type: 'warning',
    message: one ? 'An installed extension could not start.' : 'Some installed extensions could not start.',
    detail: `${unstarted.join('\n')}\n\nkeela can open without ${one ? 'it' : 'them'}. Pages will load without ${one ? 'its' : 'their'} protection and features.`,
    buttons: [one ? 'Open Without It' : 'Open Without Them', 'Restart', 'Show Extensions Folder and Quit', 'Quit'],
    defaultId: 0,
    cancelId: 3,
  };
}

export const startChoice = (response: number): StartChoice => CHOICES[response] ?? 'quit';

// Resolves with the extensions that could not start, or reports one still starting once the patience runs out.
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
