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
    // Seed legacy records at their historical schema versions, even as migrations are added.
    const later = files.splice(files.indexOf('20261211150147_delete_matching_print_with_effect.sql'));
    const catalog = files.pop();
    const migration = files.pop();
    for (const name of files) await db.exec(await readFile(new URL(name, directory), 'utf8'));
    await db.exec(`
      insert into public.photobooth_effect_settings(effect, model, prompt) values (1, 'test-model', 'existing prompt');
      select public.photobooth_create_upload('existing.jpg');
    `);
    await db.exec(await readFile(new URL(migration, directory), 'utf8'));
    await db.exec(`
      insert into public.photobooth_uploads(code, storage_path) values ('D999', 'legacy-direct.jpg');
      insert into public.photobooth_prints(upload_id, effect, code, snapshot_path, uploaded_at, printed)
      select id, 4, code, storage_path, uploaded_at, true from public.photobooth_uploads where code = 'D999';
    `);
    await db.exec(await readFile(new URL(catalog, directory), 'utf8'));
    for (const name of later) await db.exec(await readFile(new URL(name, directory), 'utf8'));
    const query = async (sql, params = []) => (await db.query(sql, params)).rows;
    const scalar = async (sql, params) => (await query(sql + ' as value', params))[0].value;
    assert.equal((await query('select quality from public.photobooth_effect_settings where effect=1'))[0].quality, 'low');
    assert.deepEqual(await query(`
      select u.code, p.effect, p.printed from public.photobooth_uploads u
      join public.photobooth_prints p on p.upload_id = u.id where p.code = 'X999'
    `), [{code:'X999', effect:24, printed:true}]);
    assert.deepEqual(await query('select name, model, prompt from public.photobooth_effect_settings where effect=1'),
      [{name:'效果 A', model:'test-model', prompt:'existing prompt'}]);
    await db.exec("delete from public.photobooth_prints where code='X999'; delete from public.photobooth_uploads where code='X999';");
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await scalar("select has_function_privilege($1, 'public.photobooth_add_effect(text,text,text,text)', 'execute')", [role]), false);
      assert.equal(await scalar("select has_function_privilege($1, 'public.photobooth_available_effects(text)', 'execute')", [role]), false);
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
        const effect = url.searchParams.get('effect')?.slice(3);
        if (path === 'photobooth_effect_settings' && options.method === 'PATCH') {
          const changes = Object.entries(JSON.parse(options.body));
          const assignments = changes.map(([field], index) => `${field}=$${index + 2}`);
          return json(await query(`update public.${path} set ${assignments.join(',')} where effect = $1 returning *`,
            [effect, ...changes.map(([, value]) => value)]));
        }
        if (path === 'photobooth_generations' && url.searchParams.has('upload_code')) {
          return json(await query(`select ${selected} from public.${path} where upload_code = $1 and effect = $2`,
            [url.searchParams.get('upload_code').slice(3), effect]));
        }
        const rows = await query(`select ${selected} from public.${path}${id ? ' where id = $1' : code ? ' where code = $1' : effect ? ' where effect = $1' : ''}`,
          id || code || effect ? [id || code || effect] : []);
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
    for (const response of duplicates) assert.equal((await response.json()).code, 'X001');
    assert.equal(photoFiles.size, 4);
    assert.equal((await send('/api/prints/X001', {method:'POST', token:booth, body:crop(1748)})).status, 404);
    assert.equal((await send('/api/prints/X001', {token:booth})).status, 401);
    assert.equal((await send('/api/prints/X001', {token:admin})).status, 200);
    assert.equal((await send('/api/prints/X001', {method:'PATCH', token:admin, body:'{"printed":true}'})).status, 200);
    const queue = await (await send('/api/prints', {token:admin})).json();
    assert.deepEqual(queue.map(row => row.code).sort(), ['B001', 'X001']);
    assert.ok(queue.find(row => row.code === 'X001').printed);

    assert.equal((await send('/api/admin/export', {token:booth})).status, 401);
    assert.equal((await send('/api/admin/usage')).status, 401);
    const manifest = await (await send('/api/admin/export', {token:admin})).json();
    assert.deepEqual(manifest.map(item => item.kind + '/' + item.code),
      ['generated/A001', 'generated/B001', 'originals/001', 'originals/X001', 'prints/B001', 'prints/X001']);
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

    assert.equal((await send('/api/media/originals/X001', {method:'DELETE', token:admin})).status, 204);
    assert.equal((await send('/api/prints/X001', {token:admin})).status, 200);
    assert.equal((await changeMode('ai', direct.revision)).status, 200);
    const normal = await state();
    assert.equal((await submit(ai)).status, 409);
    assert.equal((await submit(direct)).status, 409);
    assert.equal((await (await submit(normal)).json()).code, '002');
    const settings = '/api/admin/effect-settings';
    const edit = (suffix, method, fields, token = admin) => send(settings + suffix, {
      method, token, body:JSON.stringify(fields),
    });
    const style = {name:'膠片風格', model:'gpt-image-2.5-flare', prompt:'Use a film aesthetic.', quality:'low'};
    assert.equal((await edit('', 'POST', style, booth)).status, 401);
    assert.equal((await edit('', 'POST', {...style, name:'  '})).status, 400);
    const added = await edit('', 'POST', style);
    assert.equal(added.status, 201);
    assert.equal((await added.json()).effect, 4);
    assert.equal((await edit('/4', 'PUT', {...style, name:'復古膠片'})).status, 200);
    const options = async code => (await send('/api/booth/effects/' + code, {token:booth})).json();
    assert.deepEqual((await options('001')).at(-1), {effect:4, name:'復古膠片'});
    const generation = (code, method = 'POST') => send('/api/generations/' + code, {method, token:booth});
    const generatedD = await (await generation('D001')).json();
    assert.equal(generatedD.code, 'D001');
    await query("update public.photobooth_generations set ready_at=now() where id=$1", [generatedD.id]);
    assert.equal((await send('/api/media/effects/D001', {token:admin})).status, 200);
    assert.equal((await send('/api/prints/D001', {method:'POST', token:booth,
      headers:{'X-Generation-Id':generatedD.id, 'Content-Type':'image/jpeg'}, body:crop(1748)})).status, 200);
    assert.equal((await (await send('/api/prints', {token:admin})).json()).find(item => item.code === 'D001').effectName, '復古膠片');

    assert.equal((await edit('/4', 'PATCH', {active:false})).status, 200);
    assert.equal((await options('001')).at(-1).effect, 4);
    assert.ok(!(await options('002')).some(item => item.effect === 4));
    const retired = await generation('D002');
    assert.equal(retired.status, 409);
    assert.equal((await retired.json()).reason, 'effect_unavailable');
    assert.equal((await (await generation('D001')).json()).id, generatedD.id);
    assert.ok((await (await send('/api/admin/export', {token:admin})).json()).some(item => item.kind === 'generated' && item.code === 'D001'));
    assert.equal((await edit('/4', 'PATCH', {active:true})).status, 200);
    assert.equal((await options('002')).at(-1).name, '復古膠片');

    const [{snapshot_path: oldPrint}] = await query("select snapshot_path from public.photobooth_prints where code='D001'");
    assert.ok(photoFiles.has(oldPrint));
    assert.equal((await send('/api/media/effects/D001', {method:'DELETE', token:admin})).status, 204);
    assert.equal(photoFiles.has(oldPrint), false);
    assert.equal((await send('/api/prints/D001', {token:admin})).status, 404);
    assert.equal((await send('/api/prints/B001', {token:admin})).status, 200);
    const fresh = await (await generation('D001')).json();
    assert.notEqual(fresh.id, generatedD.id);
    await query("update public.photobooth_generations set ready_at=now() where id=$1", [fresh.id]);
    assert.equal((await send('/api/prints/D001', {method:'POST', token:booth,
      headers:{'X-Generation-Id':fresh.id, 'Content-Type':'image/jpeg'}, body:crop(1748)})).status, 200);
    assert.equal((await send('/api/prints/D001', {token:admin})).status, 200);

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
    assert.equal((await options('001')).at(-1).name, '復古膠片');
    assert.equal((await (await submit(restarted)).json()).code, '001');
    assert.equal((await changeMode('direct', restarted.revision)).status, 200);
    assert.equal((await (await submit(await state())).json()).code, 'X001');
  } finally {
    globalThis.fetch = originalFetch;
    await db.close();
  }
});
