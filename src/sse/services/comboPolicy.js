import { getPolicyForApiKey, policyErrorResponse } from "./keyPolicy.js";

// Only '*' is a wildcard. Treat every regular-expression metacharacter literally.
function matchesComboPattern(name, pattern) {
  const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`, "i").test(name);
}

/**
 * Return a combo blacklist rejection, or null when this policy does not block it.
 * comboName is a canonical combo already resolved by the caller (search/fetch).
 * Without it, resolve only actual combos, including bare string alias chains.
 */
export async function checkComboPolicyResponse(apiKeyValue, requested, { comboName, comboModels } = {}) {
  if (!apiKeyValue) return null;
  const policy = await getPolicyForApiKey(apiKeyValue);
  if (!policy?.blockedCombos?.length) return null;

  if (comboName === "") return null; // caller resolved a provider, not a combo
  const { resolveComboTarget } = await import("./model.js");
  const visited = new Set();
  const pending = [{ requested, name: comboName, models: comboModels }];
  while (pending.length) {
    const candidate = pending.pop();
    let { name, models } = candidate;
    if (name == null) {
      const target = await resolveComboTarget(candidate.requested);
      if (!target) continue;
      ({ name, models } = target);
    }
    if (visited.has(name)) continue;
    visited.add(name);
    if (policy.blockedCombos.some((pattern) => matchesComboPattern(name, pattern))) {
      return policyErrorResponse({
        status: 403,
        code: "combo_blocked",
        message: `API key policy blocks combo "${name}"`,
      });
    }
    // Preflight the whole combo graph, including aliases, before any strategy
    // can dispatch its first member (especially parallel fusion panels).
    models ??= (await resolveComboTarget(name))?.models;
    for (const member of models || []) {
      if (typeof member === "string" && !member.includes("/")) pending.push({ requested: member });
    }
  }
  return null;
}
