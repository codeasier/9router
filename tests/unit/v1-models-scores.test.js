import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCapabilityScore, getCapabilityScoreInfo } from "../../open-sse/providers/capabilityScores.js";

const db = vi.hoisted(() => ({
  getCombos: vi.fn(), getComboByName: vi.fn(), getProviderConnections: vi.fn(),
  getProviderNodes: vi.fn(), getSettings: vi.fn(), getCustomModels: vi.fn(), getModelAliases: vi.fn(),
}));
const live = vi.hoisted(() => ({ resolveKiroModels: vi.fn() }));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));
vi.mock("open-sse/services/kiroModels.js", () => live);

const { GET, buildModelsList } = await import("../../src/app/api/v1/models/route.js");

beforeEach(() => {
  vi.resetAllMocks();
  db.getCombos.mockResolvedValue([]);
  db.getComboByName.mockImplementation(async (name) => (await db.getCombos()).find((c) => c.name === name));
  db.getProviderConnections.mockResolvedValue([]);
  db.getProviderNodes.mockResolvedValue([]);
  db.getSettings.mockResolvedValue({});
  db.getCustomModels.mockResolvedValue([]);
  db.getModelAliases.mockResolvedValue({});
  live.resolveKiroModels.mockResolvedValue(null);
});

describe("capability scores", () => {
  it("uses exact canonical IDs and leaves unrecognized models unknown", () => {
    expect(getCapabilityScore("anthropic/claude-opus-4-6")).toBe(76);
    expect(getCapabilityScore("KIMI-K2.5")).toBe(71);
    expect(getCapabilityScoreInfo("claude-opus-4-6")).toEqual({ score: 76, estimated: false });
    expect(getCapabilityScoreInfo("glm-5.3")).toEqual({ score: 83, estimated: true });
    for (const id of ["claude-opus-4-6-unreleased", "glm-5.5", "unknown", "toString", ""]) {
      expect(getCapabilityScore(id)).toBeUndefined();
    }
  });

  it("resolves transport and reasoning variants to their base model", () => {
    expect(getCapabilityScore("gpt-6.2-sol-parallel")).toBe(95);
    expect(getCapabilityScore("gpt-6.2-sol[1m]")).toBe(95);
    expect(getCapabilityScore("gemini-4-hydrogen-medium")).toBe(87);
    expect(getCapabilityScore("gemini-3.8-flash-high")).toBe(80);
    // Only strip a suffix when the base is scored; family names keep their own lookup.
    expect(getCapabilityScore("gemini-4-hydrogen-ultra")).toBeUndefined();
    expect(getCapabilityScore("glm-5.3-flash")).toBe(78);
  });

  it("publishes the minimum across nested combos and resolved aliases on GET", async () => {
    db.getCombos.mockResolvedValue([
      { name: "inner", models: ["anthropic/claude-opus-4-6", "kimi/kimi-k2.5"] },
      { name: "outer", models: ["shortcut", "glm/glm-5"] },
      { name: "single", models: ["anthropic/claude-opus-4-6"] },
    ]);
    db.getModelAliases.mockResolvedValue({ shortcut: "inner" });
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const body = await (await GET()).json();
      expect(body.data.find((m) => m.id === "inner").capability_score).toBe(71);
      expect(body.data.find((m) => m.id === "outer").capability_score).toBe(71);
      expect(body.data.find((m) => m.id === "single")).toMatchObject({
        capability_score: 76, protocols: expect.arrayContaining(["anthropic-messages"]),
      });
      // Measured, non-custom combos carry no estimate flag.
      for (const entry of body.data) expect(entry).not.toHaveProperty("capability_score_estimated");
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it("omits scores for unknown, empty, cyclic and non-LLM members", async () => {
    db.getCombos.mockResolvedValue([
      { name: "unknown", models: ["kimi/kimi-k2.5", "kimi/not-scored"] },
      { name: "unknown-provider", models: ["bogus/claude-opus-4-6"] },
      { name: "empty", models: [] },
      { name: "cycle1", models: ["cycle2"] }, { name: "cycle2", models: ["cycle1"] },
      { name: "web", kind: "webSearch", models: ["anthropic/claude-opus-4-6"] },
    ]);
    const body = await (await GET()).json();
    for (const entry of body.data) {
      expect(entry).not.toHaveProperty("capability_score");
      expect(entry).not.toHaveProperty("capability_score_estimated");
    }
    const web = await buildModelsList(["webSearch"], { combosOnly: true });
    expect(web[0]).not.toHaveProperty("capability_score");
  });

  it("omits scores if custom-model state cannot be read", async () => {
    db.getCombos.mockResolvedValue([{ name: "model", models: ["anthropic/claude-opus-4-6"] }]);
    db.getCustomModels.mockRejectedValue(new Error("db unavailable"));
    const body = await (await GET()).json();
    expect(body.data[0]).not.toHaveProperty("capability_score");
  });

  it("scores a custom model by name and marks it estimated", async () => {
    db.getCombos.mockResolvedValue([
      { name: "glm-5.3", models: ["volceapi/glm-5.3"] },
      { name: "zhipu-glm-5.4", models: ["volceapi/zhipu/glm-5.4"] },
      { name: "gpt-6.2-sol", models: ["cx/gpt-6.2-sol-parallel"] },
      { name: "opus", models: ["anthropic/claude-opus-4-6"] },
      { name: "collision", models: ["kimi/moonshotai/kimi-k2.5"] },
    ]);
    db.getCustomModels.mockResolvedValue([
      { providerAlias: "volceapi", id: "glm-5.3" },
      { providerAlias: "volceapi", id: "zhipu/glm-5.4" },
      { providerAlias: "kimi", id: "Kimi-K2.5" },
    ]);
    const body = await (await GET()).json();
    // Passthrough providers publish no static catalog: the declared ID is the
    // only handle the gateway has, so it is scored but flagged advisory.
    expect(body.data.find((m) => m.id === "glm-5.3")).toMatchObject({
      capability_score: 83, capability_score_estimated: true,
    });
    expect(body.data.find((m) => m.id === "zhipu-glm-5.4")).toMatchObject({
      capability_score: 84, capability_score_estimated: true,
    });
    // A cross-benchmark estimate is flagged even without a custom registration.
    expect(body.data.find((m) => m.id === "gpt-6.2-sol")).toMatchObject({
      capability_score: 95, capability_score_estimated: true,
    });
    // A measured catalog model that no custom entry shadows carries no flag.
    expect(body.data.find((m) => m.id === "opus")).toMatchObject({ capability_score: 76 });
    expect(body.data.find((m) => m.id === "opus")).not.toHaveProperty("capability_score_estimated");
    expect(body.data.find((m) => m.id === "collision")).toMatchObject({
      capability_score: 71, capability_score_estimated: true,
    });
  });

  it("publishes an explicit combo score over the derived minimum", async () => {
    db.getCombos.mockResolvedValue([
      { name: "inner", models: ["anthropic/claude-opus-4-6"], capabilities: { capabilityScore: 90 } },
      { name: "outer", models: ["inner"] },
      { name: "outer-with-weak-seat", models: ["inner", "kimi/kimi-k2.5"] },
      { name: "auto", models: ["anthropic/claude-opus-4-6"] },
    ]);
    const body = await (await GET()).json();
    expect(body.data.find((m) => m.id === "inner")).toMatchObject({
      capability_score: 90, capability_score_estimated: true,
    });
    // The override is published at top level, never inside `capabilities`.
    expect(body.data.find((m) => m.id === "inner").capabilities).not.toHaveProperty("capabilityScore");
    // Parent combos keep the worst-case rule, including a nested override.
    expect(body.data.find((m) => m.id === "outer").capability_score).toBe(90);
    expect(body.data.find((m) => m.id === "outer-with-weak-seat").capability_score).toBe(71);
    expect(body.data.find((m) => m.id === "auto").capability_score).toBe(76);
  });

  it("keeps protocol metadata independent of scores for client-side eligibility", async () => {
    db.getCombos.mockResolvedValue([
      { name: "a", models: ["anthropic/claude-opus-4-5"], capabilities: { protocols: ["openai-chat"] } },
      { name: "b", models: ["anthropic/claude-opus-4-6"], capabilities: { protocols: ["openai-chat", "anthropic-messages"], recommendedProtocol: "openai-chat" } },
      { name: "c", models: ["kimi/kimi-k2.5"], capabilities: { protocols: ["anthropic-messages"] } },
    ]);
    const { data } = await (await GET()).json();
    expect(data.map(({ capability_score }) => capability_score)).toEqual([77, 76, 71]);
    expect(data.filter((m) => m.protocols?.includes("anthropic-messages"))
      .sort((a, b) => b.capability_score - a.capability_score).map((m) => m.id)).toEqual(["b", "c"]);
    expect(data[1].recommended_protocol).toBe("openai-chat");
  });

  it("scores enabled catalog IDs and flags custom overrides", async () => {
    db.getProviderConnections.mockResolvedValue([
      { provider: "anthropic", providerSpecificData: { enabledModels: ["claude-opus-4-6", "claude-sonnet-4-5-20250929"] } },
      { provider: "kimi", providerSpecificData: { enabledModels: ["kimi-k2.5"] } },
    ]);
    db.getCustomModels.mockResolvedValue([{ providerAlias: "anthropic", id: "claude-sonnet-4-5-20250929" }]);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((m) => m.id === "anthropic/claude-opus-4-6")).toMatchObject({ capability_score: 76 });
      expect(models.find((m) => m.id === "anthropic/claude-opus-4-6")).not.toHaveProperty("capability_score_estimated");
      expect(models.find((m) => m.id === "anthropic/claude-sonnet-4-5-20250929")).toMatchObject({
        capability_score: 71, capability_score_estimated: true,
      });
      expect(models.find((m) => m.id === "kimi/kimi-k2.5")).toMatchObject({ capability_score: 71 });
    } finally { fetch.mockRestore(); }
  });

  it("scores known live IDs and omits unknown and non-LLM live IDs", async () => {
    db.getProviderConnections.mockResolvedValue([{ provider: "kiro" }]);
    live.resolveKiroModels.mockResolvedValue({ models: [
      { id: "anthropic/claude-opus-4-6" },
      { id: "new-unknown" },
      { id: "kimi-k2.5", type: "embedding" },
    ] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const models = await buildModelsList(["llm", "embedding"]);
      expect(models.find((m) => m.id === "kr/anthropic/claude-opus-4-6").capability_score).toBe(76);
      expect(models.find((m) => m.id === "kr/new-unknown")).not.toHaveProperty("capability_score");
      expect(models.find((m) => m.id === "kr/kimi-k2.5")).not.toHaveProperty("capability_score");
    } finally { fetch.mockRestore(); }
  });
});
