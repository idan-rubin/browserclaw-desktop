import AdmZip from 'adm-zip';
import { createHash, createPublicKey, createVerify } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Chromium components/crx_file/crx_verifier.cc, kPublisherKeyHash (production Web Store).
const STORE_PUBLISHER = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';
const MAX_HEADER = 1024 * 1024;
const MAX_DOWNLOAD = 256 * 1024 * 1024;
const MAX_EXPANDED = 1024 * 1024 * 1024;
const invalid = (): never => {
  throw new Error('The extension package could not be verified.');
};

type ByteFields = Map<number, Buffer[]>;

function only(fields: ByteFields, tag: number): Buffer {
  const values = fields.get(tag);
  if (values?.length !== 1 || values[0] === undefined || values[0].length === 0) return invalid();
  return values[0];
}

export function idFor(bytes: Buffer): string {
  return bytes.toString('hex').replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
}

// Verify exactly the archive we pass to the ZIP decoder. The CRX envelope is never extracted.
export async function verifyStorePackage(
  bytes: Buffer,
  id: string,
  publisher = STORE_PUBLISHER,
): Promise<{ archive: Buffer; key: string }> {
  const { default: Pbf } = await import('pbf');
  const fields = (input: Buffer): ByteFields => {
    const reader = new Pbf(input);
    const parsed: ByteFields = new Map();
    reader.readFields((tag, values, pbf) => {
      if (pbf.type !== 2 || tag <= 0) invalid();
      const field = pbf.readBytes();
      if (pbf.pos > input.length) invalid();
      const items = values.get(tag) ?? [];
      items.push(Buffer.from(field.buffer, field.byteOffset, field.byteLength));
      values.set(tag, items);
    }, parsed);
    return parsed;
  };
  if (bytes.length <= 12 || bytes.toString('latin1', 0, 4) !== 'Cr24' || bytes.readUInt32LE(4) !== 3) invalid();
  const length = bytes.readUInt32LE(8);
  if (length === 0 || length > MAX_HEADER || 12 + length >= bytes.length) invalid();
  const header = fields(bytes.subarray(12, 12 + length));
  const archive = bytes.subarray(12 + length);
  const signed = only(header, 10000);
  const signedId = only(fields(signed), 1);
  if (signedId.length !== 16 || idFor(signedId) !== id) invalid();
  const size = Buffer.alloc(4);
  size.writeUInt32LE(signed.length);
  if ((header.get(2)?.length ?? 0) + (header.get(3)?.length ?? 0) > 16) invalid();
  let developer: string | undefined;
  let fromStore = false;
  for (const [tag, type] of [
    [2, 'rsa'],
    [3, 'ec'],
  ] as const) {
    for (const record of header.get(tag) ?? []) {
      const proof = fields(record);
      const der = only(proof, 1);
      const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== type) invalid();
      const signature = createVerify('sha256').update('CRX3 SignedData\0').update(size).update(signed).update(archive);
      if (!signature.verify(key, only(proof, 2))) invalid();
      const hash = createHash('sha256').update(der).digest();
      if (hash.subarray(0, 16).equals(signedId)) developer = der.toString('base64');
      if (hash.toString('hex') === publisher) fromStore = true;
    }
  }
  if (developer === undefined || !fromStore) return invalid();
  return { archive, key: developer };
}

async function downloadStorePackage(id: string, home: string, chromeVersion: string): Promise<string> {
  const url = new URL('https://clients2.google.com/service/update2/crx');
  url.search = new URLSearchParams({
    response: 'redirect',
    acceptformat: 'crx3',
    prodversion: chromeVersion,
    x: new URLSearchParams({ id, uc: '' }).toString(),
  }).toString();
  const reply = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!reply.ok || reply.body === null || !reply.url.startsWith('https://')) return invalid();
  const reader = reply.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_DOWNLOAD) {
      await reader.cancel();
      return invalid();
    }
    chunks.push(value);
  }
  return unpackStorePackage(Buffer.concat(chunks, total), id, home);
}

async function unpackStorePackage(bytes: Buffer, id: string, home: string): Promise<string> {
  const { archive, key } = await verifyStorePackage(bytes, id);
  const zip = new AdmZip(archive);
  if (zip.getEntryCount() > 20_000) return invalid();
  const entries = zip.getEntries();
  let expanded = 0;
  for (const entry of entries) {
    const name = entry.isDirectory ? entry.entryName.replace(/\/$/, '') : entry.entryName;
    if (
      name.includes('\\') ||
      name.includes(':') ||
      name.includes('\0') ||
      name.split('/').some((part) => !part || part === '.' || part === '..')
    )
      return invalid();
    if (entry.header.method === 0 && entry.header.compressedSize !== entry.header.size) return invalid();
    if (/^_locales\/[^/]+\/messages\.json$/i.test(name) && entry.header.size > 4 * 1024 * 1024) return invalid();
    if (entry.header.size > 128 * 1024 * 1024 || (name === 'manifest.json' && entry.header.size > 2 * 1024 * 1024))
      return invalid();
    expanded += entry.header.size;
    if (expanded > MAX_EXPANDED) return invalid();
  }
  const manifestText = zip.readAsText('manifest.json');
  const manifest = JSON.parse(manifestText) as { version?: unknown; key?: unknown };
  // Chromium extension versions contain at most four numeric components. This value names a directory.
  if (
    typeof manifest.version !== 'string' ||
    !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(manifest.version) ||
    manifest.version.split('.').some((part) => Number(part) > 65535)
  )
    return invalid();
  const path = join(home, manifest.version + '_0');
  await mkdir(path, { recursive: true, mode: 0o700 });
  zip.extractAllTo(path, false);
  manifest.key = key;
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest));
  return path;
}

if (require.main === module && process.type === 'utility') {
  const [id, home, version] = process.argv.slice(2);
  if (id === undefined || home === undefined || version === undefined) invalid();
  else
    void downloadStorePackage(id, home, version).then(
      (path) => {
        process.parentPort.postMessage({ path });
      },
      (error: unknown) => {
        process.parentPort.postMessage({
          error: error instanceof Error ? error.message : 'Extension download failed.',
        });
      },
    );
}
