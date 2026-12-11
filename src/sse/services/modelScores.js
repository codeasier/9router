import { PROVIDERS } from "open-sse/config/providers.js";
import { getModelType, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getCapabilityScore } from "open-sse/providers/capabilityScores.js";

export function customModelKey(provider, model) {
  return `${provider}/${model.trim().toLowerCase().split("/").pop()}`;
}

export function modelScore(provider, model, customModels) {
  if (typeof provider !== "string" || typeof model !== "string" || !customModels) return undefined;
  const compatible = provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-");
  if (!PROVIDERS[provider] && !compatible) return undefined;
  if (customModels.has(customModelKey(provider, model))) return undefined;
  const kind = getModelType(PROVIDER_ID_TO_ALIAS[provider] || provider, model);
  if (kind && kind !== "llm") return undefined;
  return getCapabilityScore(model);
}

// Follow the same resolver as chat and protocol metadata. A missing or cyclic
// member makes the worst-case score unknown, including inside nested combos.
export async function comboScore(combo, combosByName, resolveModel, customModels, visiting = new Set()) {
  if (!combo || typeof combo.name !== "string" || visiting.has(combo.name) ||
      (combo.kind && combo.kind !== "llm") || !Array.isArray(combo.models) || !combo.models.length) return undefined;
  visiting.add(combo.name);
  try {
    let minimum = Infinity;
    for (const seat of combo.models) {
      if (typeof seat !== "string" || !seat.trim()) return undefined;
      let nested = combosByName.get(seat);
      let score;
      if (!nested) {
        let info;
        try { info = await resolveModel(seat); } catch { return undefined; }
        if (!info) return undefined;
        if (!info.provider) nested = combosByName.get(info.model);
        else score = modelScore(info.provider, info.model, customModels);
      }
      if (nested) score = await comboScore(nested, combosByName, resolveModel, customModels, visiting);
      if (!Number.isInteger(score)) return undefined;
      minimum = Math.min(minimum, score);
    }
    return minimum;
  } finally {
    visiting.delete(combo.name);
  }
}
