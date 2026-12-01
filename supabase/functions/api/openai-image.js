const editUrl = "https://api.openai.com/v1/images/edits";

export const imageModels = [
  "gpt-image-2.5-flare",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-sunburst",
];

const styles = {
  1: "Render the photo as a hand-painted watercolor illustration on textured paper, with soft edges and warm colors.",
  2: "Render the photo as a colorful retro pop-art print with bold outlines, halftone shading, and a limited palette.",
  3: "Render the photo as an editorial black-and-white film photograph, with soft lighting, subtle grain, and rich tonal detail.",
};

const framing = " Preserve the number of people, their likenesses, poses, clothing, and framing. Keep the composition landscape, with the subjects away from the edges for a print crop. Do not add text or extra people.";

export function defaultEffectSettings(effect) {
  return {effect, model: imageModels[0], prompt: styles[effect] + framing};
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

export async function editPhoto(key, bytes, {model, prompt}) {
  if (!key) {
    throw new OpenAIImageError({code: "missing_api_key", message: "OPENAI_API_KEY is missing."});
  }
  const form = new FormData();
  form.set("model", model);
  form.set("image", new Blob([bytes], {type: "image/jpeg"}), "photo.jpg");
  form.set("prompt", prompt);
  form.set("size", "1536x1024");
  form.set("quality", "low");
  form.set("output_format", "jpeg");
  form.set("output_compression", "85");

  const signal = AbortSignal.timeout(95_000);
  try {
    const response = await fetch(editUrl, {
      method: "POST",
      headers: {Authorization: `Bearer ${key}`},
      body: form,
      redirect: "error",
      signal,
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body) return body;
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
