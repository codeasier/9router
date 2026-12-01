import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real POST routes, model/alias resolver, key/combo policies and
// combo strategies. Persistence, credentials, token refresh and upstreams are fixtures.
const fx = vi.hoisted(() => ({ record: null, combos: [], aliases: {}, settings: {} }));
const db = vi.hoisted(() => ({
  getApiKeyByKey: vi.fn(), getCombos: vi.fn(), getComboByName: vi.fn(),
  getModelAliases: vi.fn(), getSettings: vi.fn(), getCustomModels: vi.fn(),
  getProviderNodes: vi.fn(), getProviderConnections: vi.fn(), getProviderConnectionById: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(), markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(), isValidApiKey: vi.fn(),
}));
const refresh = vi.hoisted(() => ({ checkAndRefreshToken: vi.fn(), updateProviderCredentials: vi.fn() }));
const upstream = vi.hoisted(() => ({ chat: vi.fn(), systemone: vi.fn() }));
const boundary = vi.hoisted(() => {
  const fetch = vi.fn(() => { throw new Error("Unexpected live fetch in chat policy tests"); });
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    getAdapter: vi.fn(() => { throw new Error("Unexpected real database access in chat policy tests"); }),
  };
});

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: db.getApiKeyByKey }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: db.getCombos }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: boundary.getAdapter }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  ...auth,
  extractApiKey: (request) => {
    const authorization = request.headers.get("authorization");
    return authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.headers.get("x-api-key");
  },
}));
vi.mock("@/sse/services/tokenRefresh.js", () => refresh);
vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), maskKey: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: upstream.chat }));
vi.mock("open-sse/handlers/systemoneCore.js", () => ({ handleSystemoneCore: upstream.systemone }));
// Call-through spies prove a rejection happens before strategy dispatch, while
// successful requests still execute the real strategy and smart-router service.
vi.mock("open-sse/services/combo.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleComboChat: vi.fn(actual.handleComboChat),
    handleFusionChat: vi.fn(actual.handleFusionChat),
  };
});
vi.mock("@/sse/services/systemoneRouter.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveSmartChoice: vi.fn(actual.resolveSmartChoice) };
});

import { handleChat } from "@/sse/handlers/chat.js";
import { POST as chatPost } from "@/app/api/v1/chat/completions/route.js";
import { POST as responsesPost } from "@/app/api/v1/responses/route.js";
import { POST as messagesPost } from "@/app/api/v1/messages/route.js";
import { POST as compactPost } from "@/app/api/v1/responses/compact/route.js";
import { handleComboChat, handleFusionChat, resetComboRotation } from "open-sse/services/combo.js";
import { resetStickyComboStore } from "open-sse/services/systemoneRouter.js";
import { resolveSmartChoice } from "@/sse/services/systemoneRouter.js";
import { _resetKeyPolicyState, _setBudgetQuery } from "@/sse/services/keyPolicy.js";

const KEY = "sk-chat-policy-fixture";
const FIRST = "openai/gpt-4o";
const NEXT = "openai/gpt-4o-mini";
const FREE = "oc/union-alpha";
const ROUTER = "oc/jev-1.13-free";
const budget = (provider, limitUsd) => ({ provider, limitUsd, period: "day" });
const chatBody = (model) => ({ model, stream: false, messages: [{ role: "user", content: "fixture request" }] });

function postRequest(path, body, apiKeyHeader = "authorization") {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [apiKeyHeader]: apiKeyHeader === "authorization" ? `Bearer ${KEY}` : KEY },
    body: JSON.stringify(body),
  });
}

const chat = (model) => handleChat(postRequest("/v1/chat/completions", chatBody(model)));
const triedModels = () => upstream.chat.mock.calls.map(([{ modelInfo }]) => `${modelInfo.provider}/${modelInfo.model}`);
const credentialProviders = () => auth.getProviderCredentials.mock.calls.map(([provider]) => provider);

