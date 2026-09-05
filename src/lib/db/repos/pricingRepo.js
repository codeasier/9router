import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import { lookupUserPricing, mergeCustomModelsIntoPricing } from "@/shared/utils/pricingEditor.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

let cache = { value: null, expiresAt: 0 };

function invalidate() {
  cache = { value: null, expiresAt: 0 };
}

export function invalidatePricingCache() {
  invalidate();
}

async function getUserPricing() {
  return await pricingKv.getAll();
}

async function providerAliasKeys(provider) {
  if (!provider) return [];
  const { PROVIDER_ID_TO_ALIAS } = await import("open-sse/config/providerModels.js");
  const keys = new Set();
  const alias = PROVIDER_ID_TO_ALIAS[provider];
  if (alias) keys.add(alias);
  for (const [id, mappedAlias] of Object.entries(PROVIDER_ID_TO_ALIAS)) {
    if (mappedAlias === provider) keys.add(id);
  }
  keys.delete(provider);
  return [...keys];
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING, getPricingForModel: resolveConst } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  const { getCustomModels } = await import("./aliasRepo.js");
  mergeCustomModelsIntoPricing(merged, await getCustomModels(), resolveConst);

  cache = { value: merged, expiresAt: now + CACHE_TTL_MS };
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  const altKeys = await providerAliasKeys(provider);
  const user = lookupUserPricing(userPricing, provider, model, altKeys);
  if (user) return user;
  const { getPricingForModel: resolveConst, PROVIDER_PRICING, isFreeModel } = await import("open-sse/providers/pricing.js");
  // A hand-written gateway price and a free namespace stay authoritative; next
  // comes the list price synced daily from models.dev, so a price change upstream
  // needs no code change; the static tables remain the fallback.
  if (provider && PROVIDER_PRICING[provider]?.[model]) return PROVIDER_PRICING[provider][model];
  if (!isFreeModel(model)) {
    const { getCatalogPricing } = await import("open-sse/providers/catalogOverride.js");
    const synced = getCatalogPricing(provider, model);
    if (synced) return synced;
  }
  return resolveConst(provider, model);
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidate();
  return {};
}
