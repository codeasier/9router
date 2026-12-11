// Capability scores are integers from 0 to 100 for relative coding/agent
// capability — not price, speed, context window, protocol or availability.
//
// MEASURED: SWE-bench Verified resolved percentage, rounded, from the
// 2026-02-17 bash-only mini-SWE-agent 2.0.0 runs (one attempt, mostly high
// effort): https://github.com/SWE-bench/experiments/tree/main/evaluation/verified
// Add only explicitly identified model IDs with comparable evidence here.
//
// ESTIMATED: no same-harness Verified run exists. Each value normalizes the
// model's published late-2026 coding benchmarks onto the measured scale above
// (the benchmark is close to saturation: GLM-5.3 posted 95.4 under
// mini-SWE-agent, Gemini 3.8 Flash 80.0, DeepSeek V4.1 Flash ~79, GPT-5.6 Sol
// 96.2) and keeps the family/generation order when a model has no public
// number. Benchmarks disagree by harness and scaffold, so differences under
// ~5 points are noise. These are estimates: /v1/models marks them with
// `capability_score_estimated: true`, as it does for a custom model scored by
// name only (the gateway cannot verify which upstream model it points at).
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

const ESTIMATED_SCORES = Object.freeze({
  // Operator-calibrated on 2026-12-11 (was 95): the published Verified 95.4 /
  // DeepSWE 66.9 / FrontierSWE 78.1 spread overstates it for this gateway's
  // routing, so the frontier-tier placement is intentionally lowered.
  "glm-5.3": 83,
  // Operator-calibrated on 2026-12-11 (was 96): one point above GLM-5.3 as a
  // same-family generation step, not a measured delta.
  "glm-5.4": 84,
  // Flash tier (320B/18B): DeepSWE 63.4, Terminal-Bench 2.1 84.3. Sits above
  // Qwen 3.8 Flash and below Gemini 3.8 Flash, matching both of those suites.
  "glm-5.3-flash": 78,
  // Operator-calibrated on 2026-12-11 (was 93): Terminal-Bench 4.0 65.7 /
  // DeepSWE 75.5 / LiveBench coding 67.8 do not hold up against the
  // frontier-tier placement on this gateway.
  "kimi-k3.1-pro": 85,
  // Reported ~79 under mini-SWE-agent; DeepSWE 77-79, Terminal-Bench 2.1 90.6.
  "deepseek-v4.1-flash": 82,
  // FrontierCode 2.0 44.2, Terminal-Bench ~62.1, SWE-Atlas 55.1. GPT-5.6 Sol
  // measured 96.2 Verified, so the 6.2 flagship sits at the top of the scale.
  "gpt-6.2-astra": 96,
  // FrontierCode 2.0 43.8, a hair under Astra.
  "gpt-6.2-sol": 95,
  // Previous OpenAI flagship generation, below the 6.2 pair.
  "gpt-6.1-sol": 92,
  // GPT-6.0 flagship; Terminal-Bench ~58.2.
  "gpt-6-astra": 88,
  // Mid-tier: Terminal-Bench 4.0 50.3, coding-agent index ~48.
  "gpt-6.1-terra": 80,
  // Budget tier: Terminal-Bench 4.0 13.6-15.2, AA intelligence 27-37. Its 66.6
  // DeepSWE max-effort outlier does not lift it out of that tier.
  "gpt-6-luna": 72,
  // Workhorse: Terminal-Bench 4.1 57.0, SWE-sweep 13.5.
  "gemini-4-hydrogen": 87,
  // Verified 80.0 (third-party); SWE-bench Pro 61.6, DeepSWE 73.7.
  "gemini-3.8-flash": 80,
  // SWE-bench Pro 62.5, SWE-bench Multilingual 81.0, DeepSWE 58.7.
  "qwen3.8-flash": 77,
  // Operator-calibrated on 2026-12-11 (was 85): 2.74T MoE with SWE-Marathon
  // v1.2 44.0 / FrontierCode-AA 2.0 33.0, placed one point above Kimi K3.1 Pro.
  "minimax-m4": 86,
});

// Transport and reasoning variants share the base model's capability: a
// `-parallel` id changes tool-call plumbing, a `-high|-medium|-low|-xhigh` id
// pins reasoning effort, `[1m]` extends context. Only strip a suffix when the
// base id is actually scored, so family names that end in these words keep
// their own lookup.
const VARIANT_SUFFIXES = [/\[1m\]$/, /-(?:xhigh|high|medium|low)$/, /-parallel$/];

function scoredEntry(id) {
  if (Object.hasOwn(SCORES, id)) return { score: SCORES[id], estimated: false };
  if (Object.hasOwn(ESTIMATED_SCORES, id)) return { score: ESTIMATED_SCORES[id], estimated: true };
  return undefined;
}

export function getCapabilityScoreInfo(modelId) {
  if (typeof modelId !== "string") return undefined;
  // A model ID may itself carry a vendor prefix, as in openrouter catalogs.
  const id = modelId.trim().toLowerCase().split("/").pop();
  const exact = scoredEntry(id);
  if (exact) return exact;

  let base = id;
  for (const suffix of VARIANT_SUFFIXES) {
    if (!suffix.test(base)) continue;
    base = base.replace(suffix, "");
    const variant = scoredEntry(base);
    if (variant) return variant;
  }
  return undefined;
}

export function getCapabilityScore(modelId) {
  return getCapabilityScoreInfo(modelId)?.score;
}
