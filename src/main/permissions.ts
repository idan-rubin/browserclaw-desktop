import { readFileSync } from 'node:fs';
import { writePrivateFile } from './private-file';

export const DEVICES = ['camera', 'microphone', 'notifications', 'location', 'pointer'] as const;
export type Device = (typeof DEVICES)[number];

const MAX_SITES = 1000;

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
  if (asking === undefined || (asking !== site && devices.includes('notifications'))) return undefined;
  return site;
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
  private readonly pending = new Map<string, Map<string, Promise<boolean | undefined>>>();
  onChange?: () => void;

  constructor(private readonly file: string) {
    const stored = Permissions.read(file);
    const sites = stored.sites;
    const siteScoped = isRecord(sites);
    for (const [origin, answers] of Object.entries(siteScoped ? sites : stored)) {
      if (permissionOrigin(origin) !== origin || !isRecord(answers)) continue;
      const known = new Map<Device, boolean>();
      for (const [name, allowed] of Object.entries(answers)) {
        if (!device(name) || typeof allowed !== 'boolean') continue;
        // Legacy grants covered only the requesting origin. Notifications still do.
        if (siteScoped || !allowed || name === 'notifications') known.set(name, allowed);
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
    sites.delete(origin);
    this.save(sites);
    this.pending.delete(origin);
  }

  private save(sites: Map<string, Map<Device, boolean>>): void {
    const stored = Object.fromEntries([...sites].map(([site, answers]) => [site, Object.fromEntries(answers)]));
    writePrivateFile(this.file, JSON.stringify({ sites: stored }));
    this.sites = sites;
    this.onChange?.();
  }

  request(
    origin: string,
    devices: readonly Device[],
    ask: () => Promise<boolean | undefined>,
    systemAllows: () => Promise<boolean>,
  ): Promise<boolean> {
    const group = this.pending.get(origin) ?? new Map<string, Promise<boolean | undefined>>();
    this.pending.set(origin, group);
    const key = devices.join(' ');
    const previous = group.get(key);
    if (previous !== undefined)
      return previous.then((allowed) => allowed ?? this.request(origin, devices, ask, systemAllows));
    const decide = async (): Promise<boolean | undefined> => {
      let allowed = this.answer(origin, devices);
      if (allowed === undefined) {
        allowed = await ask();
        if (allowed === undefined) return undefined;
        if (this.pending.get(origin) !== group) return false;
        this.remember(origin, devices, allowed);
      }
      return (
        allowed && (await systemAllows()) && this.pending.get(origin) === group && this.answer(origin, devices) === true
      );
    };
    const result = decide().finally(() => {
      group.delete(key);
      if (group.size === 0 && this.pending.get(origin) === group) this.pending.delete(origin);
    });
    group.set(key, result);
    return result.then((allowed) => allowed ?? false);
  }
}
