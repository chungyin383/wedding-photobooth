import assert from 'node:assert/strict';
import {test} from 'node:test';
import {localBindings} from './local-bindings.js';
import {cropQuality, coverCrop, drawPrintPanel, panelHeight, printHeight, printWidth} from '../public/print-layout.js';
import worker from '../dist/server/index.js';

const headers = {'Content-Type':'image/jpeg'};
function jpegWithFrame(width, height) {
  // Minimal JPEG marker fixture for storage and queue API tests.
  return Uint8Array.of(
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0,
    0xff, 0xc0, 0x00, 0x0b, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0,
    0xff, 0xd9
  );
}

const jpeg = jpegWithFrame(1181, 1748);

test('quality uses the native 1181:874 crop at the selected zoom', () => {
  assert.equal(cropQuality(1181, 874, 1), 'good');
  assert.equal(cropQuality(1181, 873, 1), 'soft');
  assert.equal(cropQuality(800, 593, 1), 'soft');
  assert.equal(cropQuality(800, 592, 1), 'low');
  assert.equal(cropQuality(1600, 1200, 2), 'soft');
  assert.equal(cropQuality(1600, 1200, 2.02), 'low');
});

test('both photo panels cover the full JPEG and meet at row 874', () => {
  const image = {naturalWidth: 2048, naturalHeight: 1024};
  const crop = coverCrop(image.naturalWidth, image.naturalHeight);
  assert.equal(crop.height, 1024);
  assert.ok(crop.x > 0);
  const calls = [];
  const context = {drawImage: (...args) => calls.push(args.slice(-4))};
  drawPrintPanel(context, image, 0);
  drawPrintPanel(context, image, panelHeight);
  assert.equal(printWidth, 1181);
  assert.equal(printHeight, 1748);
  assert.deepEqual(calls, [[0, 0, 1181, 874], [0, 874, 1181, 874]]);
});

const testEnv = () => ({
  ...localBindings(),
  PASSWORD: 'shared-test-password',
  SESSION_SECRET: 'test-session-secret'
});

function client(env) {
  return (path, options) => worker.fetch(new Request('https://booth.test' + path, options), env);
}

const signIn = (send, role, password, extraHeaders = {}) => send('/' + role, {
  method: 'POST', headers: {Origin:'https://booth.test', ...extraHeaders}, body: new URLSearchParams({password})
});

async function loginCookie(send, role, password) {
  const response = await signIn(send, role, password);
  assert.equal(response.status, 303);
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict; Secure/);
  return cookie.split(';')[0];
}

test('shared password with independent role sessions and server-side permissions', async () => {
  const env = testEnv();
  const send = client(env);
  assert.match(await (await send('/upload')).text(), /src="\/upload\.js\?v=\d+"/);
  assert.equal((await send('/upload.js?v=2')).status, 200);
  assert.equal((await send('/style.css?v=2')).status, 200);
  for (const role of ['booth', 'admin']) {
    const page = await send('/' + role);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /type="password"/);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');
  }
  const booth = await loginCookie(send, 'booth', env.PASSWORD);
  const staff = await loginCookie(send, 'admin', env.PASSWORD);
  assert.match(await (await send('/booth', {headers: {Cookie: booth}})).text(), /src="\/booth-entry\.js\?v=\d+"/);
  assert.match(await (await send('/admin', {headers: {Cookie: staff}})).text(), /src="\/admin\.js\?v=\d+"/);
  assert.match(await (await send('/admin', {headers: {Cookie: booth}})).text(), /type="password"/);
  assert.match(await (await send('/booth', {headers: {Cookie: staff}})).text(), /type="password"/);
  assert.equal((await signIn(send, 'admin', 'incorrect-password')).status, 401);
  assert.equal((await signIn(send, 'booth', env.PASSWORD, {Origin:'https://elsewhere.test'})).status, 403);
  for (const cookie of ['', booth, booth.replace('photobooth_booth=', 'photobooth_admin=')]) {
    assert.equal((await send('/api/prints', {headers: {Cookie: cookie}})).status, 401);
    assert.equal((await send('/api/prints/A002?download=1', {headers: {Cookie: cookie}})).status, 401);
    assert.equal((await send('/api/prints/A002', {method:'PATCH', headers: {Cookie: cookie}})).status, 401);
  }
  assert.equal((await send('/api/uploads/002')).status, 401);
  assert.equal((await send('/api/uploads/002', {headers: {Cookie: staff}})).status, 401);
  assert.equal((await send('/api/prints/A002', {method:'POST'})).status, 401);
  assert.equal((await send('/api/prints/A002', {method:'POST', headers: {Cookie: staff}})).status, 401);

  env.PASSWORD = 'rotated-password';
  assert.equal((await send('/api/uploads/002', {headers: {Cookie: booth}})).status, 401);
  assert.equal((await send('/api/prints', {headers: {Cookie: staff}})).status, 401);
  await loginCookie(send, 'booth', env.PASSWORD);
  await loginCookie(send, 'admin', env.PASSWORD);
});

