import { readFileSync } from 'node:fs';
import { writePrivateFile } from './private-file';

export const DEVICES = ['camera', 'microphone', 'notifications', 'location'] as const;
export type Device = (typeof DEVICES)[number];

const MAX_SITES = 1000;

function device(value: string): value is Device {
  return DEVICES.some((known) => known === value);
}

export function permissionOrigin(input: string): string | undefined {
  const url = URL.parse(input);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? url.origin : undefined;
}

export function requested(permission: string, mediaTypes: readonly string[] = []): Device[] | undefined {
  if (permission === 'notifications') return ['notifications'];
  if (permission === 'geolocation') return ['location'];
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
};

export function question(host: string, devices: readonly Device[]): string {
  return `Allow ${host} to ${devices.map((name) => REQUESTS[name]).join(' and ')}?`;
}

export class Permissions {
  private readonly sites = new Map<string, Map<Device, boolean>>();

  constructor(private readonly file: string) {
    for (const [origin, answers] of Object.entries(Permissions.read(file))) {
      if (typeof answers !== 'object' || answers === null) continue;
      for (const [name, allowed] of Object.entries(answers)) {
        if (device(name) && typeof allowed === 'boolean') this.site(origin).set(name, allowed);
      }
    }
  }

  private static read(file: string): Record<string, unknown> {
    try {
      const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  answer(origin: string, devices: readonly Device[]): boolean | undefined {
    const answers = devices.map((name) => this.sites.get(origin)?.get(name));
    if (answers.includes(false)) return false;
    return answers.every((allowed) => allowed === true) ? true : undefined;
  }

  remember(origin: string, devices: readonly Device[], allowed: boolean): void {
    for (const name of devices) this.site(origin).set(name, allowed);
    for (const oldest of this.sites.keys()) {
      if (this.sites.size <= MAX_SITES) break;
      this.sites.delete(oldest);
    }
    const stored = Object.fromEntries([...this.sites].map(([site, answers]) => [site, Object.fromEntries(answers)]));
    try {
      writePrivateFile(this.file, JSON.stringify(stored));
    } catch {}
  }

  private site(origin: string): Map<Device, boolean> {
    let answers = this.sites.get(origin);
    if (answers === undefined) {
      answers = new Map();
      this.sites.set(origin, answers);
    }
    return answers;
  }
}
