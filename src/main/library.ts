import { readFileSync } from 'node:fs';
import { writePrivateFile } from './private-file';
import { displayAddress, redactUrlText } from '../shared/address';
import { isStoredIcon } from '../shared/favicon';

export interface Visit {
  url: string;
  title: string;
  favicon?: string;
}

interface Saved {
  bookmarks: Visit[];
  history: Visit[];
}

const MAX_HISTORY = 500;
const MAX_BOOKMARKS = 500;
const MAX_TEXT = 2048;

function hasCredentials(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { url, title, favicon } = value as Record<string, unknown>;
  return (
    (typeof url === 'string' && displayAddress(url) !== url) ||
    (typeof title === 'string' && redactUrlText(title) !== title) ||
    (typeof favicon === 'string' && displayAddress(favicon) !== favicon)
  );
}

export function readVisitFile(file: string, kind: 'library' | 'session'): unknown {
  const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
  function scrub(container: unknown, key: 'history' | 'bookmarks' | 'tabs'): boolean {
    if (typeof container !== 'object' || container === null) return false;
    const record = container as Record<string, unknown>;
    const entries = record[key];
    if (!Array.isArray(entries)) return false;
    const kept = (entries as unknown[]).filter((entry) => !hasCredentials(entry));
    if (kept.length === entries.length) return false;
    if (key === 'tabs' && typeof record.active === 'number' && record.active > 0) {
      record.active = (entries as unknown[]).slice(0, record.active).filter((entry) => !hasCredentials(entry)).length;
    }
    record[key] = kept;
    return true;
  }
  let changed = false;
  if (kind === 'library') {
    const history = scrub(saved, 'history');
    const bookmarks = scrub(saved, 'bookmarks');
    changed = history || bookmarks;
  } else if (Array.isArray(saved)) {
    for (const window of saved as unknown[]) if (scrub(window, 'tabs')) changed = true;
  }
  if (changed) {
    try {
      writePrivateFile(file, JSON.stringify(saved));
    } catch {
      console.warn('Could not remove legacy URL credentials from the saved browsing data on disk.');
    }
  }
  return saved;
}

export function visit(value: unknown): Visit | undefined {
  if (typeof value !== 'object' || value === null || hasCredentials(value)) return undefined;
  const { url, title, favicon } = value as Record<string, unknown>;
  if (typeof url !== 'string' || url === '' || url.length > MAX_TEXT) return undefined;
  return {
    url,
    title: typeof title === 'string' ? title.slice(0, MAX_TEXT) : url,
    ...(isStoredIcon(favicon) ? { favicon } : {}),
  };
}

function visits(value: unknown, limit: number): Visit[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => visit(entry) ?? []).slice(0, limit);
}

export class Library {
  private readonly saved: Saved;
  private iconsChanged = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly file: string) {
    this.saved = Library.read(file);
  }

  private static read(file: string): Saved {
    try {
      const stored = readVisitFile(file, 'library') as Record<string, unknown>;
      return { bookmarks: visits(stored.bookmarks, MAX_BOOKMARKS), history: visits(stored.history, MAX_HISTORY) };
    } catch {
      return { bookmarks: [], history: [] };
    }
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  history(limit = MAX_HISTORY): Visit[] {
    return this.saved.history.slice(0, limit);
  }

  bookmarks(): Visit[] {
    return [...this.saved.bookmarks];
  }

  isBookmarked(url: string): boolean {
    return this.saved.bookmarks.some((bookmark) => bookmark.url === url);
  }

  visited(page: Visit): void {
    const entry = visit(page);
    if (entry === undefined) return;
    const bookmark = this.saved.bookmarks.find((candidate) => candidate.url === entry.url);
    if (bookmark !== undefined) Object.assign(bookmark, entry);
    this.saved.history = [entry, ...this.saved.history.filter((past) => past.url !== entry.url)].slice(0, MAX_HISTORY);
    this.changed();
  }

  // The next ordinary library save or clean shutdown persists the most recent icons together.
  updateFavicon(url: string, favicon: string | undefined): void {
    if (favicon !== undefined && !isStoredIcon(favicon)) return;
    for (const entries of [this.saved.history, this.saved.bookmarks]) {
      const entry = entries.find((page) => page.url === url);
      if (entry === undefined || entry.favicon === favicon) continue;
      if (favicon === undefined) delete entry.favicon;
      else entry.favicon = favicon;
      this.iconsChanged = true;
    }
  }

  flushIcons(): void {
    if (this.iconsChanged) this.persist();
  }

  toggleBookmark(page: Visit): boolean {
    const entry = visit(page);
    if (entry === undefined) return false;
    const kept = this.saved.bookmarks.filter((bookmark) => bookmark.url !== entry.url);
    const added = kept.length === this.saved.bookmarks.length;
    this.saved.bookmarks = added ? [...kept, entry].slice(-MAX_BOOKMARKS) : kept;
    this.changed();
    return added;
  }

  clearHistory(): boolean {
    this.saved.history = [];
    return this.changed();
  }

  private changed(): boolean {
    const persisted = this.persist();
    for (const listener of this.listeners) listener();
    return persisted;
  }

  private persist(): boolean {
    try {
      writePrivateFile(this.file, JSON.stringify(this.saved));
    } catch {
      return false;
    }
    this.iconsChanged = false;
    return true;
  }
}
