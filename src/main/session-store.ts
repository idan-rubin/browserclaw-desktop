import { isDeepStrictEqual } from 'node:util';
import { readVisitFile, visits } from './library';
import type { Visit } from './library';
import { displayAddress } from '../shared/address';
import { writePrivateFile } from './private-file';

export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SavedWindow {
  tabs: Visit[];
  active: number;
  bounds?: Frame;
}

const MAX_WINDOWS = 20;
const MAX_TABS = 200;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export const restorable = (url: string): boolean =>
  /^(https?|file):\/\//i.test(url) && URL.canParse(url) && displayAddress(url) === url;

function frame(value: unknown): Frame | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function savedWindow(value: unknown): SavedWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { tabs, active, bounds } = value as Record<string, unknown>;
  const pages = visits(tabs, MAX_TABS).filter((page) => restorable(page.url));
  if (pages.length === 0) return undefined;
  const placed = frame(bounds);
  return {
    tabs: pages,
    active: finite(active) ? Math.max(0, Math.min(pages.length - 1, Math.trunc(active))) : 0,
    ...(placed !== undefined ? { bounds: placed } : {}),
  };
}

function savedWindows(value: unknown): SavedWindow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => savedWindow(entry) ?? []).slice(0, MAX_WINDOWS);
}

export class SessionStore {
  private lastSaved?: SavedWindow[];

  constructor(private readonly file: string) {}

  load(): SavedWindow[] {
    try {
      return savedWindows(readVisitFile(this.file));
    } catch {
      return [];
    }
  }

  save(windows: readonly SavedWindow[]): void {
    try {
      const next = savedWindows(windows);
      if (isDeepStrictEqual(next, this.lastSaved)) return;
      writePrivateFile(this.file, JSON.stringify(next));
      this.lastSaved = next;
    } catch {}
  }
}
