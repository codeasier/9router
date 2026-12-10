import { PROVIDERS } from "open-sse/config/providers.js";
import { getModelSupportedFormats, getModelType, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { resolveChatRouting } from "open-sse/services/modelOverrides.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { FREE_PROVIDERS } from "@/shared/constants/providers.js";

// Public protocol names are intentionally separate from the dashboard's
// protocol-override labels, which have different meanings and consumers.
const PROTOCOL_FORMATS = [
  ["openai-chat", FORMATS.OPENAI],
  ["openai-responses", FORMATS.OPENAI_RESPONSES],
  ["anthropic-messages", FORMATS.CLAUDE],
  ["google-generate-content", FORMATS.GEMINI],
];

export function modelProtocols(provider, model, settings, connections) {
  if (typeof provider !== "string" || typeof model !== "string" || !model.trim()) return null;
  const compatible = provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-");
  if (!PROVIDERS[provider] && !compatible) return null;

  const accounts = FREE_PROVIDERS[provider]?.noAuth ? [] :
    connections.filter((conn) => conn?.provider === provider && conn.isActive !== false);
  // A compatible node's API type is connection-specific; guessing it can
  // advertise a protocol that the selected account will translate.
  if (compatible && accounts.length === 0) return null;
  const credentials = accounts.length ? accounts : [null];
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const kind = getModelType(alias, model);
  if (kind && kind !== "llm" && kind !== "imageToText") return null;
  const supported = getModelSupportedFormats(alias, model);
  const protocols = PROTOCOL_FORMATS.filter(([, format]) => {
    if (supported && !supported.includes(format)) return false;
    return credentials.every((credential) =>
      resolveChatRouting({ provider, model, sourceFormat: format, credentials: credential, settings }).targetFormat === format
    );
  }).map(([name]) => name);
  return protocols.length ? protocols : null;
}

export function protocolFields(protocols, recommended = null) {
  if (!protocols?.length) return {};
  return {
    protocols,
    recommended_protocol: protocols.includes(recommended) ? recommended : protocols[0],
  };
}

// Reuse the actual model resolver for aliases, custom prefixes and nested
// combos. Any unknown seat, cycle or empty intersection makes the result unknown.
export async function comboProtocols(combo, combosByName, resolveModel, settings, connections, visiting = new Set()) {
  if (!combo || typeof combo.name !== "string" || visiting.has(combo.name)) return null;
  if (combo.kind && combo.kind !== "llm") return null;
  if (!Array.isArray(combo.models) || combo.models.length === 0) return null;
  visiting.add(combo.name);
  try {
    let common = null;
    for (const seat of combo.models) {
      if (typeof seat !== "string" || !seat.trim()) return null;
      let nested = combosByName.get(seat);
      let protocols;
      if (!nested) {
        let info;
        try { info = await resolveModel(seat); } catch { return null; }
        if (!info) return null;
        if (!info.provider) nested = combosByName.get(info.model);
        else protocols = modelProtocols(info.provider, info.model, settings, connections);
      }
      if (nested) protocols = await comboProtocols(nested, combosByName, resolveModel, settings, connections, visiting);
      if (!protocols?.length) return null;
      common = common ? common.filter((name) => protocols.includes(name)) : protocols;
      if (!common.length) return null;
    }
    return common;
  } finally {
    visiting.delete(combo.name);
  }
}
