import { editPhoto, imageModels, imageQualities, OpenAIImageError } from "./openai-image.js";

const bucket = "photobooth-private";
const maxBytes = 4 * 1024 * 1024;
const sessionSeconds = 18 * 60 * 60;
const photoShareSeconds = 15 * 60;
const encoder = new TextEncoder();
const generationStaleMs = 150_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const directEffect = 24;

class ApiError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

const json = (body, status = 200, headers = {}) =>
  Response.json(body, {status, headers: {"Cache-Control": "no-store", ...headers}});
const error = (message, status, headers = {}) => json({error: message}, status, headers);
const effectUnavailable = () => json({
  error: "此效果已停用或不存在，請重新選擇效果。", reason: "effect_unavailable",
}, 409);
const loginRequired = () => error("請重新整理頁面，並由工作人員登入。", 401);
const codeOf = (id) => String(id).padStart(3, "0");
const formatPrintCode = (photoCode, effect) => String.fromCharCode(64 + effect) + photoCode;

export function parsePrintCode(value) {
  const current = /^([A-WYZ])(\d{3})$/.exec(value);
  if (current) return {photoCode: current[2], effect: current[1].charCodeAt(0) - 64};
  const legacy = /^(\d{3})([123])$/.exec(value);
  if (legacy) return {photoCode: legacy[1], effect: Number(legacy[2])};
  return null;
}

export function isJpeg(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 4 &&
    bytes.length <= maxBytes && bytes[0] === 255 && bytes[1] === 216 &&
    bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
}

export function mockEffect(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32766) {
    const chunk = bytes.subarray(offset, offset + 32766);
    chunks.push(btoa(String.fromCharCode(...chunk)));
  }
  return {created: Math.floor(Date.now() / 1000), data: [{b64_json: chunks.join("")}]};
}

export function decodeEffectResponse(response) {
  const encoded = response?.data?.[0]?.b64_json;
  if (typeof encoded !== "string" || encoded.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ApiError("未能處理生成的相片。", 502);
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  } catch {
    throw new ApiError("未能處理生成的相片。", 502);
  }
  if (!isJpeg(bytes)) throw new ApiError("未能處理生成的相片。", 502);
  return bytes;
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64Url(value) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

async function authKey(secret, role, password) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(`${secret}\n${role}\n${password}`),
    {name: "HMAC", hash: "SHA-256"},
    false,
    ["sign", "verify"],
  );
}

export async function createRoleToken(env, role, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + sessionSeconds;
  const claims = base64Url(encoder.encode(JSON.stringify({role, exp: expiresAt})));
  const key = await authKey(env.SESSION_SECRET, role, env.PASSWORD);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(claims));
  return {token: `${claims}.${base64Url(new Uint8Array(signature))}`, expiresAt: new Date(expiresAt * 1000).toISOString()};
}

export async function verifyRoleToken(env, token, role, now = Date.now()) {
  if (!env.SESSION_SECRET || !env.PASSWORD || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return false;
  try {
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    if (claims.role !== role || !Number.isInteger(claims.exp) || claims.exp <= Math.floor(now / 1000)) return false;
    const key = await authKey(env.SESSION_SECRET, role, env.PASSWORD);
    return await crypto.subtle.verify("HMAC", key, decodeBase64Url(parts[1]), encoder.encode(parts[0]));
  } catch {
    return false;
  }
}

async function photoShareToken(env, code, generationId) {
  const expires = Math.floor(Date.now() / 1000) + photoShareSeconds;
  const claims = `${code}.${generationId}.${expires}`;
  const key = await authKey(env.SESSION_SECRET, "guest-download", env.PASSWORD);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(claims));
  return `${claims}.${base64Url(new Uint8Array(signature))}`;
}

async function sharedPhoto(env, url, token) {
  const expired = () => error("下載連結已失效，請在相片亭重新掃描 QR Code。", 404);
  const match = /^([A-WYZ]\d{3})\.([0-9a-f-]{36})\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(token);
  const panel = url.searchParams.get("panel");
  if (!env.SESSION_SECRET || !env.PASSWORD || !match || !uuid.test(match[2]) ||
      !["original", "effect"].includes(panel) || Number(match[3]) <= Math.floor(Date.now() / 1000)) {
    return expired();
  }
  const [, code, generationId, expires, signature] = match;
  const key = await authKey(env.SESSION_SECRET, "guest-download", env.PASSWORD);
  if (!await crypto.subtle.verify("HMAC", key, decodeBase64Url(signature), encoder.encode(`${code}.${generationId}.${expires}`))) {
    return expired();
  }
  const order = generationCode(code);
  if (!order) return expired();
  const rows = await rest(env, `photobooth_generations?select=storage_path,photobooth_uploads!photobooth_generations_upload_id_fkey!inner(storage_path)&id=eq.${generationId}&upload_code=eq.${order.photoCode}&effect=eq.${order.effect}&status=eq.ready&photobooth_uploads.deleted_at=is.null&limit=1`);
  const generation = rows?.[0];
  if (!generation) return expired();
  const path = panel === "original" ? generation.photobooth_uploads.storage_path : generation.storage_path;
  return jpegResponse(await readPhoto(env, path));
}

