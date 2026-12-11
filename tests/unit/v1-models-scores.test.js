import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCapabilityScore } from "../../open-sse/providers/capabilityScores.js";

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
    for (const id of ["claude-opus-4-6-unreleased", "glm-5.3", "unknown", "toString", ""]) {
      expect(getCapabilityScore(id)).toBeUndefined();
    }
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
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it("omits scores for unknown, custom, empty, cyclic and non-LLM members", async () => {
    db.getCombos.mockResolvedValue([
      { name: "unknown", models: ["kimi/kimi-k2.5", "kimi/not-scored"] },
      { name: "unknown-provider", models: ["bogus/claude-opus-4-6"] },
      { name: "custom", models: ["kimi/kimi-k2.5"] },
      { name: "empty", models: [] },
      { name: "cycle1", models: ["cycle2"] }, { name: "cycle2", models: ["cycle1"] },
      { name: "web", kind: "webSearch", models: ["anthropic/claude-opus-4-6"] },
    ]);
    db.getCustomModels.mockResolvedValue([{ providerAlias: "kimi", id: "kimi-k2.5" }]);
    const body = await (await GET()).json();
    for (const entry of body.data) expect(entry).not.toHaveProperty("capability_score");
    const web = await buildModelsList(["webSearch"], { combosOnly: true });
    expect(web[0]).not.toHaveProperty("capability_score");
  });

  it("omits scores if custom-model state cannot be read", async () => {
    db.getCombos.mockResolvedValue([{ name: "model", models: ["anthropic/claude-opus-4-6"] }]);
    db.getCustomModels.mockRejectedValue(new Error("db unavailable"));
    const body = await (await GET()).json();
    expect(body.data[0]).not.toHaveProperty("capability_score");
  });

  it("does not score a vendor-prefixed ID that collides with a custom model", async () => {
    db.getCombos.mockResolvedValue([{ name: "custom", models: ["kimi/moonshotai/kimi-k2.5"] }]);
    db.getCustomModels.mockResolvedValue([{ providerAlias: "kimi", id: "Kimi-K2.5" }]);
    const body = await (await GET()).json();
    expect(body.data[0]).not.toHaveProperty("capability_score");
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

  it("scores enabled catalog IDs but excludes explicit custom and non-chat entries", async () => {
    db.getProviderConnections.mockResolvedValue([
      { provider: "anthropic", providerSpecificData: { enabledModels: ["claude-opus-4-6", "claude-sonnet-4-5-20250929"] } },
      { provider: "kimi", providerSpecificData: { enabledModels: ["kimi-k2.5"] } },
    ]);
    db.getCustomModels.mockResolvedValue([{ providerAlias: "anthropic", id: "claude-sonnet-4-5-20250929" }]);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((m) => m.id === "anthropic/claude-opus-4-6").capability_score).toBe(76);
      expect(models.find((m) => m.id === "anthropic/claude-sonnet-4-5-20250929")).not.toHaveProperty("capability_score");
      expect(models.find((m) => m.id === "kimi/kimi-k2.5").capability_score).toBe(71);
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
