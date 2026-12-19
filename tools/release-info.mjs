// Écrit dist/version.json à partir de build.gradle et de l'APK construit :
//   node tools/release-info.mjs "Notes de version courtes"
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
const gradle = readFileSync(new URL('../android/app/build.gradle', import.meta.url), 'utf8');
const code = Number(/versionCode\s+(\d+)/.exec(gradle)[1]);
const name = /versionName\s+'([^']+)'/.exec(gradle)[1];
const apkPath = new URL('../dist/rando-calme.apk', import.meta.url);
const sha256 = createHash('sha256').update(readFileSync(apkPath)).digest('hex');
const info = { versionCode: code, versionName: name, notes: process.argv[2] || '', apk: 'rando-calme.apk', sha256, size: statSync(apkPath).size };
writeFileSync(new URL('../dist/version.json', import.meta.url), JSON.stringify(info, null, 2) + '\n');
console.log(info);
