const MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
export const MAX_ICON_BYTES = 32 * 1024;
export const MAX_ICON_CHARS = 64 + 4 * Math.ceil(MAX_ICON_BYTES / 3);

export const isIconMime = (mime: string): boolean => MIME.has(mime.toLowerCase());

export function isStoredIcon(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_ICON_CHARS) return false;
  const match = /^data:([^;,]+);base64,[a-z\d+/]+={0,2}$/i.exec(value);
  return match !== null && isIconMime(match[1] ?? '');
}