test('authentication requires both the shared password and session secret', async () => {
  for (const missing of ['PASSWORD', 'SESSION_SECRET']) {
    const env = testEnv();
    env[missing] = '';
    const send = client(env);
    for (const role of ['booth', 'admin']) {
      assert.equal((await signIn(send, role, 'shared-test-password')).status, 503);
    }
  }
});

test('originals and every completed effect are stored while only confirmed prints queue', async () => {
  const env = testEnv();
  const send = client(env);
  const booth = {Cookie: await loginCookie(send, 'booth', env.PASSWORD)};
  const admin = {Cookie: await loginCookie(send, 'admin', env.PASSWORD)};
  const asBooth = (path, options) => send(path, {...options, headers: {...options?.headers, ...booth}});
  const asAdmin = (path, options) => send(path, {...options, headers: {...options?.headers, ...admin}});
  const upload = () => send('/api/uploads', {method:'POST', headers, body:jpeg});
  const generate = async code => (await asBooth('/api/generations/' + code, {method:'POST'})).json();
  const queue = async () => (await asAdmin('/api/prints')).json();
  const list = async kind => (await asAdmin('/api/media/' + kind)).json();
  const ready = () => env.DB.prepare('UPDATE generations SET ready_at = 0').all();
  const confirm = (code, id) => asBooth('/api/prints/' + code, {method:'POST', headers:{...headers,'X-Generation-Id':id}, body:jpeg});

  assert.deepEqual(await (await upload()).json(), {code:'001'});
  assert.equal((await asBooth('/api/uploads/001')).status, 200);
  assert.equal((await send('/api/generations/A001', {method:'POST'})).status, 401);
  assert.equal((await asBooth('/api/media/originals')).status, 401);
  assert.equal((await asBooth('/api/media/effects/A001', {method:'DELETE'})).status, 401);
  const [a, concurrent] = await Promise.all([generate('A001'), generate('A001')]);
  assert.equal(a.status, 'pending');
  assert.ok(a.remainingMs > 28_000 && a.remainingMs <= 30_000);
  assert.equal(a.id, concurrent.id);
  assert.equal((await confirm('A001', a.id)).status, 409);
  assert.equal((await asBooth('/api/generations/A001?image=' + a.id)).status, 409);
  const b = await generate('B001');
  assert.notEqual(a.id, b.id);
  ready();
  assert.equal((await generate('A001')).id, a.id);
  assert.equal((await generate('A001')).status, 'ready');
  assert.equal((await asBooth('/api/generations/A001?image=' + a.id)).status, 200);
  assert.deepEqual(await queue(), []);
  assert.deepEqual((await list('effects')).map(item => item.code).sort(), ['A001','B001']);
  env.DB.prepare("UPDATE uploads SET uploaded_at = '2026-11-29T01:00:00.000Z' WHERE id = 1").all();
  const [first, second] = await Promise.all([confirm('B001', b.id), confirm('B001', b.id)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const queued = await queue();
  assert.deepEqual(queued.map(item => item.code), ['B001']);
  assert.ok(Date.parse(queued[0].queuedAt) > Date.parse(queued[0].uploadedAt));
  const download = await asAdmin('/api/prints/B001?download=1');
  assert.equal(download.headers.get('Content-Disposition'), 'attachment; filename="B001.jpg"');
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), jpeg);
  assert.equal((await asAdmin('/api/prints/B001', {method:'PATCH', headers:{'Content-Type':'application/json'}, body:'{"printed":true}'})).status, 200);
  assert.equal((await queue())[0].printed, true);

  const manual = (code, sendAs = asAdmin) => sendAs('/api/media/effects/' + code, {method:'PUT', headers, body:jpeg});
  const original = await asAdmin('/api/media/originals/001?download=1');
  assert.equal(original.headers.get('Content-Disposition'), 'attachment; filename="001.jpg"');
  assert.deepEqual(new Uint8Array(await original.arrayBuffer()), jpeg);
  assert.equal((await manual('B001', asBooth)).status, 401);
  assert.equal((await manual('C999')).status, 404);
  const added = await (await manual('C001')).json();
  assert.equal((await generate('C001')).id, added.id);
  const replaced = await (await manual('B001')).json();
  assert.notEqual(replaced.id, b.id);
  assert.equal((await generate('B001')).id, replaced.id);
  assert.equal((await confirm('B001', b.id)).status, 409);
  assert.equal(await env.BUCKET.get(b.id), null);
  assert.deepEqual(new Uint8Array(await (await asAdmin('/api/prints/B001')).arrayBuffer()), jpeg);
  assert.equal((await asAdmin('/api/media/effects/C001', {method:'DELETE'})).status, 204);

  assert.equal((await confirm('A001', a.id)).status, 200);
  assert.equal((await asAdmin('/api/media/effects/A001', {method:'DELETE'})).status, 204);
  assert.equal((await asAdmin('/api/prints/A001')).status, 404);
  assert.deepEqual((await queue()).map(item => item.code), ['B001']);
  assert.equal((await confirm('A001', a.id)).status, 409);
  const replacement = await generate('A001');
  assert.notEqual(replacement.id, a.id);
  ready();
  assert.equal((await confirm('A001', replacement.id)).status, 200);
  assert.equal((await asAdmin('/api/prints/A001')).status, 200);
  assert.equal((await asAdmin('/api/media/effects/A001', {method:'DELETE'})).status, 204);
  await generate('A001');
  assert.equal((await asAdmin('/api/media/originals/001', {method:'DELETE'})).status, 204);
  assert.equal((await asBooth('/api/uploads/001')).status, 404);
  assert.deepEqual(await list('originals'), []);
  assert.equal((await list('effects')).length, 2);
  assert.equal((await queue()).length, 1);
  assert.deepEqual(await (await upload()).json(), {code:'002'});

  const resetId = crypto.randomUUID();
  const reset = (request, confirmation = 'RESET') => request('/api/admin/reset', {
    method:'POST', body:JSON.stringify({id:resetId, confirmation})
  });
  assert.equal((await reset(asBooth)).status, 401);
  assert.equal((await reset(asAdmin, 'CANCEL')).status, 400);
  assert.equal((await queue()).length, 1);
  assert.equal((await reset(asAdmin)).status, 204);
  assert.deepEqual(await queue(), []);
  assert.deepEqual(await list('originals'), []);
  assert.deepEqual(await list('effects'), []);
  assert.equal(await env.BUCKET.get(replacement.id), null);
  assert.deepEqual(await (await upload()).json(), {code:'001'});
  assert.equal((await reset(asAdmin)).status, 204);
  assert.equal((await asBooth('/api/uploads/001')).status, 200);
});

test('incorrect passwords may be retried', async () => {
  const env = testEnv();
  const send = client(env);
  for (let attempt = 0; attempt < 13; attempt++) {
    assert.equal((await signIn(send, 'admin', 'incorrect')).status, 401);
  }
  await loginCookie(send, 'admin', env.PASSWORD);
});
