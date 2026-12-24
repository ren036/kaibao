import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

process.chdir(import.meta.dirname);
const ndk = process.env.ANDROID_NDK_HOME || join(process.env.ANDROID_HOME, 'ndk', '28.2.13676358');
const host = { linux: 'linux-x86_64', win32: 'windows-x86_64', darwin: 'darwin-x86_64' }[process.platform];
const bin = join(ndk, 'toolchains', 'llvm', 'prebuilt', host, 'bin');
const tool = name => join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
const output = 'android/app/src/main/jniLibs';
const targets = [
  ['arm64-v8a', 'aarch64-linux-android', 'aarch64-linux-android24'],
  ['armeabi-v7a', 'armv7-linux-androideabi', 'armv7a-linux-androideabi24'],
  ['x86_64', 'x86_64-linux-android', 'x86_64-linux-android24']
];
const targetDir = resolve('build/target');
const manifest = '../ios/stream/Cargo.toml';
if (!readFileSync('android/app/build.gradle', 'utf8').includes('Kaibao signing')) throw Error('Run node prepare.mjs first');
for (const [abi, rust, clang] of targets) {
  const key = 'CARGO_TARGET_' + rust.toUpperCase().replaceAll('-', '_');
  const flags = ['--target=' + clang, '-Wl,-z,max-page-size=16384'];
  const env = {
    ...process.env,
    [key + '_LINKER']: tool('clang'),
    [key + '_RUSTFLAGS']: '-C relocation-model=pic ' + flags.map(f => '-C link-arg=' + f).join(' ')
  };
  const dir = join(output, abi);
  mkdirSync(dir, { recursive: true });
  const lib = join(dir, 'libkaibao.so');
  rmSync(lib, { force: true });
  execFileSync('cargo', ['build', '--release', '--locked', '--target', rust,
    '--target-dir', targetDir, '--manifest-path', manifest], { env, stdio: 'inherit' });
  execFileSync(tool('clang'), [...flags, '-shared', '-fPIC', '-O2', '-Wall', '-Werror', 'native/stream.c',
    join(targetDir, rust, 'release', 'libkaibao_stream.a'), '-Wl,-soname,libkaibao.so', '-Wl,--exclude-libs,ALL',
    '-Wl,--gc-sections', '-Wl,--no-undefined', '-Wl,-z,relro,-z,now', '-lm', '-ldl', '-llog', '-latomic',
    '-o', lib], { stdio: 'inherit' });
  execFileSync(tool('llvm-strip'), ['--strip-unneeded', lib]);
  const symbols = execFileSync(tool('llvm-nm'), ['-D', '--defined-only', lib], { encoding: 'utf8' });
  if (!symbols.includes('Java_com_ren036_kaibao_Stream_extract')) throw Error('Missing JNI symbol for ' + abi);
  console.log('Verified ' + abi);
}