function isAllowedOrigin(origin, configured) {
  if (!origin) return true;
  const allowed = (configured || "").split(",").map((value) => value.trim()).filter(Boolean);
  return allowed.includes("*") || allowed.includes(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-generation-id, x-upload-session, x-submission-id",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin, env.CORS_ORIGIN)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function normalizedPath(path) {
  let normalized = path.replace(/^\/functions\/v1\/api(?=\/|$)/, "");
  if (normalized.startsWith("/api/api/")) normalized = normalized.slice(4);
  return normalized || "/";
}

function configured(env) {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

function serviceHeaders(env, extra = {}) {
  return {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    ...extra,
  };
}

async function rest(env, path, options = {}) {
  const response = await fetch(new URL(`/rest/v1/${path}`, env.SUPABASE_URL), {
    ...options,
    headers: serviceHeaders(env, options.headers || {}),
  });
  const body = await response.text();
  if (!response.ok) {
    if (response.status === 404) throw new ApiError("找不到此相片。", 404);
    throw new ApiError("暫時未能完成，請再試一次。", response.status >= 500 ? 503 : 400);
  }
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    throw new ApiError("暫時未能完成，請再試一次。", 502);
  }
}

async function rpc(env, name, args) {
  return rest(env, `rpc/${name}`, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(args),
  });
}

async function withPhotoWrite(env, write, waitUntil) {
  const id = crypto.randomUUID();
  if (await rpc(env, "photobooth_begin_write", {p_id: id}) !== true) {
    return error("相片亭正重設資料，請稍後再試。", 409);
  }
  const release = async () => {
    try {
      await rpc(env, "photobooth_end_write", {p_id: id});
    } catch (failure) {
      console.error("Photo write lease could not be released", id, failure);
    }
  };
  let deferred = false;
  try {
    const defer = waitUntil && ((work) => {
      waitUntil(work.finally(release));
      deferred = true;
    });
    return await write(defer);
  } finally {
    if (!deferred) await release();
  }
}

async function resetPhotobooth(request, env) {
  if (!await requireRole(request, env, "admin")) return loginRequired();
  const bytes = await readLimited(request, 128);
  const body = bytes && await new Response(bytes).json().catch(() => null);
  if (body?.confirmation !== "RESET" || typeof body.id !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.id)) {
    return error("請輸入 RESET 確認。", 400);
  }
  const id = body.id;
  const done = () => new Response(null, {status: 204, headers: {"Cache-Control": "no-store"}});
  const started = await rpc(env, "photobooth_start_reset", {p_id: id});
  if (started === "completed") return done();
  if (started !== "started") {
    return error("有相片工作或另一項重設正在處理，請稍後再試。", 409);
  }
  try {
    let previousBatch;
    for (;;) {
      const paths = await rpc(env, "photobooth_reset_files", {p_id: id});
      if (!Array.isArray(paths)) throw new Error("Reset lease unavailable");
      if (!paths.length) break;
      const batch = JSON.stringify(paths);
      if (batch === previousBatch) throw new Error("Storage cleanup made no progress");
      await removePhotos(env, paths);
      previousBatch = batch;
    }
    if (await rpc(env, "photobooth_finish_reset", {p_id: id, p_complete: true}) !== true) {
      throw new Error("Reset could not be finalized");
    }
    return done();
  } catch (failure) {
    console.error("Photo booth reset needs retry", id, failure);
    try {
      await rpc(env, "photobooth_finish_reset", {p_id: id, p_complete: false});
    } catch (releaseFailure) {
      console.error("Reset lease could not be released", id, releaseFailure);
    }
    return error("重設未完成。請再次重設以完成清理。", 503);
  }
}

function storageObjectUrl(env, path) {
  return new URL(`/storage/v1/object/${bucket}/${encodeURIComponent(path)}`, env.SUPABASE_URL);
}

async function putPhoto(env, path, bytes) {
  const response = await fetch(storageObjectUrl(env, path), {
    method: "POST",
    headers: serviceHeaders(env, {"Content-Type": "image/jpeg", "x-upsert": "false"}),
    body: bytes,
  });
  if (!response.ok) throw new ApiError("暫時未能完成，請再試一次。", 503);
}

async function deletePhoto(env, path) {
  if (!path) return;
  try {
    await removePhotos(env, [path]);
  } catch (failure) {
    console.error("Storage cleanup failed for object", path, failure);
    throw new ApiError("未能刪除相片檔案，請聯絡工作人員。", 503);
  }
}

