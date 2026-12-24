import { isUaDzip } from './dzip.js';

export const archiveExtension = /\.(?:dzip|zipx?|7z|rar|tar|gz|gzip|tgz|bz2|bzip2|tbz2?|xz|txz|zst|zstd|tzst|lz4|lzma|iso|cab|apk|ipa|jar|wim|deb|rpm|cpio|lzh|lha|arj|ace|[rz]\d{2,}|\d{3,})$/i;
export const maxInput = 128 * 1024 * 1024;
export const maxOutput = 192 * 1024 * 1024;
export const maxEntries = 10000;
export const passwordError = () => new Error('PASSWORD');
export const sizeError = () => new RangeError('解压结果超过 192 MiB，请在电脑上解压。');

// Only a password rejection warrants another prompt. A verified earlier
// entry means retrying the entire archive with one password cannot help.
export function zipEntryError(error, zip, entry, verified) {
  if (entry.encrypted && error.message === zip.ERR_INVALID_PASSWORD) {
    return verified ? new Error('部分文件已通过密码验证，其他文件未通过。暂不支持同一包内使用多个密码。') : passwordError();
  }
  if (error.message === zip.ERR_INVALID_SIGNATURE) return new Error('文件校验未通过，已停止解压。');
  if (error.message === zip.ERR_UNSUPPORTED_ENCRYPTION || error.message === zip.ERR_INVALID_ENCRYPTION_STRENGTH) {
    return new Error('暂不支持这个包的加密方式。');
  }
  if (error.message === zip.ERR_UNSUPPORTED_COMPRESSION) return new Error('暂不支持压缩方法 ' + entry.compressionMethod + '。');
  return error;
}

