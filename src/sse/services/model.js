// Re-export from open-sse with localDb integration
import { getModelAliases, getComboByName, getProviderNodes, getProviderConnections } from "@/lib/localDb";
import { parseModel as parseModelCore, resolveModelAliasFromMap, getModelInfoCore } from "open-sse/services/model.js";
import REGISTRY from "open-sse/providers/registry/index.js";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

/**
 * Resolve model alias from localDb
 */
export async function resolveModelAlias(alias) {
  const aliases = await getModelAliases();
  return resolveModelAliasFromMap(alias, aliases);
}

/**
 * Get full model info (parse or resolve)
 */
export async function getModelInfo(modelStr) {
  const parsed = parseModel(modelStr);

  if (!parsed.isAlias) {
    // Provider-node prefixes are user-defined. They must not override built-in
    // provider ids/aliases such as `cf`, `cloudflare-ai`, `openai`, or `hf`.
    if (!RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
      const openaiNodes = await getProviderNodes({ type: "openai-compatible" });
      const matchedOpenAI = openaiNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedOpenAI) {
        return { provider: matchedOpenAI.id, model: parsed.model };
      }

      const anthropicNodes = await getProviderNodes({ type: "anthropic-compatible" });
      const matchedAnthropic = anthropicNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedAnthropic) {
        return { provider: matchedAnthropic.id, model: parsed.model };
      }

      const embeddingNodes = await getProviderNodes({ type: "custom-embedding" });
      const matchedEmbedding = embeddingNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedEmbedding) {
        return { provider: matchedEmbedding.id, model: parsed.model };
      }
    }
    return {
      provider: parsed.provider,
      model: parsed.model
    };
  }

  // Share one alias snapshot between combo lookup and ordinary model aliases.
  let aliases;
  const loadAliases = async () => (aliases ??= await getModelAliases());
  const combo = await resolveComboTargetWithAliases(parsed.model, loadAliases);
  if (combo) {
    // Return null provider to signal this should be handled as combo
    // The caller (handleChat) will detect this and handle it as combo
    return { provider: null, model: combo.name };
  }

  return fallbackToClaudeOAuth(await getModelInfoCore(modelStr, loadAliases));
}

/**
 * Resolve an exact combo name or a chain of bare string aliases to a combo.
 * Provider/model strings and legacy { provider, model } aliases are not combos.
 * @returns {Promise<{name: string, models: string[]}|null>}
 * @throws {Error} With code model_alias_cycle on cycles; never infer an upstream.
 */
export async function resolveComboTarget(modelStr) {
  // Read the alias getter only if needed, preserving combo-only DB mocks.
  return resolveComboTargetWithAliases(modelStr, () => getModelAliases());
}

async function resolveComboTargetWithAliases(modelStr, loadAliases) {
  if (typeof modelStr !== "string" || !modelStr || modelStr.includes("/")) return null;

  const seen = new Set();
  let target = modelStr;
  let aliases;
  while (typeof target === "string" && target && !target.includes("/")) {
    if (seen.has(target)) {
      const error = new Error(`Model alias cycle detected for "${modelStr}"`);
      error.code = "model_alias_cycle";
      throw error;
    }
    seen.add(target);

    // Combo-first at every hop, using the repository's case-sensitive lookup.
    const combo = await getComboByName(target);
    if (combo) return { name: combo.name, models: combo.models || [] };

    aliases ??= await loadAliases();
    target = aliases && Object.hasOwn(aliases, target) ? aliases[target] : null;
  }
  return null;
}

/**
 * Check if model is a combo and get models list
 * @returns {Promise<string[]|null>} Array of models or null if not a combo
 */
export async function getComboModels(modelStr) {
  const combo = await resolveComboTarget(modelStr);
  return combo?.models?.length > 0 ? combo.models : null;
}

// A bare `claude-*` id infers provider "anthropic" (API key). When no anthropic
// connection is active but a Claude OAuth connection is, use "claude" instead of
// failing with "No active credentials for provider: anthropic" (same idea as the
// Codex-only gpt-* rules in open-sse/services/model.js).
async function fallbackToClaudeOAuth(info) {
  if (info?.provider !== "anthropic") return info;
  const hasActive = async (provider) =>
    (await getProviderConnections({ provider, isActive: true })).length > 0;
  if (await hasActive("anthropic")) return info;
  if (!(await hasActive("claude"))) return info;
  return { ...info, provider: "claude" };
}
