import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real policy, model resolver, key extraction and combo engine.
// Persistence and upstream dispatch are offline seams; opening SQLite is a bug.
const mocks = vi.hoisted(() => ({
  record: null,
  settings: {},
  aliases: {},
  combos: [],
  connection: null,
  getApiKeyByKey: vi.fn(),
  getProviderCredentials: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  markAccountUnavailable: vi.fn(),
  videoCore: vi.fn(),
  systemoneCore: vi.fn(),
  chat: vi.fn(),
  fetch: vi.fn(),
  querySpent: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getApiKeyByKey: mocks.getApiKeyByKey,
  getSettings: async () => mocks.settings,
  getModelAliases: async () => ({ ...mocks.aliases }),
  getComboByName: async (name) => mocks.combos.find((combo) => combo.name === name) || null,
  getProviderNodes: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => mocks.connection,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: mocks.getApiKeyByKey }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => mocks.combos }));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected database access in other-entrance policy tests"); },
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(async () => {}),
  isValidApiKey: async (key) => key === "other-entrances-key",
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: vi.fn(async () => {}),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), maskKey: vi.fn(),
}));
vi.mock("open-sse/handlers/videoCore.js", async (importOriginal) => ({
  ...await importOriginal(),
  handleVideoProxyCore: mocks.videoCore,
}));
vi.mock("open-sse/handlers/systemoneCore.js", async (importOriginal) => ({
  ...await importOriginal(),
  handleSystemoneCore: mocks.systemoneCore,
}));
vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: mocks.chat }));
vi.mock("open-sse/translator/index.js", () => ({ initTranslators: vi.fn() }));

import * as keyPolicy from "@/sse/services/keyPolicy.js";
import { getModelInfo } from "@/sse/services/model.js";
import { resolveSmartChoice } from "@/sse/services/systemoneRouter.js";
import { handleVideoCreate, handleVideoGet } from "@/sse/handlers/videoGeneration.js";
import { handleSystemone } from "@/sse/handlers/systemone.js";
import { POST as geminiPost } from "@/app/api/v1beta/models/[...path]/route.js";
import { POST as systemonePost } from "@/app/api/v1/systemone/route.js";
import { handleComboChat } from "open-sse/services/combo.js";
import { resetStickyComboStore } from "open-sse/services/systemoneRouter.js";

const KEY = "other-entrances-key";
const budget = (provider, limitUsd = 1) => ({ provider, limitUsd, period: "day" });
const promptBody = { messages: [{ role: "user", content: "Choose a model for this request" }] };
const models = ["openai/gpt-4o-mini", "codex/gpt-5"];
const decisionBody = { state: "hello", questions: { route: { type: "choice", criteria: { a: null, b: null } } } };

function clientRequest(path, { method = "POST", body, headers = {}, keyLocation = "bearer" } = {}) {
  const url = new URL(path, "http://router.test");
  const clientHeaders = new Headers(headers);
  if (keyLocation === "query") url.searchParams.set("key", KEY);
  else if (keyLocation === "bearer") clientHeaders.set("Authorization", `Bearer ${KEY}`);
  else if (keyLocation) clientHeaders.set(keyLocation, KEY);
  let rawBody = body;
  if (body && typeof body === "object" && !(body instanceof FormData)) {
    clientHeaders.set("content-type", "application/json");
    rawBody = JSON.stringify(body);
  }
  return new Request(url, { method, headers: clientHeaders, body: rawBody });
}

function geminiRequest(model = "gemini-3.1-flash-tts-preview", options = {}) {
  return geminiPost(clientRequest(`/v1beta/models/${model}:generateContent`, {
    body: {
      contents: [{ parts: [{ text: "Speak hello" }] }],
      generationConfig: { responseModalities: ["AUDIO"] },
    },
    ...options,
  }), { params: Promise.resolve({ path: `${model}:generateContent`.split("/") }) });
}

