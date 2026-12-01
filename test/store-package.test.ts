import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import AdmZip from 'adm-zip';
import { verifyStorePackage } from '../src/main/browser/store-package';

void test('authenticates the requested extension, Web Store publisher, and exact archive bytes', async () => {
  const { default: Pbf } = await import('pbf');
  const encode = (fields: [number, Uint8Array][]): Buffer => {
    const writer = new Pbf();
    for (const [tag, value] of fields) writer.writeBytesField(tag, value);
    return Buffer.from(writer.finish());
  };
  const developer = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publisher = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const developerKey = developer.publicKey.export({ format: 'der', type: 'spki' });
  const publisherKey = publisher.publicKey.export({ format: 'der', type: 'spki' });
  const binaryId = createHash('sha256').update(developerKey).digest().subarray(0, 16);
  const id = binaryId.toString('hex').replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  const publisherHash = createHash('sha256').update(publisherKey).digest('hex');
  const signed = encode([[1, binaryId]]);
  const signedSize = Buffer.alloc(4);
  signedSize.writeUInt32LE(signed.length);
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({ name: 'Fixture', manifest_version: 3, version: '1' })));
  const archive = zip.toBuffer();
  const message = Buffer.concat([Buffer.from('CRX3 SignedData\0'), signedSize, signed, archive]);
  const header = encode([
    [
      2,
      encode([
        [1, developerKey],
        [2, sign('sha256', message, developer.privateKey)],
      ]),
    ],
    [
      3,
      encode([
        [1, publisherKey],
        [2, sign('sha256', message, publisher.privateKey)],
      ]),
    ],
    [10000, signed],
  ]);
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(header.length, 8);
  const file = Buffer.concat([prefix, header, archive]);
  const result = await verifyStorePackage(file, id, publisherHash);
  assert.deepEqual(result, { archive, key: developerKey.toString('base64') });
  await assert.rejects(verifyStorePackage(file, id));
  await assert.rejects(verifyStorePackage(file, 'a'.repeat(32), publisherHash));
  await assert.rejects(verifyStorePackage(Buffer.concat([file, Buffer.from('extra')]), id, publisherHash));
});
