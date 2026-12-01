import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the policy engine, model/alias resolver, key-access gate and combo
// fallback real. All persistence, credential and upstream boundaries are fixtures.
const fx = vi.hoisted(() => ({ record: null, combos: [], aliases: {}, settings: {} }));
const db = vi.hoisted(() => ({
  getApiKeyByKey: vi.fn(), getCombos: vi.fn(), getComboByName: vi.fn(),
  getModelAliases: vi.fn(), getSettings: vi.fn(),
  getProviderNodes: vi.fn(), getProviderConnections: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(), markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(), isValidApiKey: vi.fn(),
}));
const upstream = vi.hoisted(() => ({ image: vi.fn(), tts: vi.fn(), search: vi.fn(), fetch: vi.fn() }));
const usage = vi.hoisted(() => ({ saveRequestUsage: vi.fn() }));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: db.getApiKeyByKey }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: db.getCombos }));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected real database access in non-chat policy tests"); },
}));
vi.mock("@/lib/usageDb.js", () => usage);
vi.mock("@/sse/services/auth.js", () => ({
  ...auth,
  extractApiKey: (request) => request.headers.get("authorization")?.replace(/^Bearer /, "") || null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), maskKey: vi.fn(),
}));
vi.mock("@/shared/utils/ssrfGuard.js", () => ({ assertPublicUrlResolved: vi.fn() }));
vi.mock("open-sse/handlers/imageGenerationCore.js", () => ({ handleImageGenerationCore: upstream.image }));
vi.mock("open-sse/handlers/imageProviders/index.js", () => ({ getImageAdapter: () => null }));
vi.mock("open-sse/handlers/ttsCore.js", () => ({ handleTtsCore: upstream.tts }));
vi.mock("open-sse/handlers/search/index.js", () => ({ handleSearchCore: upstream.search }));
vi.mock("open-sse/handlers/fetch/index.js", () => ({ handleFetchCore: upstream.fetch }));
vi.mock("open-sse/services/combo.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleComboChat: vi.fn(actual.handleComboChat),
    getComboModelsFromData: vi.fn(actual.getComboModelsFromData),
  };
});

import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleImageEdit } from "@/sse/handlers/imageEdit.js";
import { handleTts } from "@/sse/handlers/tts.js";
import { handleSearch } from "@/sse/handlers/search.js";
import { handleFetch } from "@/sse/handlers/fetch.js";
import { handleComboChat, getComboModelsFromData, resetComboRotation } from "open-sse/services/combo.js";
import { _resetKeyPolicyState, _setBudgetQuery, checkBudget, normalizePolicy } from "@/sse/services/keyPolicy.js";

const KEY = "sk-non-chat-policy-fixture";
const budget = (provider, limitUsd) => ({ provider, limitUsd, period: "day" });
let querySpent;

function jsonRequest(path, body, key = KEY) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  });
}

function editRequest(model, key = KEY) {
  const form = new FormData();
  form.set("model", model);
  form.set("prompt", "fixture edit");
  form.set("image", new File([new Uint8Array([1, 2, 3])], "fixture.png", { type: "image/png" }));
  return new Request("http://localhost/v1/images/edits", {
    method: "POST", headers: key ? { Authorization: `Bearer ${key}` } : {}, body: form,
  });
}

