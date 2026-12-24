import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectArchive } from '../diagnostics.js';
import { headerLength } from '../formats.js';

const module = await import('../vendor/zip.js');
const zip = globalThis.zip ?? module.default;
const inspect = bytes => inspectArchive(bytes.length, (offset, length) => bytes.subarray(offset, offset + length));

async function fixture(options) {
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('private-name.txt', new zip.TextReader('private content'), options);
  return Buffer.from(await writer.close());
}

test('UA diagnostics read AES metadata without decrypting, exposing names or editing bytes', async () => {
  const bytes = await fixture({ password: 'fixture-password', encryptionStrength: 3, level: 6 });
  const end = bytes.length - 22;
  for (const offset of [0, bytes.readUInt32LE(end + 16), end]) bytes.write('UA', offset);
  const source = Buffer.concat([bytes, Buffer.alloc(64)]);
  const original = Buffer.from(source);
  const result = await inspect(source);
  assert.equal(result.format, 'DZIP');
  assert.equal(result.markers, 'UA');
  assert.equal(result.encryption, 'AES-256');
  assert.equal(result.method, 'Deflate');
  assert.equal(result.trailer, 64);
  assert.match(result.scope, /1 项标记加密/);
  assert.doesNotMatch(JSON.stringify(result), /private|fixture-password/);
  assert.deepEqual(source, original);
});

test('mixed markers, mismatched flags, partial directories and ZIP64 are distinguished', async () => {
  const bytes = await fixture({ password: 'demo', zipCrypto: true, level: 0 });
  const end = bytes.length - 22;
  const central = bytes.readUInt32LE(end + 16);
  assert.match((await inspect(bytes)).encryption, /ZipCrypto/);
  bytes.write('UA', 0);
  assert.match((await inspect(bytes)).note, /混用/);
  bytes[central + 8] ^= 1;
  assert.match((await inspect(bytes)).note, /不一致/);
  const partial = await inspect(bytes.subarray(0, end));
  assert.match(partial.note, /结束记录/);
  assert.match(partial.encryption, /ZipCrypto/);
  bytes.writeUInt32LE(0xffffffff, end + 16);
  assert.match((await inspect(bytes)).note, /ZIP64/);
});

test('a 4 GiB virtual archive with excessive directory size only needs bounded header and tail reads', async () => {
  const size = 2 ** 32;
  const reads = [];
  const info = await inspectArchive(size, (offset, length) => {
    reads.push([offset, length]);
    assert.ok(length <= 1024 * 1024);
    const bytes = Buffer.alloc(length);
    if (offset === 0) bytes.write('PK\x03\x04');
    else {
      const end = length - 22;
      bytes.write('PK\x05\x06', end);
      bytes.writeUInt16LE(1, end + 8);
      bytes.writeUInt16LE(1, end + 10);
      bytes.writeUInt32LE(128 * 1024 * 1024, end + 12);
    }
    return bytes;
  });
  assert.deepEqual(reads, [[0, headerLength], [size - 1048576, 1048576]]);
  assert.match(info.note, /目录较大/);
});

test('readable RAR and 7Z metadata does not require extracting a payload', async () => {
  const rar = Buffer.from([82,97,114,33,26,7,1,0, 0,0,0,0, 3,4,0,0]);
  assert.equal((await inspect(rar)).encryption, '文件头加密');
  const start = Buffer.alloc(32);
  start.set([55,122,188,175,39,28]);
  const metadata = Buffer.from([0x17,6,0,1,9,20,0,7,11,1,0,2,4,6,241,7,1,1,33]);
  start.writeBigUInt64LE(BigInt(metadata.length), 20);
  const info = await inspect(Buffer.concat([start, metadata]));
  assert.equal(info.encryption, 'AES-256（目录）');
  assert.equal(info.method, 'LZMA2（目录）');
});

test('unknown, empty and truncated archives never report successful verification', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from('random bytes'), Buffer.from('UA\x03\x04')]) {
    const info = await inspect(bytes);
    assert.ok(info.note);
    assert.equal(info.encryption, '无法确定');
  }
  const bytes = await fixture({ level: 0 });
  assert.equal((await inspect(bytes)).encryption, '无加密标记');
  bytes.writeUInt16LE(0xffff, bytes.readUInt32LE(bytes.length - 6) + 28);
  assert.match((await inspect(bytes)).note, /长度异常/);
});
