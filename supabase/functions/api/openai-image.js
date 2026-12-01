const editUrl = "https://api.openai.com/v1/images/edits";

export const imageModels = [
  "gpt-image-2.5-flare",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-sunburst",
];

export const imageQualities = ["low", "medium", "high"];
export const imageTimeoutMs = {low: 95_000, medium: 125_000, high: 125_000};

const styles = {
  1: "Render the photo as a hand-painted watercolor illustration on textured paper, with soft edges and warm colors.",
  2: "Render the photo as a colorful retro pop-art print with bold outlines, halftone shading, and a limited palette.",
  3: "Render the photo as an editorial black-and-white film photograph, with soft lighting, subtle grain, and rich tonal detail.",
};

const framing = " Preserve the number of people, their likenesses, poses, clothing, and framing. Keep the composition landscape, with the subjects away from the edges for a print crop. Do not add text or extra people.";

export function defaultEffectSettings(effect) {
  return {effect, model: imageModels[0], prompt: styles[effect] + framing, quality: "low"};
}

export class OpenAIImageError extends Error {
  constructor(details) {
    super("OpenAI image edit failed");
    this.details = details;
  }
}

function redact(value, key) {
  if (typeof value !== "string") return null;
  return value.replaceAll(key, "[redacted]").replace(/sk-[\w-]+/g, "[redacted]").slice(0, 1000);
}

function eventLabel(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : null;
}

async function readEditStream(response, key, onPreview, requestSettings) {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  const requestId = redact(response.headers.get("x-request-id"), key);
  const startedAt = Date.now();
  const frames = [];
  const maxFrameSize = 6 * 1024 * 1024;
  let frameCount = 0;
  let buffer = "";
  let eventName = "";
  let dataLines = [];
  let dataLength = 0;
  let completed = false;

  try {
    while (reader) {
      const {value, done} = await reader.read();
      if (done && !buffer.endsWith("\r")) break;
      // A CR at the end of a chunk may be the first half of a CRLF.
      buffer += done ? "\n" : value;
      const endings = /\r\n|\n|\r(?!$)/g;
      let offset = 0;
      for (const match of buffer.matchAll(endings)) {
        const line = buffer.slice(offset, match.index);
        offset = match.index + match[0].length;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).replace(/^ /, "");
        } else if (line.startsWith("data:") || line === "data") {
          const data = line.slice(5).replace(/^ /, "");
          dataLength += data.length + 1;
          if (dataLength > maxFrameSize) throw new OpenAIImageError({code: "image_event_too_large", requestId});
          dataLines.push(data);
        } else if (line === "") {
          if (!dataLines.length && !eventName) continue;
          const name = eventName;
          const data = dataLines.join("\n");
          eventName = "";
          dataLines = [];
          dataLength = 0;
          let payload;
          let invalidJson = false;
          if (data && data !== "[DONE]") {
            try {
              payload = JSON.parse(data);
            } catch {
              invalidJson = true;
            }
          }
          frameCount++;
          if (frames.length < 24) {
            frames.push({name: eventLabel(name), type: eventLabel(payload?.type), dataLength: data.length,
              invalidJson, elapsedMs: Date.now() - startedAt});
          }
          if (!payload || typeof payload !== "object") continue;

          // The event name is part of SSE framing. Some producers omit its JSON duplicate.
          const type = payload.type || name;
          if (type === "image_edit.completed") {
            completed = true;
            return {data: [payload]};
          }
          if (type === "image_edit.partial_image") onPreview(payload);
          if (type === "error" || payload.error) {
            const error = payload.error ?? payload;
            throw new OpenAIImageError({
              code: redact(error.code, key),
              message: redact(error.message, key),
              requestId,
            });
          }
        }
      }
      buffer = buffer.slice(offset);
      if (buffer.length > maxFrameSize) throw new OpenAIImageError({code: "image_event_too_large", requestId});
    }
    throw new OpenAIImageError({code: "incomplete_image_stream", requestId});
  } finally {
    console.info("OpenAI image edit stream trace", JSON.stringify({
      ...requestSettings, requestId, status: response.status, frameCount, frames, completed,
    }));
    if (reader) void reader.cancel().catch(() => {});
  }
}

export async function editPhoto(key, bytes, {model, prompt, quality = "low"}, onPreview) {
  if (!key) {
    throw new OpenAIImageError({code: "missing_api_key", message: "OPENAI_API_KEY is missing."});
  }
  const form = new FormData();
  form.set("model", model);
  form.set("image", new Blob([bytes], {type: "image/jpeg"}), "photo.jpg");
  form.set("prompt", prompt);
  form.set("size", "1536x1024");
  form.set("quality", quality);
  form.set("output_format", "jpeg");
  form.set("output_compression", "85");

  if (onPreview) {
    form.set("stream", "true");
    form.set("partial_images", "3");
  }
  const signal = AbortSignal.timeout(imageTimeoutMs[quality]);
  try {
    const response = await fetch(editUrl, {
      method: "POST",
      headers: {Authorization: `Bearer ${key}`},
      body: form,
      redirect: "error",
      signal,
    });
    if (response.ok && onPreview && response.headers.get("Content-Type")?.includes("text/event-stream")) {
      return await readEditStream(response, key, onPreview, {
        model: form.get("model"), stream: form.get("stream"), partialImages: form.get("partial_images"),
        quality: form.get("quality"), size: form.get("size"), format: form.get("output_format"),
      });
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body) {
      if (onPreview) console.info("OpenAI returned an image without an event stream", model, redact(response.headers.get("x-request-id"), key));
      return body;
    }
    throw new OpenAIImageError({
      status: response.status,
      type: redact(body?.error?.type, key),
      code: redact(body?.error?.code, key) ?? (response.ok ? "invalid_response" : null),
      message: redact(body?.error?.message, key),
      requestId: redact(response.headers.get("x-request-id"), key),
    });
  } catch (failure) {
    if (failure instanceof OpenAIImageError && !signal.aborted) throw failure;
    throw new OpenAIImageError({code: signal.aborted ? "timeout" : "network_error"});
  }
}
