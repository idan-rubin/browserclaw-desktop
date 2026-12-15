import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildSync } from 'esbuild';

const root = resolve(__dirname, '..');
const from = join(root, 'src', 'renderer');
const to = join(root, 'dist', 'web', 'renderer');

const browserclaw = JSON.parse(readFileSync(join(root, 'node_modules', 'browserclaw', 'package.json'), 'utf8')) as {
  version: string;
};
writeFileSync(join(root, 'dist', 'main', 'browserclaw-version.txt'), browserclaw.version);

buildSync({
  entryPoints: ['renderer.tsx', 'browser/browser.tsx', 'newtab/newtab.tsx', 'error/error.tsx', 'about/about.tsx'].map(
    (file) => join(from, file),
  ),
  tsconfig: join(root, 'tsconfig.renderer.json'),
  outdir: to,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
});

for (const file of [
  'index.html',
  'styles.css',
  'browser/index.html',
  'browser/browser.css',
  'newtab/index.html',
  'newtab/newtab.css',
  'error/index.html',
  'error/error.css',
  'about/index.html',
  'about/about.css',
  'logo.png',
  'logo-dark.png',
]) {
  mkdirSync(dirname(join(to, file)), { recursive: true });
  copyFileSync(join(from, file), join(to, file));
}

const preact = dirname(require.resolve('preact/package.json'));
copyFileSync(join(preact, 'LICENSE'), join(to, 'preact.LICENSE.txt'));

const toolbar = join(to, 'browser', 'index.html');
const preload = readFileSync(join(root, 'dist', 'preload', 'window.js'), 'utf8');
const buttonStyles = /style\.textContent = `([^`$\\]*)`;/.exec(preload)?.[1];
if (buttonStyles === undefined) {
  throw new Error('The extension buttons in the toolbar preload no longer carry one plain stylesheet to allow.');
}
const allowed = `'sha256-${createHash('sha256').update(buttonStyles).digest('base64')}'`;
writeFileSync(toolbar, readFileSync(toolbar, 'utf8').replace("style-src 'self'", `style-src 'self' ${allowed}`));
