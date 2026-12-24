import { archiveExtension, archivePlan, archiveSignature, extensionNotice, headerLength, maxEntries } from './formats.js';
import { isMemoryError } from './memory.js';
import { findZipEnd } from './zip-compat.js';

const MiB = 1024 * 1024;
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
const methods = {
  0: '存储（无压缩）', 8: 'Deflate', 9: 'Deflate64', 12: 'BZip2', 14: 'LZMA',
  20: 'Zstandard', 93: 'Zstandard', 95: 'XZ', 98: 'PPMd'
};
const streamMethods = { GZ: 'Deflate', BZ2: 'BZip2', ZST: 'Zstandard', LZ4: 'LZ4', TAR: '无压缩' };
const marker = (data, offset) => data.getUint16(offset, true) === 0x4155 ? 'UA' : 'PK';
const summary = set => [...set].slice(0, 3).join('、') + (set.size > 3 ? ' 等' : '');

// Read only fixed metadata and the standard AES extra field. Names, comments,
// raw header bytes and file data are never included in the report.
function describe(flags, method, data, start, end) {
  let encryption = flags & 1 ? 'ZipCrypto（传统）' : '无加密标记';
  if (flags & 0x2040) encryption = '强加密标记';
  else if (method === 99) {
    encryption = 'AES 标记不完整';
    method = null;
    for (let i = start; i + 4 <= end;) {
      const id = data.getUint16(i, true);
      const length = data.getUint16(i + 2, true);
      i += 4;
      if (i + length > end) break;
      if (id === 0x9901 && length >= 7 && data.getUint16(i + 2, true) === 0x4541) {
        const bits = [0, 128, 192, 256][data.getUint8(i + 4)];
        if (bits && flags & 1) encryption = 'AES-' + bits;
        method = data.getUint16(i + 5, true);
        break;
      }
      i += length;
    }
  }
  return { encryption, method: method === null ? '未知' : methods[method] ?? '方法 ' + method };
}

async function inspectZip(info, head, size, read) {
  const first = view(head);
  const markers = new Set([marker(first, 0)]);
  if (head.length >= 30 && first.getUint16(2, true) === 0x0403) {
    const start = 30 + first.getUint16(26, true);
    const end = start + first.getUint16(28, true);
    if (end <= size) {
      const data = end <= head.length ? first : view(await read(0, end));
      Object.assign(info, describe(first.getUint16(6, true), first.getUint16(8, true), data, start, end));
      info.scope = '首个文件头';
    }
  }
  const tail = size === head.length ? head : await read(Math.max(0, size - MiB), Math.min(MiB, size));
  const pos = findZipEnd(tail);
  if (pos < 0) return '末尾未找到目录结束记录。请核对文件大小、分卷和格式。';
  const e = view(tail);
  const footer = size - tail.length + pos;
  const count = e.getUint16(pos + 10, true);
  const length = e.getUint32(pos + 12, true);
  const start = e.getUint32(pos + 16, true);
  markers.add(marker(e, pos));
  info.trailer = tail.length - pos - 22 - e.getUint16(pos + 20, true);
  if (count === 0xffff || length === 0xffffffff || start === 0xffffffff) {
    return '检测到 ZIP64 目录，详细信息仅限可读取的文件头。';
  }
  if (e.getUint32(pos + 4, true) || e.getUint16(pos + 8, true) !== count) {
    return '检测到分卷目录，请确认所有分卷已放在同一文件夹。';
  }
  if (!count && !length) return '目录中没有条目。';
  if (!count || count * 46 > length || start + length > footer) return '目录位置或长度异常，无法核对全部条目。';
  if (count > maxEntries || length > 2 * MiB) return '目录较大，为控制内存用量，仅检查文件头和包尾。';
  const at = async offset => offset >= size - tail.length
    ? view(tail.subarray(offset - (size - tail.length), offset - (size - tail.length) + length))
    : view(await read(offset, length));
  const isCentral = (data, i) => i + 46 <= length && [0x02014b50, 0x02014155].includes(data.getUint32(i, true));
  let central = await at(start);
  if (!isCentral(central, 0) && start !== footer - length) central = await at(footer - length);
  const algorithms = new Set(), encryption = new Set();
  let i = 0, encrypted = 0, mismatch = false;
  for (let n = 0; n < count; n++) {
    if (!isCentral(central, i)) return '目录记录无法识别，未能核对全部条目。';
    markers.add(marker(central, i));
    const flags = central.getUint16(i + 8, true);
    const method = central.getUint16(i + 10, true);
    const extra = i + 46 + central.getUint16(i + 28, true);
    const end = extra + central.getUint16(i + 30, true);
    const next = end + central.getUint16(i + 32, true);
    if (next > length) return '目录条目长度异常。';
    if (central.getUint32(i + 42, true) === 0 && info.scope) {
      mismatch = method !== first.getUint16(8, true) || Boolean((first.getUint16(6, true) ^ flags) & 0x2041);
    }
    const entry = describe(flags, method, central, extra, end);
    if (flags & 0x2041 || method === 99) {
      encrypted++;
      encryption.add(entry.encryption);
    }
    algorithms.add(entry.method);
    i = next;
  }
  info.scope = count + ' 项 · ' + encrypted + ' 项标记加密';
  info.method = summary(algorithms);
  info.encryption = summary(encryption) || '无加密标记';
  info.markers = [...markers].join(' / ');
  if (mismatch) return '首个文件头和目录中的压缩或加密标记不一致。';
  if (i !== length) return '目录中还有未识别的记录。';
  if (markers.size > 1) return '包内混用了 UA 和 PK 标记，可能影响兼容性。';
  if (encrypted && info.format === 'DZIP') return '加密方式来自 DZIP 目录标记，实际加密方式可能不同。';
  return '';
}

