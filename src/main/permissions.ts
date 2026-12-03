import { readFileSync } from 'node:fs';
import { writePrivateFile } from './private-file';

export const DEVICES = ['camera', 'microphone', 'notifications', 'location', 'pointer'] as const;
export type Device = (typeof DEVICES)[number];

const MAX_SITES = 1000;
const EMBEDDED_ON = ' on ';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function device(value: string): value is Device {
  return DEVICES.some((known) => known === value);
}

export function permissionOrigin(input: string): string | undefined {
  const url = URL.parse(input);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? url.origin : undefined;
}

export function permissionSite(embedding: string, requester: string, devices: readonly Device[]): string | undefined {
  const site = permissionOrigin(embedding);
  const asking = permissionOrigin(requester);
  if (site === undefined || asking === undefined) return undefined;
  if (asking === site) return site;
  return devices.includes('notifications') ? undefined : asking + EMBEDDED_ON + site;
}

export function requested(permission: string, mediaTypes: readonly string[] = []): Device[] | undefined {
  if (permission === 'notifications') return ['notifications'];
  if (permission === 'geolocation') return ['location'];
  if (permission === 'pointerLock') return ['pointer'];
  if (permission !== 'media') return undefined;
  const wanted: Device[] = [];
  if (mediaTypes.includes('video')) wanted.push('camera');
  if (mediaTypes.includes('audio')) wanted.push('microphone');
  return wanted.length === 0 ? undefined : wanted;
}

const REQUESTS: Record<Device, string> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  notifications: 'send you notifications',
  location: 'know your location',
  pointer: 'lock and hide your pointer',
};

export function question(host: string, devices: readonly Device[]): string {
  return `Allow ${host} to ${devices.map((name) => REQUESTS[name]).join(' and ')}?`;
}

export class Permissions {
  private sites = new Map<string, Map<Device, boolean>>();
  private readonly pending = new Map<
    string,
    { requests: number; prompts: Map<Device, Promise<boolean | undefined>> }
  >();
  onChange?: () => void;

  constructor(private readonly file: string) {
    const stored = Permissions.read(file);
    const sites = stored.sites;
    for (const [origin, answers] of Object.entries(isRecord(sites) ? sites : stored)) {
      const [requester = '', embedding = requester] = origin.split(EMBEDDED_ON);
      if (permissionSite(embedding, requester, []) !== origin || !isRecord(answers)) continue;
      const known = new Map<Device, boolean>();
      for (const [name, allowed] of Object.entries(answers)) {
        if (device(name) && typeof allowed === 'boolean') known.set(name, allowed);
      }
      if (known.size > 0) this.sites.set(origin, known);
    }
  }

  private static read(file: string): Record<string, unknown> {
    try {
      const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return isRecord(stored) ? stored : {};
    } catch {
      return {};
    }
  }

  answer(origin: string, devices: readonly Device[]): boolean | undefined {
    if (origin.includes(EMBEDDED_ON) && origin.split(EMBEDDED_ON).some((site) => this.answer(site, devices) === false))
      return false;
    const answers = devices.map((name) => this.sites.get(origin)?.get(name));
    if (answers.includes(false)) return false;
    return answers.every((allowed) => allowed === true) ? true : undefined;
  }

  origins(): string[] {
    return [...this.sites.keys()].sort();
  }

  remember(origin: string, devices: readonly Device[], allowed: boolean): void {
    const sites = new Map(this.sites);
    const answers = new Map(sites.get(origin));
    for (const name of devices) answers.set(name, allowed);
    sites.set(origin, answers);
    for (const oldest of sites.keys()) {
      if (sites.size <= MAX_SITES) break;
      sites.delete(oldest);
    }
    this.save(sites);
  }

  reset(origin: string): void {
    const sites = new Map(this.sites);
    const matches = (site: string): boolean => site === origin || site.split(EMBEDDED_ON).includes(origin);
    for (const site of sites.keys()) if (matches(site)) sites.delete(site);
    this.save(sites);
    for (const site of this.pending.keys()) if (matches(site)) this.pending.delete(site);
  }

  private save(sites: Map<string, Map<Device, boolean>>): void {
    const stored = Object.fromEntries([...sites].map(([site, answers]) => [site, Object.fromEntries(answers)]));
    writePrivateFile(this.file, JSON.stringify(stored));
    this.sites = sites;
    this.onChange?.();
  }

  async request(
    origin: string,
    devices: readonly Device[],
    ask: (devices: readonly Device[]) => Promise<boolean | undefined>,
    systemAllows: (devices: readonly Device[], signal?: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const group = this.pending.get(origin) ?? { requests: 0, prompts: new Map<Device, Promise<boolean | undefined>>() };
    this.pending.set(origin, group);
    group.requests++;
    const active = (): boolean => signal?.aborted !== true && this.pending.get(origin) === group;
    try {
      while (active()) {
        const allowed = this.answer(origin, devices);
        if (allowed !== undefined)
          return allowed && (await systemAllows(devices, signal)) && active() && this.answer(origin, devices) === true;

        const missing = devices.filter((name) => this.answer(origin, [name]) === undefined);
        const pending = missing.map((name) => group.prompts.get(name)).find((prompt) => prompt !== undefined);
        if (pending !== undefined) {
          await pending;
          continue;
        }

        const prompt = ask(missing);
        for (const name of missing) group.prompts.set(name, prompt);
        try {
          const answer = await prompt;
          if (answer === undefined || !active()) return false;
          this.remember(origin, missing, answer);
        } finally {
          for (const name of missing) group.prompts.delete(name);
        }
      }
      return false;
    } finally {
      if (--group.requests === 0 && this.pending.get(origin) === group) this.pending.delete(origin);
    }
  }
}
