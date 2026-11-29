import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';

test('Pages build uses relative assets and contains no server bundle', async () => {
  for (const page of ['upload', 'booth', 'admin']) {
    const html = await readFile('dist/site/' + page + '.html', 'utf8');
    assert.match(html, /href="\.\/style\.css"/);
    assert.match(html, new RegExp('src="\\./' + page + '\\.js"'));
    assert.doesNotMatch(html, /(?:src|href)="\//);
  }
  const index = await readFile('dist/site/index.html', 'utf8');
  assert.match(index, /\.\/upload\.html/);
  const config = await readFile('dist/site/config.js', 'utf8');
  assert.match(config, /useLocalPrototype = false/);
});

test('Supabase requests use separate role tokens and preserve response bytes', async () => {
  const source = await readFile('public/common.js', 'utf8');
  const config = "const supabaseUrl = 'https://project.supabase.co'; const supabasePublishableKey = 'public-key'; const useLocalPrototype = false;";
  const moduleSource = source.replace("import {supabaseUrl, supabasePublishableKey, useLocalPrototype} from './config.js';", config);
  const storage = new Map([['photobooth_booth', 'booth-token'], ['photobooth_admin', 'admin-token']]);
  globalThis.localStorage = {getItem: key => storage.get(key), removeItem: key => storage.delete(key)};
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({url, options});
    return new Response(Uint8Array.of(255, 216, 255, 217), {headers:{'Content-Type':'image/jpeg'}});
  };
  const common = await import('data:text/javascript;base64,' + Buffer.from(moduleSource).toString('base64'));
  await common.requireRole('booth');
  const response = await common.request('/api/generations/A001?image=id');
  assert.equal(calls[0].url, 'https://project.supabase.co/functions/v1/api/api/generations/A001?image=id');
  assert.equal(calls[0].options.headers.get('apikey'), 'public-key');
  assert.equal(calls[0].options.headers.get('Authorization'), 'Bearer booth-token');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(255, 216, 255, 217));
  await common.requireRole('admin');
  await common.request('/api/prints');
  assert.equal(calls[1].options.headers.get('Authorization'), 'Bearer admin-token');
});
