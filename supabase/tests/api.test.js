import assert from "node:assert/strict";
import {test} from "node:test";
import {
  createRoleToken,
  decodeEffectResponse,
  handleRequest,
  isJpeg,
  mockEffect,
  parsePrintCode,
  verifyRoleToken,
} from "../functions/api/handler.js";

import {defaultEffectSettings} from "../functions/api/openai-image.js";

const epoch = "11111111-1111-4111-8111-111111111111";
const fixtureCrop = (height = 874) => Uint8Array.of(
  255, 216, 255, 192, 0, 11, 8, height >> 8, height & 255, 4, 157, 1, 1, 17, 0, 255, 217,
);

const env = {
  PASSWORD: "event-password",
  SESSION_SECRET: "test-session-secret",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-test-key",
  SUPABASE_ANON_KEY: "anon-test-key",
  CORS_ORIGIN: "https://example.github.io",
};

test("print codes retain current and legacy formats", () => {
  assert.deepEqual(parsePrintCode("A003"), {photoCode: "003", effect: 1});
  assert.deepEqual(parsePrintCode("C999"), {photoCode: "999", effect: 3});
  assert.deepEqual(parsePrintCode("0032"), {photoCode: "003", effect: 2});
  assert.deepEqual(parsePrintCode("D003"), {photoCode: "003", effect: 4});
  assert.equal(parsePrintCode("X003"), null);
});

test("JPEG limits and mock output preserve bytes", () => {
  const fixture = Uint8Array.of(255, 216, 1, 2, 255, 217);
  assert.equal(isJpeg(fixture), true);
  const result = mockEffect(fixture);
  assert.ok(Number.isInteger(result.created));
  assert.deepEqual(result.data, [{b64_json: Buffer.from(fixture).toString("base64")}]);
  assert.deepEqual(decodeEffectResponse(result), fixture);
  assert.throws(() => decodeEffectResponse({data: [{b64_json: "not valid!"}]}));
  assert.throws(() => decodeEffectResponse({data: []}));
  const large = new Uint8Array(65_540);
  large.set([255, 216]);
  large.set([255, 217], large.length - 2);
  assert.deepEqual(decodeEffectResponse(mockEffect(large)), large);
  assert.equal(isJpeg(Uint8Array.of(255, 216, 1, 2)), false);
});

test("role tokens expire and cannot be used for another role", async () => {
  const now = Date.UTC(2026, 10, 30);
  const booth = await createRoleToken(env, "booth", now);
  assert.equal(await verifyRoleToken(env, booth.token, "booth", now), true);
  assert.equal(await verifyRoleToken(env, booth.token, "admin", now), false);
  assert.equal(await verifyRoleToken(env, booth.token, "booth", now + 18 * 60 * 60 * 1000), false);
  assert.match(booth.expiresAt, /^2026-11-30T18:00:00\.000Z$/);
});

test("login issues independent role bearer tokens and enforces CORS and apikey", async () => {
  const send = (path, options = {}) => handleRequest(new Request(`https://project.supabase.co/functions/v1/api${path}`, {
    ...options,
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Origin: "https://example.github.io",
      "Content-Type": "application/json",
      ...options.headers,
    },
  }), env);
  const boothResponse = await send("/api/login", {
    method: "POST",
    body: JSON.stringify({role: "booth", password: env.PASSWORD}),
  });
  const adminResponse = await send("/api/login", {
    method: "POST",
    body: JSON.stringify({role: "admin", password: env.PASSWORD}),
  });
  assert.equal(boothResponse.status, 200);
  assert.equal(adminResponse.status, 200);
  const booth = await boothResponse.json();
  const admin = await adminResponse.json();
  assert.ok(booth.token);
  assert.ok(admin.token);
  assert.notEqual(booth.token, admin.token);
  assert.ok(booth.expiresAt);

  const wrongPassword = await send("/api/login", {
    method: "POST",
    body: JSON.stringify({role: "admin", password: "wrong"}),
  });
  assert.equal(wrongPassword.status, 401);
  const blockedOrigin = await handleRequest(new Request("https://project.supabase.co/functions/v1/api/api/login", {
    method: "POST",
    headers: {apikey: env.SUPABASE_ANON_KEY, Origin: "https://attacker.example", "Content-Type": "application/json"},
    body: JSON.stringify({role: "admin", password: env.PASSWORD}),
  }), env);
  assert.equal(blockedOrigin.status, 403);
  const missingApiKey = await handleRequest(new Request("https://project.supabase.co/functions/v1/api/api/login", {
    method: "POST",
    headers: {Origin: "https://example.github.io", "Content-Type": "application/json"},
    body: JSON.stringify({role: "admin", password: env.PASSWORD}),
  }), env);
  assert.equal(missingApiKey.status, 401);
});

