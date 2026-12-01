import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep combo/alias resolution, access checks, strategies and the smart classifier
// real. Only persistence, credentials and upstream execution are fixtures.
const fx = vi.hoisted(() => ({ record: null, combos: [], aliases: {}, settings: {} }));
const db = vi.hoisted(() => ({
  getApiKeyByKey: vi.fn(), getCombos: vi.fn(), getComboByName: vi.fn(),
  getModelAliases: vi.fn(), getSettings: vi.fn(), getCustomModels: vi.fn(),
  getProviderNodes: vi.fn(), getProviderConnections: vi.fn(), getProviderConnectionById: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(), markAccountUnavailable: vi.fn(), clearAccountError: vi.fn(),
}));
const upstream = vi.hoisted(() => ({
  chat: vi.fn(), classifier: vi.fn(), tts: vi.fn(), image: vi.fn(), search: vi.fn(), fetch: vi.fn(),
}));
const boundary = vi.hoisted(() => {
  const fetch = vi.fn(() => { throw new Error("Unexpected live fetch in alias dispatch tests"); });
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    getAdapter: vi.fn(() => { throw new Error("Unexpected real database access in alias dispatch tests"); }),
  };
});

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: db.getApiKeyByKey }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: db.getCombos }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: boundary.getAdapter }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/services/auth.js", () => ({
  ...auth,
  isValidApiKey: async () => true,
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
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: upstream.chat }));
vi.mock("open-sse/handlers/systemoneCore.js", () => ({ handleSystemoneCore: upstream.classifier }));
vi.mock("open-sse/handlers/ttsCore.js", () => ({ handleTtsCore: upstream.tts }));
vi.mock("open-sse/handlers/imageGenerationCore.js", () => ({ handleImageGenerationCore: upstream.image }));
vi.mock("open-sse/handlers/imageProviders/index.js", () => ({ getImageAdapter: () => null }));
vi.mock("open-sse/handlers/search/index.js", () => ({ handleSearchCore: upstream.search }));
vi.mock("open-sse/handlers/fetch/index.js", () => ({ handleFetchCore: upstream.fetch }));
vi.mock("open-sse/services/combo.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, handleComboChat: vi.fn(actual.handleComboChat), handleFusionChat: vi.fn(actual.handleFusionChat) };
});
vi.mock("@/sse/services/systemoneRouter.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveSmartChoice: vi.fn(actual.resolveSmartChoice) };
});