const endpoints = [
  {
    name: "image generation", core: upstream.image, provider: "openai", model: "openai/dall-e-3",
    next: "openai/gpt-image-1", noAuthProvider: "sdwebui", noAuthModel: "sdwebui/sdxl-base-1.0", image: true,
    call: (model, key) => handleImageGeneration(jsonRequest("/v1/images/generations", { model, prompt: "fixture image" }, key)),
  },
  {
    name: "image edits", core: upstream.image, provider: "openai", model: "openai/gpt-image-1",
    next: "openai/dall-e-3", noAuthProvider: "sdwebui", noAuthModel: "sdwebui/sdxl-base-1.0", image: true,
    call: (model, key) => handleImageEdit(editRequest(model, key)),
  },
  {
    name: "TTS", core: upstream.tts, provider: "openai", model: "openai/tts-1",
    next: "openai/tts-1-hd", noAuthProvider: "edge-tts", noAuthModel: "edge-tts/en-US-AriaNeural",
    call: (model, key) => handleTts(jsonRequest("/v1/audio/speech", { model, input: "fixture speech" }, key)),
  },
  {
    name: "search", core: upstream.search, provider: "tavily", model: "tavily", next: "searxng",
    noAuthProvider: "searxng", noAuthModel: "searxng", providerTarget: true,
    call: (model, key) => handleSearch(jsonRequest("/v1/search", { model, query: "fixture query" }, key)),
  },
  {
    name: "fetch", core: upstream.fetch, provider: "jina-reader", model: "jina-reader", next: "tavily", providerTarget: true,
    call: (model, key) => handleFetch(jsonRequest("/v1/web/fetch", { model, url: "https://example.com/fixture" }, key)),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  _resetKeyPolicyState();
  resetComboRotation();
  querySpent = vi.fn(async () => 0);
  _setBudgetQuery(querySpent);
  fx.record = { id: "fixture-key", policy: null };
  fx.aliases = { quick: "nextAlias", nextAlias: "Main" };
  fx.combos = [];
  fx.settings = { requireApiKey: true, comboStrategy: "fallback" };
  db.getApiKeyByKey.mockImplementation(async (key) => key === KEY ? fx.record : null);
  db.getCombos.mockImplementation(async () => fx.combos);
  db.getComboByName.mockImplementation(async (name) => fx.combos.find((combo) => combo.name === name) || null);
  db.getModelAliases.mockImplementation(async () => fx.aliases);
  db.getSettings.mockImplementation(async () => fx.settings);
  db.getProviderNodes.mockResolvedValue([]);
  db.getProviderConnections.mockResolvedValue([]);
  auth.isValidApiKey.mockResolvedValue(true);
  auth.getProviderCredentials.mockImplementation(async () => ({
    connectionId: "fixture-connection", connectionName: "fixture", apiKey: "fixture-upstream-key",
  }));
  auth.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  usage.saveRequestUsage.mockResolvedValue(true);
  upstream.image.mockImplementation(async () => ({ success: true, response: Response.json({ data: [{ b64_json: "fixture" }] }) }));
  upstream.tts.mockImplementation(async () => ({ success: true, response: new Response("fixture audio") }));
  upstream.search.mockImplementation(async ({ body }) => ({
    success: true, data: { provider: body.provider }, response: Response.json({ results: [{ title: "fixture" }] }),
  }));
  upstream.fetch.mockImplementation(async ({ provider }) => ({ success: true, data: { provider, content: { text: "fixture" } } }));
});

afterEach(() => {
  _resetKeyPolicyState();
  _setBudgetQuery(null);
  vi.unstubAllGlobals();
});

function setupCombos(endpoint) {
  fx.combos = [
    { name: "Main", models: [endpoint.model, endpoint.next] },
    { name: "Allowed", models: [endpoint.model, endpoint.next] },
    // The harmless first member must not run before a nested blocked combo.
    { name: "Outer", models: [endpoint.model, "quick"] },
  ];
}

async function expectDenied(response, code) {
  expect(response.status).toBe(403);
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({ error: { code, type: "invalid_request_error" } });
  expect(auth.getProviderCredentials).not.toHaveBeenCalled();
  for (const core of Object.values(upstream)) expect(core).not.toHaveBeenCalled();
}

