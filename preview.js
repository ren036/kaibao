import { bindSaveLink } from './save.js';

const types = new Map([
  ['mp4', ['video', 'video/mp4']], ['m4v', ['video', 'video/mp4']],
  ['webm', ['video', 'video/webm']], ['mov', ['video', 'video/quicktime']],
  ['mp3', ['audio', 'audio/mpeg']], ['m4a', ['audio', 'audio/mp4']],
  ['aac', ['audio', 'audio/aac']], ['wav', ['audio', 'audio/wav']],
  ['flac', ['audio', 'audio/flac']], ['ogg', ['audio', 'audio/ogg']],
  ['opus', ['audio', 'audio/ogg']],
  ['jpg', ['image', 'image/jpeg']], ['jpeg', ['image', 'image/jpeg']],
  ['png', ['image', 'image/png']], ['webp', ['image', 'image/webp']],
  ['gif', ['image', 'image/gif']], ['avif', ['image', 'image/avif']],
  ['bmp', ['image', 'image/bmp']], ['ico', ['image', 'image/x-icon']],
  ['heic', ['image', 'image/heic']], ['heif', ['image', 'image/heif']],
  ['pdf', ['pdf', 'application/pdf']]
]);
const textExtensions = new Set([
  'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'jsonl',
  'xml', 'html', 'htm', 'yaml', 'yml', 'ini', 'srt', 'vtt', 'svg'
]);
const MAX_TEXT = 512 * 1024;

export function previewType(path) {
  const extension = path.match(/\.([^.\/]+)$/)?.[1].toLowerCase();
  return textExtensions.has(extension) ? ['text', 'text/plain'] : types.get(extension);
}

async function readText(blob) {
  const bytes = new Uint8Array(await blob.slice(0, MAX_TEXT).arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  // Streaming mode omits a partial character at the preview's byte limit.
  const options = { stream: blob.size > MAX_TEXT };
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, options);
  } catch {
    return new TextDecoder('gb18030').decode(bytes, options);
  }
}

export function createFilePreview(dialog) {
  const nameLabel = dialog.querySelector('#preview-name');
  const content = dialog.querySelector('#preview-content');
  const status = dialog.querySelector('#preview-status');
  const save = dialog.querySelector('#preview-save');
  let current;

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    current?.abort();
    current = null;
    content.replaceChildren();
    save.removeAttribute('href');
    save.onclick = null;
  });

  return async ({ blob, name, url, id, playlist }) => {
    const [kind, mime] = previewType(name) ?? [];
    if (!kind) return;
    if (kind === 'video') {
      // Keep the native controls as a fallback for incomplete offline installs.
      const player = await import('./video-player.js').catch(() => null);
      if (player) return player.openVideo({ blob, name, url, mime, id, playlist });
    }
    current?.abort();
    current = new AbortController();
    const { signal } = current;
    const objectUrl = value => {
      const url = URL.createObjectURL(value);
      signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
      return url;
    };

    content.replaceChildren();
    status.textContent = '正在读取预览…';
    nameLabel.textContent = name;
    bindSaveLink(save, blob, name, status);
    save.href = url ? '#' : objectUrl(blob.slice(0, blob.size, 'application/octet-stream'));
    if (!dialog.open) dialog.showModal();

    try {
      if (kind === 'pdf') {
        const { renderPdf } = await import('./pdf-preview.js');
        if (!signal.aborted) await renderPdf(blob, content, status, signal);
        return;
      }
      if (kind === 'text') {
        const text = await readText(blob);
        if (signal.aborted) return;
        const pre = document.createElement('pre');
        pre.textContent = text;
        content.append(pre);
        status.textContent = blob.size > MAX_TEXT ? '预览仅显示前 512 KiB，可保存完整文件。' : '';
        return;
      }

      const element = document.createElement(kind === 'image' ? 'img' : kind);
      if (kind === 'image') {
        element.alt = name;
      } else {
        element.controls = true;
        element.preload = 'metadata';
        if (kind === 'video') element.playsInline = true;
        signal.addEventListener('abort', () => {
          element.pause();
          element.removeAttribute('src');
          element.load();
        }, { once: true });
      }
      element.addEventListener(kind === 'image' ? 'load' : 'loadedmetadata', () => {
        status.textContent = '';
      }, { once: true, signal });
      element.addEventListener('error', () => {
        status.textContent = kind === 'image'
          ? '此浏览器无法显示这张图片，可以保存后用相册查看。'
          : '此浏览器无法播放这个文件，可以保存后用手机的播放器打开。';
      }, { once: true, signal });
      element.src = url || objectUrl(blob.slice(0, blob.size, mime));
      content.append(element);
    } catch (error) {
      if (!signal.aborted) {
        status.textContent = error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)
          ? error.message : '此文件无法预览，可以保存后打开。';
      }
    }
  };
}
