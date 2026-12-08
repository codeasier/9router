import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("../../open-sse/utils/stream.js", () => ({
  COLORS: { red: "", reset: "" },
  createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

function jsonResponse() {
  return {
    response: new Response(JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop", index: 0 }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
    headers: {},
    transformedBody: null,
  };
}

describe("handleChatCore per-model overrides", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue(jsonResponse());
  });

  it.each([
    { clientEffort: "low", connectionThinking: undefined, model: "gemini-3.8-flash", level: "high" },
    { clientEffort: undefined, connectionThinking: undefined, model: "gemini-3.8-flash", level: "high" },
    { clientEffort: "high", connectionThinking: "low", model: "gemini-3.8-flash", level: "low" },
    { clientEffort: "low", connectionThinking: undefined, model: "gemini-3.8-flash(low)", level: "high" },
  ])("selects the same Antigravity tier as forced thinking: $model / $clientEffort / $connectionThinking", async ({ clientEffort, connectionThinking, model, level }) => {
    const body = {
      model: `ag/${model}`,
      stream: false,
      reasoning_effort: clientEffort,
      messages: [{ role: "user", content: "hi" }],
    };
    await handleChatCore({
      body,
      modelInfo: { provider: "antigravity", model },
      credentials: {
        accessToken: "test-token",
        providerSpecificData: { modelConfigs: { "gemini-3.8-flash": { thinking: connectionThinking } } },
      },
      modelOverrides: { "antigravity/gemini-3.8-flash": { thinking: "high" } },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: "application/json" } },
    });
    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(call.body.model).toBe(`gemini-3.8-flash-${level}`);
    expect(call.body.request.generationConfig.thinkingConfig.thinkingLevel).toBe(level);
  });

  it("forces chat transport + max thinking for opencode-go/deepseek-v4-flash", async () => {
    const credentials = { apiKey: "test-key", providerSpecificData: {} };
    const body = {
      model: "ocg/deepseek-v4-flash",
      stream: false,
      max_tokens: 64,
      system: "Be brief.",
      messages: [{ role: "user", content: "hi" }],
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "opencode-go", model: "deepseek-v4-flash" },
      credentials,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() },
      connectionId: "test-conn",
      rtkEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      modelOverrides: {
        "opencode-go/deepseek-v4-flash": { protocol: "chat", thinking: "max" },
      },
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { accept: "application/json" },
      },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(credentials.runtimeTransport.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(call.body.reasoning_effort).toBe("max");
    expect(call.body.thinking).toEqual({ type: "enabled" });
    expect(call.body.messages?.length || call.body.input?.length).toBeGreaterThan(0);
  });

  it("forces responses transport and maps max_tokens for a custom OpenCode Go model", async () => {
    const credentials = { apiKey: "test-key", providerSpecificData: {} };
    const body = {
      model: "ocg/muse-spark-1.2-contributor",
      stream: false,
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "opencode-go", model: "muse-spark-1.2-contributor" },
      credentials,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() },
      connectionId: "test-conn",
      rtkEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      modelOverrides: {
        "opencode-go/muse-spark-1.2-contributor": { protocol: "openai-responses" },
      },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: { accept: "application/json" },
      },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(credentials.runtimeTransport.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1/responses");
    expect(call.body.input?.length).toBeGreaterThan(0);
    expect(call.body.max_output_tokens).toBe(1024);
    expect(call.body.max_tokens).toBeUndefined();
    expect(call.body.stream).toBe(false);
  });

  it("sends reasoning:{effort} (not chat-only reasoning_effort) on forced responses + thinking", async () => {
    const credentials = { apiKey: "test-key", providerSpecificData: {} };
    const body = {
      model: "ocg/muse-spark-1.3-contributor",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "opencode-go", model: "muse-spark-1.3-contributor" },
      credentials,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() },
      connectionId: "test-conn",
      rtkEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      modelOverrides: {
        "opencode-go/muse-spark-1.3-contributor": { protocol: "openai-responses", thinking: "xhigh" },
      },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: { accept: "application/json" },
      },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(credentials.runtimeTransport.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1/responses");
    // Regression: reasoning_effort on /responses 400s with unknown parameter.
    expect(call.body.reasoning_effort).toBeUndefined();
    expect(call.body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
  });
});

