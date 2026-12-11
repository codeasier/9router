import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCombos: vi.fn(),
  getComboByName: vi.fn(),
  getProviderConnections: vi.fn(),
  getProviderNodes: vi.fn(),
  getSettings: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { GET, buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { GET: getComboProtocols } = await import("../../src/app/api/combos/[id]/protocols/route.js");
const { modelProtocols } = await import("../../src/sse/services/modelProtocols.js");

beforeEach(() => {
  vi.resetAllMocks();
  db.getCombos.mockResolvedValue([]);
  db.getComboByName.mockImplementation(async (name) => (await db.getCombos()).find((c) => c.name === name));
  db.getProviderConnections.mockResolvedValue([]);
  db.getProviderNodes.mockResolvedValue([]);
  db.getSettings.mockResolvedValue({});
  db.getCustomModels.mockResolvedValue([]);
  db.getModelAliases.mockResolvedValue({});
});

describe("native protocol metadata", () => {
  it("uses actual transports, model guards, and the native Gemini wire", () => {
    expect(modelProtocols("kimi", "k3.1-pro", {}, [])).toEqual([
      "openai-chat", "openai-responses", "anthropic-messages",
    ]);
    expect(modelProtocols("opencode-zen", "muse-spark-1.3", {}, [])).toEqual(["openai-responses"]);
    expect(modelProtocols("gemini", "gemini-2.5-pro", {}, [])).toEqual(["google-generate-content"]);
    expect(modelProtocols("antigravity", "gemini-2.5-pro", {}, [])).toBeNull();
    expect(modelProtocols("openai", "text-embedding-3-small", {}, [])).toBeNull();
    expect(modelProtocols("not-a-provider", "any", {}, [])).toBeNull();
  });

  it("respects compatible-node API type and all active account overrides", () => {
    const provider = "openai-compatible-custom";
    const chat = { provider, providerSpecificData: { apiType: "chat" } };
    const responses = { provider, providerSpecificData: { apiType: "responses" } };
    expect(modelProtocols(provider, "example", {}, [chat])).toEqual(["openai-chat"]);
    expect(modelProtocols(provider, "example", {}, [responses])).toEqual(["openai-responses"]);
    expect(modelProtocols(provider, "example", {}, [chat, responses])).toBeNull();
    expect(modelProtocols(provider, "example", {}, [])).toBeNull();
    const forced = { provider: "kimi", providerSpecificData: { modelConfigs: { "k3.1-pro": { protocol: "messages" } } } };
    expect(modelProtocols("kimi", "k3.1-pro", {}, [forced])).toEqual(["anthropic-messages"]);
    expect(modelProtocols("kimi", "k3.1-pro", { modelOverrides: { "kimi/k3.1-pro": { protocol: "responses" } } }, [])).toEqual(["openai-responses"]);
    const unusedAccount = { provider: "opencode", providerSpecificData: { modelConfigs: { "union-alpha": { protocol: "chat" } } } };
    expect(modelProtocols("opencode", "union-alpha", {}, [unusedAccount])).toEqual(["anthropic-messages"]);
  });

  it("publishes combo intersections, nested names and aliases without upstream probes", async () => {
    const combos = [
      { name: "inner", models: ["kimi/k3.1-pro", "openai/gpt-4o"] },
      { name: "outer", models: ["shortcut", "deepseek/deepseek-chat"] },
      { name: "disjoint", models: ["openai/gpt-4o", "gemini/gemini-2.5-pro"] },
      { name: "unknown", models: ["openai/gpt-4o", "missing/model"] },
      { name: "cycle-a", models: ["cycle-b"] },
      { name: "cycle-b", models: ["cycle-a"] },
      { name: "empty", models: [] },
      { name: "web", kind: "webSearch", models: ["openai/gpt-4o"] },
    ];
    db.getCombos.mockResolvedValue(combos);
    db.getModelAliases.mockResolvedValue({ shortcut: "inner" });
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const response = await GET();
      const body = await response.json();
      expect(response.status).toBe(200);
      for (const name of ["inner", "outer"]) {
        expect(body.data.find((entry) => entry.id === name)).toMatchObject({
          protocols: ["openai-chat"], recommended_protocol: "openai-chat",
        });
      }
      for (const name of ["disjoint", "unknown", "cycle-a", "cycle-b", "empty"]) {
        const entry = body.data.find((row) => row.id === name);
        expect(entry).not.toHaveProperty("protocols");
        expect(entry).not.toHaveProperty("recommended_protocol");
      }
      expect(body.data.some((row) => row.id === "web")).toBe(false);
      const web = await buildModelsList(["webSearch"], { combosOnly: true });
      expect(web[0]).not.toHaveProperty("protocols");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("publishes manually configured combo protocols over derivation", async () => {
    db.getCombos.mockResolvedValue([{
      name: "manual",
      models: ["gemini/gemini-2.5-pro"],
      capabilities: {
        protocols: ["openai-chat", "openai-responses"],
        recommendedProtocol: "openai-responses",
      },
    }]);
    let body = await (await GET()).json();
    expect(body.data[0]).toMatchObject({
      protocols: ["openai-chat", "openai-responses"],
      recommended_protocol: "openai-responses",
    });
    expect(body.data[0].capabilities).not.toHaveProperty("protocols");
    expect(body.data[0].capabilities).not.toHaveProperty("recommendedProtocol");
    // Stored values still publish when the routing snapshot is unavailable.
    db.getSettings.mockRejectedValue(new Error("unavailable"));
    body = await (await GET()).json();
    expect(body.data[0]).toMatchObject({
      protocols: ["openai-chat", "openai-responses"],
      recommended_protocol: "openai-responses",
    });
  });

  it("exposes the automatic list for the properties dialog, ignoring stored overrides", async () => {
    db.getCombos.mockResolvedValue([{
      id: "combo-1",
      name: "manual",
      models: ["kimi/k3.1-pro"],
      capabilities: { protocols: ["openai-chat"], recommendedProtocol: "openai-chat" },
    }]);
    const response = await getComboProtocols(null, { params: Promise.resolve({ id: "combo-1" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      recommended_protocol: "openai-chat",
    });
  });

  it("repairs a stored recommendation outside the configured list", async () => {
    db.getCombos.mockResolvedValue([{
      name: "manual",
      models: ["kimi/k3.1-pro"],
      capabilities: { protocols: ["openai-chat"], recommendedProtocol: "openai-responses" },
    }]);
    const body = await (await GET()).json();
    expect(body.data[0]).toMatchObject({
      protocols: ["openai-chat"],
      recommended_protocol: "openai-chat",
    });
  });

  it("resolves a compatible node prefix using its selected account", async () => {
    const provider = "openai-compatible-custom";
    db.getCombos.mockResolvedValue([{ name: "custom", models: ["my-prefix/model"] }]);
    db.getProviderNodes.mockImplementation(async ({ type }) => type === "openai-compatible" ? [{ id: provider, prefix: "my-prefix" }] : []);
    db.getProviderConnections.mockResolvedValue([{ provider, providerSpecificData: { apiType: "responses" } }]);
    const body = await (await GET()).json();
    expect(body.data[0]).toMatchObject({ protocols: ["openai-responses"], recommended_protocol: "openai-responses" });
  });

  it("derives the combo fields from its configured members", async () => {
    db.getCombos.mockResolvedValue([{ name: "gem", models: ["gemini/gemini-2.5-pro"] }]);
    db.getSettings.mockResolvedValue({ capacityAdapter: { vision: { enabled: true, models: ["openai/gpt-4o"] } } });
    let body = await (await GET()).json();
    expect(body.data[0].protocols).toEqual(["google-generate-content"]);
    db.getSettings.mockResolvedValue({ comboStrategies: { gem: { fallbackStrategy: "fusion", judgeModel: "openai/gpt-4o" } } });
    body = await (await GET()).json();
    expect(body.data[0].protocols).toEqual(["google-generate-content"]);
  });

  it("omits metadata when the routing snapshot cannot be read", async () => {
    db.getCombos.mockResolvedValue([{ name: "test", models: ["kimi/k3.1-pro"] }]);
    db.getSettings.mockRejectedValue(new Error("unavailable"));
    const body = await (await GET()).json();
    expect(body.data[0]).not.toHaveProperty("protocols");
    expect(body.data[0]).not.toHaveProperty("recommended_protocol");
  });
});
