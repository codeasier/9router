// Use the global symbol registry so every server bundle copy shares one set.
// Object identity never crosses HTTP. The label is for usage, not a credential.
const probes = (globalThis[Symbol.for("9router.modelProbes")] ??= new WeakSet());
export const PROBE_USAGE_KEY = "internal:dashboard-model-test";

export function isModelProbe(request) {
  return probes.has(request);
}

export function createModelProbe(url, init) {
  const request = new Request(url, init);
  probes.add(request);
  return request;
}
