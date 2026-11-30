import { execFileSync } from 'node:child_process';
import { utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'keela';
const KEYS = ['CFBundleName', 'CFBundleDisplayName'];
const bundle = resolve(__dirname, '..', 'node_modules', 'electron', 'dist', 'Electron.app');
const plist = join(bundle, 'Contents', 'Info.plist');

function shown(key: string): string {
  return execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim();
}

if (process.platform === 'darwin' && KEYS.some((key) => shown(key) !== NAME)) {
  for (const key of KEYS) execFileSync('/usr/bin/plutil', ['-replace', key, '-string', NAME, plist]);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  const now = new Date();
  utimesSync(bundle, now, now);
}
