import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { FuseState } from '@electron/fuses/dist/constants';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

async function verify(): Promise<void> {
  const app = process.argv[2];
  if (app === undefined || app === '') throw new Error('Pass the path to the packaged Electron app.');
  const plist = join(app, 'Contents', 'Info.plist');
  const key = 'ElectronSquirrelPreventDowngrades';
  const value = execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-expect', 'bool', plist], {
    encoding: 'utf8',
  });
  if (value.trim() !== 'true') throw new Error(`${key} must be enabled in ${app}.`);
  const wire = await getCurrentFuseWire(app);
  for (const fuse of [
    FuseV1Options.RunAsNode,
    FuseV1Options.EnableNodeOptionsEnvironmentVariable,
    FuseV1Options.EnableNodeCliInspectArguments,
    FuseV1Options.GrantFileProtocolExtraPrivileges,
  ]) {
    if (wire[fuse] !== FuseState.DISABLE) throw new Error(`${FuseV1Options[fuse]} must be disabled in ${app}.`);
  }
  for (const fuse of [
    FuseV1Options.EnableCookieEncryption,
    FuseV1Options.EnableEmbeddedAsarIntegrityValidation,
    FuseV1Options.OnlyLoadAppFromAsar,
  ]) {
    if (wire[fuse] !== FuseState.ENABLE) throw new Error(`${FuseV1Options[fuse]} must be enabled in ${app}.`);
  }
}

void verify().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