async function removePhotos(env, paths) {
  const response = await fetch(new URL("/storage/v1/object/" + bucket, env.SUPABASE_URL), {
    method: "DELETE",
    headers: serviceHeaders(env, {"Content-Type": "application/json"}),
    body: JSON.stringify({prefixes: paths}),
  });
  if (!response.ok) throw new Error(`Storage returned ${response.status}`);
}

async function readPhoto(env, path) {
  const response = await fetch(new URL(`/storage/v1/object/sign/${bucket}/${encodeURIComponent(path)}`, env.SUPABASE_URL), {
    method: "POST",
    headers: serviceHeaders(env, {"Content-Type": "application/json"}),
    body: JSON.stringify({expiresIn: 60}),
  });
  if (!response.ok) throw new ApiError("找不到此相片。", 404);
  const signed = await response.json();
  const signedURL = signed.signedURL || signed.signedUrl;
  if (typeof signedURL !== "string") throw new ApiError("暫時未能完成，請再試一次。", 502);
  const projectURL = new URL(env.SUPABASE_URL);
  const imageURL = new URL(signedURL.startsWith("/object/") ? "/storage/v1" + signedURL : signedURL, projectURL);
  if (imageURL.origin !== projectURL.origin || !imageURL.pathname.startsWith("/storage/v1/object/sign/")) {
    throw new ApiError("暫時未能完成，請再試一次。", 502);
  }
  const image = await fetch(imageURL);
  if (!image.ok) throw new ApiError("找不到此相片。", 404);
  return new Uint8Array(await image.arrayBuffer());
}

function jpegResponse(bytes, filename) {
  const headers = {"Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"};
  if (filename) headers["Content-Disposition"] = `attachment; filename="${filename}"`;
  return new Response(bytes, {headers});
}

function parseCode(value) {
  if (!/^\d{3}$/.test(value)) return null;
  return value;
}

async function readLimited(request, limit) {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let length = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function requireRole(request, env, role) {
  const match = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(request.headers.get("Authorization") || "");
  return match ? verifyRoleToken(env, match[1], role) : false;
}

async function login(request, env) {
  if (!env.PASSWORD || !env.SESSION_SECRET) {
    return error("此頁面尚未設定密碼。請聯絡工作人員。", 503);
  }
  const bytes = await readLimited(request, 4096);
  let body = null;
  try {
    if (bytes) body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    body = null;
  }
  if (!body || !["booth", "admin"].includes(body.role) || typeof body.password !== "string") {
    return error("請輸入密碼。", 400);
  }
  const expected = encoder.encode(`password:${env.PASSWORD}`);
  const supplied = encoder.encode(`password:${body.password}`);
  const key = await authKey(env.SESSION_SECRET, body.role, env.PASSWORD);
  const proof = await crypto.subtle.sign("HMAC", key, expected);
  if (!await crypto.subtle.verify("HMAC", key, proof, supplied)) return error("密碼不正確，請再試一次。", 401);
  return json(await createRoleToken(env, body.role));
}

function generationCode(code) {
  return parsePrintCode(code);
}

function generationResponse(generation, code) {
  const now = Date.now();
  const readyAt = generation.ready_at ? new Date(generation.ready_at).getTime() : null;
  const remainingMs = generation.status === "ready" && readyAt
    ? Math.max(0, readyAt - now)
    : Math.max(0, 30_000 - (now - new Date(generation.claimed_at).getTime()));
  return json({
    code,
    id: generation.id,
    status: generation.status === "ready" && remainingMs === 0 ? "ready" : "pending",
    remainingMs,
  });
}

const effectSettingsTable = "photobooth_effect_settings";
const effectColumns = "effect,name,active,model,prompt,quality";

async function effectSettings(env, effect) {
  return rest(env, `${effectSettingsTable}?select=${effectColumns}&${effect ? "effect=eq." + effect : "order=effect.asc"}`);
}

async function updateEffectSettings(env, effect, changes) {
  const [saved] = await rest(env, `${effectSettingsTable}?effect=eq.${effect}`, {
    method: "PATCH",
    headers: {"Content-Type": "application/json", Prefer: "return=representation"},
    body: JSON.stringify(changes),
  });
  return saved ? json(saved) : error("找不到此效果。", 404);
}

async function manageEffectSettings(request, env, effect) {
  if (!await requireRole(request, env, "admin")) return loginRequired();
  const method = request.method;
  if (method === "GET" && !effect) {
    return json({models: imageModels, qualities: imageQualities, effects: await effectSettings(env)});
  }
  const adding = method === "POST" && !effect;
  if (!adding && !(effect && ["PUT", "PATCH"].includes(method))) return error("無法處理此請求。", 405);

  const bytes = await readLimited(request, 32_768);
  const settings = bytes && await new Response(bytes).json().catch(() => null);
  if (method === "PATCH") {
    if (typeof settings?.active !== "boolean") return error("效果狀態無效。", 400);
    return updateEffectSettings(env, effect, {active: settings.active});
  }

  const model = settings?.model;
  const quality = settings?.quality;
  const prompt = typeof settings?.prompt === "string" ? settings.prompt.trim() : "";
  // Previously loaded admin pages may omit the name or quality. PATCH leaves those fields intact.
  if (!imageModels.includes(model) || ((adding || quality !== undefined) && !imageQualities.includes(quality)) ||
      !prompt || prompt.length > 4000 || prompt.includes("\0")) {
    return error("請選擇有效模型及畫質，並輸入 1 至 4,000 字的提示詞。", 400);
  }
  const name = typeof settings?.name === "string" ? settings.name.trim() : "";
  if ((adding || settings?.name !== undefined) && (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name))) {
    return error("請輸入 1 至 40 字的效果名稱。", 400);
  }
  if (!adding) {
    return updateEffectSettings(env, effect, {model, prompt, ...(name && {name}), quality});
  }
  const saved = await rpc(env, "photobooth_add_effect", {
    p_name: name, p_model: model, p_prompt: prompt, p_quality: quality,
  });
  return saved ? json(saved, 201) : error("所有效果編號已使用，請重新啟用現有效果。", 409);
}

