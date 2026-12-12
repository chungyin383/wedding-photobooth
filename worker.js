import { assets } from './assets.js';
import {hasSession, handlePassword, renderPasswordPage} from './auth.js';
import {passwordPage} from './password-page.js';
import {formatPrintCode, parsePrintCode} from './public/print-code.js';

const jpegHeaders = {'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store'};
const maxBytes = 4 * 1024 * 1024;
const json = (data, status = 200) => Response.json(data, {status, headers: {'Cache-Control': 'no-store'}});
const error = (message, status) => json({error: message}, status);
const loginRequired = () => error('請重新整理頁面，並由工作人員登入。', 401);
const codeOf = (id) => String(id).padStart(3, '0');
const activeWrites = new WeakMap();

async function resetPhotobooth(request, env) {
  if (!await hasSession(request, env, 'admin')) return loginRequired();
  const body = await request.json().catch(() => null);
  if (body?.confirmation !== 'RESET' || typeof body.id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.id)) {
    return error('請輸入 RESET 確認。', 400);
  }
  if (activeWrites.get(env.DB)) return error('有相片工作正在處理，請稍後再試。', 409);
  env.DB.resetPhotobooth(body.id);
  return new Response(null, {status:204, headers:{'Cache-Control':'no-store'}});
}

async function getJpeg(request) {
  if (request.headers.get('Content-Type') !== 'image/jpeg') return null;
  let count = 0;
  const chunks = [];
  for await (const chunk of request.body ?? []) {
    count += chunk.length;
    if (count > maxBytes) return null;
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(count);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return count >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[count - 2] === 255 && bytes[count - 1] === 217 ? bytes : null;
}

async function storePhoto(env, bytes, insert) {
  const key = crypto.randomUUID() + '.jpg';
  await env.BUCKET.put(key, bytes);
  // Keep the object if the database outcome is uncertain.
  const result = await insert(key);
  if (!result) await env.BUCKET.delete(key);
  return result;
}

async function servePhoto(env, key, filename) {
  const photo = key && await env.BUCKET.get(key);
  if (!photo) return error('找不到此相片。', 404);
  const headers = {...jpegHeaders};
  if (filename) headers['Content-Disposition'] = 'attachment; filename="' + filename + '"';
  return new Response(photo.body, {headers});
}

function generationStatus(row, code) {
  const remainingMs = Math.max(0, row.ready_at - Date.now());
  return json({code, id: row.photo_key, status: remainingMs ? 'pending' : 'ready', remainingMs});
}

async function generation(request, env, url, order) {
  if (!await hasSession(request, env, 'booth')) return loginRequired();
  const db = env.DB;
  const id = Number(order.photoCode);
  const code = formatPrintCode(order.photoCode, order.effect);
  const original = await db.prepare('SELECT photo_key FROM uploads WHERE id = ? AND deleted = 0').bind(id).first();
  if (!original) return error('找不到此相片。', 404);
  const find = () => db.prepare('SELECT photo_key, ready_at FROM generations WHERE upload_id = ? AND effect = ?')
    .bind(id, order.effect).first();
  let row = await find();
  if (request.method === 'POST') {
    if (row) return generationStatus(row, code);
    const source = await env.BUCKET.get(original.photo_key);
    if (!source) return error('找不到此相片。', 404);
    // The mock provider returns a copy of the input. The stored ready time simulates
    // a provider response without keeping a request open for 30 seconds.
    const readyAt = Date.now() + 30_000;
    const bytes = new Uint8Array(await new Response(source.body).arrayBuffer());
    row = await storePhoto(env, bytes, key => db.prepare(
      `INSERT INTO generations (upload_id, effect, photo_key, ready_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ? AND deleted = 0)
       ON CONFLICT (upload_id, effect) DO NOTHING RETURNING photo_key, ready_at`
    ).bind(id, order.effect, key, readyAt, id).first()) ?? await find();
  }
  if (!row) return error('找不到此效果。', 404);
  if (!url.searchParams.has('image')) return generationStatus(row, code);
  if (request.method !== 'GET' || row.ready_at > Date.now()) return error('相片仍在生成中。', 409);
  if (url.searchParams.get('image') !== row.photo_key) return error('此效果已更新，請重新選擇效果。', 409);
  return servePhoto(env, row.photo_key);
}

async function saveManualEffect(request, env, order) {
  const bytes = await getJpeg(request);
  if (!bytes) return error('相片格式無效或檔案太大。', 400);
  const id = Number(order.photoCode);
  const previous = await env.DB.prepare('SELECT photo_key FROM generations WHERE upload_id = ? AND effect = ?')
    .bind(id, order.effect).first();
  const row = await storePhoto(env, bytes, key => env.DB.prepare(
    `INSERT INTO generations (upload_id, effect, photo_key, ready_at)
     SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ? AND deleted = 0)
     ON CONFLICT (upload_id, effect) DO UPDATE SET photo_key = excluded.photo_key, ready_at = excluded.ready_at
     WHERE generations.photo_key = ? RETURNING photo_key`
  ).bind(id, order.effect, key, Date.now(), id, previous?.photo_key ?? null).first());
  if (!row) {
    const original = await env.DB.prepare('SELECT id FROM uploads WHERE id = ? AND deleted = 0').bind(id).first();
    return original ? error('此效果已更新，請再試一次。', 409) : error('找不到原相，請確認相片編號。', 404);
  }
  if (previous) await env.BUCKET.delete(previous.photo_key);
  return json({code: formatPrintCode(order.photoCode, order.effect), id: row.photo_key, ready: true});
}

async function photoManagement(request, env, url) {
  const path = url.pathname;
  if (!await hasSession(request, env, 'admin')) return loginRequired();
  const db = env.DB;
  const kind = path.match(/^\/api\/media\/(originals|effects)(?:\/([A-C]?\d{3}))?$/);
  if (!kind) return error('找不到此頁面。', 404);
  const [, collection, code] = kind;
  const originals = collection === 'originals';
  if (!code && request.method === 'GET') {
    if (originals) {
      const {results} = await db.prepare('SELECT id, uploaded_at FROM uploads WHERE deleted = 0 ORDER BY id DESC').all();
      return json(results.map(row => ({code: codeOf(row.id), at: row.uploaded_at, ready: true})));
    }
    const {results} = await db.prepare('SELECT photo_key, upload_id, effect, ready_at FROM generations ORDER BY ready_at DESC').all();
    return json(results.map(row => ({code: formatPrintCode(codeOf(row.upload_id), row.effect), id: row.photo_key, ready: row.ready_at <= Date.now()})));
  }
  const order = code && !originals && parsePrintCode(code);
  if ((!order && !originals) || (originals && !/^\d{3}$/.test(code ?? ''))) return error('找不到此相片。', 404);
  if (request.method === 'PUT' && order) return saveManualEffect(request, env, order);
  const id = Number(originals ? code : order.photoCode);
  const row = originals
    ? await db.prepare('SELECT photo_key FROM uploads WHERE id = ? AND deleted = 0').bind(id).first()
    : await db.prepare('SELECT photo_key, ready_at FROM generations WHERE upload_id = ? AND effect = ?').bind(id, order.effect).first();
  if (!row) return error('找不到此相片。', 404);
  if (request.method === 'GET') {
    if (row.ready_at > Date.now()) return error('相片仍在生成中。', 409);
    return servePhoto(env, row.photo_key, originals && url.searchParams.has('download') ? code + '.jpg' : null);
  }
  if (request.method !== 'DELETE') return error('無法處理此請求。', 405);
  await env.BUCKET.delete(row.photo_key);
  if (originals) {
    await db.prepare('UPDATE uploads SET deleted = 1 WHERE id = ?').bind(id).first();
  } else {
    const removed = await db.prepare('DELETE FROM generations WHERE upload_id = ? AND effect = ? AND photo_key = ? RETURNING photo_key').bind(id, order.effect, row.photo_key).first();
    if (removed) {
      const print = await db.prepare('DELETE FROM prints WHERE upload_id = ? AND effect = ? RETURNING photo_key').bind(id, order.effect).first();
      if (print) await env.BUCKET.delete(print.photo_key);
    }
  }
  return new Response(null, {status: 204, headers: {'Cache-Control': 'no-store'}});
}

async function api(request, env, url) {
  const {pathname: path} = url;
  const method = request.method;
  const db = env.DB;
  if (path.startsWith('/api/media/')) return photoManagement(request, env, url);
  const selected = path.startsWith('/api/generations/') && parsePrintCode(path.slice('/api/generations/'.length));
  if (selected && (method === 'POST' || method === 'GET')) return generation(request, env, url, selected);
  if (method === 'POST' && path === '/api/uploads') {
    const bytes = await getJpeg(request);
    if (!bytes) return error('相片格式無效或檔案太大。', 400);
    const result = await storePhoto(env, bytes, (key) => db.prepare(
      'INSERT INTO uploads (photo_key, uploaded_at) SELECT ?, ? WHERE COALESCE((SELECT MAX(id) FROM uploads), 0) < 999 RETURNING id'
    ).bind(key, new Date().toISOString()).first());
    if (!result) return error('相片編號已達上限，請聯絡工作人員。', 409);
    return json({code: codeOf(result.id)}, 201);
  }
  const original = path.match(/^\/api\/uploads\/(\d{3})$/);
  if (method === 'GET' && original) {
    if (!await hasSession(request, env, 'booth')) return loginRequired();
    const row = await db.prepare('SELECT photo_key FROM uploads WHERE id = ? AND deleted = 0').bind(Number(original[1])).first();
    return servePhoto(env, row?.photo_key);
  }
  const order = path.startsWith('/api/prints/') && parsePrintCode(path.slice('/api/prints/'.length));
  if (order) {
    const {photoCode, effect} = order;
    const id = Number(photoCode);
    const code = formatPrintCode(photoCode, effect);
    if (method === 'POST') {
      if (!await hasSession(request, env, 'booth')) return loginRequired();
      const bytes = await getJpeg(request);
      if (!bytes) return error('相片格式無效或檔案太大。', 400);
      const generationId = request.headers.get('X-Generation-Id');
      const eligible = await db.prepare(
        `SELECT 1 AS eligible FROM generations JOIN uploads ON uploads.id = generations.upload_id
         WHERE upload_id = ? AND effect = ? AND generations.photo_key = ? AND ready_at <= ? AND uploads.deleted = 0`
      ).bind(id, effect, generationId, Date.now()).first();
      if (!eligible) return error('此效果尚未完成或已移除，請返回選擇效果。', 409);
      const inserted = await storePhoto(env, bytes, (key) => db.prepare(
        `INSERT INTO prints (upload_id, effect, photo_key, queued_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (
           SELECT 1 FROM generations JOIN uploads ON uploads.id = generations.upload_id
           WHERE upload_id = ? AND effect = ? AND generations.photo_key = ? AND ready_at <= ? AND uploads.deleted = 0
         ) ON CONFLICT (upload_id, effect) DO NOTHING RETURNING effect`
      ).bind(id, effect, key, new Date().toISOString(), id, effect, generationId, Date.now()).first());
      const queued = inserted ?? await db.prepare('SELECT effect FROM prints WHERE upload_id = ? AND effect = ?').bind(id, effect).first();
      if (!queued) return error('此效果已移除，請返回選擇效果。', 409);
      return json({code});
    }
    if (method === 'GET') {
      if (!await hasSession(request, env, 'admin')) return loginRequired();
      const row = await db.prepare('SELECT photo_key FROM prints WHERE upload_id = ? AND effect = ?').bind(id, effect).first();
      return servePhoto(env, row?.photo_key, url.searchParams.has('download') ? code + '.jpg' : null);
    }
    if (method === 'PATCH') {
      if (!await hasSession(request, env, 'admin')) return loginRequired();
      const body = await request.json().catch(() => null);
      if (typeof body?.printed !== 'boolean') return error('列印狀態無效。', 400);
      const row = await db.prepare('UPDATE prints SET printed = ? WHERE upload_id = ? AND effect = ? RETURNING printed').bind(Number(body.printed), id, effect).first();
      return row ? json({printed: Boolean(row.printed)}) : error('找不到此列印編號。', 404);
    }
  }
  if (method === 'GET' && path === '/api/prints') {
    if (!await hasSession(request, env, 'admin')) return loginRequired();
    const {results} = await db.prepare(
      'SELECT upload_id, effect, uploaded_at, COALESCE(queued_at, uploaded_at) AS queue_time, printed, prints.photo_key FROM prints JOIN uploads ON uploads.id = prints.upload_id ORDER BY queue_time DESC, upload_id DESC, effect ASC'
    ).all();
    return json(results.map(row => ({id: row.photo_key, code: formatPrintCode(codeOf(row.upload_id), row.effect), effect: row.effect, uploadedAt: row.uploaded_at, queuedAt: row.queue_time, printed: Boolean(row.printed)})));
  }
  return error('找不到此頁面。', 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const role = path === '/booth' || path === '/admin' ? path.slice(1) : null;
    const origin = request.headers.get('Origin');
    if (request.method !== 'GET' && (role || path.startsWith('/api/')) &&
        origin && origin !== url.origin && origin !== 'https://' + url.host) {
      return error('無法處理此請求。', 403);
    }
    try {
      if (request.method === 'POST' && path === '/api/admin/reset') return await resetPhotobooth(request, env);
      if (path.startsWith('/api/')) {
        if (request.method === 'GET') return await api(request, env, url);
        activeWrites.set(env.DB, (activeWrites.get(env.DB) ?? 0) + 1);
        try {
          return await api(request, env, url);
        } finally {
          activeWrites.set(env.DB, activeWrites.get(env.DB) - 1);
        }
      }
      if (role) {
        if (request.method === 'POST') return await handlePassword(request, env, url, role, passwordPage);
        if (request.method !== 'GET') return error('無法處理此請求。', 405);
        if (!await hasSession(request, env, role)) return renderPasswordPage(passwordPage, role);
      }
    } catch (failure) {
      console.error(failure);
      return role ? renderPasswordPage(passwordPage, role, '暫時未能登入，請稍後重試。', 500)
        : error('暫時未能完成，請再試一次。', 500);
    }
    const asset = assets[path === '/' ? '/upload' : path];
    if (!asset) return new Response('找不到頁面', {status: 404});
    const body = asset.base64 ? Uint8Array.from(atob(asset.base64), char => char.charCodeAt(0)) : asset.body;
    return new Response(body, {headers: {'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': role ? 'no-store' : 'no-cache'}});
  }
};
