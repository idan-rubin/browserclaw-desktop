// Copies the renderer's static files next to its compiled script.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '..');
const from = join(root, 'src', 'renderer');
const to = join(root, 'dist', 'web', 'renderer');

mkdirSync(to, { recursive: true });
for (const file of ['index.html', 'styles.css']) {
  copyFileSync(join(from, file), join(to, file));
}