export function safePath(raw) {
  const normalized = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (normalized.length > 1024) return null;
  const parts = normalized.split('/');
  const invalid = parts.some(part => (
    !part || part === '.' || part === '..' || /[\x00-\x1f\x7f<>:"|?*]|[ .]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
  ));
  return invalid ? null : normalized;
}

// A spelling hint makes the entry tappable. Only the decoder determines its format.
export function archiveTypo(name) {
  const ext = name.match(/\.([a-z0-9]{2,6})$/i)?.[1].toLowerCase();
  if (!ext || archiveExtension.test(name)) return '';
  const collapsed = ext.replace(/(.)\1+/g, '$1');
  if (collapsed !== ext && /^(zipx?|dzip|rar|7z|tar|gz|tgz|xz|bz2|zst|lz4|lzma)$/.test(collapsed)) return '.' + collapsed;
  if (['izp', 'zpi', 'z1p'].includes(ext)) return '.zip';
  if (['arr', 'rra'].includes(ext)) return '.rar';
  if (ext === 'z7') return '.7z';
  return '';
}

export function isTar(bytes) {
  if (bytes.length < 512) return false;
  const text = new TextDecoder().decode(bytes.subarray(148, 156)).replace(/\0/g, '').trim();
  if (!/^[0-7]+$/.test(text)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : bytes[i];
  return sum === parseInt(text, 8);
}

// ISO's identifier is at offset 32769. No need to read the entire file.
export const headerLength = 32774;
export function archiveSignature(bytes) {
  if (bytes.length < 4) return '';
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (isUaDzip(header)) return 'DZIP';
  if (header === 0x50495a44) return 'RED DZIP';
  if ([0x04034b50, 0x06054b50, 0x08074b50].includes(header)) return 'ZIP';
  if (header === 0xafbc7a37 && bytes[4] === 0x27 && bytes[5] === 0x1c) return '7Z';
  if (header === 0x21726152 && bytes[4] === 0x1a && bytes[5] === 0x07) return 'RAR';
  if ((header & 0xffffff) === 0x088b1f) return 'GZ';
  if ((header & 0xffffff) === 0x685a42 && bytes[3] >= 49 && bytes[3] <= 57) return 'BZ2';
  if (header === 0x587a37fd) return 'XZ';
  if (header === 0xfd2fb528) return 'ZST';
  if (header === 0x184d2204) return 'LZ4';
  if (header === 0x4643534d) return 'CAB';
  if (header === 0x574d534d) return 'WIM';
  if (header === 0xdbeeabed) return 'RPM';
  if (header === 0x72613c21 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ch>\n') return 'DEB';
  if (/^07070[127]$/.test(String.fromCharCode(...bytes.subarray(0, 6)))) return 'CPIO';
  if ((header & 0xffff) === 0xea60) return 'ARJ';
  if (String.fromCharCode(...bytes.subarray(7, 14)) === '**ACE**') return 'ACE';
  if (/^-(?:lh[0-7d]|lz[45s])-$/.test(String.fromCharCode(...bytes.subarray(2, 7)))) return 'LZH';
  if (String.fromCharCode(...bytes.subarray(32769, headerLength)) === 'CD001') return 'ISO';
  if (isTar(bytes)) return 'TAR';
  return '';
}

// Compare container families, including aliases and common TAR shorthands.
const aliases = new Map([
  ['APK', 'ZIP'], ['IPA', 'ZIP'], ['JAR', 'ZIP'], ['ZIPX', 'ZIP'], ['LHA', 'LZH'],
  ['GZIP', 'GZ'], ['BZIP2', 'BZ2'], ['ZSTD', 'ZST'],
  ['TGZ', 'TAR.GZ'], ['TBZ', 'TAR.BZ2'], ['TBZ2', 'TAR.BZ2'], ['TXZ', 'TAR.XZ'], ['TZST', 'TAR.ZST']
]);

export function extensionNotice(name, format) {
  if (format === '分卷合并') return '';
  const ext = name.match(/\.(?:tar\.(?:gz|gzip|bz2|bzip2|xz|zst|zstd|lz4|lzma)|[^.\/]{1,16})$/i)?.[0];
  const suffix = ext?.slice(1).toUpperCase() ?? '';
  const expected = suffix.split('.').map(part => aliases.get(part) ?? part).join('.');
  const actual = aliases.get(format) ?? format;
  if (expected === actual || actual === 'TAR.' + expected) return '';
  const reason = ext ? '后缀「' + ext + '」与实际格式不符' : '未识别到压缩包后缀';
  return reason + '，已自动按 ' + format + ' 格式解压';
}

export function archiveBase(name) {
  const base = name.replace(/\.\d{3,}$/, '');
  if (base !== name && !archiveExtension.test(base)) return base;
  return base.replace(/(?:\.part\d+\.rar|\.tar\.(?:gz|gzip|xz|bz2|zst|zstd|lzma|lz4)|\.[^.]+)$/i, '') || '解压文件';
}

// Preserve the library identity of the first volume. The decoder sees only
// generated names, never user-controlled filesystem paths or command options.
function volume(name) {
  const lower = name.normalize('NFC').toLowerCase();
  let m = lower.match(/^(.+)\.(\d{3,})$/);
  if (m) return { type: 'number', base: m[1], index: +m[2] };
  m = lower.match(/^(.+)\.part(\d+)\.rar$/);
  if (m) return { type: 'part', base: m[1], index: +m[2] };
  m = lower.match(/^(.+)\.(zip|rar|[rz]\d{2,})$/);
  if (!m) return null;
  const ext = m[2];
  if (ext === 'zip' || ext === 'rar') return { type: ext, base: m[1], index: ext === 'zip' ? Infinity : 0 };
  return ext[0] === 'z' ? { type: 'zip', base: m[1], index: +ext.slice(1) }
    : { type: 'rar', base: m[1], index: 1 + +ext.slice(1) };
}

// Match secondary volumes to an existing output folder without reading their data.
export function volumeKey(name) {
  const info = volume(name);
  return info ? info.type + ':' + info.base : null;
}

// Resolve the same set for both engines, before reading any file bytes.
export function archivePlan(selected, siblings) {
  const match = volume(selected.name);
  const group = [];
  if (match) {
    for (const item of siblings) {
      if (item.directory) continue;
      const info = volume(item.name);
      if (info?.type === match.type && info.base === match.base) group.push({ item, index: info.index });
    }
    group.sort((a, b) => a.index - b.index);
  }
  const standalone = group.length === 1 && /\.(?:zip|rar)$/i.test(selected.name) && match?.type !== 'part';
  if (!match || standalone) {
    return { source: selected, volumes: [selected], split: '', name: selected.name, size: selected.size };
  }
  if (group.length > maxEntries) throw new Error('分卷数量超过了 10,000 个。');
  const zip = match.type === 'zip';
  if (zip && group.at(-1)?.index !== Infinity) throw new Error('缺少末卷 .zip，请把所有分卷导入同一文件夹。');
  const start = match.type === 'rar' ? 0 : 1;
  for (let i = 0; i < group.length - Number(zip); i++) {
    if (group[i].index !== i + start || !group[i].item.size) {
      throw new Error('分卷缺失、重复或为空，请检查第 ' + (i + 1) + ' 卷，并将所有分卷放在同一文件夹。');
    }
  }
  const source = (zip ? group.at(-1) : group[0]).item;
  const name = match.type === 'number' ? source.name.replace(/\.\d+$/, '') : source.name;
  return { source, name, volumes: group.map(part => part.item), split: match.type,
    size: group.reduce((n, part) => n + part.item.size, 0) };
}

export async function archiveInput(selected, siblings, read, signal) {
  const { source, name, volumes, size, split } = archivePlan(selected, siblings);
  if (size > maxInput) throw new Error(split ? '分卷合计超过 128 MiB。' : '压缩包超过 128 MiB。');
  if (!split) return { source, file: await read(source) };
  const zip = split === 'zip';
  const files = [];
  for (const item of volumes) {
    if (signal?.aborted) throw signal.reason;
    files.push(await read(item));
  }
  if (split === 'number') {
    return { source, file: new File(files, name), split: true, rawCandidate: files.length > 1 && !archiveExtension.test(name) };
  }
  const parts = files.map((data, i) => {
    let name;
    if (zip) name = i === files.length - 1 ? 'data.zip' : 'data.z' + String(i + 1).padStart(2, '0');
    else if (split === 'part') name = 'data.part' + (i + 1) + '.rar';
    else name = i === 0 ? 'data.rar' : 'data.r' + String(i - 1).padStart(2, '0');
    return { data, name };
  });
  return { source, file: zip ? files.at(-1) : files[0], parts, split: true };
}
