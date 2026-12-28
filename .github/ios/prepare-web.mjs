import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { copyWeb } from './copy-web.mjs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '../..');
const web = join(import.meta.dirname, 'www');
copyWeb(web);

// Both workflows check out full history, so the same commit has the same revision.
const revision = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root }));
const fingerprint = createHash('sha256');
for (const file of ['capacitor.config.json', 'package-lock.json', 'build.sh', 'configure-native.mjs',
  'native/Inbox.swift', 'native/KaibaoFiles.swift', 'native/ShareViewController.swift', 'native/Stream.h',
  'Podfile', 'native/KBVideo.h', 'native/KBVideo.m',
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
