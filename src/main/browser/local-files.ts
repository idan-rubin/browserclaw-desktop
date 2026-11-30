// The packaged app sets this fuse at build time. A direct source launch may use stock Electron.
export async function localFilesAreIsolated(executable: string): Promise<boolean> {
  const { getCurrentFuseWire, FuseV1Options } = await import('@electron/fuses');
  const { FuseState } = await import('@electron/fuses/dist/constants.js');
  const wire = await getCurrentFuseWire(executable);
  return wire[FuseV1Options.GrantFileProtocolExtraPrivileges] === FuseState.DISABLE;
}