describe.each(endpoints)("$name combo policy", (endpoint) => {
  beforeEach(() => setupCombos(endpoint));

  it.each([
    ["case-insensitive exact name", "Main", "mAIN"],
    ["case-insensitive wildcard", "Main", "m*IN"],
    ["all combos wildcard", "Main", "*"],
    ["bare alias chain", "quick", "Ma*"],
  ])("rejects %s before combo dispatch or credentials", async (_label, target, pattern) => {
    fx.record.policy = { blockedCombos: [pattern] };
    await expectDenied(await endpoint.call(target), "combo_blocked");
    expect(handleComboChat).not.toHaveBeenCalled();
    expect(getComboModelsFromData).not.toHaveBeenCalled();
  });

  it("rejects a blocked nested combo before any outer member", async () => {
    fx.record.policy = { blockedCombos: ["m*"] };
    await expectDenied(await endpoint.call("Outer"), "combo_blocked");
    expect(handleComboChat).not.toHaveBeenCalled();
  });

  it.each(["Allowed", "quick"])("executes allowed combo %s", async (target) => {
    fx.record.policy = { blockedCombos: ["Unrelated*"] };
    const response = await endpoint.call(target);
    expect(response.status).toBe(200);
    await response.text();
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(endpoint.core).toHaveBeenCalledTimes(1);
  });

  it("matches the canonical combo name rather than its alias spelling", async () => {
    fx.record.policy = { blockedCombos: ["quick", "nextAlias"] };
    const response = await endpoint.call("quick");
    expect(response.status).toBe(200);
    await response.text();
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(endpoint.core).toHaveBeenCalledTimes(1);
  });

  it("does not blacklist a provider/model just because all combos are blocked", async () => {
    fx.record.policy = { blockedCombos: ["*"] };
    const response = await endpoint.call(endpoint.model);
    expect(response.status).toBe(200);
    await response.text();
    expect(handleComboChat).not.toHaveBeenCalled();
    expect(endpoint.core).toHaveBeenCalledTimes(1);
  });

  it("preserves allowed combo fallback to the next member", async () => {
    fx.record.policy = { blockedCombos: ["Unrelated*"] };
    endpoint.core.mockResolvedValueOnce({
      success: false, status: 502, error: "fixture failure",
      response: Response.json({ error: { message: "fixture failure" } }, { status: 502 }),
    });
    const response = await endpoint.call("Allowed");
    expect(response.status).toBe(200);
    await response.text();
    expect(endpoint.core).toHaveBeenCalledTimes(2);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
  });

  it("keeps provider allowlisting active for combo members", async () => {
    fx.record.policy = { providerAccess: "allowlist", budgets: [] };
    const response = await endpoint.call("Allowed");
    expect(response.status).toBe(403);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(endpoint.core).not.toHaveBeenCalled();
    expect(auth.getProviderCredentials).not.toHaveBeenCalled();
    await response.text();
  });

  const targets = [
    ["credentialed", endpoint.provider, endpoint.model],
    ...(endpoint.noAuthModel ? [["no-auth", endpoint.noAuthProvider, endpoint.noAuthModel]] : []),
  ];
  describe.each(targets)("%s provider authorization", (_kind, provider, target) => {
    it.each([
      ["empty allowlist", [], false],
      ["explicit zero", [budget(provider, 0)], false],
      ["positive provider", [budget(provider, 5)], true],
      ["positive wildcard", [budget("*", 5)], true],
      ["zero overrides wildcard", [budget("*", 5), budget(provider, 0)], false],
      ["zero wildcard", [budget("*", 0)], false],
    ])("enforces %s before upstream", async (_label, budgets, allowed) => {
      fx.record.policy = { providerAccess: "allowlist", budgets };
      const response = await endpoint.call(target);
      if (!allowed) {
        await expectDenied(response, "provider_not_allowed");
      } else {
        expect(response.status).toBe(200);
        await response.text();
        expect(endpoint.core).toHaveBeenCalledTimes(1);
        if (_kind === "no-auth") expect(auth.getProviderCredentials).not.toHaveBeenCalled();
      }
    });

    it("blocks the provider explicitly in legacy unlimited mode", async () => {
      fx.record.policy = { blockedProviders: [provider] };
      await expectDenied(await endpoint.call(target), "provider_blocked");
      expect(handleComboChat).not.toHaveBeenCalled();
    });

    it("blocks a wildcard provider pattern before upstream", async () => {
      fx.record.policy = { blockedProviders: ["*"] };
      await expectDenied(await endpoint.call(target), "provider_blocked");
    });

    it.each([undefined, "unlimited"])("preserves legacy %s access with nonpositive budgets", async (providerAccess) => {
      fx.record.policy = { providerAccess, budgets: [budget(provider, 0), budget("*", 0)] };
      const response = await endpoint.call(target);
      expect(response.status).toBe(200);
      await response.text();
      expect(endpoint.core).toHaveBeenCalledTimes(1);
      expect(querySpent).not.toHaveBeenCalled();
    });
  });
});

