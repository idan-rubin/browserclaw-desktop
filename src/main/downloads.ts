import type { Session, WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

type DownloadRule = 'save' | 'ask' | 'refuse';

const RUNNABLE_FILE =
  /\.(?:app|action|applescript|appimage|bash|bat|bin|cmd|com|command|csh|deb|desktop|dmg|dylib|exe|fileloc|inetloc|jar|js|kext|ksh|lnk|mpkg|msi|osax|pkg|pl|plugin|prefpane|ps1|py|rb|reg|rpm|run|scpt|scptd|scr|sh|terminal|tool|vbs|webloc|workflow|wsf|zsh)$/i;

export interface DownloadRules {
  folder: () => string;
  clicked: DownloadRule;
  unclicked: DownloadRule;
  allowed: (contents: WebContents) => boolean;
  finished: (path: string) => void;
}

export function freeDownloadPath(folder: string, name: string): string {
  const extension = extname(name);
  const stem = basename(name, extension);
  let candidate = join(folder, name);
  for (let copy = 1; existsSync(candidate); copy++) candidate = join(folder, `${stem} (${String(copy)})${extension}`);
  return candidate;
}

export function saveDownloads(browsing: Pick<Session, 'on'>, rules: DownloadRules): void {
  browsing.on('will-download', (event, item, contents) => {
    const name = basename(item.getFilename());
    const requested = item.hasUserGesture() ? rules.clicked : rules.unclicked;
    const rule = requested === 'save' && RUNNABLE_FILE.test(name) ? 'ask' : requested;
    if (rule === 'refuse' || !rules.allowed(contents)) {
      event.preventDefault();
      return;
    }
    if (rule === 'save') item.setSavePath(freeDownloadPath(rules.folder(), name));
    else item.setSaveDialogOptions({ defaultPath: join(rules.folder(), name) });
    item.once('done', (_done, state) => {
      if (state === 'completed') rules.finished(item.getSavePath());
    });
  });
}
