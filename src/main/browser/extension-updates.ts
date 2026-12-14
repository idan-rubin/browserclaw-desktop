import type { Extension, Session } from 'electron';
import { asksForMore } from '../extension-access';
import { isNewer, offeredVersion } from '../extension-versions';
import { loadStoreExtension } from './extension-packages';
import type { ExtensionPackages, Staged } from './extension-packages';

const UPDATE_SERVICE = 'https://clients2.google.com/service/update2/crx';
const UPDATE_EVERY_MS = 5 * 60 * 60 * 1000;

export type Approval = (current: Extension, staged: Staged) => Promise<boolean>;

export class ExtensionUpdates {
  private readonly waiting = new Map<string, string>();

  constructor(
    private readonly browsing: Session,
    private readonly packages: ExtensionPackages,
    private readonly changed: () => void,
  ) {}

  start(): void {
    setInterval(() => void this.checkAll(), UPDATE_EVERY_MS).unref();
    void this.checkAll();
  }

  needsApproval(id: string): boolean {
    return this.waiting.has(id);
  }

  forget(id: string): void {
    if (this.waiting.delete(id)) this.changed();
  }

  async update(id: string, approve?: Approval): Promise<void> {
    const current = this.browsing.extensions.getExtension(id);
    if (current === null || !this.packages.isStoreInstall(current)) return;
    const offered = await this.offered(current);
    if (!this.stillInstalled(current)) return;
    if (offered === undefined || !isNewer(offered, current.version)) {
      this.forget(id);
      return;
    }
    if ((approve === undefined && this.waiting.get(id) === offered) || this.packages.isBusy(id)) return;
    await this.packages.staged(id, async (staged) => {
      const version = staged?.manifest.version;
      if (staged === undefined || typeof version !== 'string' || !isNewer(version, current.version)) return;
      if (asksForMore(current.manifest, staged.manifest) && (await approve?.(current, staged)) !== true) {
        this.wait(id, version);
        return;
      }
      if (!this.stillInstalled(current)) return;
      await this.swap(current, await this.packages.adopt(id, staged));
      this.forget(id);
    });
  }

  private stillInstalled(current: Extension): boolean {
    const loaded = this.browsing.extensions.getExtension(current.id);
    return loaded?.path === current.path && loaded.version === current.version;
  }

  private async checkAll(): Promise<void> {
    for (const extension of this.browsing.extensions.getAllExtensions()) {
      await this.update(extension.id).catch((error: unknown) => {
        console.error(`browserclaw desktop could not update ${extension.name}.`, error);
      });
    }
  }

  private async offered(extension: Extension): Promise<string | undefined> {
    const url = new URL(UPDATE_SERVICE);
    url.searchParams.set('response', 'updatecheck');
    url.searchParams.set('acceptformat', 'crx3');
    url.searchParams.set('prodversion', process.versions.chrome);
    url.searchParams.set('x', new URLSearchParams({ id: extension.id, v: extension.version, uc: '' }).toString());
    const reply = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!reply.ok) throw new Error(`The extension update check returned HTTP ${String(reply.status)}.`);
    return offeredVersion(await reply.text(), extension.id);
  }

  private wait(id: string, version: string): void {
    if (this.waiting.get(id) === version) return;
    this.waiting.set(id, version);
    this.changed();
  }

  private async swap(current: Extension, home: string): Promise<void> {
    this.browsing.extensions.removeExtension(current.id);
    try {
      await this.packages.activate(this.browsing, current.id, home);
    } catch (error) {
      await this.packages.discard(home).catch((discarding: unknown) => {
        console.warn('browserclaw desktop could not clear an extension update that failed to load.', discarding);
      });
      await loadStoreExtension(this.browsing, current.id, current.path).catch((reloading: unknown) => {
        const failure = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${failure} The installed version could not be loaded again. Restart browserclaw desktop to load it.`,
          {
            cause: reloading,
          },
        );
      });
      throw error;
    }
    await this.packages.discard(current.path).catch((error: unknown) => {
      console.warn('browserclaw desktop could not finish clearing an older extension version.', error);
    });
  }
}
