import { execFileSync } from 'node:child_process';

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();

function check(): void {
  const changes = git('status', '--porcelain');
  if (changes !== '')
    throw new Error(`Release builds need a clean checkout. Commit or remove these first:\n${changes}`);
  try {
    git('merge-base', '--is-ancestor', 'HEAD', 'origin/main');
  } catch {
    throw new Error('Release builds come from main. Merge this commit to main, run git fetch, and build again.');
  }
}

try {
  check();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
