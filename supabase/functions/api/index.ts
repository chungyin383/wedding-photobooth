import { handleRequest } from "./handler.js";

Deno.serve((request) => handleRequest(
  request,
  {...Deno.env.toObject(), OPENAI_IMAGE_PROVIDER: "openai"},
  (work: Promise<unknown>) => EdgeRuntime.waitUntil(work),
));