// Issue #44: an unregistered model resolved vision:false, so stripUnsupportedModalities()
// replaced the client's image blocks before translation and the model answered "the image
// wasn't provided to me" — with no user-side way to declare the modality.
describe("handleChatCore image modality for unregistered models (#44)", () => {
  const imageBody = () => ({
    model: "volceapi/test/MiniMax-M4",
    stream: false,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "what does this say?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    }],
  });

  const run = (model, modelOverrides, log) => handleChatCore({
    body: imageBody(),
    modelInfo: { provider: "volceapi", model },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    log,
    connectionId: "test-conn",
    rtkEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    ...(modelOverrides ? { modelOverrides } : {}),
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: imageBody(),
      headers: { accept: "application/json" },
    },
  });

  const newLog = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() });

  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue(jsonResponse());
  });

  it("forwards the image for an unlisted MiniMax id (catch-all now declares vision)", async () => {
    await run("test/MiniMax-M4", null, newLog());
    expect(executeMock).toHaveBeenCalledTimes(1);
    const content = executeMock.mock.calls[0][0].body.messages[0].content;
    expect(content.some((b) => b.type === "image_url")).toBe(true);
    expect(content.some((b) => /image omitted/.test(b.text || ""))).toBe(false);
  });

  it("forwards the image when a per-model override declares vision", async () => {
    const log = newLog();
    await run("test/unregistered-model-x", {
      "volceapi/test/unregistered-model-x": { capabilities: { vision: true } },
    }, log);
    expect(executeMock).toHaveBeenCalledTimes(1);
    const content = executeMock.mock.calls[0][0].body.messages[0].content;
    expect(content.some((b) => b.type === "image_url")).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith("MODALITY", expect.anything());
  });

  it("strips the image and says so at warn level when nothing declares vision", async () => {
    const log = newLog();
    await run("test/unregistered-model-x", null, log);
    expect(executeMock).toHaveBeenCalledTimes(1);
    const content = executeMock.mock.calls[0][0].body.messages[0].content;
    expect(content.some((b) => b.type === "image_url")).toBe(false);
    expect(content.some((b) => /image omitted/.test(b.text || ""))).toBe(true);
    // The drop used to be debug-only, invisible at the default LOG_LEVEL.
    const warn = log.warn.mock.calls.find(([tag]) => tag === "MODALITY");
    expect(warn?.[1]).toContain("vision");
    expect(warn?.[1]).toContain("volceapi/test/unregistered-model-x");
  });

  it("honours an explicit vision:false over a table that claims vision", async () => {
    await run("test/MiniMax-M4", {
      "volceapi/test/MiniMax-M4": { capabilities: { vision: false } },
    }, newLog());
    expect(executeMock).toHaveBeenCalledTimes(1);
    const content = executeMock.mock.calls[0][0].body.messages[0].content;
    expect(content.some((b) => b.type === "image_url")).toBe(false);
  });

  it("stays quiet when a text-only request carries no media", async () => {
    const log = newLog();
    const body = { model: "volceapi/test/unregistered-model-x", stream: false, messages: [{ role: "user", content: "hi" }] };
    await handleChatCore({
      body,
      modelInfo: { provider: "volceapi", model: "test/unregistered-model-x" },
      credentials: { apiKey: "test-key", providerSpecificData: {} },
      log,
      connectionId: "test-conn",
      rtkEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: "application/json" } },
    });
    expect(log.warn).not.toHaveBeenCalledWith("MODALITY", expect.anything());
  });
});