const entrances = [
  {
    name: "video create", provider: "xai",
    invoke: (options = {}) => handleVideoCreate(clientRequest("/v1/videos/generations", {
      body: { model: "xai/grok-imagine-video", prompt: "a cat" }, ...options,
    }), "generations"),
  },
  {
    name: "noAuth video create", provider: "veoaifree-web",
    invoke: (options = {}) => handleVideoCreate(clientRequest("/v1/videos/generations", {
      body: { model: "veo-free/veo", prompt: "a cat" }, ...options,
    }), "generations"),
  },
  {
    name: "multipart video create (default provider)", provider: "xai",
    invoke: (options = {}) => {
      const form = new FormData();
      form.set("prompt", "a cat");
      return handleVideoCreate(clientRequest("/v1/videos/edits", { body: form, ...options }), "edits");
    },
  },
  {
    name: "video GET poll (default provider)", provider: "xai",
    invoke: (options = {}) => handleVideoGet(clientRequest("/v1/videos/job", { method: "GET", ...options }), "job"),
  },
  {
    name: "native Gemini TTS", provider: "gemini",
    invoke: (options) => geminiRequest(undefined, options),
  },
  {
    name: "direct System One (noAuth classifier)", provider: "opencode",
    invoke: (options = {}) => handleSystemone(clientRequest("/v1/systemone", {
      body: { ...decisionBody, model: "oc/jev-1.13-free" }, ...options,
    })),
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  keyPolicy._resetKeyPolicyState();
  resetStickyComboStore();
  mocks.record = null;
  mocks.settings = { requireApiKey: false };
  mocks.aliases = {};
  mocks.combos = [];
  mocks.connection = null;
  mocks.getApiKeyByKey.mockImplementation(async (key) => key === KEY ? mocks.record : null);
  mocks.getProviderCredentials.mockResolvedValue({
    apiKey: "upstream-secret", connectionId: "account", connectionName: "Test account",
  });
  mocks.checkAndRefreshToken.mockImplementation(async (_provider, credentials) => credentials);
  mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  mocks.videoCore.mockImplementation(async () => ({ success: true, response: Response.json({ request_id: "job" }) }));
  mocks.systemoneCore.mockImplementation(async () => ({
    success: true,
    response: Response.json({ answers: { route: { choice: models[1], confidence: 0.9 } } }),
  }));
  mocks.fetch.mockImplementation(async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: "pcm" } }] } }] }));
  mocks.querySpent.mockResolvedValue(100);
  keyPolicy._setBudgetQuery(mocks.querySpent);
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  expect(mocks.querySpent).not.toHaveBeenCalled();
  expect(mocks.chat).not.toHaveBeenCalled();
  keyPolicy._resetKeyPolicyState();
  keyPolicy._setBudgetQuery(null);
  vi.unstubAllGlobals();
});

async function expectProviderDenied(response, provider) {
  expect(response.status).toBe(403);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({
    error: {
      code: "provider_not_allowed", type: "invalid_request_error",
      message: expect.stringContaining(`"${provider}"`),
    },
  });
}

function expectNoProviderAttempt() {
  expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  expect(mocks.checkAndRefreshToken).not.toHaveBeenCalled();
  expect(mocks.videoCore).not.toHaveBeenCalled();
  expect(mocks.systemoneCore).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
}

describe.each(entrances)("$name provider-only authorization", (entrance) => {
  it.each(["bearer", "x-api-key", "x-goog-api-key", "query"])("denies an empty allowlist via %s even when keys are optional", async (keyLocation) => {
    mocks.record = { policy: { providerAccess: "allowlist" } };
    await expectProviderDenied(await entrance.invoke({ keyLocation }), entrance.provider);
    expect(mocks.getApiKeyByKey).toHaveBeenCalledWith(KEY);
    expectNoProviderAttempt();
  });

  it("denies an unlisted provider and an explicit zero overriding a positive wildcard", async () => {
    for (const budgets of [[budget("unrelated")], [budget("*"), budget(entrance.provider, 0)]]) {
      mocks.record = { policy: { providerAccess: "allowlist", budgets } };
      keyPolicy.invalidateKeyPolicy(KEY);
      await expectProviderDenied(await entrance.invoke(), entrance.provider);
    }
    expectNoProviderAttempt();
  });

  it("denies a zero wildcard even with a positive provider budget", async () => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("*", 0), budget(entrance.provider)] } };
    await expectProviderDenied(await entrance.invoke(), entrance.provider);
    expectNoProviderAttempt();
  });

  it.each(["specific", "wildcard"])("permits %s authorization without adding spend, breaker or concurrency checks", async (scope) => {
    mocks.record = { policy: {
      providerAccess: "allowlist", maxConcurrent: 1,
      budgets: [budget(scope === "specific" ? entrance.provider : "*")],
    } };
    const policy = await keyPolicy.getPolicyForApiKey(KEY);
    const heldSlot = keyPolicy.acquireSlot(KEY, policy);
    expect(heldSlot.ok).toBe(true);
    const openBreaker = { untilMs: Date.now() + 60000, reason: "existing exhausted budget" };
    global._keyPolicyState.breaker.set(KEY, openBreaker);
    global._keyPolicyState.pb.set(`${KEY}|${entrance.provider}`, openBreaker);

    const response = await entrance.invoke();
    expect(response.status).toBe(200);
    expect(global._keyPolicyState.inflight.get(KEY)).toBe(1);
    expect(global._keyPolicyState.reservations.size).toBe(0);
    await response.text();
    heldSlot.release();
  });

  it.each([undefined, "unlimited"])("preserves legacy/%s behavior with zero budgets", async (providerAccess) => {
    mocks.record = { policy: { providerAccess, budgets: [budget(entrance.provider, 0)] } };
    const response = await entrance.invoke();
    expect(response.status).toBe(200);
    await response.text();
    expect(global._keyPolicyState.inflight.size).toBe(0);
  });

  it("preserves requests without a policy or client key", async () => {
    expect((await entrance.invoke()).status).toBe(200);
    mocks.record = { policy: { providerAccess: "allowlist" } };
    keyPolicy.invalidateKeyPolicy(KEY);
    expect((await entrance.invoke({ keyLocation: null })).status).toBe(200);
  });

  it.each(["x-goog-api-key", "query"])("accepts an allowed %s key with requireApiKey enabled", async (keyLocation) => {
    mocks.settings.requireApiKey = true;
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget(entrance.provider)] } };
    const response = await entrance.invoke({ keyLocation });
    expect(response.status).toBe(200);
    await response.text();
  });
});

