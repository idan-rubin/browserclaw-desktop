import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { APP_NAME } from '../src/shared/brand';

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
  'styles.css',
  'browser/browser.css',
  'newtab/newtab.css',
  'error/error.css',
  'about/about.css',
  'logo.png',
  'logo-dark.png',
]) {
  mkdirSync(dirname(join(to, file)), { recursive: true });
  copyFileSync(join(from, file), join(to, file));
}

interface Page {
  file: string;
  title: string;
  style: string;
  script: string;
  alsoAllows: string;
}

const pages: Page[] = [
  {
    file: 'index.html',
    title: APP_NAME,
    style: 'styles.css',
    script: 'renderer.js',
    alsoAllows: "; img-src 'self' data:",
  },
  {
    file: 'browser/index.html',
    title: APP_NAME,
    style: 'browser.css',
    script: 'browser.js',
    alsoAllows: "; img-src 'self' data: crx:",
  },
  {
    file: 'newtab/index.html',
    title: 'New Tab',
    style: 'newtab.css',
    script: 'newtab.js',
    alsoAllows: "; connect-src 'self'; img-src 'self' data:",
  },
  {
    file: 'error/index.html',
    title: 'This page isn’t available',
    style: 'error.css',
    script: 'error.js',
    alsoAllows: '',
  },
  {
    file: 'about/index.html',
    title: `About ${APP_NAME}`,
    style: 'about.css',
    script: 'about.js',
    alsoAllows: "; img-src 'self'",
  },
];

for (const { file, title, style, script, alsoAllows } of pages) {
  writeFileSync(
    join(to, file),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'${alsoAllows}" />
    <meta name="color-scheme" content="light dark" />
    <title>${title}</title>
    <link rel="stylesheet" href="${style}" />
  </head>
  <body>
    <script type="module" src="${script}"></script>
  </body>
</html>
`,
  );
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