async function completeGeneration(env, claim, effect, useOpenAI, onPreview) {
  const current = claim.generation;
  let path;
  let completionStarted = false;
  try {
    const original = await readPhoto(env, claim.upload_storage_path);
    const output = useOpenAI
      ? await editPhoto(env.OPENAI_API_KEY, original, (await effectSettings(env, effect))[0], onPreview)
      : mockEffect(original);
    const result = decodeEffectResponse(output);
    path = current.storage_path;
    await putPhoto(env, path, result);
    completionStarted = true;
    const completed = useOpenAI
      ? (await rest(env, `photobooth_generations?id=eq.${current.id}&status=eq.working`, {
        method: "PATCH",
        headers: {"Content-Type": "application/json", Prefer: "return=representation"},
        body: JSON.stringify({status: "ready", claimed_at: null, ready_at: new Date().toISOString()}),
      }))?.[0]
      : await rpc(env, "photobooth_complete_generation", {p_id: current.id});
    if (!completed) {
      await deletePhoto(env, path);
      throw new ApiError("此效果已更新，請重新選擇效果。", 409);
    }
    return completed;
  } catch (failure) {
    if (failure instanceof OpenAIImageError) {
      console.error("OpenAI image edit failed", current.id, failure.details);
    }
    if (!completionStarted) {
      let removed;
      try {
        removed = await rpc(env, "photobooth_fail_generation", {p_id: current.id});
      } catch (cleanupFailure) {
        console.error("Generation claim cleanup failed; retaining object", current.id, path, cleanupFailure);
        throw new ApiError("未能清理生成工作，請聯絡工作人員。", 503);
      }
      if (removed && path) await deletePhoto(env, path);
    } else if (!(failure instanceof ApiError && failure.status === 409)) {
      console.error("Generation completion outcome uncertain; retaining object", current.id, path);
    }
    if (failure instanceof OpenAIImageError) {
      throw new ApiError("未能生成效果。請重試，或請工作人員上載效果。", 502);
    }
    throw failure;
  }
}

function streamGeneration(env, claim, effect, code, defer) {
  let output;
  const body = new ReadableStream({
    start(controller) { output = controller; },
    cancel() { output = undefined; },
  });
  const send = event => {
    output?.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
  };

  send({type: "pending", code, id: claim.generation.id});
  let lastPreview = -1;
  let forwarded = 0;
  const partials = [];
  const start = Date.now();
  const work = completeGeneration(env, claim, effect, true, event => {
    const index = event.partial_image_index;
    const image = event.b64_json;
    // A JPEG starts with FF D8 FF ("/9j/" in base64), even if the event omits format metadata.
    const jpeg = typeof image === "string" && image.startsWith("/9j/");
    const deliver = Boolean(output) && jpeg && Number.isInteger(index) &&
      index > lastPreview && index <= 2 && image.length <= Math.ceil(maxBytes / 3) * 4;
    if (partials.length < 6) {
      partials.push({index: Number.isInteger(index) ? index : null, jpeg,
        bytesEncoded: typeof image === "string" ? image.length : 0, passedMs: Date.now() - start, forwarded: deliver});
    }
    if (!deliver) return;
    lastPreview = index;
    send({type: "preview", index, image});
    forwarded++;
  }).then(
    result => send({type: "ready", id: result.id}),
    failure => {
      console.error("Background generation ended without an image", claim.generation.id, failure.status ?? 500);
      send({type: "error", error: failure instanceof ApiError ? failure.message : "未能生成效果。請重試。"});
    },
  ).finally(() => {
    console.info("Photo preview stream finished", code, claim.generation.id,
      JSON.stringify({partials, forwarded, passedMs: Date.now() - start, viewerConnected: Boolean(output)}));
    output?.close();
  });

  defer(work);
  return new Response(body, {headers: {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
  }});
}

