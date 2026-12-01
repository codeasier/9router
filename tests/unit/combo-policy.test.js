import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getApiKeyByKey: vi.fn(),
  getComboByName: vi.fn(),
  getModelAliases: vi.fn(),
  getProviderNodes: vi.fn(),
  getProviderConnections: vi.fn(),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected real database access"); },
}));
vi.mock("@/sse/utils/logger.js", () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }));

import { checkComboPolicyResponse } from "@/sse/services/comboPolicy.js";
import { _resetKeyPolicyState } from "@/sse/services/keyPolicy.js";

const KEY = "sk-combo-policy-fixture";
let combos;
let aliases;

beforeEach(() => {
  vi.resetAllMocks();
  _resetKeyPolicyState();
  combos = [
    { name: "Main", models: ["openai/model-a"] },
    { name: "Night Shift", models: ["cx/model-b"] },
    { name: "Other", models: ["openai/model-c"] },
  ];
  aliases = { fast: "next", next: "Main", modelAlias: "openai/model-a" };
  db.getApiKeyByKey.mockResolvedValue({ policy: { blockedCombos: ["Main"] } });
  db.getComboByName.mockImplementation(async (name) => combos.find((combo) => combo.name === name) || null);
  db.getModelAliases.mockImplementation(async () => aliases);
  db.getProviderNodes.mockResolvedValue([]);
  db.getProviderConnections.mockResolvedValue([]);
});

afterEach(() => _resetKeyPolicyState());

function setBlocked(patterns) {
  db.getApiKeyByKey.mockResolvedValue({ policy: { blockedCombos: patterns } });
}

async function expectBlocked(requested, canonical = requested, options) {
  const response = await checkComboPolicyResponse(KEY, requested, options);
  expect(response).toBeInstanceOf(Response);
  expect(response.status).toBe(403);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toEqual({
    error: {
      type: "invalid_request_error",
      code: "combo_blocked",
      message: `API key policy blocks combo "${canonical}"`,
    },
  });
}

