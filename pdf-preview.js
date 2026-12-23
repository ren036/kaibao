import { getDocument, GlobalWorkerOptions } from './vendor/pdf/pdf.min.mjs';

const root = new URL('./vendor/pdf/', import.meta.url);
const wasm = new URL('wasm/', root);
const MAX_PDF = 64 * 1024 * 1024;
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', root).href;
let fontEntries;

async function readFontEntries() {
  const [response] = await Promise.all([
    fetch(new URL('font-data.zip', root)),
    import('./vendor/zip.js')
  ]);
  if (!response.ok) throw new Error('PDF font data was not available.');
  const { BlobReader, ZipReader } = globalThis.zip;
  const reader = new ZipReader(new BlobReader(await response.blob()), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    return new Map(entries.map(entry => [entry.filename, entry]));
  } finally {
    await reader.close();
  }
}

class PdfBinaryData {
  async fetch({ kind, filename }) {
    if (!/^[a-z0-9_-][a-z0-9._-]*$/i.test(filename)) throw new Error('Invalid PDF resource name.');
    if (kind === 'wasmUrl') {
      const response = await fetch(new URL(filename, wasm));
      if (!response.ok) throw new Error('PDF decoder was not available.');
      return new Uint8Array(await response.arrayBuffer());
    }
    const directory = kind === 'cMapUrl' ? 'cmaps' : 'standard_fonts';
    if (!fontEntries) fontEntries = readFontEntries();
    let entries;
    try {
      entries = await fontEntries;
    } catch (error) {
      fontEntries = null;
      throw error;
    }
    const entry = entries.get(directory + '/' + filename);
    if (!entry) throw new Error('PDF font resource was not bundled.');
    return entry.getData(new globalThis.zip.Uint8ArrayWriter(), { checkSignature: true, useWebWorkers: false });
  }
}

export async function renderPdf(blob, container, status, signal) {
  if (blob.size > MAX_PDF) throw new Error('PDF 超过 64 MiB，可以保存后用阅读器打开。');
  const data = new Uint8Array(await blob.arrayBuffer());
  if (signal.aborted) return;
  const loading = getDocument({
    data,
    useWorkerFetch: false,
    BinaryDataFactory: PdfBinaryData,
    cMapUrl: new URL('cmaps/', root).href,
    standardFontDataUrl: new URL('standard_fonts/', root).href,
    wasmUrl: wasm.href,
    iccUrl: new URL('iccs/', root).href,
    enableXfa: false,
    maxImageSize: 32000000,
    canvasMaxAreaInBytes: 32 * 1024 * 1024
  });
  let drawing;
  const cleanup = () => {
    drawing?.cancel();
    loading.destroy().catch(() => {});
  };
  signal.addEventListener('abort', cleanup, { once: true });
  let pdf;
  try {
    pdf = await loading.promise;
  } catch (error) {
    if (signal.aborted) return;
    if (error.name === 'PasswordException') throw new Error('这个 PDF 需要密码，可以保存后用阅读器打开。');
    throw error;
  }
  if (signal.aborted) return;

  const toolbar = document.createElement('div');
  toolbar.className = 'pdf-toolbar';
  const previous = pageButton('上一页');
  const next = pageButton('下一页');
  const label = document.createElement('span');
  label.setAttribute('aria-live', 'polite');
  const canvas = document.createElement('canvas');
  canvas.setAttribute('role', 'img');
  canvas.hidden = true;
  toolbar.append(previous, label, next);
  container.append(toolbar, canvas);
  let current = 1;

  async function paint(number) {
    previous.disabled = true;
    next.disabled = true;
    canvas.hidden = true;
    label.textContent = '第 ' + number + ' / ' + pdf.numPages + ' 页';
    status.textContent = '正在读取 PDF 页面…';
    let page;
    try {
      page = await pdf.getPage(number);
      if (signal.aborted) return;
      const full = page.getViewport({ scale: 1 });
      const displayWidth = Math.min(container.clientWidth || 360, 920);
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const scale = Math.min(displayWidth * ratio / full.width, 2300 / Math.max(full.width, full.height));
      const viewport = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      canvas.style.width = Math.ceil(viewport.width / ratio) + 'px';
      canvas.setAttribute('aria-label', 'PDF 第 ' + number + ' 页');
      drawing = page.render({ canvas, viewport });
      await drawing.promise;
      if (signal.aborted) return;
      canvas.hidden = false;
      status.textContent = '';
    } catch {
      if (!signal.aborted) status.textContent = '这一页无法显示，可以保存文件后继续查看。';
    } finally {
      drawing = null;
      page?.cleanup();
      if (!signal.aborted) {
        current = number;
        previous.disabled = current <= 1;
        next.disabled = current >= pdf.numPages;
      }
    }
  }
  previous.addEventListener('click', () => paint(current - 1), { signal });
  next.addEventListener('click', () => paint(current + 1), { signal });
  await paint(1);
}

function pageButton(text) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button subtle';
  button.textContent = text;
  return button;
}