test("mock and OpenAI generations, manual effects, and confirmed snapshots", async () => {
  const savedFetch = globalThis.fetch;
  const uploads = [];
  const generations = new Map();
  const prints = new Map();
  const files = new Map();
  const openAIKey = "sk-fake-secret";
  const savedSettings = new Map([1, 2, 3].map(effect => [effect, {
    ...defaultEffectSettings(effect), name: "效果 " + "ABC"[effect - 1], active: true,
  }]));
  const customSetting = {effect: 3, model: "gpt-image-2.6-flare", prompt: "Restyle as soft monochrome film.", quality: "high"};
  const openAICalls = [];
  let streamPreviews = false;
  const background = [];
  const leases = new Set();
  let nextCode = 1;
  let resetPending = false;
  let storageUnavailable = false;
  const completedResets = new Set();
  const keyOf = (code, effect) => `${code}:${effect}`;
  const response = (value, status = 200) =>
    new Response(value === null ? null : JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.href === "https://api.openai.com/v1/images/edits") {
      assert.equal(options.headers.Authorization, `Bearer ${openAIKey}`);
      assert.equal(options.body.get("model"), customSetting.model);
      assert.equal(options.body.get("prompt"), customSetting.prompt);
      assert.equal(options.body.get("quality"), customSetting.quality);
      assert.equal(options.body.get("size"), "1184x880");
      assert.equal(options.body.get("output_format"), "jpeg");
      assert.equal(options.body.get("image").type, "image/jpeg");
      assert.equal(options.body.get("stream"), streamPreviews ? "true" : null);
      assert.equal(options.body.get("partial_images"), streamPreviews ? "3" : null);
      const {promise, resolve} = Promise.withResolvers();
      openAICalls.push(resolve);
      return promise;
    }
    if (url.pathname.startsWith("/storage/v1/object/sign/photobooth-private/") && options.method === "POST") {
      const path = decodeURIComponent(url.pathname.split("/").at(-1));
      if (!files.has(path)) return response({message: "not found"}, 404);
      return response({signedURL: `/object/sign/photobooth-private/${path}?token=test-token`});
    }
    if (url.pathname.startsWith("/storage/v1/object/sign/photobooth-private/") && options.method !== "POST") {
      assert.equal(url.searchParams.get("token"), "test-token");
      const path = decodeURIComponent(url.pathname.split("/").at(-1));
      return files.has(path) ? new Response(files.get(path)) : response({message: "not found"}, 404);
    }
    if (url.pathname === "/storage/v1/object/photobooth-private" && options.method === "DELETE") {
      if (storageUnavailable) return response({message: "unavailable"}, 503);
      for (const path of JSON.parse(options.body).prefixes) files.delete(path);
      return response(null, 200);
    }
    if (url.pathname.startsWith("/storage/v1/object/photobooth-private/") && options.method === "POST") {
      const path = decodeURIComponent(url.pathname.split("/").at(-1));
      files.set(path, new Uint8Array(options.body));
      return response({Key: path});
    }
    if (url.pathname.startsWith("/rest/v1/rpc/")) {
      const name = url.pathname.split("/").at(-1);
      const args = JSON.parse(options.body);
      if (name === "photobooth_begin_write") {
        if (resetPending) return response(false);
        leases.add(args.p_id);
        return response(true);
      }
      if (name === "photobooth_end_write") {
        leases.delete(args.p_id);
        return response(null);
      }
      if (name === "photobooth_save_manual_effect") {
        if (!uploads.some(item => item.code === args.p_code && !item.deleted_at)) return response({found: false});
        const key = keyOf(args.p_code, args.p_effect);
        const previous_path = generations.get(key)?.storage_path;
        generations.set(key, {
          id:args.p_id, upload_code:args.p_code, effect:args.p_effect,
          storage_path:args.p_storage_path, status:"ready", ready_at:new Date().toISOString(),
        });
        return response({found:true, previous_path});
      }
      if (name === "photobooth_start_reset") {
        if (completedResets.has(args.p_id)) return response("completed");
        uploads.length = 0;
        generations.clear();
        prints.clear();
        nextCode = 1;
        resetPending = true;
        return response("started");
      }
      if (name === "photobooth_reset_files") return response([...files.keys()].slice(0, 100));
      if (name === "photobooth_finish_reset") {
        resetPending = !args.p_complete;
        if (args.p_complete) completedResets.add(args.p_id);
        return response(true);
      }
      if (name === "photobooth_submit_upload") {
        const code = String(nextCode++).padStart(3, "0");
        uploads.push({code, storage_path: args.p_storage_path, uploaded_at: new Date().toISOString(), deleted_at: null});
        return response({status: "created", code, epoch});
      }
      if (name === "photobooth_claim_generation") {
        const upload = uploads.find((item) => item.code === args.p_code && !item.deleted_at);
        if (!upload) return response({found: false});
        const key = keyOf(args.p_code, args.p_effect);
        let item = generations.get(key);
        let claimed = false;
        if (!item && args.p_create_if_missing) {
          item = {
            id: args.p_candidate_id, storage_path: args.p_candidate_path, status: "working",
            claimed_at: new Date().toISOString(), ready_at: null, upload_code: args.p_code, effect: args.p_effect,
          };
          generations.set(key, item);
          claimed = true;
        }
        return response({
          found: Boolean(item),
          claimed,
          upload_storage_path: upload.storage_path,
          generation: item,
        });

      }
      if (name === "photobooth_complete_generation") {
        const item = [...generations.values()].find((generation) => generation.id === args.p_id);
        if (!item) return response(null);
        item.status = "ready";
        item.claimed_at = null;
        item.ready_at = new Date(Date.now() + 30_000).toISOString();
        return response(item);
      }
      if (name === "photobooth_get_generation") {
        const item = generations.get(keyOf(args.p_code, args.p_effect));
        return response(item ? {found: true, generation: item} : null);
      }
      if (name === "photobooth_fail_generation") {
        const entry = [...generations].find(([, item]) => item.id === args.p_id && item.status === "working");
        return response(Boolean(entry && generations.delete(entry[0])));
      }
      if (name === "photobooth_confirm_print") {
        const upload = uploads.find((item) => item.code === args.p_code && !item.deleted_at);
        const item = generations.get(keyOf(args.p_code, args.p_effect));
        if (!upload || !item || item.id !== args.p_generation_id || item.status !== "ready" ||
            new Date(item.ready_at).getTime() > Date.now()) return response({found: false});
        const code = "ABC"[args.p_effect - 1] + args.p_code;
        const existing = prints.get(code);
        if (!existing) {
          prints.set(code, {code, effect: args.p_effect, snapshot_path: args.p_snapshot_path, uploaded_at: upload.uploaded_at, created_at: new Date().toISOString(), printed: false});
          return response({found: true, inserted: true});
        }
        return response({found: true, inserted: false});
      }
      if (name === "photobooth_set_printed") {
        const item = prints.get(args.p_code);
        if (!item) return response({found: false});
        item.printed = args.p_printed;
        return response({found: true, printed: item.printed});
      }
      if (name === "photobooth_delete_upload") {
        const item = uploads.find((upload) => upload.code === args.p_code && !upload.deleted_at);
        if (!item) return response({found: false});
        item.deleted_at = new Date().toISOString();
        return response({found: true, storage_path: item.storage_path});
      }
      if (name === "photobooth_delete_generation") {
        const item = generations.get(keyOf(args.p_code, args.p_effect));
        if (!item) return response({found: false});
        generations.delete(keyOf(args.p_code, args.p_effect));
        const code = "ABC"[args.p_effect - 1] + args.p_code;
        const snapshot_path = prints.get(code)?.snapshot_path;
        prints.delete(code);
        return response({found: true, storage_path: item.storage_path, snapshot_path});
      }
      return response({error: `unknown rpc ${name}`}, 404);
    }
    if (url.pathname.startsWith("/rest/v1/")) {
      const table = url.pathname.split("/").at(-1);
      if (table === "photobooth_effect_settings") {
        const selected = Number(url.searchParams.get("effect")?.slice(3));
        const rows = [...savedSettings.values()].filter(item => !selected || item.effect === selected);
        if (options.method === "PATCH" && rows.length) Object.assign(rows[0], JSON.parse(options.body));
        return response(rows);
      }
      if (table === "photobooth_generations" && options.method === "PATCH") {
        const id = url.searchParams.get("id").slice(3);
        const item = [...generations.values()].find((generation) => generation.id === id);
        if (!item || item.status !== "working") return response([]);
        Object.assign(item, JSON.parse(options.body));
        return response([item]);
      }
      if (table === "photobooth_generations" && url.searchParams.has("photobooth_uploads.deleted_at")) {
        assert.match(url.searchParams.get("select"), /!photobooth_generations_upload_id_fkey!inner/);
        const uploadCode = url.searchParams.get("upload_code").slice(3);
        const effect = Number(url.searchParams.get("effect").slice(3));
        const id = url.searchParams.get("id").slice(3);
        const item = generations.get(keyOf(uploadCode, effect));
        const upload = uploads.find(item => item.code === uploadCode && !item.deleted_at);
        return response(item?.id === id && item.status === "ready" && upload
          ? [{storage_path: item.storage_path, photobooth_uploads: {storage_path: upload.storage_path}}] : []);
      }
      const code = url.searchParams.get("code")?.replace(/^eq\./, "");
      const rows = table === "photobooth_uploads"
        ? uploads.filter((item) => !code || item.code === code).filter((item) => url.searchParams.get("deleted_at") !== "is.null" || !item.deleted_at)
        : table === "photobooth_generations"
          ? [...generations.values()].filter((item) =>
            (!url.searchParams.has("upload_code") || item.upload_code === url.searchParams.get("upload_code").replace(/^eq\./, "")) &&
            (!url.searchParams.has("effect") || item.effect === Number(url.searchParams.get("effect").replace(/^eq\./, ""))))
          : table === "photobooth_prints"
            ? [...prints.values()].filter((item) => !code || item.code === code)
            : null;
      return rows ? response(rows) : response({error: "missing relation"}, 404);
    }
    return response({error: `unhandled ${url.pathname}`}, 404);
  };

  try {
    const booth = await createRoleToken(env, "booth");
    const admin = await createRoleToken(env, "admin");
    let useOpenAI = false;
    const send = (path, role, options = {}) => handleRequest(new Request(
      `https://project.supabase.co/functions/v1/api${path}`,
      {
        ...options,
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Origin: "https://example.github.io",
          ...(role ? {Authorization: `Bearer ${role === "booth" ? booth.token : admin.token}`} : {}),
          ...options.headers,
        },
      },
    ), useOpenAI ? {...env, OPENAI_API_KEY: openAIKey, OPENAI_IMAGE_PROVIDER: "openai", OPENAI_STREAM_PREVIEWS: String(streamPreviews)} : env,
    (work) => background.push(work));
    const original = fixtureCrop();
    const snapshot = Uint8Array.of(255, 216, 255, 8, 255, 217);
    const uploaded = await send("/api/uploads", null, {method: "POST", headers: {"Content-Type": "image/jpeg"}, body: original});
    assert.equal(uploaded.status, 201);
    assert.deepEqual(await uploaded.json(), {code: "001", epoch});

    assert.equal((await send("/api/uploads/001", null)).status, 401);
    const originalResponse = await send("/api/uploads/001", "booth");
    assert.equal(originalResponse.status, 200);
    assert.deepEqual(new Uint8Array(await originalResponse.arrayBuffer()), original);
    assert.equal((await send("/api/prints", "booth")).status, 401);
    assert.equal((await send("/api/generations/A001", "admin", {method: "POST"})).status, 401);
    assert.equal((await send("/api/media/originals", "booth")).status, 401);

    const generate = () => send("/api/generations/A001", "booth", {method: "POST"});
    const first = await (await generate()).json();
    const second = await (await generate()).json();
    assert.equal(first.status, "pending");
    assert.ok(first.remainingMs > 28_000 && first.remainingMs <= 30_000);
    assert.equal(first.id, second.id);
    assert.equal(files.size, 2);
    assert.equal((await send(`/api/generations/A001?image=${first.id}`, "booth")).status, 409);

    generations.get(keyOf("001", 1)).ready_at = new Date(Date.now() - 1).toISOString();
    const ready = await (await generate()).json();
    assert.equal(ready.id, first.id);
    assert.equal(ready.status, "ready");
    const effect = await send(`/api/generations/A001?image=${ready.id}`, "booth");
    assert.deepEqual(new Uint8Array(await effect.arrayBuffer()), original);
    assert.deepEqual(
      await (await send("/api/media/originals", "admin")).json().then((items) => items.map((item) => item.code)),
      ["001"],
    );
    assert.deepEqual(
      await (await send("/api/media/effects", "admin")).json().then((items) => items.map((item) => [item.code, item.ready])),
      [["A001", true]],
    );
    const sharePath = `/api/generations/A001?share=${ready.id}`;
    assert.equal((await send(sharePath, null)).status, 401);
    assert.equal((await send(sharePath, "admin")).status, 401);
    assert.equal((await send("/api/generations/A001?share=wrong-id", "booth")).status, 409);
    const share = await send(sharePath, "booth");
    assert.equal(share.status, 200);
    assert.equal(share.headers.get("Cache-Control"), "no-store");
    const {token} = await share.json();
    assert.equal(token.split(".")[0], "A001");
    assert.ok(Number(token.split(".")[2]) - Math.floor(Date.now() / 1000) <= 900);
    const sharedPath = `/api/shared-photo/${token}`;
    for (const panel of ["original", "effect"]) {
      const guestPhoto = await send(sharedPath + "?panel=" + panel, null);
      assert.equal(guestPhoto.status, 200);
      assert.deepEqual(new Uint8Array(await guestPhoto.arrayBuffer()), original);
    }
    assert.equal((await send(sharedPath + "?panel=print", null)).status, 404);
    assert.equal((await send(sharedPath.replace("A001.", "B001.") + "?panel=effect", null)).status, 404);
    const now = Date.now;
    try {
      Date.now = () => now() + 901_000;
      assert.equal((await send(sharedPath + "?panel=original", null)).status, 404);
    } finally {
      Date.now = now;
    }

    const managedEffect = await send("/api/media/effects/A001", "admin");
    assert.deepEqual(new Uint8Array(await managedEffect.arrayBuffer()), original);
    assert.deepEqual(await (await send("/api/prints", "admin")).json(), []);

    uploads[0].uploaded_at = "2026-11-29T01:00:00.000Z";
    const confirmation = () => send("/api/prints/A001", "booth", {
      method: "POST",
      headers: {"Content-Type": "image/jpeg", "X-Generation-Id": ready.id},
      body: snapshot,
    });
    const [queued, duplicate] = await Promise.all([confirmation(), confirmation()]);
    assert.equal(queued.status, 200);
    assert.equal(duplicate.status, 200);
    const queue = await (await send("/api/prints", "admin")).json();
    assert.deepEqual(queue.map((item) => item.code), ["A001"]);
    assert.equal(queue[0].queuedAt, prints.get("A001").created_at);
    assert.ok(Date.parse(queue[0].queuedAt) > Date.parse(queue[0].uploadedAt));
    assert.equal(files.size, 3);

    const download = await send("/api/prints/A001?download=1", "admin");
    assert.equal(download.headers.get("Content-Disposition"), 'attachment; filename="A001.jpg"');
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), snapshot);
    const originalDownload = await send("/api/media/originals/001?download=1", "admin");
    assert.equal(originalDownload.headers.get("Content-Disposition"), 'attachment; filename="001.jpg"');
    assert.deepEqual(new Uint8Array(await originalDownload.arrayBuffer()), original);
    const manual = (code, role = "admin") => send("/api/media/effects/" + code, role, {
      method:"PUT", headers:{"Content-Type":"image/jpeg"}, body:snapshot,
    });
    assert.equal((await manual("B001", "booth")).status, 401);
    assert.equal((await manual("B999")).status, 404);
    const manualEffect = await (await manual("B001")).json();
    assert.equal(manualEffect.ready, true);
    const replacement = await (await manual("A001")).json();
    assert.notEqual(replacement.id, first.id);
    assert.deepEqual(await (await generate()).json(), {code:"A001", id:replacement.id, status:"ready", remainingMs:0});

    const settingsPath = "/api/admin/effect-settings";
    const saveSettings = (role, settings) => send(settingsPath + "/3", role, {
      method: "PUT", body: JSON.stringify(settings),
    });
    assert.equal((await send(settingsPath, null)).status, 401);
    assert.equal((await send(settingsPath, "booth")).status, 401);
    assert.equal((await saveSettings("booth", customSetting)).status, 401);
    const settings = await (await send(settingsPath, "admin")).json();
    assert.deepEqual(settings.effects.map(item => item.effect), [1, 2, 3]);
    assert.equal(settings.effects[2].model, "gpt-image-2.5-flare");
    assert.ok(settings.effects[2].prompt.includes("black-and-white"));
    assert.ok(settings.models.includes(customSetting.model));
    assert.deepEqual(settings.qualities, ["low", "medium", "high"]);
    assert.ok(settings.effects.every(effect => effect.quality === "low"));
    assert.equal((await saveSettings("admin", {...customSetting, quality: "max"})).status, 400);
    assert.equal((await saveSettings("admin", {...customSetting, model: "invalid"})).status, 400);
    assert.equal((await saveSettings("admin", {...customSetting, prompt: "  "})).status, 400);
    const saved = await saveSettings("admin", {...customSetting, prompt: " " + customSetting.prompt + " "});
    const updatedSetting = {...settings.effects[2], ...customSetting};
    assert.deepEqual(await saved.json(), updatedSetting);
    const updated = await (await send(settingsPath, "admin")).json();
    assert.deepEqual(updated.effects, [...settings.effects.slice(0, 2), updatedSetting]);
    useOpenAI = true;
    const startEffect = (code) => send(`/api/generations/${code}`, "booth", {method: "POST"});
    const checkEffect = (code) => send(`/api/generations/${code}`, "booth");
    assert.equal((await (await startEffect("B001")).json()).id, manualEffect.id);
    assert.equal(openAICalls.length, 0);
    const [pending, concurrent] = await Promise.all([startEffect("C001"), startEffect("C001")]);
    const job = await pending.json();
    assert.equal(job.indeterminate, true);
    assert.equal((await concurrent.json()).id, job.id);
    assert.equal((await (await checkEffect("C001")).json()).id, job.id);
    assert.equal(openAICalls.length, 1);
    assert.equal(leases.size, 1);
    openAICalls.shift()(response({data: [{b64_json: Buffer.from(snapshot).toString("base64")}]}));
    await background.shift();
    assert.equal(leases.size, 0);
    assert.equal((await (await checkEffect("C001")).json()).status, "ready");
    const generatedImage = await send(`/api/generations/C001?image=${job.id}`, "booth");
    assert.deepEqual(new Uint8Array(await generatedImage.arrayBuffer()), snapshot);
    assert.equal((await send("/api/media/effects/C001", "admin", {method: "DELETE"})).status, 204);
    assert.equal((await startEffect("C001")).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(openAICalls.length, 1);
    const log = [];
    const savedError = console.error;
    try {
      console.error = (...args) => log.push(args);
      openAICalls.shift()(response({error: {code: "billing_hard_limit_reached", message: `Key ${openAIKey}`}}, 400));
      await background.shift();
    } finally {
      console.error = savedError;
    }
    assert.equal(leases.size, 0);
    assert.equal(log[0][2].code, "billing_hard_limit_reached");
    assert.equal(JSON.stringify(log).includes(openAIKey), false);
    assert.equal((await checkEffect("C001")).status, 502);
    streamPreviews = true;
    const stream = await send("/api/generations/C001", "booth", {
      method: "POST", headers: {Accept: "application/x-ndjson"},
    });
    assert.match(stream.headers.get("Content-Type"), /application\/x-ndjson/);
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    const readEvent = async () => JSON.parse((await reader.read()).value);
    const pendingEvent = await readEvent();
    assert.equal(pendingEvent.type, "pending");
    assert.equal((await send(`/api/generations/C001?image=${pendingEvent.id}`, "booth")).status, 409);
    assert.equal(openAICalls.length, 1);
    const upstream = new TransformStream();
    const writer = upstream.writable.getWriter();
    openAICalls.shift()(new Response(upstream.readable, {headers: {"Content-Type": "text/event-stream"}}));
    const encoded = Buffer.from(snapshot).toString("base64");
    const write = chunk => writer.write(new TextEncoder().encode(chunk));
    for (let index = 0; index < 3; index++) {
      const partial = {partial_image_index: index, b64_json: encoded};
      await write("event: image_edit.partial_image\r");
      await write("\n");
      await write("data: " + JSON.stringify(partial) + "\r\n\r\n");
      assert.deepEqual(await readEvent(), {type: "preview", index, image: encoded});
    }
    const beforeFinal = await send("/api/prints/C001", "booth", {
      method: "POST", body: snapshot,
      headers: {"Content-Type":"image/jpeg", "X-Generation-Id":pendingEvent.id},
    });
    assert.equal(beforeFinal.status, 409);
    await write("data: " + JSON.stringify({type: "image_edit.completed", b64_json: encoded}) + "\n\n");
    assert.deepEqual(await readEvent(), {type: "ready", id: pendingEvent.id});
    await background.shift();
    assert.equal(leases.size, 0);
    assert.equal((await (await checkEffect("C001")).json()).status, "ready");
    assert.equal((await send("/api/media/effects/C001", "admin", {method:"DELETE"})).status, 204);
    streamPreviews = false;
    assert.equal((await manual("C001")).status, 200);
    assert.equal((await (await startEffect("C001")).json()).status, "ready");
    assert.equal(openAICalls.length, 0);
    useOpenAI = false;

    assert.equal((await confirmation()).status, 409);
    assert.deepEqual(new Uint8Array(await (await send("/api/prints/A001", "admin")).arrayBuffer()), snapshot);
    const status = await send("/api/prints/A001", "admin", {
      method: "PATCH",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({printed: true}),
    });
    assert.deepEqual(await status.json(), {printed: true});
    assert.equal((await (await send("/api/prints", "admin")).json())[0].printed, true);
    const oldSnapshot = prints.get("A001").snapshot_path;
    assert.ok(files.has(oldSnapshot));
    assert.equal((await send("/api/media/effects/A001", "admin", {method: "DELETE"})).status, 204);
    assert.equal(files.has(oldSnapshot), false);
    assert.equal((await send("/api/uploads/001", "booth")).status, 200);
    assert.equal((await send("/api/prints/A001", "admin")).status, 404);
    assert.equal((await send("/api/media/originals/001", "admin", {method: "DELETE"})).status, 204);
    assert.equal((await send("/api/uploads/001", "booth")).status, 404);
    assert.equal((await send("/api/prints/A001", "admin")).status, 404);
    const resetId = crypto.randomUUID();
    const reset = (role, confirmation = "RESET") => send("/api/admin/reset", role, {
      method: "POST", body: JSON.stringify({id: resetId, confirmation}),
    });
    assert.equal((await reset(null)).status, 401);
    assert.equal((await reset("booth")).status, 401);
    assert.equal((await reset("admin", "CANCEL")).status, 400);
    assert.equal(prints.size, 0);
    storageUnavailable = true;
    assert.equal((await reset("admin")).status, 503);
    assert.equal((await send("/api/uploads", null, {method:"POST", headers:{"Content-Type":"image/jpeg"}, body:original})).status, 409);
    storageUnavailable = false;
    assert.equal((await reset("admin")).status, 204);
    assert.equal(files.size, 0);
    assert.deepEqual(savedSettings.get(3), updatedSetting);
    assert.deepEqual(await (await send("/api/prints", "admin")).json(), []);
    const nextUpload = await send("/api/uploads", null, {method:"POST", headers:{"Content-Type":"image/jpeg"}, body:original});
    assert.deepEqual(await nextUpload.json(), {code:"001", epoch});
    assert.equal((await reset("admin")).status, 204);
    assert.equal(files.size, 1);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("cleanup honors definitive outcomes and preserves objects on uncertain RPC failures", async () => {
  const savedFetch = globalThis.fetch;
  const savedError = console.error;
  const logged = [];
  const files = new Map();
  const deleted = [];
  const calls = [];
  let mode = "";
  let candidate;
  const jsonResponse = (value, status = 200) =>
    new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});
  console.error = (...args) => logged.push(args);
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/storage/v1/object/photobooth-private" && options.method === "DELETE") {
      const path = JSON.parse(options.body).prefixes[0];
      deleted.push(path);
      if (mode === "delete-error" || mode === "generation-delete-error") return jsonResponse({message: "failed"}, 500);
      files.delete(path);
      return jsonResponse([]);
    }
    if (url.pathname.startsWith("/storage/v1/object/photobooth-private/") && options.method === "POST") {
      const path = decodeURIComponent(url.pathname.split("/").at(-1));
      files.set(path, new Uint8Array(options.body));
      if (mode === "generation-delete-error" || mode === "generation-fail-cleanup") {
        return jsonResponse({message: "failed"}, 500);
      }
      return jsonResponse({Key: path});
    }
    if (url.pathname.startsWith("/storage/v1/object/sign/") && options.method === "POST") {
      return jsonResponse({signedURL: "/object/sign/photobooth-private/original.jpg?token=test-token"});
    }
    if (url.pathname.startsWith("/storage/v1/object/sign/")) {
      return new Response(Uint8Array.of(255, 216, 1, 2, 255, 217));
    }
    if (url.pathname.startsWith("/rest/v1/rpc/")) {
      const name = url.pathname.split("/").at(-1);
      const args = JSON.parse(options.body);
      calls.push(name);
      if (name === "photobooth_begin_write") return jsonResponse(true);
      if (name === "photobooth_end_write") return jsonResponse(null);
      if (name === "photobooth_submit_upload") {
        candidate = args.p_storage_path;
        if (mode === "upload-limit" || mode === "delete-error") return jsonResponse({status: "exhausted"});
        if (mode === "upload-bad-request") return jsonResponse({message: "database error"}, 400);
        if (mode === "upload-committed-response-lost") throw new Error("response lost after commit");
      }
      if (name === "photobooth_confirm_print") {
        candidate = args.p_snapshot_path;
        if (mode === "print-committed-response-lost") throw new Error("response lost after commit");
        if (mode === "print-ineligible") return jsonResponse({found: false});
        if (mode === "print-duplicate") return jsonResponse({found: true, inserted: false});
      }
      if (name === "photobooth_delete_upload") {
        return jsonResponse({found: true, storage_path: "staff-deleted.jpg"});
      }
      if (name === "photobooth_claim_generation") {
        candidate = args.p_candidate_path;
        return jsonResponse({
          found: true, claimed: true, upload_storage_path: "original.jpg",
          generation: {id: args.p_candidate_id, storage_path: candidate, status: "working", claimed_at: new Date().toISOString()},
        });
      }
      if (name === "photobooth_complete_generation") throw new Error("response lost after commit");
      if (name === "photobooth_fail_generation") {
        if (mode === "generation-fail-cleanup") return jsonResponse({message: "failed"}, 500);
        return jsonResponse(true);
      }
      throw new Error(`unexpected RPC ${name}`);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const booth = (await createRoleToken(env, "booth")).token;
    const admin = (await createRoleToken(env, "admin")).token;
    const jpeg = fixtureCrop();
    const send = (path, role, options = {}) => handleRequest(new Request(
      `https://project.supabase.co/functions/v1/api${path}`,
      { ...options, headers: {apikey: env.SUPABASE_ANON_KEY, ...(role ? {Authorization: `Bearer ${role}`} : {}), ...options.headers} },
    ), env);
    const upload = () => send("/api/uploads", null, {method: "POST", headers: {"Content-Type": "image/jpeg"}, body: jpeg});
    const confirm = () => send("/api/prints/A001", booth, {
      method: "POST", headers: {"Content-Type": "image/jpeg", "X-Generation-Id": "00000000-0000-4000-8000-000000000001"}, body: jpeg,
    });

    mode = "upload-limit";
    assert.equal((await upload()).status, 409);
    assert.equal(files.has(candidate), false);
    assert.equal(deleted.at(-1), candidate);

    mode = "upload-bad-request";
    const badRequest = await upload();
    assert.equal(badRequest.status, 400);
    assert.doesNotMatch((await badRequest.json()).error, /上限/);
    assert.equal(files.has(candidate), true);

    mode = "upload-committed-response-lost";
    assert.equal((await upload()).status, 500);
    assert.equal(files.has(candidate), true);
    assert.ok(!deleted.includes(candidate));

    mode = "print-committed-response-lost";
    assert.equal((await confirm()).status, 500);
    assert.equal(files.has(candidate), true);
    assert.ok(!deleted.includes(candidate));

    mode = "print-ineligible";
    assert.equal((await confirm()).status, 409);
    assert.equal(files.has(candidate), false);

    mode = "print-duplicate";
    assert.equal((await confirm()).status, 200);
    assert.equal(files.has(candidate), false);

    mode = "generation-committed-response-lost";
    assert.equal((await send("/api/generations/A001", booth, {method: "POST"})).status, 500);
    assert.equal(files.has(candidate), true);
    assert.equal(calls.includes("photobooth_fail_generation"), false);

    mode = "generation-delete-error";
    assert.equal((await send("/api/generations/A001", booth, {method: "POST"})).status, 503);
    assert.ok(logged.some((entry) => entry[0] === "Storage cleanup failed for object" && entry[1] === candidate));
    assert.equal(files.has(candidate), true);

    mode = "generation-fail-cleanup";
    assert.equal((await send("/api/generations/A001", booth, {method: "POST"})).status, 503);
    assert.ok(logged.some((entry) => entry[0] === "Generation claim cleanup failed; retaining object"));
    assert.equal(files.has(candidate), true);

    mode = "delete-error";
    assert.equal((await upload()).status, 503);
    assert.equal(files.has(candidate), true);
    assert.equal((await send("/api/media/originals/001", admin, {method: "DELETE"})).status, 503);
    assert.ok(logged.some((entry) => entry[0] === "Storage cleanup failed for object" && entry[1] === "staff-deleted.jpg"));
  } finally {
    globalThis.fetch = savedFetch;
    console.error = savedError;
  }
});
