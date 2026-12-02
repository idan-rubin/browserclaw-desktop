const FEED = 'https://update.electronjs.org/idan-rubin/browserclaw-desktop';
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

export interface Updater {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: 'update-downloaded' | 'update-not-available', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface UpdateOptions {
  platform: string;
  arch: string;
  version: string;
  shutdown: AbortSignal;
  restart: () => Promise<boolean>;
  beforeRestart: () => void;
  interval?: number;
}

export const feedUrl = (platform: string, arch: string, version: string): string =>
  `${FEED}/${platform}-${arch}/${version}`;

export function startUpdates(updater: Updater, options: UpdateOptions): void {
  if (options.shutdown.aborted) return;
  let state: 'configuring' | 'active' | 'staged' | 'stopped' = 'configuring';
  let timer: NodeJS.Timeout | undefined;

  function stop(): void {
    state = 'stopped';
    clearTimeout(timer);
  }

  function schedule(): void {
    if (state !== 'active') return;
    clearTimeout(timer);
    timer = setTimeout(check, options.interval ?? CHECK_INTERVAL_MS).unref();
  }

  function check(): void {
    if (state === 'staged' || state === 'stopped') return;
    state = 'active';
    try {
      updater.checkForUpdates();
    } catch (error) {
      failed(error);
    }
  }

  function failed(error: unknown): void {
    console.error('browserclaw could not check for updates.', error);
    if (state === 'configuring') stop();
    else schedule();
  }

  async function restart(): Promise<void> {
    try {
      if (!(await options.restart()) || state !== 'staged') return;
      options.beforeRestart();
      updater.quitAndInstall();
    } catch (error) {
      console.error('browserclaw could not restart to install the update.', error);
    }
  }

  options.shutdown.addEventListener('abort', stop, { once: true });
  updater.on('error', failed);
  updater.on('update-not-available', schedule);
  updater.on('update-downloaded', () => {
    if (state === 'staged' || state === 'stopped') return;
    state = 'staged';
    clearTimeout(timer);
    void restart();
  });
  try {
    updater.setFeedURL({ url: feedUrl(options.platform, options.arch, options.version) });
    check();
  } catch (error) {
    failed(error);
  }
}