describe("combo blacklist matching", () => {
  it.each(["Main", "main", "MAIN", "  mAiN  "])("blocks an exact canonical combo using normalized pattern %s", async (pattern) => {
    setBlocked([pattern]);
    await expectBlocked("Main");
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it.each(["*", "Ma*", "*ain", "*AI*", "M**n"])("supports the '*' wildcard in %s", async (pattern) => {
    setBlocked([pattern]);
    await expectBlocked("Main");
  });

  it("lets '*' match an empty substring", async () => {
    setBlocked(["Ma*in"]);
    await expectBlocked("Main");
  });

  it("matches wildcard patterns with spaces case-insensitively", async () => {
    setBlocked([" night * "]);
    await expectBlocked("Night Shift");
  });

  it.each(["Mai", "ain", "*ai", "Ma", "Ma*n-extra", "Other"])("does not partially match pattern %s", async (pattern) => {
    setBlocked([pattern]);
    expect(await checkComboPolicyResponse(KEY, "Main")).toBeNull();
  });

  it("allows a nonblocked combo", async () => {
    expect(await checkComboPolicyResponse(KEY, "Other")).toBeNull();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it.each([
    ["name.v1", "nameXv1"],
    ["name+", "nameee"],
    ["name?", "nam"],
    ["name[ab]", "namea"],
    ["name(x)", "namex"],
    ["name{2}", "namee"],
    ["name|other", "other"],
    ["^name", "name"],
    ["name$", "name"],
    ["name\\d", "name1"],
    ["name]", "name"],
  ])("treats regex syntax in %s literally", async (pattern, nonliteral) => {
    combos.push({ name: pattern, models: ["openai/literal"] }, { name: nonliteral, models: ["openai/other"] });
    setBlocked([pattern]);
    await expectBlocked(pattern);
    expect(await checkComboPolicyResponse(KEY, nonliteral)).toBeNull();
  });

  it("combines literal metacharacters and '*' safely", async () => {
    combos.push({ name: "Release.[v1]+(fast)", models: ["openai/a"] }, { name: "ReleaseXv1fast", models: ["openai/b"] });
    setBlocked(["Release.[v1]+(*)"]);
    await expectBlocked("Release.[v1]+(fast)");
    expect(await checkComboPolicyResponse(KEY, "ReleaseXv1fast")).toBeNull();
  });
});

describe("only actual resolved combos are blocked", () => {
  it("blocks direct and chained combo aliases by canonical name", async () => {
    for (const requested of ["Main", "next", "fast"]) await expectBlocked(requested, "Main");
  });

  it("matches the canonical name, not the alias spelling", async () => {
    setBlocked(["fast", "next"]);
    expect(await checkComboPolicyResponse(KEY, "fast")).toBeNull();
  });

  it("blocks alias chains using canonical-name wildcard patterns", async () => {
    setBlocked(["m*"]);
    await expectBlocked("fast", "Main");
  });

  it("preserves direct combo precedence over conflicting aliases", async () => {
    aliases.Main = "Other";
    await expectBlocked("Main");
  });

  it.each(["main", "MAIN", "missing", "modelAlias", "openai/Main", "cx/Main", "openrouter/vendor/Main"])("does not block noncombo %s even with '*'", async (requested) => {
    setBlocked(["*"]);
    expect(await checkComboPolicyResponse(KEY, requested)).toBeNull();
    expect(db.getProviderNodes).not.toHaveBeenCalled();
    expect(db.getProviderConnections).not.toHaveBeenCalled();
    if (requested.includes("/")) {
      expect(db.getComboByName).not.toHaveBeenCalled();
      expect(db.getModelAliases).not.toHaveBeenCalled();
    }
  });

  it("does not treat legacy object model aliases as combos", async () => {
    aliases.legacy = { provider: "openai", model: "Main" };
    setBlocked(["*"]);
    expect(await checkComboPolicyResponse(KEY, "legacy")).toBeNull();
  });

  it("blocks existing empty combos too", async () => {
    combos.push({ name: "Empty", models: [] });
    aliases.emptyAlias = "Empty";
    setBlocked(["Empty"]);
    await expectBlocked("Empty");
    await expectBlocked("emptyAlias", "Empty");
  });

  it("accepts an already resolved search/fetch combo without further model DB reads", async () => {
    await expectBlocked("requested-alias", "Main", { comboName: "Main" });
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it("allows a known nonblocked search/fetch combo without further DB reads", async () => {
    expect(await checkComboPolicyResponse(KEY, "search-alias", { comboName: "Other", comboModels: ["openai/model-c"] })).toBeNull();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });
});

describe("early exits and error propagation", () => {
  it.each([undefined, null, ""])("performs no reads without an API key (%s)", async (key) => {
    expect(await checkComboPolicyResponse(key, "Main")).toBeNull();
    expect(db.getApiKeyByKey).not.toHaveBeenCalled();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it.each([null, undefined, {}, { maxConcurrent: 1 }, { blockedCombos: [] }, { blockedCombos: [" ", null, 42] }])("does no model DB reads without normalized blacklists (%j)", async (policy) => {
    db.getApiKeyByKey.mockResolvedValue({ policy });
    aliases.loop = "loop";
    expect(await checkComboPolicyResponse(KEY, "loop")).toBeNull();
    expect(await checkComboPolicyResponse(KEY, "Main", { comboName: "Main" })).toBeNull();
    expect(db.getApiKeyByKey).toHaveBeenCalledTimes(1);
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
    expect(db.getProviderNodes).not.toHaveBeenCalled();
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });

  it("allows unknown keys without model DB reads", async () => {
    db.getApiKeyByKey.mockResolvedValue(null);
    expect(await checkComboPolicyResponse(KEY, "Main")).toBeNull();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it("fails closed on alias cycles instead of guessing an upstream", async () => {
    aliases.loop = "loop";
    await expect(checkComboPolicyResponse(KEY, "loop")).rejects.toMatchObject({ code: "model_alias_cycle" });
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });

  it.each(["getApiKeyByKey", "getComboByName", "getModelAliases"])("propagates %s DB failures", async (getter) => {
    const failure = new Error("fixture database unavailable");
    db[getter].mockRejectedValue(failure);
    await expect(checkComboPolicyResponse(KEY, "fast")).rejects.toBe(failure);
  });
});
