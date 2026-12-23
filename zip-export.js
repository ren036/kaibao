const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipExport() {
  const dataParts = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  const encoder = new TextEncoder();

  return {
    add(entry, data) {
      const name = encoder.encode(entry.path + (entry.directory ? '/' : ''));
      const checksum = crc32(data);
      const header = new Uint8Array(30 + name.length);
      const local = new DataView(header.buffer);
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x800, true);
      local.setUint16(12, 33, true);
      local.setUint32(14, checksum, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      header.set(name, 30);
      dataParts.push(header, data);

      const record = new Uint8Array(46 + name.length);
      const central = new DataView(record.buffer);
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      record.set(header.subarray(4, 30), 6);
      if (entry.directory) central.setUint32(38, 0x10, true);
      central.setUint32(42, offset, true);
      record.set(name, 46);
      directory.push(record);
      directorySize += record.length;
      offset += header.length + data.length;
    },
    finish() {
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, directory.length, true);
      end.setUint16(10, directory.length, true);
      end.setUint32(12, directorySize, true);
      end.setUint32(16, offset, true);
      return new Blob([...dataParts, ...directory, end.buffer], { type: 'application/zip' });
    }
  };
}
