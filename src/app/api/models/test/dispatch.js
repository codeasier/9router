import { createModelProbe } from "@/sse/services/modelProbe.js";

const routes = {
  "/api/v1/chat/completions": () => import("@/app/api/v1/chat/completions/route.js"),
  "/api/v1/embeddings": () => import("@/app/api/v1/embeddings/route.js"),
  "/api/v1/images/generations": () => import("@/app/api/v1/images/generations/route.js"),
  "/api/v1/audio/transcriptions": () => import("@/app/api/v1/audio/transcriptions/route.js"),
  "/api/v1/systemone": () => import("@/app/api/v1/systemone/route.js"),
};

export async function dispatchProbe(url, init) {
  const request = createModelProbe(url, init);
  const { signal } = request;
  const { POST } = await routes[new URL(url).pathname]();
  signal.throwIfAborted();
  // Keep the caller's deadline even for handlers that don't observe aborts.
  let abort;
  const timeout = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([POST(request), timeout]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