function successfulChat({ modelInfo }) {
  return {
    success: true,
    response: Response.json({
      id: "fixture-chat", object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: `from-${modelInfo.provider}/${modelInfo.model}` }, finish_reason: "stop" }],
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", boundary.fetch);
  _resetKeyPolicyState();
  resetComboRotation();
  resetStickyComboStore();
  _setBudgetQuery(async () => 0);
  fx.record = { id: "fixture-key", isActive: true, access: { restricted: false, allow: [] }, policy: null };
  fx.aliases = { quick: "nextAlias", nextAlias: "Main" };
  fx.combos = [
    { name: "Main", models: [FIRST, NEXT] },
    { name: "Middle", models: ["quick"] },
    // A successful first member must not hide the blocked descendant.
    { name: "Outer", models: [FIRST, "Middle"] },
  ];
  fx.settings = { requireApiKey: true, comboStrategy: "fallback" };
  db.getApiKeyByKey.mockImplementation(async (key) => key === KEY ? fx.record : null);
  db.getCombos.mockImplementation(async () => fx.combos);
  db.getComboByName.mockImplementation(async (name) => fx.combos.find((combo) => combo.name === name) || null);
  db.getModelAliases.mockImplementation(async () => fx.aliases);
  db.getSettings.mockImplementation(async () => fx.settings);
  db.getCustomModels.mockResolvedValue([]);
  db.getProviderNodes.mockResolvedValue([]);
  db.getProviderConnections.mockResolvedValue([]);
  db.getProviderConnectionById.mockResolvedValue(null);
  auth.isValidApiKey.mockResolvedValue(true);
  auth.getProviderCredentials.mockImplementation(async (provider) => ({
    connectionId: `fixture-${provider}`, connectionName: "fixture", apiKey: "fixture-upstream-key",
  }));
  auth.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  refresh.checkAndRefreshToken.mockImplementation(async (_provider, credentials) => credentials);
  upstream.chat.mockReset().mockImplementation(async (args) => successfulChat(args));
  upstream.systemone.mockReset().mockImplementation(async () => ({
    success: true,
    response: Response.json({ answers: { route: { type: "choice", choice: NEXT, confidence: 0.99 } } }),
  }));
});

afterEach(() => {
  _resetKeyPolicyState();
  _setBudgetQuery(null);
  resetComboRotation();
  resetStickyComboStore();
  vi.unstubAllGlobals();
  // Also catch accidental fail-open DB/network accesses swallowed by application code.
  expect(boundary.getAdapter).not.toHaveBeenCalled();
  expect(boundary.fetch).not.toHaveBeenCalled();
});

async function expectDenied(response, code) {
  expect(response.status).toBe(403);
  expect(response.headers.has("retry-after")).toBe(false);
  const json = await response.json();
  expect(json).toMatchObject({ error: { code, type: "invalid_request_error" } });
  expect(auth.getProviderCredentials).not.toHaveBeenCalled();
  expect(refresh.checkAndRefreshToken).not.toHaveBeenCalled();
  expect(upstream.chat).not.toHaveBeenCalled();
  expect(upstream.systemone).not.toHaveBeenCalled();
  return json;
}

function expectNoComboDispatch() {
  expect(handleComboChat).not.toHaveBeenCalled();
  expect(handleFusionChat).not.toHaveBeenCalled();
}

const routes = [
  {
    path: "/v1/chat/completions", post: chatPost, body: chatBody,
    target: "Main", pattern: "mAIN", format: null, // chatCore uses body-based format detection
  },
  {
    path: "/v1/responses", post: responsesPost,
    body: (model) => ({ model, stream: false, input: "fixture request" }),
    target: "Main", pattern: "m*IN", format: "openai-responses",
  },
  {
    path: "/v1/messages", post: messagesPost,
    body: (model) => ({ ...chatBody(model), max_tokens: 16 }),
    target: "quick", pattern: "Ma*", format: "claude", apiKeyHeader: "x-api-key",
  },
  {
    path: "/v1/responses/compact", post: compactPost,
    body: (model) => ({ model, input: "fixture context" }),
    target: "Main", pattern: "*", format: "openai-responses", apiKeyHeader: "x-api-key",
  },
];