async function generation(request, env, url, order, defer) {
  const useOpenAI = env.OPENAI_IMAGE_PROVIDER === "openai";
  const lookupOnly = useOpenAI && request.method === "GET";
  const orderArgs = {p_code: order.photoCode, p_effect: order.effect};
  const claim = lookupOnly
    ? await rpc(env, "photobooth_get_generation", orderArgs)
    : await rpc(env, "photobooth_claim_generation", {
      ...orderArgs,
      p_create_if_missing: request.method === "POST",
      p_candidate_id: crypto.randomUUID(),
      p_candidate_path: `${crypto.randomUUID()}.jpg`,
    });
  const code = formatPrintCode(order.photoCode, order.effect);
  if (claim?.unavailable) return effectUnavailable();
  if (!claim?.found) {
    if (lookupOnly && !url.searchParams.has("image")) {
      return error("未能生成效果。請重試，或請工作人員上載效果。", 502);
    }
    return error("找不到此相片。", 404);
  }

  let current = claim.generation;
  if (claim.claimed) {
    if (useOpenAI && defer && env.OPENAI_STREAM_PREVIEWS !== "false" &&
        request.method === "POST" && request.headers.get("Accept") === "application/x-ndjson") {
      return streamGeneration(env, claim, order.effect, code, defer);
    }
    const work = completeGeneration(env, claim, order.effect, useOpenAI);
    if (useOpenAI && defer) {
      defer(work.catch((failure) => {
        console.error("Background generation ended without an image", current.id, failure.status ?? 500);
      }));
    } else {
      current = await work;
    }
  }

  const sharing = url.searchParams.has("share");
  if (sharing || url.searchParams.has("image")) {
    if (request.method !== "GET" || current.status !== "ready" ||
        new Date(current.ready_at).getTime() > Date.now()) {
      return error("相片仍在生成中。", 409);
    }
    if (url.searchParams.get(sharing ? "share" : "image") !== current.id) {
      return error("此效果已更新，請重新選擇效果。", 409);
    }
    if (sharing) return json({token: await photoShareToken(env, code, current.id)});
    return jpegResponse(await readPhoto(env, current.storage_path));
  }
  if (useOpenAI && current.status === "working") {
    if (!current.claimed_at || Date.now() - Date.parse(current.claimed_at) >= generationStaleMs) {
      return error("生成逾時。請重試，或請工作人員上載效果。", 504);
    }
    return json({code, id: current.id, status: "pending", remainingMs: 1000, indeterminate: true});
  }
  return generationResponse(current, code);
}

// Canvas outputs a JPEG with a start-of-frame segment before its scan data.
export function jpegDimensions(bytes) {
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 255) return null;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) return null;
    const size = bytes[offset] * 256 + bytes[offset + 1];
    if (size < 2 || offset + size > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) {
      return {width: bytes[offset + 5] * 256 + bytes[offset + 6],
        height: bytes[offset + 3] * 256 + bytes[offset + 4]};
    }
    offset += size;
  }
  return null;
}

async function upload(request, env) {
  const ticket = request.headers.get("X-Upload-Session");
  const id = request.headers.get("X-Submission-Id");
  const [mode, epoch, revisionText] = ticket?.split(":") ?? ["ai", null, null];
  const revision = Number(revisionText);
  if ((ticket !== null || id !== null) && (!id || !uuid.test(id) || !epoch || !uuid.test(epoch) ||
      !["ai", "direct"].includes(mode) || !/^\d{1,10}$/.test(revisionText) || revision > 2147483647 ||
      ticket.split(":").length !== 3)) {
    return error("上載設定無效，請重新整理頁面。", 400);
  }
  if (request.headers.get("Content-Type") !== "image/jpeg") return error("相片格式無效或檔案太大。", 400);
  const bytes = await readLimited(request, maxBytes);
  const dimensions = bytes && isJpeg(bytes) && jpegDimensions(bytes);
  if (!dimensions || dimensions.width !== 1181 || dimensions.height !== (mode === "direct" ? 1748 : 874)) {
    return error("相片尺寸不符。請重新裁剪相片。", 400);
  }
  const path = `${crypto.randomUUID()}.jpg`;
  await putPhoto(env, path, bytes);
  let result;
  try {
    result = await rpc(env, "photobooth_submit_upload", {
      p_storage_path: path, p_id: id, p_mode: mode, p_epoch: epoch, p_revision: ticket ? revision : null,
    });
  } catch (failure) {
    console.error("Upload outcome uncertain; retaining object", path);
    throw failure;
  }
  if (["duplicate", "stale", "exhausted"].includes(result?.status)) await deletePhoto(env, path);
  if (result?.status === "stale") {
    return json({error: "上載設定已更新。請確認裁剪後再提交。", reason: "upload_session_changed"}, 409);
  }
  if (result?.status === "exhausted") return error("相片編號已達上限，請聯絡工作人員。", 409);
  if (!result?.code) throw new ApiError("暫時未能完成，請再試一次。", 502);
  return json({code: result.code, epoch: result.epoch}, result.status === "created" ? 201 : 200);
}

