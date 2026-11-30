const parts = (version: string): number[] => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

export function isNewer(candidate: string, current: string): boolean {
  const offered = parts(candidate);
  const held = parts(current);
  for (let index = 0; index < Math.max(offered.length, held.length); index++) {
    const difference = (offered[index] ?? 0) - (held[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

export function offeredVersion(reply: string, id: string): string | undefined {
  const app = new RegExp(`<app\\b[^>]*\\sappid="${id}"[^>]*>(.*?)</app>`, 's').exec(reply)?.[1] ?? '';
  const check = /<updatecheck\b[^>]*>/.exec(app)?.[0] ?? '';
  return /\sstatus="ok"/.test(check) ? /\sversion="([0-9.]+)"/.exec(check)?.[1] : undefined;
}
