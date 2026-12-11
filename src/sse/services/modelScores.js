import { PROVIDERS } from "open-sse/config/providers.js";
import { getModelType, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getCapabilityScoreInfo } from "open-sse/providers/capabilityScores.js";

export function customModelKey(provider, model) {
  return `${provider}/${model.trim().toLowerCase().split("/").pop()}`;
}

// A custom model keeps the ID the user declared, and the gateway cannot verify
// which upstream model it points at. Such an ID is still scored by name — a
// passthrough provider (empty published catalog) can only be reached this way —
// but the result is marked estimated instead of being suppressed.
export function modelScoreInfo(provider, model, customModels) {
  if (typeof provider !== "string" || typeof model !== "string" || !customModels) return undefined;
  const compatible = provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-");
  if (!PROVIDERS[provider] && !compatible) return undefined;
  const kind = getModelType(PROVIDER_ID_TO_ALIAS[provider] || provider, model);
  if (kind && kind !== "llm") return undefined;
  const score = getCapabilityScoreInfo(model);
  if (!score) return undefined;
  return {
    score: score.score,
    estimated: score.estimated || customModels.has(customModelKey(provider, model)),
  };
}

export function modelScore(provider, model, customModels) {
  return modelScoreInfo(provider, model, customModels)?.score;
}

// Follow the same resolver as chat and protocol metadata. A missing or cyclic
// member makes the worst-case score unknown, including inside nested combos.
// The reported estimate flag is the OR of every seat's flag: a worst-case
// number derived from any estimated seat is itself an estimate.
export async function comboScoreInfo(combo, combosByName, resolveModel, customModels, visiting = new Set()) {
  if (!combo || typeof combo.name !== "string" || visiting.has(combo.name) ||
      (combo.kind && combo.kind !== "llm") || !Array.isArray(combo.models) || !combo.models.length) return undefined;
  // An explicit combo property wins over the member minimum. It is declared by
  // the operator rather than measured, so it stays flagged as an estimate.
  // Stored data is re-validated here because the DB may predate the schema.
  const configured = combo.capabilities?.capabilityScore;
  if (Number.isInteger(configured) && configured >= 0 && configured <= 100) {
    return { score: configured, estimated: true };
  }
  visiting.add(combo.name);
  try {
    let minimum = Infinity;
    let estimated = false;
    for (const seat of combo.models) {
      if (typeof seat !== "string" || !seat.trim()) return undefined;
      let nested = combosByName.get(seat);
      let info;
      if (!nested) {
        let resolved;
        try { resolved = await resolveModel(seat); } catch { return undefined; }
        if (!resolved) return undefined;
        if (!resolved.provider) nested = combosByName.get(resolved.model);
        else info = modelScoreInfo(resolved.provider, resolved.model, customModels);
      }
      if (nested) info = await comboScoreInfo(nested, combosByName, resolveModel, customModels, visiting);
      if (!info || !Number.isInteger(info.score)) return undefined;
      estimated = estimated || info.estimated;
      minimum = Math.min(minimum, info.score);
    }
    return { score: minimum, estimated };
  } finally {
    visiting.delete(combo.name);
  }
}

export async function comboScore(combo, combosByName, resolveModel, customModels, visiting = new Set()) {
  return (await comboScoreInfo(combo, combosByName, resolveModel, customModels, visiting))?.score;
}
