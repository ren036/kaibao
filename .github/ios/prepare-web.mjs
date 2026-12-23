import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '../..');
const web = join(import.meta.dirname, 'www');
mkdirSync(web, { recursive: true });

// Only ship the app and its offline resources, never the repository or build tools.
for (const file of [
  'index.html', 'manifest.webmanifest', 'style.css', 'app.js', 'save.js',
  'worker.js', 'dzip.js', 'zip-export.js', 'preview.js', 'pdf-preview.js',
  'assets', 'vendor'
]) {
  cpSync(join(root, file), join(web, file), { recursive: true });
}

// Some iOS versions serve .mjs with a non-JavaScript MIME type on custom schemes.
const preview = join(web, 'pdf-preview.js');
let source = readFileSync(preview, 'utf8');
for (const module of ['pdf.min', 'pdf.worker.min']) {
  const base = join(web, 'vendor/pdf', module);
  renameSync(base + '.mjs', base + '.js');
  source = source.replace(module + '.mjs', module + '.js');
}
writeFileSync(preview, source);
