import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyWeb } from '../ios/copy-web.mjs';

process.chdir(import.meta.dirname);
const cap = (...args) => execFileSync(process.execPath, ['node_modules/@capacitor/cli/bin/capacitor', ...args], { stdio: 'inherit' });
copyWeb(join(import.meta.dirname, 'www'));
if (!existsSync('android/gradlew')) cap('add', 'android');
else cap('sync', 'android');

const revision = Number(execFileSync('git', ['rev-list', '--count', 'HEAD']));
const src = 'android/app/src/main';
const pkg = src + '/java/com/ren036/kaibao/';
for (const name of ['MainActivity.java', 'KaibaoFiles.java', 'VideoDialog.java', 'Stream.java']) cpSync('native/' + name, pkg + name);
const edit = (file, fn) => writeFileSync(file, fn(readFileSync(file, 'utf8')));
edit('android/gradle/wrapper/gradle-wrapper.properties', s => s.replace('-all.zip', '-bin.zip'));
edit('android/build.gradle', s => s.replace(/classpath 'com.google.gms:google-services:[^']*'/, ''));
edit('android/app/build.gradle', s => {
  s = s.split('// Kaibao signing')[0].trimEnd()
    .replace(/versionCode \d+/, 'versionCode ' + revision)
    .replace(/versionName "[^"]+"/, 'versionName "1.0.' + revision + '"');
  return s + `

// Kaibao signing and native player
dependencies {
    implementation 'androidx.media3:media3-exoplayer:1.8.0'
    implementation 'androidx.media3:media3-ui:1.8.0'
}
` + readFileSync('signing.gradle', 'utf8');
});
edit(src + '/AndroidManifest.xml', s => s.replace('android:allowBackup="true"', 'android:allowBackup="false"')
  .replaceAll(/@mipmap\/ic_launcher(_round)?/g, '@drawable/kaibao'));
cpSync('../../assets/icon-512.png', src + '/res/drawable/kaibao.png');
edit(src + '/res/values/styles.xml', s => s.replace('@drawable/splash', '@android:color/white'));
writeFileSync(src + '/res/xml/file_paths.xml',
  '<paths xmlns:android="http://schemas.android.com/apk/res/android"><cache-path name="shared" path="shares/" /></paths>\n');
console.log('Android version 1.0.' + revision);