// RAR and 7Z can hide their file list. Stop at the first readable header,
// without opening encrypted data or assuming it describes every file.
function inspectRar(info, bytes) {
  const data = view(bytes);
  if (bytes[6] === 0 && bytes[9] === 0x73 && bytes.length >= 20) {
    info.markers = 'RAR 4.x 及更早';
    if (data.getUint16(10, true) & 0x80) {
      info.encryption = '文件头加密';
      return;
    }
    let start = 7 + data.getUint16(12, true);
    // Skip bounded service records (e.g. a comment) preceding the first file.
    while (start + 11 <= bytes.length && bytes[start + 2] === 0x7a) {
      const length = data.getUint16(start + 5, true);
      if (length < 11 || !(data.getUint16(start + 3, true) & 0x8000)) return;
      start += length + data.getUint32(start + 7, true);
    }
    if (start < 20 || start + 32 > bytes.length || bytes[start + 2] !== 0x74) return;
    info.scope = '首个文件头';
    info.encryption = bytes[start + 3] & 4 ? '文件加密' : '无加密标记';
    const level = bytes[start + 25] - 0x30;
    if (level >= 0 && level <= 5) info.method = level ? 'RAR · 级别 ' + level : methods[0];
    return;
  }
  if (bytes[6] !== 1 || bytes[7] !== 0) return;
  info.markers = 'RAR 5.0+';
  let pos = 8, limit = bytes.length;
  function number() {
    let value = 0;
    for (let i = 0; i < 8 && pos < limit; i++) {
      const b = bytes[pos++];
      value += (b & 127) * 128 ** i;
      if (b < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new RangeError();
  }
  for (let block = 0; block < 16; block++) {
    pos += 4;
    const length = number();
    limit = pos + length;
    if (limit > bytes.length) return;
    const type = number();
    if (type === 4) {
      info.encryption = '文件头加密';
      return;
    }
    const flags = number();
    const extra = flags & 1 ? number() : 0;
    const packed = flags & 2 ? number() : 0;
    if (type === 1 || type === 3) {
      pos = limit + packed;
      limit = bytes.length;
      continue;
    }
    if (type !== 2) return;
    const fileFlags = number();
    number(); // Original size
    number(); // Attributes
    if (fileFlags & 2) pos += 4;
    if (fileFlags & 4) pos += 4;
    const level = (number() >> 7) & 7;
    if (pos > limit - extra || fileFlags & 1) return;
    pos = limit - extra;
    let encrypted = false;
    while (pos < limit) {
      const size = number();
      const next = pos + size;
      if (!size || next > limit) return;
      if (number() === 1) encrypted = true;
      if (pos > next) return;
      pos = next;
    }
    info.scope = '首个文件头';
    info.method = level ? 'RAR · 级别 ' + level : methods[0];
    info.encryption = encrypted ? '文件加密' : '无加密标记';
    return;
  }
}

function inspectSeven(info, bytes) {
  let pos = 0;
  const byte = () => {
    if (pos >= bytes.length) throw new RangeError();
    return bytes[pos++];
  };
  function number() {
    const first = byte();
    let value = 0;
    for (let i = 0, mask = 128; i < 8; i++, mask >>= 1) {
      if (!(first & mask)) return value + (first & (mask - 1)) * 256 ** i;
      value += byte() * 256 ** i;
    }
    return value;
  }
  const header = byte();
  if (header !== 0x17 && !(header === 1 && byte() === 4)) return;
  if (byte() !== 6) return;
  number(); // Packed stream position
  const streams = number();
  if (!streams || streams > maxEntries || byte() !== 9) return;
  for (let i = 0; i < streams; i++) number();
  if (byte() !== 0 || byte() !== 7 || byte() !== 11 || !number() || byte() !== 0) return;
  const coders = number();
  if (!coders || coders > 32) return;
  const names = { 0: '存储', 0x21: 'LZMA2', 0x030101: 'LZMA', 0x040108: 'Deflate', 0x040202: 'BZip2' };
  const codecs = [];
  let encrypted = false;
  for (let i = 0; i < coders; i++) {
    const flags = byte();
    const length = flags & 15;
    if (flags & 0x90 || !length || length > 4) return;
    let id = 0;
    for (let j = 0; j < length; j++) id = id * 256 + byte();
    if (id === 0x06f10701) encrypted = true;
    else if (names[id]) codecs.push(names[id]);
    if (flags & 0x20) {
      const properties = number();
      pos += properties;
      if (pos > bytes.length) return;
    }
  }
  info.scope = header === 0x17 ? '7Z 目录编码' : '首个数据块';
  if (encrypted) info.encryption = header === 0x17 ? 'AES-256（目录）' : 'AES-256';
  if (codecs.length) info.method = codecs.join(' + ') + (header === 0x17 ? '（目录）' : '');
}

export async function inspectArchive(size, read) {
  const head = await read(0, Math.min(headerLength, size));
  const format = archiveSignature(head);
  const info = { format, method: streamMethods[format] || '无法确定', encryption: '无法确定', scope: '文件头' };
  if (!format) info.note = size ? '文件头不匹配已知格式，可能是分卷或其他文件类型。' : '文件为空。';
  else if (format === 'ZIP' || format === 'DZIP') {
    info.markers = format === 'ZIP' ? 'PK' : 'UA';
    info.note = await inspectZip(info, head, size, read);
  } else if (format === 'RED DZIP') {
    info.markers = 'REDengine';
    if (head.length >= 32 && view(head).getUint32(4, true) === 2) info.method = 'LZF';
  } else if (format === 'RAR' || format === '7Z') {
    let next;
    if (format === '7Z' && size >= 32) {
      const offset = 32 + Number(view(head).getBigUint64(12, true));
      const length = Number(view(head).getBigUint64(20, true));
      if (length && length <= MiB && offset + length <= size) next = await read(offset, length);
    }
    try {
      if (format === 'RAR') inspectRar(info, head);
      if (next) inspectSeven(info, next);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    info.note = '仅显示可读取的头部信息，包内文件可能采用不同的压缩或加密方式。';
  } else if (streamMethods[format]) {
    info.encryption = '无加密标记';
  } else {
    info.note = '此格式目前只检查文件头，未解析包内条目。';
  }
  return info;
}

const get = id => document.getElementById(id);

// The only extraction history accepted here is a pair of fixed UI labels.
// Never copy raw exception messages, filenames or archive-provided strings.
export async function showDiagnosis(item, siblings, last, formatBytes, openReader) {
  const dialog = get('diagnosis-dialog');
  const summary = get('diagnosis-summary');
  const fields = get('diagnosis-fields');
  const note = get('diagnosis-note');
  const copy = get('diagnosis-copy');
  const feedback = get('diagnosis-feedback');
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  dialog.onclose = () => {
    stop();
    copy.onclick = null;
    window.removeEventListener('kaibao-memory-warning', lowMemory);
  };
  function lowMemory() {
    stop();
    summary.textContent = '内存不足，已停止诊断';
  }
  summary.classList.remove('failed');
  summary.textContent = '正在读取文件头和目录…';
  fields.replaceChildren();
  note.textContent = feedback.textContent = '';
  copy.disabled = true;
  dialog.showModal();
  dialog.scrollTop = 0;
  window.addEventListener('kaibao-memory-warning', lowMemory);
  let source = item, volumeNote = '';
  try {
    const plan = archivePlan(item, siblings);
    if (plan.split) {
      source = plan.volumes[0];
      volumeNote = '已找到 ' + plan.volumes.length + ' 个分卷，仅检查第一卷。';
    }
  } catch {
    volumeNote = '分卷缺失或编号异常，仅检查所选文件。';
  }
  let info;
  try {
    const read = await openReader(source, signal);
    info = await inspectArchive(source.size, read);
  } catch (error) {
    if (signal.aborted) return;
    info = { note: isMemoryError(error) ? '内存不足，已停止诊断。' : '无法读取文件，请检查是否已完整导入。' };
  } finally {
    window.removeEventListener('kaibao-memory-warning', lowMemory);
  }
  if (signal.aborted || !dialog.open) return;
  const rows = [];
  const row = (key, value) => {
    if (!value) return;
    const label = document.createElement('dt');
    const detail = document.createElement('dd');
    label.textContent = key;
    detail.textContent = value;
    fields.append(label, detail);
    rows.push(key + '　' + value);
  };
  const ext = source.name.match(archiveExtension)?.[0].toLowerCase() || '其他';
  const format = info.format === 'RED DZIP' ? 'DZIP' : info.format;
  const mismatch = format && !volumeNote && Boolean(extensionNotice(source.name, format));
  summary.textContent = last ? '上次解压 · ' + last.stage
    : volumeNote ? '分卷检查' : !format ? '未识别到压缩格式' : mismatch ? '后缀与文件头不符' : '已识别 ' + format + ' 格式';
  summary.classList.toggle('failed', Boolean(last?.failed || mismatch || !format));
  row('识别格式', (format || '未知') + (info.markers ? '（' + info.markers + '）' : ''));
  row('后缀与大小', ext + ' · ' + formatBytes(source.size));
  row('加密标记', info.encryption);
  row('压缩算法', info.method);
  row('检查范围', info.scope);
  if (info.trailer != null) row('包尾附加数据', formatBytes(info.trailer));
  row('解压引擎', last?.engine);
  const revision = get('update-version').textContent.match(/\bR\d+\b/)?.[0];
  if (revision) row('应用版本', revision);
  note.textContent = [volumeNote || info.note, last?.stage === '密码验证未通过'
    ? '无法区分密码不匹配和加密方式不兼容。'
    : '本次未解压文件，未验证密码或内容完整性。'].filter(Boolean).join('');
  const report = ['开包 · 压缩包诊断', summary.textContent, ...rows, note.textContent].join('\n');
  copy.disabled = false;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(report);
      if (!signal.aborted) feedback.textContent = '诊断结果已复制';
    } catch {
      if (!signal.aborted) feedback.textContent = '无法访问剪贴板，请长按结果复制或截图。';
    }
  };
}
