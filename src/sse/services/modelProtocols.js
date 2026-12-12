import { PROVIDERS } from "open-sse/config/providers.js";
import { getModelMeta, getModelSupportedFormats, getModelType, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { canTranslateRoundTrip } from "open-sse/translator/index.js";
import { customModelKey } from "./modelScores.js";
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
  return modelProtocolFields(provider, model, { settings, connections })?.protocols ?? null;
}

export function modelProtocolFields(provider, model, { settings, connections, customModelKeys }) {
  if (typeof provider !== "string" || typeof model !== "string" || !model.trim()) return null;
  const compatible = provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-");
  if (!PROVIDERS[provider] && !compatible) return null;

  const noAuth = FREE_PROVIDERS[provider]?.noAuth;
  const accounts = noAuth ? [] :
    connections.filter((conn) => conn?.provider === provider && conn.isActive !== false);
  // A compatible node's API type is connection-specific; guessing it can
  // advertise a protocol that the selected account will translate.
  if (compatible && accounts.length === 0) return { accepted_protocols: [] };
  const credentials = accounts.length ? accounts : [null];
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const kind = getModelType(alias, model);
  if (kind && kind !== "llm" && kind !== "imageToText") return null;
  const supported = getModelSupportedFormats(alias, model);
  const known = compatible || getModelMeta(alias, model) || customModelKeys?.has(customModelKey(provider, model));
  const protocols = [];
  const accepted = [];
  for (const [name, format] of PROTOCOL_FORMATS) {
    const targets = credentials.map((credential) =>
      resolveChatRouting({ provider, model, sourceFormat: format, credentials: credential, settings }).targetFormat
    );
    if ((!supported || supported.includes(format)) && targets.every((target) => target === format)) protocols.push(name);
    if ((noAuth || accounts.length) && targets.every((target) =>
      target && (!supported || supported.includes(target)) && canTranslateRoundTrip(format, target)
    )) accepted.push(name);
  }
  return { ...protocolFields(protocols), ...(known && { accepted_protocols: accepted }) };
}

export function protocolFields(protocols, recommended = null) {
  if (!protocols?.length) return {};
  return {
    protocols,
    recommended_protocol: protocols.includes(recommended) ? recommended : protocols[0],
  };
}

// Reuse the actual model resolver for aliases, custom prefixes and nested
// combos. Native and accepted intersections are independent.
export async function comboProtocols(combo, combosByName, resolveModel, settings, connections) {
  return (await comboProtocolFields(combo, combosByName, resolveModel, { settings, connections }))?.protocols ?? null;
}

function intersect(left, right) {
  return left && right ? left.filter((name) => right.includes(name)) : undefined;
}

export async function comboProtocolFields(combo, combosByName, resolveModel, context, visiting = new Set()) {
  if (!combo || typeof combo.name !== "string" || visiting.has(combo.name)) return null;
  if (combo.kind && combo.kind !== "llm") return null;
  if (!Array.isArray(combo.models) || combo.models.length === 0) return null;
  visiting.add(combo.name);
  try {
    let common = null;
    for (const seat of combo.models) {
      if (typeof seat !== "string" || !seat.trim()) return null;
      let nested = combosByName.get(seat);
      let fields;
      if (!nested) {
        let info;
        try { info = await resolveModel(seat); } catch { return null; }
        if (!info) return null;
        if (!info.provider) nested = combosByName.get(info.model);
        else fields = modelProtocolFields(info.provider, info.model, context);
      }
      if (nested) fields = await comboProtocolFields(nested, combosByName, resolveModel, context, visiting);
      if (!fields) return null;
      common = common ? {
        protocols: intersect(common.protocols, fields.protocols),
        accepted_protocols: intersect(common.accepted_protocols, fields.accepted_protocols),
      } : fields;
    }
    return { ...protocolFields(common.protocols), ...(common.accepted_protocols && { accepted_protocols: common.accepted_protocols }) };
  } finally {
    visiting.delete(combo.name);
  }
}