describe("resolved video/Gemini targets", () => {
  it("checks a video model alias against its canonical provider", async () => {
    mocks.aliases.clip = "veo-free/veo";
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("xai")] } };
    await expectProviderDenied(await entrances[0].invoke({ body: { model: "clip", prompt: "hello" } }), "veoaifree-web");
    expectNoProviderAttempt();
  });

  it("authorizes the provider pinned by a poll connection before the query provider", async () => {
    mocks.connection = { provider: "grok-web" };
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("xai")] } };
    await expectProviderDenied(await handleVideoGet(clientRequest("/v1/videos/job?provider=xai", {
      method: "GET", headers: { "x-connection-id": "grok-account" },
    }), "job"), "grok-web");
    expectNoProviderAttempt();
  });

  it("authorizes an explicit poll provider rather than the default", async () => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("xai")] } };
    await expectProviderDenied(await handleVideoGet(clientRequest("/v1/videos/job?provider=grok-web", { method: "GET" }), "job"), "grok-web");
    expectNoProviderAttempt();
  });

  it("preserves connection pinning on an allowed poll", async () => {
    mocks.connection = { provider: "grok-web" };
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("grok-web")] } };
    const response = await handleVideoGet(clientRequest("/v1/videos/job?provider=xai", {
      method: "GET", headers: { "x-connection-id": "grok-account" },
    }), "job");
    expect(response.status).toBe(200);
    expect(mocks.getProviderCredentials).toHaveBeenCalledWith("grok-web", null, null, { preferredConnectionId: "grok-account" });
    expect(mocks.videoCore).toHaveBeenCalledWith(expect.objectContaining({ provider: "grok-web", requestId: "job" }));
  });

  it("gates native AUDIO passthrough even for a model absent from the TTS catalog", async () => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("opencode")] } };
    await expectProviderDenied(await geminiRequest("gemini/custom-audio-model"), "gemini");
    expectNoProviderAttempt();
  });

  it("allows the noAuth video branch without looking up credentials", async () => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("veoaifree-web")] } };
    expect((await entrances[1].invoke()).status).toBe(200);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.checkAndRefreshToken).not.toHaveBeenCalled();
    expect(mocks.videoCore).toHaveBeenCalledWith(expect.objectContaining({ provider: "veoaifree-web", credentials: null }));
  });
});

