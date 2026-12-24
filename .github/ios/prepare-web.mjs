import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '../..');
const web = join(import.meta.dirname, 'www');
rmSync(web, { recursive: true, force: true });
mkdirSync(web, { recursive: true });

// Only ship the app and its offline resources, never the repository or build tools.
for (const file of [
  'index.html', 'manifest.webmanifest', 'style.css', 'app.js', 'library.js', 'library-store.js', 'native-store.js', 'save.js',
  'worker.js', 'formats.js', 'memory.js', 'decoders.js', 'dzip.js', 'zip-compat.js', 'diagnostics.js', 'preview.js', 'video-player.js', 'player-media.js', 'pdf-preview.js', 'update-dialog.js',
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

// Both workflows check out full history, so the same commit has the same revision.
const revision = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root }));
const fingerprint = createHash('sha256');
for (const file of ['capacitor.config.json', 'package-lock.json', 'build.sh', 'configure-native.mjs',
  'native/Inbox.swift', 'native/KaibaoFiles.swift', 'native/ShareViewController.swift', 'native/Stream.h',
  'stream/Cargo.toml', 'stream/Cargo.lock',
  ...readdirSync(join(import.meta.dirname, 'stream/src')).filter(f => f.endsWith('.rs')).sort().map(f => 'stream/src/' + f)]) {
  fingerprint.update(readFileSync(join(import.meta.dirname, file), 'utf8').replaceAll('\r\n', '\n'));
}
const runtime = fingerprint.digest('hex').slice(0, 16);
const tag = `web-r${revision}-${runtime}`;
writeFileSync(join(web, 'version.js'), `export const version = ${JSON.stringify({ revision, runtime })};\n`);
cpSync(join(import.meta.dirname, 'updates.js'), join(web, 'updates.js'));
cpSync(join(import.meta.dirname, 'update-sources.js'), join(web, 'update-sources.js'));
console.log(tag);
