const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;
const UA_LOCAL = 0x04034155;
const UA_CENTRAL = 0x02014155;
const UA_END = 0x06054155;
const UA_DESCRIPTOR = 0x08074155;
const BLOCK = 65536;
const damaged = () => new Error('DZIP 文件结构不完整或已损坏。');
const protectedEntry = () => new Error('当前版本只能提取无密码的 DZIP 文件。');

export function isUaDzip(header) {
  return header === UA_LOCAL || header === UA_END;
}

// Adapt the record markers of an unencrypted UA archive for the ZIP reader.
// Use positions from the directory so matching bytes inside payloads stay intact.
export function decodeUaDzip(bytes, maxEntries) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  let end = -1;
  const floor = Math.max(0, bytes.length - 65535 - 22 - 64);
  for (let pos = bytes.length - 22; pos >= floor; pos--) {
    if (u32(pos) !== UA_END) continue;
    const trailing = bytes.length - pos - 22 - u16(pos + 20);
    if (trailing === 0 || trailing === 64) {
      end = pos;
      break;
    }
  }
  if (end < 0) throw damaged();
  const count = u16(end + 10);
  const start = u32(end + 16);
  const centralSize = u32(end + 12);
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) {
    throw new Error('当前版本暂不支持分卷 DZIP。');
  }
  if (count === 0xffff || start === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error('当前版本暂不支持 ZIP64 型 DZIP。');
  }
  if (count > maxEntries) throw new Error('压缩包内的条目超过了 10,000 个。');
  if (start + centralSize !== end) throw damaged();

  const changes = [[end, END]];
  let central = start;
  for (let index = 0; index < count; index++) {
    if (central + 46 > end || u32(central) !== UA_CENTRAL) throw damaged();
    const local = u32(central + 42);
    const packed = u32(central + 20);
    const flags = u16(central + 8);
    const method = u16(central + 10);
    if (flags & 0x2041 || method === 99) throw protectedEntry();
    if (packed === 0xffffffff || u32(central + 24) === 0xffffffff || local === 0xffffffff) {
      throw new Error('当前版本暂不支持 ZIP64 型 DZIP。');
    }
    if (u16(central + 34) || local + 30 > start || u32(local) !== UA_LOCAL) throw damaged();
    if (u16(local + 6) & 0x2041 || u16(local + 8) === 99) throw protectedEntry();
    if (u16(local + 8) !== method) throw damaged();
    const dataEnd = local + 30 + u16(local + 26) + u16(local + 28) + packed;
    if (dataEnd > start) throw damaged();
    if (flags & 8 && dataEnd + 16 <= start && u32(dataEnd) === UA_DESCRIPTOR) {
      changes.push([dataEnd, DESCRIPTOR]);
    }
    changes.push([local, LOCAL], [central, CENTRAL]);
    central += 46 + u16(central + 28) + u16(central + 30) + u16(central + 32);
  }
  if (central !== end) throw damaged();
  for (const [offset, signature] of changes) view.setUint32(offset, signature, true);
  return bytes.subarray(0, end + 22 + u16(end + 20));
}

// REDengine package metadata layout, as documented by Gibbed.RED.
export function readRedDzip(bytes, maxEntries) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 32) throw damaged();
  if (view.getUint32(4, true) !== 2) throw new Error('当前版本暂不支持这个 REDengine DZIP 版本。');
  const count = view.getUint32(8, true);
  const directory = Number(view.getBigUint64(16, true));
  const expectedChecksum = view.getBigUint64(24, true);
  if (count > maxEntries) throw new Error('压缩包内的条目超过了 10,000 个。');
  if (directory < 32 || directory > bytes.length) throw damaged();
  const entries = [];
  let checksum = 0xffffffffn;
  const addChecksum = value => { checksum = BigInt.asUintN(64, (checksum ^ value) * 0x100000001b3n); };
  let position = directory;
  for (let index = 0; index < count; index++) {
    if (position + 2 > bytes.length) throw damaged();
    const length = view.getUint16(position, true);
    position += 2;
    if (!length || position + length + 32 > bytes.length) throw damaged();
    const name = bytes.subarray(position, position + length - 1);
    if (bytes[position + length - 1] !== 0 || name.includes(0)) throw protectedEntry();
    for (const byte of name) addChecksum(BigInt(byte));
    if (name.length) addChecksum(BigInt(name.length));
    position += length;
    const fields = [0, 8, 16, 24].map(relative => view.getBigUint64(position + relative, true));
    for (const value of fields) addChecksum(value);
    const [, size, offset, packed] = fields.map(Number);
    if (!Number.isSafeInteger(size) || offset < 32 || offset + packed > directory || (size > 0 && packed === 0)) {
      throw damaged();
    }
    entries.push({ index, path: new TextDecoder().decode(name), size, offset, packed, directory: false });
    position += 32;
  }
  if (checksum !== expectedChecksum) throw new Error('DZIP 目录校验失败。文件可能已损坏或受密码保护。');
  return entries;
}

export function extractRedDzip(bytes, entry) {
  const { size, offset, packed } = entry;
  const blocks = Math.ceil(size / BLOCK);
  if (packed < blocks * 4) throw damaged();
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, packed);
  const data = new Uint8Array(size);
  let start = blocks ? view.getUint32(0, true) : 0;
  for (let block = 0; block < blocks; block++) {
    const end = block + 1 === blocks ? packed : view.getUint32((block + 1) * 4, true);
    if (start < blocks * 4 || end < start || end > packed) throw damaged();
    expandLzf(bytes.subarray(offset + start, offset + end), data.subarray(block * BLOCK, (block + 1) * BLOCK));
    start = end;
  }
  return data;
}

function expandLzf(input, output) {
  let read = 0;
  let written = 0;
  while (read < input.length) {
    const control = input[read++];
    if (control < 32) {
      const length = control + 1;
      if (read + length > input.length || written + length > output.length) throw damaged();
      output.set(input.subarray(read, read + length), written);
      read += length;
      written += length;
      continue;
    }
    let length = control >> 5;
    if (length === 7) {
      if (read === input.length) throw damaged();
      length += input[read++];
    }
    if (read === input.length) throw damaged();
    let reference = written - ((control & 31) << 8) - input[read++] - 1;
    length += 2;
    if (reference < 0 || written + length > output.length) throw damaged();
    for (let left = length; left > 0; left--) output[written++] = output[reference++];
  }
  if (written !== output.length) throw damaged();
}