async function manageMode(request, env) {
  if (!await requireRole(request, env, "admin")) return loginRequired();
  const bytes = await readLimited(request, 256);
  const settings = bytes && await new Response(bytes).json().catch(() => null);
  if (!["ai", "direct"].includes(settings?.mode) || !Number.isInteger(settings.revision) ||
      settings.revision < 0 || settings.revision > 2147483647) {
    return error("上載模式無效。", 400);
  }
  const state = await rpc(env, "photobooth_set_upload_mode", {p_mode: settings.mode, p_revision: settings.revision});
  return state ? json(state) : error("上載設定已更新或正在重設，請重新檢查目前模式。", 409);
}

const exportCollections = {
  originals: ["photobooth_uploads", "storage_path", "&deleted_at=is.null"],
  generated: ["photobooth_generations", "storage_path", "&status=eq.ready"],
  prints: ["photobooth_prints", "snapshot_path", ""],
};

async function exportPhoto(env, kind, id) {
  const [table, column, filter] = exportCollections[kind];
  const rows = await rest(env, `${table}?select=${column}&id=eq.${id}${filter}&limit=1`);
  if (!rows?.length) return error("找不到此相片。", 404);
  return jpegResponse(await readPhoto(env, rows[0][column]));
}

async function uploadImage(request, env, code) {
  if (!await requireRole(request, env, "booth")) return loginRequired();
  const rows = await rest(env, `photobooth_uploads?select=storage_path&code=eq.${code}&deleted_at=is.null&limit=1`);
  if (!rows?.length) return error("找不到此相片。", 404);
  return jpegResponse(await readPhoto(env, rows[0].storage_path));
}

async function confirmPrint(request, env, order) {
  if (request.headers.get("Content-Type") !== "image/jpeg") return error("相片格式無效或檔案太大。", 400);
  const bytes = await readLimited(request, maxBytes);
  if (!bytes || !isJpeg(bytes)) return error("相片格式無效或檔案太大。", 400);
  const generationId = request.headers.get("X-Generation-Id");
  if (!generationId || !/^[0-9a-f-]{36}$/i.test(generationId)) {
    return error("此效果尚未完成或已移除，請返回選擇效果。", 409);
  }
  const snapshotPath = `${crypto.randomUUID()}.jpg`;
  await putPhoto(env, snapshotPath, bytes);
  let result;
  try {
    result = await rpc(env, "photobooth_confirm_print", {
      p_code: order.photoCode,
      p_effect: order.effect,
      p_generation_id: generationId,
      p_snapshot_path: snapshotPath,
    });
  } catch (failure) {
    console.error("Print confirmation outcome uncertain; retaining object", snapshotPath);
    throw failure;
  }
  if (result?.found === false) {
    await deletePhoto(env, snapshotPath);
    return error("此效果尚未完成或已移除，請返回選擇效果。", 409);
  }
  if (result?.found !== true || typeof result.inserted !== "boolean") {
    console.error("Unexpected print confirmation result; retaining object", snapshotPath);
    throw new ApiError("暫時未能完成，請再試一次。", 502);
  }
  if (!result.inserted) await deletePhoto(env, snapshotPath);
  return json({code: formatPrintCode(order.photoCode, order.effect)});
}

async function printImage(request, env, url, code) {
  if (!await requireRole(request, env, "admin")) return loginRequired();
  const rows = await rest(env, `photobooth_prints?select=snapshot_path&code=eq.${code}&limit=1`);
  if (!rows?.length) return error("找不到此列印編號。", 404);
  return jpegResponse(await readPhoto(env, rows[0].snapshot_path), url.searchParams.has("download") ? `${code}.jpg` : null);
}

