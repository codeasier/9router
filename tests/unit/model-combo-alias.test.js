import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getComboByName: vi.fn(),
  getModelAliases: vi.fn(),
  getProviderNodes: vi.fn(),
  getProviderConnections: vi.fn(),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected real database access"); },
}));

import { getComboModels, getModelInfo, resolveComboTarget } from "@/sse/services/model.js";

let combos;
let aliases;

beforeEach(() => {
  vi.resetAllMocks();
  combos = [
    { name: "Main", models: ["openai/model-a", "cx/model-b"] },
    { name: "Other", models: ["openai/model-c"] },
  ];
  aliases = {};
  db.getComboByName.mockImplementation(async (name) => combos.find((combo) => combo.name === name) || null);
  db.getModelAliases.mockImplementation(async () => aliases);
  db.getProviderNodes.mockResolvedValue([]);
  db.getProviderConnections.mockResolvedValue([]);
});

describe("combo resolution", () => {
  it("resolves the exact combo before consulting even a conflicting alias", async () => {
    aliases.Main = "Other";
    expect(await resolveComboTarget("Main")).toEqual(combos[0]);
    expect(await getComboModels("Main")).toBe(combos[0].models);
    expect(await getModelInfo("Main")).toEqual({ provider: null, model: "Main" });
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it.each(["main", "MAIN"])("does not turn the case variant %s into a combo", async (name) => {
    expect(await resolveComboTarget(name)).toBeNull();
    expect(await getComboModels(name)).toBeNull();
    expect(await getModelInfo(name)).toEqual({ provider: "openai", model: name });
  });

  it("resolves a bare string alias chain and exposes the canonical name to nested chat", async () => {
    aliases = { fast: "next", next: "Main" };
    expect(await resolveComboTarget("fast")).toEqual(combos[0]);
    expect(await getComboModels("fast")).toBe(combos[0].models);
    db.getModelAliases.mockClear();
    expect(await getModelInfo("fast")).toEqual({ provider: null, model: "Main" });
    expect(db.getModelAliases).toHaveBeenCalledTimes(1);
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });

  it("applies combo-first precedence at intermediate alias hops", async () => {
    aliases = { fast: "Main", Main: "fast" };
    expect(await resolveComboTarget("fast")).toEqual(combos[0]);
    expect(await getModelInfo("fast")).toEqual({ provider: null, model: "Main" });
  });

  it("retains case-sensitive alias targets", async () => {
    aliases = { fast: "main" };
    expect(await resolveComboTarget("fast")).toBeNull();
    aliases = { fast: "Main" };
    expect(await resolveComboTarget("FAST")).toBeNull();
    expect(await resolveComboTarget("fast")).toEqual(combos[0]);
  });

  it.each(["openai/Main", "cx/Main", "openrouter/vendor/Main"])("does not read combos or aliases for %s", async (name) => {
    aliases[name] = "Main";
    combos.push({ name, models: ["openai/unreachable"] });
    expect(await resolveComboTarget(name)).toBeNull();
    expect(await getComboModels(name)).toBeNull();
    const [prefix, ...parts] = name.split("/");
    expect(await getModelInfo(name)).toEqual({
      provider: prefix === "cx" ? "codex" : prefix,
      model: parts.join("/"),
    });
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it("preserves user-defined provider node prefix routing", async () => {
    db.getProviderNodes.mockImplementation(async ({ type }) => type === "openai-compatible"
      ? [{ prefix: "custom", id: "openai-compatible-node" }]
      : []);
    expect(await getModelInfo("custom/Main")).toEqual({ provider: "openai-compatible-node", model: "Main" });
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it.each([
    ["slash", "cx/Main", "codex"],
    ["object", { provider: "cx", model: "Main" }, "codex"],
    ["object-null", { provider: null, model: "Main" }, "openai"],
  ])("keeps %s model aliases out of combo routing", async (name, target, provider) => {
    aliases[name] = target;
    expect(await resolveComboTarget(name)).toBeNull();
    expect(await getComboModels(name)).toBeNull();
    expect(await getModelInfo(name)).toEqual({ provider, model: provider === "openai" ? name : "Main" });
    expect(db.getComboByName.mock.calls.every(([value]) => value === name)).toBe(true);
  });

  it("does not follow inherited alias-map properties", async () => {
    aliases = Object.create({ inherited: "Main" });
    expect(await resolveComboTarget("inherited")).toBeNull();
  });

  it.each([undefined, null, "", 123])("returns null without DB reads for non-target %s", async (name) => {
    expect(await resolveComboTarget(name)).toBeNull();
    expect(await getComboModels(name)).toBeNull();
    expect(db.getComboByName).not.toHaveBeenCalled();
    expect(db.getModelAliases).not.toHaveBeenCalled();
  });

  it("recognizes empty combos but keeps getComboModels' null contract", async () => {
    combos.push({ name: "Empty", models: [] });
    aliases.fast = "Empty";
    expect(await resolveComboTarget("Empty")).toEqual({ name: "Empty", models: [] });
    expect(await resolveComboTarget("fast")).toEqual({ name: "Empty", models: [] });
    expect(await getComboModels("Empty")).toBeNull();
    expect(await getComboModels("fast")).toBeNull();
    expect(await getModelInfo("fast")).toEqual({ provider: null, model: "Empty" });
  });

  it("does not impose a short limit on valid alias chains", async () => {
    for (let i = 0; i < 50; i++) aliases[`hop-${i}`] = i === 49 ? "Main" : `hop-${i + 1}`;
    expect(await resolveComboTarget("hop-0")).toEqual(combos[0]);
    expect(db.getModelAliases).toHaveBeenCalledTimes(1);
  });

  it("preserves inference and built-in aliases for ordinary models", async () => {
    expect(await getModelInfo("gpt-4o")).toEqual({ provider: "openai", model: "gpt-4o" });
    expect(await getModelInfo("grok-build")).toEqual({ provider: "grok-cli", model: "grok-build" });
    expect(await getComboModels("missing")).toBeNull();
  });

  it("reuses one alias read for ordinary model alias resolution", async () => {
    aliases.fast = "cx/model-a";
    expect(await getModelInfo("fast")).toEqual({ provider: "codex", model: "model-a" });
    expect(db.getModelAliases).toHaveBeenCalledTimes(1);
  });
});

describe("invalid alias chains and lookup failures", () => {
  it.each([
    { loop: "loop" },
    { loop: "middle", middle: "loop" },
    { loop: "a", a: "b", b: "a" },
  ])("fails closed on cycles in %j without provider inference", async (cyclic) => {
    aliases = cyclic;
    for (const resolve of [resolveComboTarget, getComboModels, getModelInfo]) {
      await expect(resolve("loop")).rejects.toMatchObject({ code: "model_alias_cycle" });
    }
    aliases = { "claude-loop": "claude-loop" };
    await expect(getModelInfo("claude-loop")).rejects.toMatchObject({ code: "model_alias_cycle" });
    expect(db.getProviderNodes).not.toHaveBeenCalled();
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });

  it.each(["getComboByName", "getModelAliases"])("propagates %s DB errors", async (getter) => {
    const failure = new Error("fixture database unavailable");
    db[getter].mockRejectedValue(failure);
    for (const resolve of [resolveComboTarget, getComboModels, getModelInfo]) {
      await expect(resolve("fast")).rejects.toBe(failure);
    }
    expect(db.getProviderConnections).not.toHaveBeenCalled();
  });
});

it("preserves getComboModels under partial combo-only DB mocks", async () => {
  vi.resetModules();
  vi.doMock("@/lib/localDb", () => ({ getComboByName: db.getComboByName }));
  try {
    const partial = await import("@/sse/services/model.js");
    expect(await partial.getComboModels("openai/Main")).toBeNull();
    expect(await partial.getComboModels("Main")).toBe(combos[0].models);
    expect(await partial.resolveComboTarget("Main")).toEqual(combos[0]);
  } finally {
    vi.doMock("@/lib/localDb", () => db);
    vi.resetModules();
  }
});
