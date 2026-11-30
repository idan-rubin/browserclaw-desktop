import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(__dirname, '..');
const from = join(root, 'src', 'renderer');
const to = join(root, 'dist', 'web', 'renderer');

for (const file of [
  'index.html',
  'styles.css',
  'browser/index.html',
  'browser/browser.css',
  'newtab/index.html',
  'newtab/newtab.css',
  'error/index.html',
  'error/error.css',
]) {
  mkdirSync(dirname(join(to, file)), { recursive: true });
  copyFileSync(join(from, file), join(to, file));
}

const toolbar = join(to, 'browser', 'index.html');
const preload = readFileSync(join(root, 'dist', 'preload', 'window.js'), 'utf8');
const buttonStyles = /style\.textContent = `([^`$\\]*)`;/.exec(preload)?.[1];
if (buttonStyles === undefined) {
  throw new Error('The extension buttons in the toolbar preload no longer carry one plain stylesheet to allow.');
}
const allowed = `'sha256-${createHash('sha256').update(buttonStyles).digest('base64')}'`;
writeFileSync(toolbar, readFileSync(toolbar, 'utf8').replace("style-src 'self'", `style-src 'self' ${allowed}`));
