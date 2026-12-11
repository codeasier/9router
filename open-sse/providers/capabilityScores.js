// Snapshot: 2026-12-11. SWE-bench Verified, mini-SWE-agent 2.0.0,
// 2026-02-17 bash-only runs (one attempt, mostly high effort):
// https://github.com/SWE-bench/experiments/tree/main/evaluation/verified
// Each score is the run's resolved percentage rounded to an integer. This is
// a limited coding-agent proxy, not a prediction for every harness or effort.
// Add only explicitly identified model IDs with comparable evidence; do not
// infer scores for newer models, moving aliases, or arbitrary name variants.
const SCORES = Object.freeze({
  "claude-opus-4-6": 76,
  "claude-opus-4-5": 77,
  "claude-sonnet-4-5-20250929": 71,
  "claude-haiku-4-5-20251001": 67,
  "glm-5": 73,
  "kimi-k2.5": 71,
  "minimax-m2.5": 76,
  "deepseek-v3.2": 70,
  "gpt-5.2": 73,
  "gemini-3-flash-preview": 76,
});

export function getCapabilityScore(modelId) {
  if (typeof modelId !== "string") return undefined;
  // A model ID may itself carry a vendor prefix, as in openrouter catalogs.
  const id = modelId.trim().toLowerCase().split("/").pop();
  return Object.hasOwn(SCORES, id) ? SCORES[id] : undefined;
}