describe.each(routes)("POST $path combo policy", (route) => {
  const call = () => route.post(postRequest(route.path, route.body(route.target), route.apiKeyHeader));

  it("rejects the canonical combo before strategy dispatch, credentials or upstream", async () => {
    fx.record.policy = { blockedCombos: [route.pattern] };
    const json = await expectDenied(await call(), "combo_blocked");
    expect(json.error.message).toContain('combo "Main"');
    expectNoComboDispatch();
  });

  it("executes an allowed combo through the real route and handler", async () => {
    fx.record.policy = { blockedCombos: ["Unrelated*"] };
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(triedModels()).toEqual([FIRST]);
    expect(credentialProviders()).toEqual(["openai"]);
    const [{ apiKey, sourceFormatOverride, body }] = upstream.chat.mock.calls[0];
    expect({ apiKey, sourceFormatOverride }).toEqual({ apiKey: KEY, sourceFormatOverride: route.format });
    expect(body).toMatchObject({ model: FIRST, ...(route.post === compactPost ? { _compact: true } : {}) });
  });
});

describe("chat combo preflight and fallback", () => {
  it.each(["fallback", "round-robin", "fusion"])("blocks a nested alias-chain target before any %s outer member", async (strategy) => {
    fx.settings.comboStrategy = strategy;
    fx.record.policy = { blockedCombos: ["m*IN"] };
    const json = await expectDenied(await chat("Outer"), "combo_blocked");
    expect(json.error.message).toContain('combo "Main"');
    expectNoComboDispatch();
  });

  it("matches the canonical combo name rather than the bare aliases in its chain", async () => {
    fx.record.policy = { blockedCombos: ["quick", "nextAlias"] };
    const response = await chat("quick");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(triedModels()).toEqual([FIRST]);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
  });

  it("preserves upstream-error fallback for a key restricted to an allowed combo", async () => {
    fx.record.access = { restricted: true, allow: ["Main"] };
    fx.record.policy = { blockedCombos: ["Unrelated*"] };
    upstream.chat.mockResolvedValueOnce({
      success: false, status: 500, error: "fixture upstream failure",
      response: Response.json({ error: { message: "fixture upstream failure" } }, { status: 500 }),
    });
    const response = await chat("Main");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${NEXT}`);
    expect(triedModels()).toEqual([FIRST, NEXT]);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
  });

  it("leaves a plain provider/model callable when every combo is blocked", async () => {
    fx.record.policy = { blockedCombos: ["*"] };
    const response = await chat(FIRST);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(triedModels()).toEqual([FIRST]);
    expectNoComboDispatch();
  });
});

describe("chat provider allowlist integration", () => {
  it.each([
    ["missing provider", FIRST, []],
    ["missing free provider", FREE, [budget("openai", 5)]],
    ["explicit zero provider", FIRST, [budget("openai", 0)]],
    ["explicit zero free provider", FREE, [budget("opencode", 0)]],
    ["zero provider overriding a positive wildcard", FIRST, [budget("*", 5), budget("openai", 0)]],
    ["zero wildcard overriding a positive provider", FREE, [budget("*", 0), budget("opencode", 5)]],
  ])("denies %s before credentials or chatCore", async (_label, model, budgets) => {
    fx.record.policy = { providerAccess: "allowlist", budgets };
    await expectDenied(await chat(model), "provider_not_allowed");
    expectNoComboDispatch();
  });

  it.each([
    ["positive provider", FIRST, "openai", [budget("openai", 5)]],
    ["positive free provider", FREE, "opencode", [budget("opencode", 5)]],
    ["positive wildcard", FREE, "opencode", [budget("*", 5)]],
  ])("authorizes %s using the resolved provider ID", async (_label, model, provider, budgets) => {
    fx.record.policy = { providerAccess: "allowlist", budgets };
    const response = await chat(model);
    expect(response.status).toBe(200);
    await response.text();
    expect(credentialProviders()).toEqual([provider]);
    expect(upstream.chat).toHaveBeenCalledTimes(1);
    expect(upstream.chat.mock.calls[0][0].modelInfo).toEqual({ provider, model: model.slice(model.indexOf("/") + 1) });
    expectNoComboDispatch();
  });

  it("denies a blocked provider in legacy unlimited mode before credentials or chatCore", async () => {
    fx.record.policy = { blockedProviders: ["openai"] };
    await expectDenied(await chat(FIRST), "provider_blocked");
    expectNoComboDispatch();
  });

  it("keeps other providers callable when one is blocked", async () => {
    fx.record.policy = { blockedProviders: ["anthropic"] };
    const response = await chat(FIRST);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(credentialProviders()).toEqual(["openai"]);
    expect(upstream.chat).toHaveBeenCalledTimes(1);
  });

  it("falls back from a blocked provider in a combo to the next allowed member", async () => {
    fx.combos = [{ name: "Main", models: [FREE, FIRST] }];
    fx.record.policy = { blockedProviders: ["opencode"] };
    const response = await chat("Main");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(credentialProviders()).toEqual(["openai"]);
    expect(triedModels()).toEqual([FIRST]);
    expect(upstream.systemone).not.toHaveBeenCalled();
  });

  it("falls back from a denied provider without acquiring its credentials or executing its core", async () => {
    fx.combos = [{ name: "Main", models: [FREE, FIRST] }];
    fx.record.access = { restricted: true, allow: ["Main"] };
    fx.record.policy = {
      providerAccess: "allowlist", blockedCombos: ["Unrelated*"],
      budgets: [budget("opencode", 0), budget("openai", 5)],
    };
    const response = await chat("Main");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(handleComboChat).toHaveBeenCalledTimes(1);
    expect(credentialProviders()).toEqual(["openai"]);
    expect(refresh.checkAndRefreshToken).toHaveBeenCalledTimes(1);
    expect(refresh.checkAndRefreshToken.mock.calls[0][0]).toBe("openai");
    expect(triedModels()).toEqual([FIRST]);
    expect(upstream.systemone).not.toHaveBeenCalled();
  });
});

function setupSmartCombos() {
  fx.combos = [
    { name: "Smart", models: [FIRST, NEXT] },
    { name: "SmartOuter", models: ["Smart", "openai/gpt-4.1"] },
  ];
  fx.settings.comboStrategies = {
    Smart: { fallbackStrategy: "smart", routerModel: ROUTER, sessionSticky: false },
  };
}

describe("smart combo classifier provider authorization", () => {
  beforeEach(setupSmartCombos);

  it.each(["Smart", "SmartOuter"])("skips the denied classifier in %s and executes the allowed main provider", async (target) => {
    fx.record.policy = { providerAccess: "allowlist", budgets: [budget("opencode", 0), budget("openai", 5)] };
    const response = await chat(target);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(resolveSmartChoice).toHaveBeenCalledTimes(1);
    const [{ apiKey, routerModel, models }] = resolveSmartChoice.mock.calls[0];
    expect({ apiKey, routerModel, models }).toEqual({ apiKey: KEY, routerModel: ROUTER, models: [FIRST, NEXT] });
    expect(upstream.systemone).not.toHaveBeenCalled();
    expect(credentialProviders()).toEqual(["openai"]);
    expect(refresh.checkAndRefreshToken).toHaveBeenCalledTimes(1);
    expect(refresh.checkAndRefreshToken.mock.calls[0][0]).toBe("openai");
    expect(triedModels()).toEqual([FIRST]);
    expect(handleComboChat.mock.calls.map(([args]) => args.comboName)).toEqual(target === "Smart" ? ["Smart"] : ["SmartOuter", "Smart"]);
  });

  it("skips a classifier blocked by blockedProviders and executes the allowed main provider", async () => {
    fx.record.policy = { blockedProviders: ["opencode"] };
    const response = await chat("Smart");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${FIRST}`);
    expect(resolveSmartChoice).toHaveBeenCalledTimes(1);
    expect(upstream.systemone).not.toHaveBeenCalled();
    expect(credentialProviders()).toEqual(["openai"]);
    expect(triedModels()).toEqual([FIRST]);
  });

  it("executes an authorized classifier and honors its choice (real-service control)", async () => {
    fx.record.policy = { providerAccess: "allowlist", budgets: [budget("opencode", 5), budget("openai", 5)] };
    const response = await chat("Smart");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`from-${NEXT}`);
    expect(upstream.systemone).toHaveBeenCalledTimes(1);
    expect(upstream.systemone.mock.calls[0][0].modelInfo).toEqual({ provider: "opencode", model: "jev-1.13-free" });
    expect(credentialProviders()).toEqual(["opencode", "openai"]);
    expect(triedModels()).toEqual([NEXT]);
  });
});
