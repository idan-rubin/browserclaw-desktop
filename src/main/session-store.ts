import { readVisitFile, visit } from './library';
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
  if (!Array.isArray(tabs)) return undefined;
  const selected = finite(active) ? Math.trunc(active) : 0;
  const pages: Visit[] = [];
  let restoredIndex = 0;
  for (const [index, item] of (tabs as unknown[]).entries()) {
    const page = visit(item);
    if (page === undefined || !restorable(page.url)) continue;
    if (index < selected) restoredIndex++;
    pages.push(page);
    if (pages.length === MAX_TABS) break;
  }
  if (pages.length === 0) return undefined;
  const placed = frame(bounds);
  return {
    tabs: pages,
    active: Math.min(pages.length - 1, restoredIndex),
    ...(placed !== undefined ? { bounds: placed } : {}),
  };
}

function savedWindows(value: unknown): SavedWindow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => savedWindow(entry) ?? []).slice(0, MAX_WINDOWS);
}

export class SessionStore {
  constructor(private readonly file: string) {}

  load(): SavedWindow[] {
    try {
      return savedWindows(readVisitFile(this.file, 'session'));
    } catch {
      return [];
    }
  }

  save(windows: readonly SavedWindow[]): void {
    try {
      writePrivateFile(this.file, JSON.stringify(savedWindows(windows)));
    } catch {}
  }
}
