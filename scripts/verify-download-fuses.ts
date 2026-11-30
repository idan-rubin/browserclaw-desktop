import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { FuseState } from '@electron/fuses/dist/constants';

async function verify(): Promise<void> {
  const app = process.argv[2];
  if (app === undefined || app === '') throw new Error('Pass the path to the packaged Electron app.');
  const wire = await getCurrentFuseWire(app);
  for (const fuse of [
    FuseV1Options.RunAsNode,
    FuseV1Options.EnableNodeOptionsEnvironmentVariable,
    FuseV1Options.EnableNodeCliInspectArguments,
    FuseV1Options.GrantFileProtocolExtraPrivileges,
  ]) {
    if (wire[fuse] !== FuseState.DISABLE) throw new Error(`${FuseV1Options[fuse]} must be disabled in ${app}.`);
  }
}

void verify().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