describe.each(endpoints.filter((endpoint) => endpoint.image))("$name spend exemption", (endpoint) => {
  it.each(["credentialed", "no-auth"])("authorizes %s despite exhausted spend and an open breaker", async (kind) => {
    const provider = kind === "no-auth" ? endpoint.noAuthProvider : endpoint.provider;
    const target = kind === "no-auth" ? endpoint.noAuthModel : endpoint.model;
    fx.record.policy = { providerAccess: "allowlist", budgets: [budget(provider, 1), budget("*", 1)] };
    querySpent.mockResolvedValue(100);
    expect((await checkBudget(KEY, normalizePolicy(fx.record.policy), provider)).ok).toBe(false);
    querySpent.mockClear();
    const response = await endpoint.call(target);
    expect(response.status).toBe(200);
    await response.text();
    expect(endpoint.core).toHaveBeenCalledTimes(1);
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("checks the canonical provider from a provider alias", async () => {
    fx.record.policy = { providerAccess: "allowlist", budgets: [budget("codex", 5)] };
    const response = await endpoint.call("cx/gpt-5.5-image");
    expect(response.status).toBe(200);
    expect(upstream.image).toHaveBeenCalledWith(expect.objectContaining({
      modelInfo: { provider: "codex", model: "gpt-5.5-image" },
    }));
    await response.text();
  });
});

describe.each(endpoints.filter((endpoint) => endpoint.providerTarget))("$name provider-as-model resolution", (endpoint) => {
  it("uses canonical combo settings for alias chains", async () => {
    setupCombos(endpoint);
    fx.settings.comboStrategies = { Main: { fallbackStrategy: "round-robin" } };
    const response = await endpoint.call("quick");
    expect(response.status).toBe(200);
    await response.text();
    expect(handleComboChat).toHaveBeenCalledWith(expect.objectContaining({ comboName: "Main", comboStrategy: "round-robin" }));
  });

  it("does not resolve known providers through model aliases", async () => {
    setupCombos(endpoint);
    fx.aliases[endpoint.provider] = "Main";
    fx.record.policy = { blockedCombos: ["*"] };
    const response = await endpoint.call(endpoint.model);
    expect(response.status).toBe(200);
    await response.text();
    expect(db.getModelAliases).not.toHaveBeenCalled();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(handleComboChat).not.toHaveBeenCalled();
  });

  it("does not read aliases for provider/model-shaped invalid inputs", async () => {
    fx.combos = [{ name: "missing/model", models: [endpoint.model] }];
    fx.record.policy = { blockedCombos: ["*"] };
    const response = await endpoint.call("missing/model");
    expect(response.status).toBe(400);
    expect(db.getModelAliases).not.toHaveBeenCalled();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(endpoint.core).not.toHaveBeenCalled();
  });

  it("preserves combo detection mocked through getComboModelsFromData", async () => {
    getComboModelsFromData.mockReturnValueOnce([endpoint.model]);
    const response = await endpoint.call("fixture-mocked-combo");
    expect(response.status).toBe(200);
    await response.text();
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });
});
