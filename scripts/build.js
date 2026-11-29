import {mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';

const pages = ['/upload', '/booth', '/admin'];
const assets = {};
for (const route of pages) {
  assets[route] = {type: 'text/html; charset=utf-8', body: readFileSync('public/' + route.slice(1) + '.html', 'utf8')};
}
for (const file of ['style.css', 'common.js', 'print-code.js', 'print-layout.js', 'upload.js', 'booth.js', 'admin.js']) {
  assets['/' + file] = {type: file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', body: readFileSync('public/' + file, 'utf8')};
}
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
