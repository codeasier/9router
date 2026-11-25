import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { getModelMeta, getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import * as proxyFetchModule from "../../open-sse/utils/proxyFetch.js";

// GPT-6.2 Sol got the same opt-in ordinary Responses transport as gpt-6.1-sol-parallel.
// The base id keeps Codex Lite compatibility; only the alias may carry parallel calls.
const alias = "gpt-6.2-sol-parallel";
const base = "gpt-6.2-sol";
const credentials = { connectionId: "gpt62-parallel-fixture", accessToken: "fixture-token" };
const tool = { type: "function", name: "get_time", parameters: { type: "object", properties: {} } };

afterEach(() => vi.restoreAllMocks());

async function send(provider, requestedModel, body) {
  const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockImplementation(async () => new Response("", { status: 200 }));
  const executor = new CodexExecutor(provider);
  await executor.execute({ model: requestedModel, body, stream: true, credentials });
  const [, options] = fetchMock.mock.calls.at(-1);
  return { headers: options.headers, body: JSON.parse(options.body) };
}

describe("GPT-6.2 Sol parallel Responses transport", () => {
  it.each([
    ["codex", "cx"],
    ["codex-backup", "cx-new"],
  ])("registers the alias on %s with the base model's limits and effort levels", (provider, providerAlias) => {
    expect(getModelMeta(providerAlias, alias)).toMatchObject({
      upstreamModelId: base,
      responsesLite: false,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(getModelUpstreamId(providerAlias, `${alias}(max)`)).toBe(`${base}(max)`);
    expect(getCapabilitiesForModel(provider, alias)).toEqual(getCapabilitiesForModel(provider, base));
    expect(getPricingForModel(provider, alias)).toEqual(getPricingForModel(provider, base));
    expect(getThinkingLevels(provider, alias)).toEqual(getThinkingLevels(provider, base));
  });

  it.each(["codex", "codex-backup"])("sends %s with ordinary Responses and a caller-supplied parallel flag", async (provider) => {
    const { headers, body } = await send(provider, alias, {
      model: alias, input: "Get both times", instructions: "Do the task",
      tools: [structuredClone(tool)], parallel_tool_calls: true, reasoning: { effort: "high" },
    });
    expect(headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body).toMatchObject({
      model: base, instructions: "Do the task", tools: [tool], parallel_tool_calls: true,
      reasoning: { effort: "high", summary: "auto" }, store: false, stream: true,
    });
    expect(body.reasoning).not.toHaveProperty("context");
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
  });

  it("keeps ordinary Responses after chatCore rewrites body.model to the base id", async () => {
    const { headers, body } = await send("codex", alias, {
      model: base, input: "hello", tools: [structuredClone(tool)], parallel_tool_calls: true,
    });
    expect(headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.tools).toEqual([tool]);
  });

  it("keeps the base id on Codex Lite even when parallel calls are requested", async () => {
    const { headers, body } = await send("codex", base, {
      model: base, input: "hello", tools: [structuredClone(tool)], parallel_tool_calls: true,
    });
    expect(headers["x-openai-internal-codex-responses-lite"]).toBe("true");
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.tools).toBeNull();
    expect(body.input[0]).toMatchObject({ type: "additional_tools", tools: [tool] });
    expect(body.reasoning.context).toBe("all_turns");
  });
});
