import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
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
const SAVE_DELAY_MS = 1000;

function withoutCredentials(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const entry: Record<string, unknown> = { ...value };
  const { url, title, favicon } = entry;
  if (typeof url === 'string' && displayAddress(url) !== url) {
    entry.url = displayAddress(url);
    entry.title = entry.url;
  } else if (typeof title === 'string') {
    entry.title = redactUrlText(title);
  }
  if (typeof favicon === 'string' && displayAddress(favicon) !== favicon) delete entry.favicon;
  return entry;
}

const addressOf = (entry: unknown): unknown =>
  typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).url : undefined;

const firstOfEachAddress = (entries: unknown[]): unknown[] =>
  entries.filter((entry, index) => entries.findIndex((other) => addressOf(other) === addressOf(entry)) === index);

export function readVisitFile(file: string): unknown {
  const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const before = JSON.stringify(saved);
  for (const container of Array.isArray(saved) ? (saved as unknown[]) : [saved]) {
    if (typeof container !== 'object' || container === null) continue;
    const record = container as Record<string, unknown>;
    for (const key of ['history', 'bookmarks', 'tabs']) {
      const entries = record[key];
      if (!Array.isArray(entries)) continue;
      const cleaned = (entries as unknown[]).map(withoutCredentials);
      record[key] = key === 'tabs' ? cleaned : firstOfEachAddress(cleaned);
    }
  }
  if (JSON.stringify(saved) !== before) {
    try {
      writePrivateFile(file, JSON.stringify(saved));
    } catch {
      console.warn('Could not remove legacy URL credentials from the saved browsing data on disk.');
    }
  }
  return saved;
}

function visit(value: unknown): Visit | undefined {
  const entry = withoutCredentials(value);
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { url, title, favicon } = entry as Record<string, unknown>;
  if (typeof url !== 'string' || url === '' || url.length > MAX_TEXT) return undefined;
  return {
    url,
    title: typeof title === 'string' ? title.slice(0, MAX_TEXT) : url,
    ...(isStoredIcon(favicon) ? { favicon } : {}),
  };
}

export function visits(value: unknown, limit: number): Visit[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => visit(entry) ?? []).slice(0, limit);
}

export class Library {
  private readonly saved: Saved;
  private dirty = false;
  private saving: NodeJS.Timeout | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly file: string) {
    this.saved = Library.read(file);
  }

  private static read(file: string): Saved {
    try {
      const stored = readVisitFile(file) as Record<string, unknown>;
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
    if (
      isDeepStrictEqual(this.saved.history[0], entry) &&
      (bookmark === undefined || isDeepStrictEqual(bookmark, { ...bookmark, ...entry }))
    ) {
      if (this.dirty) this.saveLater();
      return;
    }
    if (bookmark !== undefined) Object.assign(bookmark, entry);
    this.saved.history = [entry, ...this.saved.history.filter((past) => past.url !== entry.url)].slice(0, MAX_HISTORY);
    this.dirty = true;
    this.saveLater();
    for (const listener of this.listeners) listener();
  }

  updateFavicon(url: string, favicon: string | undefined): void {
    if (favicon !== undefined && !isStoredIcon(favicon)) return;
    for (const entries of [this.saved.history, this.saved.bookmarks]) {
      const entry = entries.find((page) => page.url === url);
      if (entry === undefined || entry.favicon === favicon) continue;
      if (favicon === undefined) delete entry.favicon;
      else entry.favicon = favicon;
      this.dirty = true;
    }
  }

  flush(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    if (this.dirty) this.persist();
  }

  private saveLater(): void {
    this.saving ??= setTimeout(() => {
      this.flush();
    }, SAVE_DELAY_MS).unref();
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
    this.dirty = true;
    clearTimeout(this.saving);
    this.saving = undefined;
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
    this.dirty = false;
    return true;
  }
}