describe("System One classifier authorization", () => {
  it.each([undefined, "decision-alias"])("skips a denied %s router before any provider attempt", async (routerModel) => {
    mocks.aliases["decision-alias"] = "oc/jev-1.13-free";
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("openai")] } };
    const decision = await resolveSmartChoice({ body: promptBody, models, apiKey: KEY, routerModel });
    expect(decision).toBeNull();
    expectNoProviderAttempt();
  });

  it.each([
    ["canonical-provider zero", [budget("*"), budget("opencode", 0)]],
    ["wildcard zero", [budget("*", 0), budget("opencode")]],
    ["negative wildcard", [budget("*", -1), budget("opencode")]],
  ])("skips a classifier on %s despite another positive matching budget", async (_label, budgets) => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets } };
    expect(await resolveSmartChoice({ body: promptBody, models, apiKey: KEY })).toBeNull();
    expectNoProviderAttempt();
  });

  it("permits an authorized classifier despite exhausted spend and an occupied slot", async () => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("opencode")], maxConcurrent: 1 } };
    const policy = await keyPolicy.getPolicyForApiKey(KEY);
    const heldSlot = keyPolicy.acquireSlot(KEY, policy);
    global._keyPolicyState.breaker.set(KEY, { untilMs: Date.now() + 60000, reason: "exhausted" });
    expect(await resolveSmartChoice({ body: promptBody, models, apiKey: KEY })).toMatchObject({ choice: models[1] });
    expect(mocks.systemoneCore).toHaveBeenCalledWith(expect.objectContaining({
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
    }));
    expect(global._keyPolicyState.inflight.get(KEY)).toBe(1);
    heldSlot.release();
  });

  it.each([undefined, "unlimited"])("preserves %s classifier behavior with a zero budget", async (providerAccess) => {
    mocks.record = { policy: { providerAccess, budgets: [budget("opencode", 0)] } };
    expect(await resolveSmartChoice({ body: promptBody, models, apiKey: KEY })).toMatchObject({ choice: models[1] });
  });

  it("keeps local no-key classification working", async () => {
    expect(await resolveSmartChoice({ body: promptBody, models })).toMatchObject({ choice: models[1] });
  });

  it.each([false, true])("a denied classifier preserves allowed combo fallback (nested=%s)", async (nested) => {
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("openai")] } };
    const memberUpstream = vi.fn(async () => Response.json({ choices: [{ message: { content: "allowed answer" } }] }));
    const classify = vi.fn((body, candidates) => resolveSmartChoice({ body, models: candidates, apiKey: KEY }));
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const dispatch = async (body, candidates, name) => handleComboChat({
      body, models: candidates, comboName: name, comboStrategy: "smart", sessionSticky: false,
      log, resolveSmartChoice: classify,
      handleSingleModel: async (memberBody, modelStr) => {
        if (modelStr === "Inner") return dispatch(memberBody, [models[1], models[0]], "Inner");
        const { provider } = await getModelInfo(modelStr);
        const access = keyPolicy.checkProviderAccess(await keyPolicy.getPolicyForApiKey(KEY), provider);
        return access.ok ? memberUpstream(provider) : keyPolicy.policyErrorResponse(access);
      },
    });
    const response = await dispatch(promptBody, nested ? ["Inner", models[1]] : [models[1], models[0]], "Outer");
    expect(response.status).toBe(200);
    expect(memberUpstream).toHaveBeenCalledExactlyOnceWith("openai");
    expect(classify).toHaveBeenCalledTimes(nested ? 2 : 1);
    expectNoProviderAttempt();
  });
});

describe("direct System One resolved routing", () => {
  it("denies a router model alias with the external provider_not_allowed code", async () => {
    mocks.aliases.router = "oc/jev-1.13-free";
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("openai")] } };
    await expectProviderDenied(await entrances[5].invoke({ body: { ...decisionBody, model: "router" } }), "opencode");
    expectNoProviderAttempt();
  });

  it("parses the route body and resolves its alias once before authorizing the actual provider", async () => {
    let aliasReads = 0;
    Object.defineProperty(mocks.aliases, "router", {
      enumerable: true,
      get: () => ++aliasReads === 1 ? "oc/jev-1.13-free" : "openai/forbidden-router",
    });
    mocks.record = { policy: { providerAccess: "allowlist", budgets: [budget("opencode")] } };
    const request = clientRequest("/v1/systemone", { body: { ...decisionBody, model: "router" } });
    const readBody = vi.spyOn(request, "json");
    const cloneRequest = vi.spyOn(request, "clone");
    const response = await systemonePost(request);
    expect(response.status).toBe(200);
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(cloneRequest).not.toHaveBeenCalled();
    expect(aliasReads).toBe(1);
    expect(mocks.systemoneCore).toHaveBeenCalledWith(expect.objectContaining({
      body: { ...decisionBody, model: "router" },
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
    }));
  });

  it.each([
    ["missing key", {}],
    ["invalid key", { Authorization: "Bearer invalid-key" }],
  ])("preserves %s authentication before provider authorization", async (_label, headers) => {
    mocks.settings.requireApiKey = true;
    mocks.record = { policy: { providerAccess: "allowlist" } };
    const response = await entrances[5].invoke({ keyLocation: null, headers });
    expect(response.status).toBe(401);
    expect(mocks.getApiKeyByKey).not.toHaveBeenCalled();
    expectNoProviderAttempt();
  });

  it.each([
    ["model", { ...decisionBody }],
    ["state", { model: "oc/jev-1.13-free", questions: decisionBody.questions }],
    ["questions", { model: "oc/jev-1.13-free", state: decisionBody.state }],
  ])("preserves missing %s validation before provider authorization", async (field, body) => {
    mocks.record = { policy: { providerAccess: "allowlist" } };
    const response = await entrances[5].invoke({ body });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain(field);
    expect(mocks.getApiKeyByKey).not.toHaveBeenCalled();
    expectNoProviderAttempt();
  });

  it("preserves malformed JSON validation without an upstream attempt", async () => {
    mocks.record = { policy: { providerAccess: "allowlist" } };
    const response = await systemonePost(clientRequest("/v1/systemone", { body: "{bad json" }));
    expect(response.status).toBe(400);
    expect(mocks.getApiKeyByKey).not.toHaveBeenCalled();
    expectNoProviderAttempt();
  });
});
