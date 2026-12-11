import { aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { parseModel } from "open-sse/services/model.js";

export const COMBO_INPUT_CAPABILITIES = [
  { key: "vision", label: "Images" },
  { key: "pdf", label: "PDF / documents" },
  { key: "audioInput", label: "Audio" },
  { key: "videoInput", label: "Video" },
];

export const COMBO_FEATURE_CAPABILITIES = [
  { key: "tools", label: "Tool calling" },
  { key: "search", label: "Web search" },
  { key: "reasoning", label: "Reasoning" },
  { key: "thinkingCanDisable", label: "Can disable reasoning" },
  { key: "imageOutput", label: "Image output" },
  { key: "audioOutput", label: "Audio output" },
];

export const COMBO_THINKING_LEVELS = [
  "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "thinking",
];

// Public protocol names published by /v1/models. Keep the order stable: the
// first selected protocol is the automatic recommendation when none is chosen.
export const COMBO_PROTOCOLS = [
  { key: "openai-chat", label: "Chat Completions" },
  { key: "openai-responses", label: "Responses" },
  { key: "anthropic-messages", label: "Messages" },
  { key: "google-generate-content", label: "Gemini generateContent" },
];
const COMBO_PROTOCOL_KEYS = COMBO_PROTOCOLS.map(({ key }) => key);
const COMBO_PROTOCOL_KEY_SET = new Set(COMBO_PROTOCOL_KEYS);

const BOOLEAN_FIELDS = new Set([
  ...COMBO_INPUT_CAPABILITIES, ...COMBO_FEATURE_CAPABILITIES,
].map(({ key }) => key));
const LIMIT_FIELDS = new Set(["contextWindow", "maxOutput"]);
const PROTOCOL_META_FIELDS = new Set(["protocols", "recommendedProtocol"]);
// Explicit capability score override, published as top-level `capability_score`.
// Null/absent keeps the derived (member minimum) behaviour.
const SCORE_FIELD = "capabilityScore";

// A sparse override: absent/null fields inherit member metadata. Replacing this
// object with {} restores automatic aggregation without altering combo members.
export function normalizeComboCapabilities(value) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("capabilities must be an object or null");
  }
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!BOOLEAN_FIELDS.has(key) && !LIMIT_FIELDS.has(key) && key !== SCORE_FIELD && key !== "thinkingLevels" && !PROTOCOL_META_FIELDS.has(key)) {
      throw new Error(`Unknown combo capability: ${key}`);
    }
    if (entry == null) continue;
    if (key === "protocols") {
      if (!Array.isArray(entry) || entry.some((protocol) => typeof protocol !== "string" || !COMBO_PROTOCOL_KEY_SET.has(protocol))) {
        throw new Error(`protocols must contain only: ${COMBO_PROTOCOL_KEYS.join(", ")}`);
      }
      const selected = new Set(entry);
      if (selected.size > 0) result.protocols = COMBO_PROTOCOL_KEYS.filter((key) => selected.has(key));
    } else if (key === "recommendedProtocol") {
      if (typeof entry !== "string" || !COMBO_PROTOCOL_KEY_SET.has(entry)) {
        throw new Error(`recommendedProtocol must be one of: ${COMBO_PROTOCOL_KEYS.join(", ")}`);
      }
      result.recommendedProtocol = entry;
    } else if (BOOLEAN_FIELDS.has(key)) {
      if (typeof entry !== "boolean") throw new Error(`${key} must be a boolean`);
      result[key] = entry;
    } else if (LIMIT_FIELDS.has(key)) {
      if (!Number.isSafeInteger(entry) || entry <= 0) {
        throw new Error(`${key} must be a positive integer (tokens)`);
      }
      result[key] = entry;
    } else if (key === SCORE_FIELD) {
      if (!Number.isSafeInteger(entry) || entry < 0 || entry > 100) {
        throw new Error(`${key} must be an integer from 0 to 100`);
      }
      result[key] = entry;
    } else {
      if (!Array.isArray(entry) || entry.some((level) => !COMBO_THINKING_LEVELS.includes(level))) {
        throw new Error(`thinkingLevels must contain only: ${COMBO_THINKING_LEVELS.join(", ")}`);
      }
      result[key] = [...new Set(entry)];
    }
  }
  if (result.contextWindow && result.maxOutput > result.contextWindow) {
    throw new Error("maxOutput must not exceed contextWindow");
  }
  if (result.recommendedProtocol && !result.protocols?.includes(result.recommendedProtocol)) {
    throw new Error("recommendedProtocol must be one of protocols");
  }
  return result;
}

// Tolerant read for already-stored data: drop unknown entries and repair a
// recommendation that is not in the list. Empty/invalid input means "auto".
export function configuredComboProtocols(combo) {
  const list = combo?.capabilities?.protocols;
  if (!Array.isArray(list) || list.length === 0) return null;
  const selected = new Set(list.filter((protocol) => typeof protocol === "string" && COMBO_PROTOCOL_KEY_SET.has(protocol)));
  if (selected.size === 0) return null;
  const protocols = COMBO_PROTOCOL_KEYS.filter((key) => selected.has(key));
  const recommended = combo?.capabilities?.recommendedProtocol;
  return {
    protocols,
    recommended: protocols.includes(recommended) ? recommended : null,
  };
}

// Browser and API use the same merge. Resolve nested combos here so their manual
// overrides are included before the parent aggregates limits and modalities.
export function resolveComboCapabilities(combo, combos = [], resolveCaps = null, ancestors = []) {
  if (!combo || ancestors.length > 6 || ancestors.includes(combo.name)) return null;
  const path = [...ancestors, combo.name];
  const resolveMember = (id) => {
    const nested = !id.includes("/") && combos.find((entry) => entry.name === id);
    return nested
      ? resolveComboCapabilities(nested, combos, resolveCaps, path)
      : resolveCaps?.(id);
  };
  const inherited = aggregateComboCapabilities(combo.models, null, resolveMember);
  // Protocol metadata is published as top-level `protocols` /
  // `recommended_protocol`, not as nested model capabilities.
  const capabilityOverride = { ...(combo.capabilities || {}) };
  delete capabilityOverride.protocols;
  delete capabilityOverride.recommendedProtocol;
  // Published as top-level capability_score, not inside `capabilities`.
  delete capabilityOverride.capabilityScore;
  if (!inherited && Object.keys(capabilityOverride).length === 0) return null;

  const primary = combo.models?.[0];
  const nested = primary && !primary.includes("/") && combos.find((entry) => entry.name === primary);
  const parsed = parseModel(primary);
  const levels = nested
    ? resolveMember(primary)?.thinkingLevels
    : getThinkingLevels(parsed.provider, parsed.model);
  const caps = { ...inherited, ...(levels ? { thinkingLevels: levels } : {}), ...capabilityOverride };
  if (caps.reasoning === false) caps.thinkingLevels = [];
  else if (caps.thinkingCanDisable === false && caps.thinkingLevels) {
    caps.thinkingLevels = caps.thinkingLevels.filter((level) => level !== "none");
  }
  return caps;
}
