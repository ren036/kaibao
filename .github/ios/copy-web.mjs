import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function copyWeb(web) {
  const root = join(import.meta.dirname, '../..');
  rmSync(web, { recursive: true, force: true });
  mkdirSync(web, { recursive: true });

  // Only ship the app and its offline resources, never the repository or build tools.
  for (const file of [
    'index.html', 'manifest.webmanifest', 'style.css', 'app.js', 'library.js', 'library-store.js', 'native-store.js', 'native-video.js', 'save.js',
    'worker.js', 'formats.js', 'memory.js', 'decoders.js', 'dzip.js', 'zip-compat.js', 'diagnostics.js', 'preview.js', 'video-player.js', 'player-media.js', 'pdf-preview.js', 'update-dialog.js',
    'assets', 'vendor'
  ]) {
    cpSync(join(root, file), join(web, file), { recursive: true });
  }

  // Some WebViews serve .mjs with a non-JavaScript MIME type on custom schemes.
  const preview = join(web, 'pdf-preview.js');
  let source = readFileSync(preview, 'utf8');
  for (const module of ['pdf.min', 'pdf.worker.min']) {
    const base = join(web, 'vendor/pdf', module);
    renameSync(base + '.mjs', base + '.js');
    source = source.replace(module + '.mjs', module + '.js');
  }
  writeFileSync(preview, source);
}
