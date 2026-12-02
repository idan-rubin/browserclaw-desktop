import { execFileSync } from 'node:child_process';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { createRequire } from 'node:module';
import { localFilesAreIsolated } from '../src/main/browser/local-files';
import { utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'browserclaw';
const KEYS = ['CFBundleName', 'CFBundleDisplayName'];
async function prepare(): Promise<void> {
  const executable = createRequire(__filename)('electron') as string;
  if ((process.env.ELECTRON_OVERRIDE_DIST_PATH ?? '') !== '') {
    if (!(await localFilesAreIsolated(executable).catch(() => false))) {
      console.warn(
        'This custom Electron runtime can browse websites. Local files require a runtime built with GrantFileProtocolExtraPrivileges disabled.',
      );
    }
    return;
  }
  if (!(await localFilesAreIsolated(executable))) {
    await flipFuses(executable, {
      version: FuseVersion.V1,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
      resetAdHocDarwinSignature: process.platform === 'darwin',
    });
  }
  if (process.platform !== 'darwin') return;
  const bundle = resolve(executable, '..', '..', '..');
  const plist = join(bundle, 'Contents', 'Info.plist');
  const shown = (key: string): string =>
    execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim();
  if (KEYS.every((key) => shown(key) === NAME)) return;
  for (const key of KEYS) execFileSync('/usr/bin/plutil', ['-replace', key, '-string', NAME, plist]);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  const now = new Date();
  utimesSync(bundle, now, now);
}

void prepare().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