async function printQueue(request, env) {
  if (!await requireRole(request, env, "admin")) return loginRequired();
  const rows = [];
  let after = "";
  while (true) {
    const page = await rest(env, "photobooth_prints?select=id,code,effect,uploaded_at,created_at,printed&order=code.asc&limit=500" + after);
    if (!page?.length) break;
    rows.push(...page);
    if (page.length < 500) break;
    after = "&code=gt." + page.at(-1).code;
  }
  rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.code.localeCompare(b.code));
  const names = rows.length ? new Map((await effectSettings(env)).map(item => [item.effect, item.name])) : new Map();
  return json(rows.map((row) => ({
    id: row.id,
    code: row.code,
    effect: row.effect,
    effectName: row.effect === directEffect ? "直接列印" : names.get(row.effect),
    uploadedAt: row.uploaded_at,
    queuedAt: row.created_at,
    printed: row.printed,
  })));
}

async function updatePrint(request, env, code) {
  const bytes = await readLimited(request, 4096);
  let body = null;
  try {
    if (bytes) body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    body = null;
  }
  if (typeof body?.printed !== "boolean") return error("列印狀態無效。", 400);
  const result = await rpc(env, "photobooth_set_printed", {p_code: code, p_printed: body.printed});
  return result?.found ? json({printed: result.printed}) : error("找不到此列印編號。", 404);
}

async function saveManualEffect(request, env, order) {
  if (request.headers.get("Content-Type") !== "image/jpeg") return error("相片格式無效或檔案太大。", 400);
  const bytes = await readLimited(request, maxBytes);
  if (!bytes || !isJpeg(bytes)) return error("相片格式無效或檔案太大。", 400);
  const id = crypto.randomUUID();
  const path = `${id}.jpg`;
  await putPhoto(env, path, bytes);
  // Keep the new file if the database response is lost after commit.
  const result = await rpc(env, "photobooth_save_manual_effect", {
    p_code: order.photoCode, p_effect: order.effect, p_id: id, p_storage_path: path,
  });
  if (result?.found === false) {
    await deletePhoto(env, path);
    if (result.unavailable) return effectUnavailable();
    return error("找不到原相，請確認相片編號。", 404);
  }
  if (result?.found !== true) return error("暫時未能完成，請再試一次。", 502);
  try {
    await deletePhoto(env, result.previous_path);
  } catch {
    // The replacement is already committed. deletePhoto logs the file for cleanup.
  }
  return json({code: formatPrintCode(order.photoCode, order.effect), id, ready: true});
}

async function photoManagement(request, env, url) {
  const path = normalizedPath(url.pathname);
  const match = /^\/api\/media\/(originals|effects)(?:\/([A-Z]?\d{3}))?$/.exec(path);
  if (!match) return error("找不到此頁面。", 404);
  const [, collection, code] = match;
  if (!code && request.method === "GET") {
    if (collection === "originals") {
      const rows = await rest(env, "photobooth_uploads?select=code,uploaded_at&deleted_at=is.null&order=code.desc");
      return json((rows || []).map((row) => ({code: row.code, at: row.uploaded_at, ready: true})));
    }
    const rows = await rest(env, "photobooth_generations?select=id,upload_code,effect,status,ready_at&order=created_at.desc");
    return json((rows || []).map((row) => ({
      code: formatPrintCode(row.upload_code, row.effect),
      id: row.id,
      ready: row.status === "ready" && new Date(row.ready_at).getTime() <= Date.now(),
    })));
  }
  if (!code) return error("找不到此相片。", 404);
  const order = collection === "effects" ? generationCode(code) : null;
  if ((collection === "effects" && !order) || (collection === "originals" && !/^X?\d{3}$/.test(code))) {
    return error("找不到此相片。", 404);
  }
  if (request.method === "PUT" && order) return saveManualEffect(request, env, order);
  if (request.method === "DELETE") {
    const result = collection === "originals"
      ? await rpc(env, "photobooth_delete_upload", {p_code: code})
      : await rpc(env, "photobooth_delete_generation", {p_code: order.photoCode, p_effect: order.effect});
    if (!result?.found) return error("找不到此相片。", 404);
    await Promise.all([deletePhoto(env, result.storage_path), deletePhoto(env, result.snapshot_path)]);
    return new Response(null, {status: 204, headers: {"Cache-Control": "no-store"}});
  }
  if (request.method !== "GET") return error("無法處理此請求。", 405);
  const rows = collection === "originals"
    ? await rest(env, `photobooth_uploads?select=storage_path&code=eq.${code}&deleted_at=is.null&limit=1`)
    : await rest(env, `photobooth_generations?select=storage_path,status,ready_at&upload_code=eq.${order.photoCode}&effect=eq.${order.effect}&limit=1`);
  const row = rows?.[0];
  if (!row) return error("找不到此相片。", 404);
  if (collection === "effects" &&
      (row.status !== "ready" || new Date(row.ready_at).getTime() > Date.now())) {
    return error("相片仍在生成中。", 409);
  }
  return jpegResponse(await readPhoto(env, row.storage_path),
    collection === "originals" && url.searchParams.has("download") ? `${code}.jpg` : null);
}

