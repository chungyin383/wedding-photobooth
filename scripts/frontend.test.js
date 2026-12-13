import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';

test('Pages build uses relative assets and contains no server bundle', async () => {
  const stylesheet = await readFile('public/style.css', 'utf8');
  for (const page of ['upload', 'booth', 'admin']) {
    const html = await readFile('dist/site/' + page + '.html', 'utf8');
    assert.match(html, /src="\.\/wedding-masthead\.webp"/);
    if (page === 'upload') {
      assert.ok(html.split('</head>')[0].includes('<style>\n' + stylesheet + '</style>'));
      assert.doesNotMatch(html, /rel="stylesheet"/);
    } else {
      assert.match(html, /href="\.\/style\.css\?v=\d+"/);
    }
    const script = new RegExp('src="\\./' + (page === 'booth' ? 'booth-entry' : page) + '\\.js\\?v=\\d+"');
    assert.match(html, script);
    assert.doesNotMatch(html, /(?:src|href)="\//);
    if (page !== 'upload') assert.match(html, /<main[^>]* hidden>/);
  }
  assert.deepEqual(await readFile('dist/site/wedding-masthead.webp'), await readFile('public/wedding-masthead.webp'));
  const {default: qrCode} = await import('../dist/site/qrcode.js');
  assert.equal(typeof qrCode, 'function');
  const index = await readFile('dist/site/index.html', 'utf8');
  assert.match(index, /\.\/upload\.html/);
  const config = await readFile('dist/site/config.js', 'utf8');
  assert.match(config, /useLocalPrototype = false/);
});

test('Supabase requests use separate role tokens and preserve response bytes', async () => {
  const source = await readFile('public/common.js', 'utf8');
  const config = "const supabaseUrl = 'https://project.supabase.co'; const supabasePublishableKey = 'public-key'; const useLocalPrototype = false;";
  const moduleSource = source.replace("import {supabaseUrl, supabasePublishableKey, useLocalPrototype} from './config.js';", config);
  const session = role => Buffer.from(JSON.stringify({role, exp: Math.floor(Date.now() / 1000) + 60})).toString('base64url') + '.signature';
  const storage = new Map([['photobooth_booth', session('booth')], ['photobooth_admin', session('admin')]]);
  const main = {hidden: true};
  globalThis.document = {querySelector: selector => selector === 'main' ? main : null};
  globalThis.localStorage = {getItem: key => storage.get(key), removeItem: key => storage.delete(key)};
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({url, options});
    return new Response(Uint8Array.of(255, 216, 255, 217), {headers:{'Content-Type':'image/jpeg'}});
  };
  const common = await import('data:text/javascript;base64,' + Buffer.from(moduleSource).toString('base64'));
  await common.requireRole('booth');
  assert.equal(main.hidden, false);
  const response = await common.request('/api/generations/A001?image=id');
  assert.equal(calls[0].url, 'https://project.supabase.co/functions/v1/api/api/generations/A001?image=id');
  assert.equal(calls[0].options.headers.get('apikey'), 'public-key');
  assert.equal(calls[0].options.headers.get('Authorization'), 'Bearer ' + storage.get('photobooth_booth'));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(255, 216, 255, 217));
  await common.requireRole('admin');
  await common.request('/api/prints');
  assert.equal(calls[1].options.headers.get('Authorization'), 'Bearer ' + storage.get('photobooth_admin'));
});

test('guest receipts survive reopening and are hidden after a reset', async () => {
  const values = new Map();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
  };
  try {
    const original = await import('../public/guest-receipts.js?first');
    original.saveCode('epoch-1', '001');
    // A browser that previously received a D-prefixed direct receipt.
    values.set('photobooth_guest_receipts_v1', JSON.stringify({epoch:'epoch-1', codes:['D001', '001']}));
    original.saveCode('epoch-1', 'X001');
    const reopened = await import('../public/guest-receipts.js?second');
    assert.deepEqual(reopened.savedCodes('epoch-1'), ['X001', '001']);
    assert.deepEqual(reopened.savedCodes('epoch-2'), []);
    reopened.saveCode('epoch-2', '001');
    assert.deepEqual(reopened.savedCodes('epoch-2'), ['001']);
    assert.deepEqual(reopened.savedCodes('epoch-1'), []);
    globalThis.localStorage = {getItem() {throw new Error('blocked');}, setItem() {throw new Error('blocked');}};
    reopened.saveCode('epoch-2', 'X002');
    assert.deepEqual(reopened.savedCodes('epoch-2'), ['X002']);
    assert.deepEqual(reopened.savedCodes('epoch-3'), []);
  } finally {
    globalThis.localStorage = previousStorage;
  }
});

test('bulk ZIP streams both normal and direct photos and names every failed file', async () => {
  const {BlobReader, TextWriter, ZipReader, ZipWriter} = await import('@zip.js/zip.js');
  const {writePhotoZip, exportBytes} = await import('../public/bulk-export.js');
  const files = [
    {kind:'originals', code:'001', size:3},
    {kind:'generated', code:'B001', size:null},
    {kind:'prints', code:'X001', size:3},
  ];
  const written = [];
  const status = [];
  const sink = new WritableStream({write(chunk) {written.push(chunk);}});
  const download = async file => {
    if (file.kind === 'generated') throw new Error('missing file');
    return new Blob([file.code], {type:'image/jpeg'});
  };
  const {failed} = await writePhotoZip(files, new ZipWriter(sink), download,
    (done, failures) => status.push([done, failures]));
  assert.deepEqual(status, [[1, 0], [2, 1], [3, 1]]);
  assert.deepEqual(failed, ['generated/B001.jpg — missing file']);
  assert.ok(exportBytes(files) > 4 * 1024 * 1024);
  const reader = new ZipReader(new BlobReader(new Blob(written)));
  try {
    const entries = await reader.getEntries();
    assert.deepEqual(entries.map(entry => entry.filename), ['originals/001.jpg', 'prints/X001.jpg', 'failed-downloads.txt']);
    assert.equal(await entries[1].getData(new TextWriter()), 'X001');
    assert.match(await entries[2].getData(new TextWriter()), /generated\/B001\.jpg.*missing file/);
  } finally {
    await reader.close();
  }
});
