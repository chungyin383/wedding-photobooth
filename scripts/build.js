import {mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';

const pages = ['/upload', '/booth', '/admin'];
const assets = {};
const stylesheet = readFileSync('public/style.css', 'utf8');
mkdirSync('dist/site', {recursive: true});
for (const route of pages) {
  const file = route.slice(1) + '.html';
  // Keep the upload page styled from its first paint, even on a cold connection.
  const body = readFileSync('public/' + file, 'utf8')
    .replace(/<link rel="stylesheet" href="\.\/style\.css\?v=\d+" data-inline>/, () => '<style>\n' + stylesheet + '</style>');
  writeFileSync('dist/site/' + file, body);
  assets[route] = {type: 'text/html; charset=utf-8', body: body.replaceAll('="./', '="/')};
}
for (const file of ['style.css', 'config.js', 'common.js', 'print-code.js', 'print-layout.js', 'print-download.js', 'guest-receipts.js', 'bulk-export.js', 'upload.js', 'booth-entry.js', 'booth.js', 'guest-photo.js', 'admin.js']) {
  assets['/' + file] = {type: file === 'style.css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', body: file === 'style.css' ? stylesheet : readFileSync('public/' + file, 'utf8')};
  copyFileSync('public/' + file, 'dist/site/' + file);
}
const qrModule = 'node_modules/qrcode-generator/dist/qrcode.mjs';
assets['/qrcode.js'] = {type: 'text/javascript; charset=utf-8', body: readFileSync(qrModule, 'utf8')};
copyFileSync(qrModule, 'dist/site/qrcode.js');
for (const [file, type] of [['wedding-masthead.webp', 'image/webp'], ['apple-touch-icon.png', 'image/png']]) {
  const source = 'public/' + file;
  assets['/' + file] = {type, base64: readFileSync(source).toString('base64')};
  copyFileSync(source, 'dist/site/' + file);
}
copyFileSync('node_modules/@zip.js/zip.js/dist/zip-core.min.js', 'dist/site/zip-core.min.js');
copyFileSync('node_modules/@zip.js/zip.js/LICENSE', 'dist/site/zip-license.txt');
assets['/config.js'].body = "export const supabaseUrl = ''; export const supabasePublishableKey = ''; export const useLocalPrototype = true;";
writeFileSync('dist/site/index.html', '<!doctype html><html lang="zh-Hant-HK"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=./upload.html"><title>上載相片</title></head><body><a href="./upload.html">上載相片</a></body></html>');
mkdirSync('dist/server', {recursive: true});
const printCodes = readFileSync('public/print-code.js', 'utf8').replace(/^export /gm, '');
const auth = readFileSync('auth.js', 'utf8').replace(/^export /gm, '');
const passwordPage = readFileSync('public/password.html', 'utf8');
const worker = readFileSync('worker.js', 'utf8')
  .replace("import { assets } from './assets.js';", () => 'const assets = ' + JSON.stringify(assets) + ';')
  .replace("import {formatPrintCode, parsePrintCode} from './public/print-code.js';", () => printCodes)
  .replace("import {hasSession, handlePassword, renderPasswordPage} from './auth.js';", () => auth)
  .replace("import {passwordPage} from './password-page.js';", () => 'const passwordPage = ' + JSON.stringify(passwordPage) + ';');
writeFileSync('dist/server/index.js', worker);
if (existsSync('.openai/hosting.json')) {
  mkdirSync('dist/.openai', {recursive: true});
  copyFileSync('.openai/hosting.json', 'dist/.openai/hosting.json');
}