import { handleChat } from "@/sse/handlers/chat.js";
import { handleTts } from "@/sse/handlers/tts.js";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleImageEdit } from "@/sse/handlers/imageEdit.js";
import { handleSearch } from "@/sse/handlers/search.js";
import { handleFetch } from "@/sse/handlers/fetch.js";
import { getKeyAccessContext, enforceKeyAccessResolved, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { handleComboChat, handleFusionChat, resetComboRotation } from "open-sse/services/combo.js";
import { resetStickyComboStore } from "open-sse/services/systemoneRouter.js";
import { resolveSmartChoice } from "@/sse/services/systemoneRouter.js";
import { _resetKeyPolicyState, _setBudgetQuery } from "@/sse/services/keyPolicy.js";

const KEY = "sk-alias-dispatch-fixture";
const FIRST = "openai/gpt-4o";
const NEXT = "openai/gpt-4o-mini";
const JUDGE = "openai/gpt-4.1";
const ROUTER = "oc/jev-1.13-free";

function jsonRequest(path, body) {
  return new Request(`http://localhost${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });
}

function editRequest(model) {
  const form = new FormData();
  form.set("model", model);
  form.set("prompt", "fixture edit");
  form.set("image", new File([new Uint8Array([1, 2, 3])], "fixture.png", { type: "image/png" }));
  return new Request("http://localhost/v1/images/edits", {
    method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: form,
  });
}

const chat = (model) => handleChat(jsonRequest("/v1/chat/completions", {
  model, stream: false, messages: [{ role: "user", content: "fixture task" }],
}));
const selectedChatModels = () => upstream.chat.mock.calls.map(([{ modelInfo }]) => `${modelInfo.provider}/${modelInfo.model}`);
const success = (model) => ({
  success: true,
  response: Response.json({ choices: [{ message: { role: "assistant", content: `from-${model}` }, finish_reason: "stop" }] }),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", boundary.fetch);
  _resetKeyPolicyState();
  _setBudgetQuery(async () => 0);
  resetComboRotation();
  resetStickyComboStore();
  fx.record = { id: "fixture-key", isActive: true, access: { restricted: false, allow: [] }, policy: null };
  fx.aliases = { quick: "nextAlias", nextAlias: "Main", directMember: FIRST };
  fx.combos = [{ name: "Main", models: [FIRST, NEXT] }, { name: "Outer", models: ["quick"] }];
  fx.settings = { requireApiKey: true, comboStrategy: "fallback", comboStickyRoundRobinLimit: 1 };
  db.getApiKeyByKey.mockImplementation(async (key) => key === KEY ? fx.record : null);
  db.getCombos.mockImplementation(async () => fx.combos);
  db.getComboByName.mockImplementation(async (name) => fx.combos.find((combo) => combo.name === name) || null);
  db.getModelAliases.mockImplementation(async () => fx.aliases);
  db.getSettings.mockImplementation(async () => fx.settings);
  db.getCustomModels.mockResolvedValue([]);
  db.getProviderNodes.mockResolvedValue([]);
  db.getProviderConnections.mockResolvedValue([]);
  db.getProviderConnectionById.mockResolvedValue(null);
  auth.getProviderCredentials.mockImplementation(async (provider) => ({
    connectionId: `fixture-${provider}`, connectionName: "fixture", apiKey: "fixture-upstream-key",
  }));
  auth.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  upstream.chat.mockImplementation(async ({ modelInfo }) => success(`${modelInfo.provider}/${modelInfo.model}`));
  upstream.classifier.mockImplementation(async () => ({
    success: true, response: Response.json({ answers: { route: { type: "choice", choice: NEXT, confidence: 0.99 } } }),
  }));
  upstream.tts.mockImplementation(async ({ provider, model }) => success(`${provider}/${model}`));
  upstream.image.mockImplementation(async ({ modelInfo }) => success(`${modelInfo.provider}/${modelInfo.model}`));
  upstream.search.mockImplementation(async ({ body }) => ({
    success: true, data: { provider: body.provider }, response: Response.json({ results: [] }),
  }));
  upstream.fetch.mockImplementation(async ({ provider }) => ({ success: true, data: { provider, content: { text: "fixture" } } }));
});

afterEach(() => {
  _resetKeyPolicyState();
  _setBudgetQuery(null);
  resetComboRotation();
  resetStickyComboStore();
  vi.unstubAllGlobals();
  expect(boundary.fetch).not.toHaveBeenCalled();
  expect(boundary.getAdapter).not.toHaveBeenCalled();
});

describe("canonical chat strategy dispatch", () => {
  it("direct and alias requests run Main's real smart classifier and select the same member", async () => {
    fx.settings.comboStrategies = { Main: { fallbackStrategy: "smart", routerModel: ROUTER, sessionSticky: false } };
    fx.record.policy = {
      providerAccess: "allowlist",
      budgets: ["openai", "opencode"].map((provider) => ({ provider, limitUsd: 5, period: "day" })),
    };
    for (const target of ["Main", "quick"]) {
      const response = await chat(target);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`from-${NEXT}`);
    }
    expect(selectedChatModels()).toEqual([NEXT, NEXT]);
    expect(upstream.classifier).toHaveBeenCalledTimes(2);
    expect(resolveSmartChoice).toHaveBeenCalledTimes(2);
    for (const [args] of resolveSmartChoice.mock.calls) {
      expect(args).toMatchObject({ apiKey: KEY, routerModel: ROUTER, models: [FIRST, NEXT] });
    }
    expect(handleComboChat.mock.calls.map(([args]) => args.comboName)).toEqual(["Main", "Main"]);
  });

  it("nested combo aliases retain Main's smart settings and classifier API key", async () => {
    fx.settings.comboStrategies = { Main: { fallbackStrategy: "smart", routerModel: ROUTER, sessionSticky: false } };
    const response = await chat("Outer");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${NEXT}`);
    expect(selectedChatModels()).toEqual([NEXT]);
    expect(resolveSmartChoice.mock.calls[0][0]).toMatchObject({ apiKey: KEY, routerModel: ROUTER });
    expect(handleComboChat.mock.calls.map(([args]) => args.comboName)).toEqual(["Outer", "Main"]);
  });

  it.each(["Main", "quick", "Outer"])("uses Main's fusion judge and tuning for %s", async (target) => {
    const tuning = { minPanel: 2, panelHardTimeoutMs: 1000 };
    fx.settings.comboStrategies = { Main: { fallbackStrategy: "fusion", judgeModel: JUDGE, fusionTuning: tuning } };
    const response = await chat(target);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${JUDGE}`);
    expect(selectedChatModels()).toEqual([FIRST, NEXT, JUDGE]);
    expect(handleFusionChat).toHaveBeenCalledTimes(1);
    expect(handleFusionChat.mock.calls[0][0]).toMatchObject({ comboName: "Main", judgeModel: JUDGE, tuning });
  });
});

const rotatingEndpoints = [
  { name: "chat", call: chat, models: [FIRST, NEXT] },
  {
    name: "TTS", models: ["openai/tts-1", "openai/tts-1-hd"],
    call: (model) => handleTts(jsonRequest("/v1/audio/speech", { model, input: "fixture speech" })),
  },
  {
    name: "image generation", models: ["openai/dall-e-3", "openai/gpt-image-1"],
    call: (model) => handleImageGeneration(jsonRequest("/v1/images/generations", { model, prompt: "fixture image" })),
  },
  { name: "image edit", call: (model) => handleImageEdit(editRequest(model)), models: ["openai/gpt-image-1", "openai/dall-e-3"] },
];

describe.each(rotatingEndpoints)("$name canonical rotation", (endpoint) => {
  it.each(["global", "combo-specific"])("shares direct/alias round-robin state using %s settings", async (scope) => {
    fx.combos = [{ name: "Main", models: endpoint.models }];
    if (scope === "global") fx.settings.comboStrategy = "round-robin";
    else fx.settings.comboStrategies = { Main: { fallbackStrategy: "round-robin" } };
    const selected = [];
    for (const target of ["Main", "quick", "Main", "nextAlias"]) {
      const response = await endpoint.call(target);
      expect(response.status).toBe(200);
      selected.push((await response.json()).choices[0].message.content);
    }
    expect(selected).toEqual([0, 1, 0, 1].map((index) => `from-${endpoint.models[index]}`));
    expect(handleComboChat.mock.calls.map(([args]) => args.comboName)).toEqual(["Main", "Main", "Main", "Main"]);
  });
});

describe("canonical combo access identities", () => {
  it.each(["Main", "main", "quick", "nextAlias"])("allow entry %s grants canonical and alias requests without granting direct members", async (entry) => {
    fx.record.access = { restricted: true, allow: [entry] };
    for (const target of ["Main", "quick", "nextAlias"]) {
      const response = await chat(target);
      expect(response.status).toBe(200);
      await response.text();
    }
    vi.clearAllMocks();
    for (const target of [FIRST, NEXT, "directMember", "MAIN", "Outer"]) {
      const response = await chat(target);
      expect(response.status).toBe(403);
      await response.text();
    }
    expect(upstream.chat).not.toHaveBeenCalled();
    expect(auth.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("an alias-valued allowlist publishes only the canonical combo and does not grant resolved members", async () => {
    fx.record.access = { restricted: true, allow: ["quick"] };
    const ctx = await getKeyAccessContext(jsonRequest("/v1/chat/completions", {}));
    const list = [{ id: "Main", owned_by: "combo" }, { id: FIRST, owned_by: "openai" }];
    expect(await filterModelsListForKey(ctx, list)).toEqual([list[0]]);
    expect((await enforceKeyAccessResolved(ctx, FIRST, "openai", "gpt-4o")).status).toBe(403);
  });

  it.each([
    ["search", "tavily", (model) => handleSearch(jsonRequest("/v1/search", { model, query: "fixture query" }))],
    ["fetch", "jina-reader", (model) => handleFetch(jsonRequest("/v1/web/fetch", { model, url: "https://example.com/fixture" }))],
  ])("alias-valued allowlists authorize canonical %s combos but not direct providers", async (_name, provider, call) => {
    fx.combos = [{ name: "Main", models: [provider] }];
    fx.record.access = { restricted: true, allow: ["quick"] };
    for (const target of ["Main", "quick"]) {
      const response = await call(target);
      expect(response.status).toBe(200);
      await response.text();
    }
    vi.clearAllMocks();
    const response = await call(provider);
    expect(response.status).toBe(403);
    await response.text();
    expect(upstream.search).not.toHaveBeenCalled();
    expect(upstream.fetch).not.toHaveBeenCalled();
    expect(auth.getProviderCredentials).not.toHaveBeenCalled();
  });
});