async function api(request, env, url, path, waitUntil) {
  const method = request.method;
  if (method === "GET" && path.startsWith("/api/shared-photo/")) {
    return sharedPhoto(env, url, path.slice("/api/shared-photo/".length));
  }
  if (path === "/api/login" && method === "POST") return login(request, env);
  if (path === "/api/admin/reset" && method === "POST") return resetPhotobooth(request, env);
  if (path === "/api/upload-state" && method === "GET") return json(await rpc(env, "photobooth_upload_state", {}));
  if (path === "/api/admin/upload-mode" && method === "PUT") return manageMode(request, env);
  if (path === "/api/admin/usage" && method === "GET") {
    if (!await requireRole(request, env, "admin")) return loginRequired();
    return json(await rpc(env, "photobooth_usage", {}));
  }
  if (path.startsWith("/api/admin/export") && method === "GET") {
    if (!await requireRole(request, env, "admin")) return loginRequired();
    if (path === "/api/admin/export") return json(await rpc(env, "photobooth_export_manifest", {}));
    const match = /^\/api\/admin\/export\/(originals|generated|prints)\/([^/]+)$/.exec(path);
    if (match && uuid.test(match[2])) return exportPhoto(env, match[1], match[2]);
    return error("找不到此相片。", 404);
  }
  const settingsMatch = /^\/api\/admin\/effect-settings(?:\/([1-9]|1[0-9]|2[0-6]))?$/.exec(path);
  if (settingsMatch && Number(settingsMatch[1]) !== directEffect) {
    return manageEffectSettings(request, env, Number(settingsMatch[1]) || null);
  }
  const boothEffects = /^\/api\/booth\/effects\/(\d{3})$/.exec(path);
  if (boothEffects && method === "GET") {
    if (!await requireRole(request, env, "booth")) return loginRequired();
    return json(await rpc(env, "photobooth_available_effects", {p_code: boothEffects[1]}));
  }
  if (path.startsWith("/api/media/")) {
    if (!await requireRole(request, env, "admin")) return loginRequired();
    if (method === "DELETE" || method === "PUT") return withPhotoWrite(env, () => photoManagement(request, env, url));
    return photoManagement(request, env, url);
  }
  const generationMatch = path.startsWith("/api/generations/")
    ? generationCode(path.slice("/api/generations/".length))
    : null;
  if (generationMatch && ["GET", "POST"].includes(method)) {
    if (!await requireRole(request, env, "booth")) return loginRequired();
    return withPhotoWrite(env, (defer) => generation(request, env, url, generationMatch, defer), waitUntil);
  }
  if (method === "POST" && path === "/api/uploads") return withPhotoWrite(env, () => upload(request, env));
  const originalMatch = /^\/api\/uploads\/(\d{3})$/.exec(path);
  if (method === "GET" && originalMatch) return uploadImage(request, env, originalMatch[1]);
  if (method === "GET" && path === "/api/prints") return printQueue(request, env);
  const printPath = path.startsWith("/api/prints/") ? path.slice("/api/prints/".length) : "";
  const order = generationCode(printPath);
  if (order || /^X[0-9]{3}$/.test(printPath)) {
    const code = order ? formatPrintCode(order.photoCode, order.effect) : printPath;
    if (method === "POST" && order) {
      if (!await requireRole(request, env, "booth")) return loginRequired();
      return withPhotoWrite(env, () => confirmPrint(request, env, order));
    }
    if (method === "GET") return printImage(request, env, url, code);
    if (method === "PATCH") {
      if (!await requireRole(request, env, "admin")) return loginRequired();
      return withPhotoWrite(env, () => updatePrint(request, env, code));
    }
  }
  return error("找不到此頁面。", 404);
}

export async function handleRequest(request, env, waitUntil) {
  const headers = corsHeaders(request, env);
  const origin = request.headers.get("Origin");
  if (!isAllowedOrigin(origin, env.CORS_ORIGIN)) return error("無法處理此請求。", 403);
  if (request.method === "OPTIONS") return new Response(null, {status: 204, headers});
  if (!configured(env)) return error("服務尚未完成設定，請聯絡工作人員。", 503, headers);
  const apiKey = request.headers.get("apikey");
  if (!apiKey || (env.SUPABASE_API_KEY && apiKey !== env.SUPABASE_API_KEY)) {
    return error("無法處理此請求。", 401, headers);
  }
  const url = new URL(request.url);
  try {
    const response = await api(request, env, url, normalizedPath(url.pathname), waitUntil);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  } catch (failure) {
    if (failure instanceof ApiError) return error(failure.message, failure.status, headers);
    console.error(failure);
    return error("暫時未能完成，請再試一次。", 500, headers);
  }
}
