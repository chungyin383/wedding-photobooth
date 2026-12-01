import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {createRoleToken, handleRequest} from '../functions/api/handler.js';

test('real SQL and Edge API preserve AI jobs across direct uploads, races and reset', async () => {
  const db = new PGlite();
  const originalFetch = globalThis.fetch;
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (bucket_id text, name text, metadata jsonb, primary key (bucket_id, name));
    `);
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
    const migration = files.pop();
    for (const name of files) await db.exec(await readFile(new URL(name, directory), 'utf8'));
    await db.exec(`
      insert into public.photobooth_effect_settings(effect, model, prompt) values (1, 'test-model', 'existing prompt');
      select public.photobooth_create_upload('existing.jpg');
    `);
    await db.exec(await readFile(new URL(migration, directory), 'utf8'));
    const query = async (sql, params = []) => (await db.query(sql, params)).rows;
    const scalar = async (sql, params) => (await query(sql + ' as value', params))[0].value;
    assert.equal((await query('select quality from public.photobooth_effect_settings where effect=1'))[0].quality, 'low');
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await scalar("select has_function_privilege($1, 'public.photobooth_export_manifest()', 'execute')", [role]), false);
      assert.equal(await scalar("select has_function_privilege($1, 'public.photobooth_submit_upload(text,uuid,uuid,integer,text)', 'execute')", [role]), false);
    }
    await db.exec(`
      update public.photobooth_effect_settings set quality = 'medium' where effect = 1;
      select public.photobooth_claim_generation('001', 1::smallint, true, gen_random_uuid(), 'unprinted-effect.jpg');
      select public.photobooth_claim_generation('001', 2::smallint, true, gen_random_uuid(), 'printed-effect.jpg');
      update public.photobooth_generations set status='ready', claimed_at=null, ready_at=now();
      select public.photobooth_confirm_print('001', 2::smallint, id, 'existing-print.jpg')
        from public.photobooth_generations where effect = 2;
    `);
    const photoFiles = new Map();
    async function put(path, bytes) {
      photoFiles.set(path, bytes);
      await query('insert into storage.objects values ($1, $2, jsonb_build_object(\'size\', $3::integer))',
        ['photobooth-private', path, bytes.length]);
    }
    const crop = height => Uint8Array.of(255,216,255,192,0,11,8,height >> 8,height & 255,4,157,1,1,17,0,255,217);
    for (const path of ['existing.jpg', 'unprinted-effect.jpg', 'existing-print.jpg']) await put(path, crop(874));

    const env = {
      PASSWORD:'example-only', SESSION_SECRET:'test-only', SUPABASE_URL:'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY:'mock-service-key',
    };
    const admin = (await createRoleToken(env, 'admin')).token;
    const booth = (await createRoleToken(env, 'booth')).token;
    const send = (path, {method='GET', token, headers, body} = {}) => handleRequest(new Request(env.SUPABASE_URL + path, {
      method, headers:{apikey:'public', ...(token ? {Authorization:'Bearer ' + token} : {}), ...headers}, body,
    }), env);
    const json = data => Response.json(data);
    let holdWrite;
    globalThis.fetch = async (input, options = {}) => {
      const url = new URL(input);
      const path = url.pathname.split('/').at(-1);
      if (url.pathname.includes('/rest/v1/rpc/')) {
        const args = JSON.parse(options.body);
        // The handler supplies these SQL function and parameter names.
        const names = Object.keys(args).map((name, index) => `${name} => $${index + 1}`);
        return json(await scalar(`select public.${path}(${names.join(',')})`, Object.values(args)));
      }
      if (url.pathname.includes('/rest/v1/')) {
        const selected = url.searchParams.get('select');
        const code = url.searchParams.get('code')?.slice(3);
        const id = url.searchParams.get('id')?.slice(3);
        const rows = await query(`select ${selected} from public.${path}${id ? ' where id = $1' : code ? ' where code = $1' : ''}`,
          id || code ? [id || code] : []);
        return json(rows);
      }
      if (options.method === 'DELETE') {
        for (const name of JSON.parse(options.body).prefixes) {
          photoFiles.delete(name);
          await query('delete from storage.objects where name = $1', [name]);
        }
        return json([]);
      }
      if (url.pathname.includes('/object/sign/') && options.method === 'POST') {
        return photoFiles.has(path) ? json({signedURL:'/object/sign/photobooth-private/' + path}) : new Response(null, {status:404});
      }
      if (url.pathname.includes('/object/sign/')) return new Response(photoFiles.get(path));
      if (options.method === 'POST') {
        await put(path, options.body);
        if (holdWrite) {
          const gate = holdWrite;
          holdWrite = null;
          gate.reached.resolve();
          await gate.resume.promise;
        }
        return json({path});
      }
      throw new Error('Unexpected test request');
    };

    const state = async () => (await send('/api/upload-state')).json();
    const changeMode = (mode, revision, token = admin) => send('/api/admin/upload-mode', {
      method:'PUT', token, body:JSON.stringify({mode, revision}),
    });
    const reset = id => send('/api/admin/reset', {method:'POST', token:admin, body:JSON.stringify({confirmation:'RESET', id})});
    const submit = (session, id = crypto.randomUUID(), height = session.mode === 'direct' ? 1748 : 874) =>
      send('/api/uploads', {method:'POST', headers:{'Content-Type':'image/jpeg',
        'X-Upload-Session':[session.mode, session.epoch, session.revision].join(':'), 'X-Submission-Id':id},
        body:crop(height)});
    const ai = await state();
    assert.equal(ai.mode, 'ai');
    assert.equal((await changeMode('direct', ai.revision, booth)).status, 401);
    const gate = {reached:Promise.withResolvers(), resume:Promise.withResolvers()};
    holdWrite = gate;
    const staleUpload = submit(ai);
    await gate.reached.promise;
    try {
      assert.equal((await reset(crypto.randomUUID())).status, 409);
      assert.equal((await changeMode('direct', ai.revision)).status, 200);
    } finally {
      gate.resume.resolve();
    }
    const staleResult = await staleUpload;
    assert.equal(staleResult.status, 409);
    assert.equal((await staleResult.json()).reason, 'upload_session_changed');
    assert.equal((await changeMode('ai', ai.revision)).status, 409);
    assert.equal(photoFiles.size, 3);

    const direct = await state();
    assert.equal(direct.mode, 'direct');
    assert.equal((await submit(direct, crypto.randomUUID(), 874)).status, 400);
    const id = crypto.randomUUID();
    const duplicates = await Promise.all([submit(direct, id), submit(direct, id)]);
    assert.deepEqual(duplicates.map(response => response.status).sort(), [200, 201]);
    for (const response of duplicates) assert.equal((await response.json()).code, 'D001');
    assert.equal(photoFiles.size, 4);
    assert.equal((await send('/api/prints/D001', {method:'POST', token:booth, body:crop(1748)})).status, 404);
    assert.equal((await send('/api/prints/D001', {token:booth})).status, 401);
    assert.equal((await send('/api/prints/D001', {token:admin})).status, 200);
    assert.equal((await send('/api/prints/D001', {method:'PATCH', token:admin, body:'{"printed":true}'})).status, 200);
    const queue = await (await send('/api/prints', {token:admin})).json();
    assert.deepEqual(queue.map(row => row.code).sort(), ['B001', 'D001']);
    assert.ok(queue.find(row => row.code === 'D001').printed);

    assert.equal((await send('/api/admin/export', {token:booth})).status, 401);
    assert.equal((await send('/api/admin/usage')).status, 401);
    const manifest = await (await send('/api/admin/export', {token:admin})).json();
    assert.deepEqual(manifest.map(item => item.kind + '/' + item.code),
      ['generated/A001', 'generated/B001', 'originals/001', 'originals/D001', 'prints/B001', 'prints/D001']);
    const generated = manifest[0];
    const exportPath = '/api/admin/export/generated/' + generated.id;
    assert.equal((await send(exportPath)).status, 401);
    assert.equal((await send(exportPath, {token:admin})).status, 200);
    assert.equal((await send('/api/admin/export/generated/' + manifest.at(-1).id, {token:admin})).status, 404);
    assert.equal(manifest[1].size, null);
    const usage = await (await send('/api/admin/usage', {token:admin})).json();
    assert.deepEqual([usage.originals, usage.generated, usage.prints], [2, 2, 2]);
    assert.equal(usage.storageBytes, 4 * crop(874).length);
    assert.ok(usage.databaseBytes > 0);

    assert.equal((await send('/api/media/originals/D001', {method:'DELETE', token:admin})).status, 204);
    assert.equal((await send('/api/prints/D001', {token:admin})).status, 200);
    assert.equal((await changeMode('ai', direct.revision)).status, 200);
    const normal = await state();
    assert.equal((await submit(ai)).status, 409);
    assert.equal((await submit(direct)).status, 409);
    assert.equal((await (await submit(normal)).json()).code, '002');
    const resetId = crypto.randomUUID();
    assert.equal((await reset(resetId)).status, 204);
    const restarted = await state();
    assert.notEqual(restarted.epoch, ai.epoch);
    assert.equal(restarted.mode, 'ai');
    assert.equal((await submit(normal)).status, 409);
    assert.equal((await send('/api/uploads', {method:'POST', headers:{'Content-Type':'image/jpeg'}, body:crop(874)})).status, 409);
    assert.equal((await reset(resetId)).status, 204);
    assert.equal((await state()).epoch, restarted.epoch);
    assert.equal(photoFiles.size, 0);
    assert.equal((await query('select quality from public.photobooth_effect_settings where effect=1'))[0].quality, 'medium');
    assert.equal((await (await submit(restarted)).json()).code, '001');
    assert.equal((await changeMode('direct', restarted.revision)).status, 200);
    assert.equal((await (await submit(await state())).json()).code, 'D001');
  } finally {
    globalThis.fetch = originalFetch;
    await db.close();
  }
});
