const FEED = 'https://update.electronjs.org/idan-rubin/browserclaw-desktop';
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

export interface Updater {
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: 'update-downloaded', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface UpdateOptions {
  platform: string;
  arch: string;
  version: string;
  restart: () => Promise<boolean>;
  beforeRestart: () => void;
  interval?: number;
}

export const feedUrl = (platform: string, arch: string, version: string): string =>
  `${FEED}/${platform}-${arch}/${version}`;

export function startUpdates(updater: Updater, options: UpdateOptions): () => void {
  updater.setFeedURL({ url: feedUrl(options.platform, options.arch, options.version) });
  updater.on('error', (error) => {
    console.error('browserclaw could not check for updates.', error);
  });
  let asked = false;
  updater.on('update-downloaded', () => {
    if (asked) return;
    asked = true;
    void options.restart().then((now) => {
      if (!now) return;
      options.beforeRestart();
      updater.quitAndInstall();
    });
  });
  updater.checkForUpdates();
  const timer = setInterval(() => {
    updater.checkForUpdates();
  }, options.interval ?? CHECK_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
