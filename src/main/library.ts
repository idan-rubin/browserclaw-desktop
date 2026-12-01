import { readFileSync } from 'node:fs';
import { writePrivateFile } from './private-file';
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

function visit(value: unknown): Visit | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { url, title, favicon } = value as Record<string, unknown>;
  if (typeof url !== 'string' || url === '' || url.length > MAX_TEXT) return undefined;
  return {
    url,
    title: typeof title === 'string' ? title.slice(0, MAX_TEXT) : url,
    ...(isStoredIcon(favicon) && favicon.length <= MAX_TEXT ? { favicon } : {}),
  };
}

export function visits(value: unknown, limit: number): Visit[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => visit(entry) ?? []).slice(0, limit);
}

export class Library {
  private readonly saved: Saved;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly file: string) {
    this.saved = Library.read(file);
  }

  private static read(file: string): Saved {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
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
    let persisted = true;
    try {
      writePrivateFile(this.file, JSON.stringify(this.saved));
    } catch {
      persisted = false;
    }
    for (const listener of this.listeners) listener();
    return persisted;
  }
}
