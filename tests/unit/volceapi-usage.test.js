import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import {
  estimateModelCredit,
  findModelMeta,
  indexModelsById,
  resolveCreditCoefficient,
  resolveModelCredit,
  resolveVolceapiLimits,
} from "../../open-sse/services/usage/volceapiCredit.js";
import { VOLCEAPI_API_ROOT, VOLCEAPI_DEFAULT_LIMITS } from "../../open-sse/config/volceapi.js";
import {
  isDepletedQuotaRow,
  filterQuotasForCard,
  parseQuotaData,
  buildVolceapiQuotaLimitsPayload,
  sanitizeVolceapiQuotaLimits,
  mergeTransientQuotaRows,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const MODELS = {
  object: "list",
  data: [
    {
      id: "glm-5.3",
      credit: 1.95,
      credit_history: [
        { from: "2026-08-01", credit: 2.77 },
        { from: "2026-09-14", credit: 1.95 },
      ],
    },
  ],
};

const TODAY_SUMMARY = {
  object: "usage_summary",
  date: "2026-09-16",
  timezone: "Asia/Shanghai",
  data: {
    req_tokens: 16304810,
    rsp_tokens: 239537,
    total_tokens: 16544347,
    cached_tokens: 11996096,
    cache_hit_rate: 0.7357,
    request_count: 265,
  },
};

const TODAY_BY_MODEL = {
  object: "list",
  window: "today",
  data: [
    {
      model: "glm-5.3",
      req_tokens: 5951265,
      rsp_tokens: 69264,
      cached_tokens: 4160192,
      total_tokens: 6020529,
      request_count: 123,
      share: 0.3639,
      daily: [{ date: "2026-09-16", total_tokens: 6020529 }],
    },
  ],
};

const TODAY_BY_PROVIDER = {
  object: "list",
  window: "today",
  data: [
    { provider: "火山", total_tokens: 6269803, request_count: 118, share: 0.379 },
    { provider: "智谱", total_tokens: 5202116, request_count: 86, share: 0.3144 },
  ],
};

function mockUsageApis({
  summary = TODAY_SUMMARY,
  byModel = TODAY_BY_MODEL,
  byProvider = TODAY_BY_PROVIDER,
  models = MODELS,
} = {}) {
  proxyAwareFetch.mockImplementation(async (url) => {
    const href = String(url);
    if (href.includes("/usage/summary")) return jsonResponse(summary);
    if (href.includes("/usage/by-model")) return jsonResponse(byModel);
    if (href.includes("/usage/by-provider")) return jsonResponse(byProvider);
    if (href.endsWith("/models") || href.includes("/models?")) return jsonResponse(models);
    return jsonResponse({ error: href }, 404);
  });
}

describe("volceapi credit math", () => {
  it("applies the date-effective coefficient and does not backfill with the current rate", () => {
    const meta = MODELS.data[0];
    expect(resolveCreditCoefficient("2026-09-10", meta)).toEqual({ coefficient: 2.77, complete: true });
    expect(resolveCreditCoefficient("2026-09-16", meta)).toEqual({ coefficient: 1.95, complete: true });
    expect(estimateModelCredit({
      daily: [
        { date: "2026-09-10", total_tokens: 1_000_000 },
        { date: "2026-09-16", total_tokens: 1_000_000 },
      ],
    }, meta)).toEqual({ credit: 4.72, complete: true });
  });

  it("skips zero-token days before credit_history starts instead of failing the window", () => {
    expect(estimateModelCredit({
      daily: [
        { date: "2026-09-01", total_tokens: 0 },
        { date: "2026-09-15", total_tokens: 1_000_000 },
      ],
    }, {
      credit: 4.51,
      credit_history: [{ from: "2026-09-14", credit: 4.51 }],
    })).toEqual({ credit: 4.51, complete: true });
  });

  it("maps retired dated model ids onto the current catalog entry", () => {
    const index = indexModelsById({
      data: [{ id: "glm-5.3", credit: 2.77, credit_history: [{ from: "2026-08-01", credit: 2.77 }] }],
    });
    expect(findModelMeta(index, "glm-5-3-260814")?.id).toBe("glm-5.3");
    expect(estimateModelCredit({
      daily: [
        { date: "2026-09-01", total_tokens: 0 },
        { date: "2026-09-03", total_tokens: 1_000_000 },
      ],
    }, findModelMeta(index, "glm-5-3-260814"))).toEqual({ credit: 2.77, complete: true });
  });

  it("prefers the credit the gateway reports per day over the catalog coefficient", () => {
    // The catalog prices this model per upstream and no longer carries the bare
    // id that /usage/by-model aggregates under.
    expect(resolveModelCredit({
      model: "deepseek-v4.1-flash",
      daily: [
        { date: "2026-11-25", total_tokens: 216_612_290, credit: 17.251386804 },
        { date: "2026-11-26", total_tokens: 1_312_560, credit: 0.247852044 },
      ],
    }, { credit: 0.15 })).toEqual({ credit: 17.4992, complete: true, source: "upstream-daily" });
  });

  it("falls back to the row credit, then to the coefficient estimate", () => {
    expect(resolveModelCredit({ total_tokens: 6_020_529, credit: 7.5 }, null))
      .toEqual({ credit: 7.5, complete: true, source: "upstream-total" });
    expect(resolveModelCredit(
      { daily: [{ date: "2026-09-16", total_tokens: 1_000_000 }] },
      { credit: 4.51 },
    )).toEqual({ credit: 4.51, complete: true, source: "coefficient" });
  });

  it("never sums a daily series with a missing credit figure for a used day", () => {
    expect(resolveModelCredit({
      daily: [
        { date: "2026-11-25", total_tokens: 1000, credit: 1 },
        { date: "2026-11-26", total_tokens: 2000 },
      ],
    }, null)).toMatchObject({ complete: false, source: "coefficient" });
  });

  it("marks missing model metadata or daily rows incomplete instead of zero", () => {
    expect(estimateModelCredit({ daily: [] }, MODELS.data[0])).toMatchObject({ complete: false });
    expect(estimateModelCredit({ daily: [{ date: "2026-09-16", total_tokens: 1000 }] }, null)).toMatchObject({ complete: false });
  });

  it("uses local default caps and allows connection overrides", () => {
    expect(resolveVolceapiLimits(null)).toEqual(VOLCEAPI_DEFAULT_LIMITS);
    expect(resolveVolceapiLimits({ quotaLimits: { today: 80 } }).today).toBe(80);
  });
});

describe("getUsageForProvider(volceapi)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("GETs summary/by-model/by-provider/models with Bearer", async () => {
    mockUsageApis();
    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.message).toBeUndefined();
    expect(usage.plan).toBe("火山网关");
    expect(proxyAwareFetch.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(proxyAwareFetch.mock.calls.every(([, opts]) => opts.headers.Authorization === "Bearer sk-volce")).toBe(true);
    expect(proxyAwareFetch.mock.calls.some(([url]) => String(url).startsWith(`${VOLCEAPI_API_ROOT}/usage/summary`))).toBe(true);
  });

  it("shows complete local credit caps and token consumption without absolute remaining", async () => {
    mockUsageApis();
    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.quotas["Credits (today)"]).toMatchObject({
      used: 11.74,
      total: 150,
      remainingPercentage: 92,
      budgetKind: "local-cap",
    });
    expect(usage.quotas["Credits (today)"].remaining).toBeUndefined();
    expect(usage.quotas["Tokens (today)"]).toMatchObject({
      used: 16544347,
      unlimited: true,
      budgetKind: "tokens",
    });
    expect(usage.note).toMatch(/details/i);
    expect(usage.details.byProvider.today).toEqual([
      { provider: "火山", totalTokens: 6269803, requestCount: 118, share: 0.379 },
      { provider: "智谱", totalTokens: 5202116, requestCount: 86, share: 0.3144 },
    ]);
    expect(usage.details.byModel.today[0]).toMatchObject({
      model: "glm-5.3",
      credit: 11.74,
      creditComplete: true,
      share: 0.3639,
    });
  });

  it("omits local remaining when credit history is missing", async () => {
    mockUsageApis({
      models: { object: "list", data: [{ id: "other-model", credit: 1 }] },
    });
    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.quotas["Credits (today)"]).toBeUndefined();
    expect(usage.quotas["Tokens (today)"].used).toBe(16544347);
    expect(usage.details.estimateComplete).toBe(false);
    expect(usage.note).toMatch(/incomplete/i);
    expect(usage.message).toBeUndefined();
  });

  it("names the models whose usage has no upstream credit instead of a generic incomplete note", async () => {
    mockUsageApis({
      models: {
        object: "list",
        data: [{ id: "volcengine/deepseek-v4.1-flash", credit: 0.15 }],
      },
      byModel: {
        object: "list",
        window: "today",
        data: [
          {
            model: "deepseek-v4.1-flash",
            total_tokens: 52_847_044,
            request_count: 532,
            daily: [{ date: "2026-09-16", total_tokens: 52_847_044, credit: 4.160448396 }],
          },
          {
            model: "MiniMax-M4",
            total_tokens: 19_950_008,
            request_count: 131,
            daily: [{ date: "2026-09-16", total_tokens: 19_950_008 }],
          },
        ],
      },
    });

    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.details.missingCreditModels).toEqual(["MiniMax-M4"]);
    expect(usage.details.windows.today.creditComplete).toBe(false);
    expect(usage.quotas["Credits (today)"]).toMatchObject({
      used: 4.1604,
      total: 150,
      incomplete: true,
    });
    expect(usage.quotas["Credits (today)"].remainingPercentage).toBeUndefined();
    expect(usage.note).toMatch(/MiniMax-M4/);
    expect(usage.note).toMatch(/no credit/i);
  });

  it("keeps windows complete when the catalog only prices vendor-prefixed ids", async () => {
    mockUsageApis({
      // Live shape: /v1/models lists volcengine/…, baidu/…, dashscope/… and
      // tencent/… at different coefficients; /usage/by-model still aggregates
      // them under the bare id, so a coefficient lookup cannot resolve one.
      models: {
        object: "list",
        data: [
          { id: "volcengine/deepseek-v4.1-flash", credit: 0.15, credit_history: [{ from: "2026-11-03", credit: 0.15 }] },
          { id: "baidu/deepseek-v4.1-flash", credit: 0.2, credit_history: [{ from: "2026-11-19", credit: 0.2 }] },
        ],
      },
      byModel: {
        object: "list",
        window: "today",
        data: [{
          model: "deepseek-v4.1-flash",
          total_tokens: 1_312_560,
          request_count: 5,
          share: 1,
          daily: [{ date: "2026-09-16", total_tokens: 1_312_560, credit: 0.247852044 }],
        }],
      },
    });

    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.quotas["Credits (today)"]).toMatchObject({
      used: 0.2479,
      total: 150,
      remainingPercentage: 100,
    });
    expect(usage.quotas["Credits (today)"].incomplete).toBeUndefined();
    expect(usage.details.byModel.today[0]).toMatchObject({
      model: "deepseek-v4.1-flash",
      credit: 0.2479,
      creditComplete: true,
    });
    expect(usage.details.windows.today.creditComplete).toBe(true);
    expect(usage.details.windows.today.incompleteReasons).toEqual([]);
    expect(usage.note).not.toMatch(/incomplete/i);
  });

  it("completes month credits when daily zeros precede history and dated ids alias", async () => {
    proxyAwareFetch.mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes("/usage/summary")) return jsonResponse(TODAY_SUMMARY);
      if (href.includes("/usage/by-provider")) return jsonResponse(TODAY_BY_PROVIDER);
      if (href.endsWith("/models") || href.includes("/models?")) return jsonResponse(MODELS);
      if (href.includes("/usage/by-model") && href.includes("window=month")) {
        return jsonResponse({
          object: "list",
          window: "month",
          data: [
            {
              model: "glm-5-3-260814",
              total_tokens: 1_000_000,
              daily: [
                { date: "2026-09-01", total_tokens: 0 },
                { date: "2026-09-03", total_tokens: 1_000_000 },
              ],
            },
            {
              model: "kimi-k3",
              total_tokens: 0,
              daily: [
                { date: "2026-09-01", total_tokens: 0 },
                { date: "2026-09-16", total_tokens: 0 },
              ],
            },
          ],
        });
      }
      if (href.includes("/usage/by-model")) return jsonResponse(TODAY_BY_MODEL);
      return jsonResponse({ error: href }, 404);
    });
    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.quotas["Credits (month)"]).toMatchObject({
      used: 2.77,
      total: 1000,
      remainingPercentage: 100,
    });
    expect(usage.quotas["Credits (month)"].incomplete).toBeUndefined();
    expect(usage.details.windows.month.creditComplete).toBe(true);
  });

  it("returns a message on missing key / 401 without inventing zero usage", async () => {
    const missing = await getUsageForProvider({ provider: "volceapi" });
    expect(missing.message).toMatch(/api key/i);
    expect(proxyAwareFetch).not.toHaveBeenCalled();

    proxyAwareFetch.mockResolvedValue(jsonResponse({ error: "unauthorized" }, 401));
    const auth = await getUsageForProvider({ provider: "volceapi", apiKey: "bad" });
    expect(auth.message).toMatch(/auth|key/i);
    expect(auth.quotas).toBeUndefined();
  });

  it("retries a gateway function_dial_timeout instead of blanking the window", async () => {
    let todaySummaryCalls = 0;
    proxyAwareFetch.mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes("/usage/summary") && href.includes("window=today")) {
        todaySummaryCalls += 1;
        if (todaySummaryCalls === 1) {
          return jsonResponse(
            { error_code: "function_dial_timeout", error_message: "dial function timeout" },
            500,
          );
        }
      }
      if (href.includes("/usage/summary")) return jsonResponse(TODAY_SUMMARY);
      if (href.includes("/usage/by-model")) return jsonResponse(TODAY_BY_MODEL);
      if (href.includes("/usage/by-provider")) return jsonResponse(TODAY_BY_PROVIDER);
      return jsonResponse(MODELS);
    });

    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(todaySummaryCalls).toBe(2);
    expect(usage.message).toBeUndefined();
    expect(usage.details.failedRequests).toBeUndefined();
    expect(usage.quotas["Credits (today)"]).toMatchObject({ used: 11.74, remainingPercentage: 92 });
    expect(usage.note).not.toMatch(/failed/i);
  });

  it("does not retry an auth failure", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({ error: "unauthorized" }, 401));
    const auth = await getUsageForProvider({ provider: "volceapi", apiKey: "bad" });
    expect(auth.message).toMatch(/auth|key/i);
    // 10 requests, one attempt each — 401 is a verdict, not a blip.
    expect(proxyAwareFetch).toHaveBeenCalledTimes(10);
    expect(auth.transient).toBeUndefined();
  });

  it("reports the upstream error and marks it transient when nothing usable comes back", async () => {
    proxyAwareFetch.mockImplementation(async () => jsonResponse(
      { error_code: "function_dial_timeout", error_message: "dial function timeout" },
      500,
    ));
    const usage = await getUsageForProvider({ provider: "volceapi", apiKey: "sk-volce" });
    expect(usage.transient).toBe(true);
    expect(usage.message).toMatch(/function_dial_timeout/);
    expect(usage.quotas).toBeUndefined();
    expect(usage.details.failedRequests).toHaveLength(10);
    // 10 requests x 3 attempts.
    expect(proxyAwareFetch).toHaveBeenCalledTimes(30);
    expect(proxyAwareFetch.mock.calls[0][1].signal).toBeDefined();
  });

  it("keeps the shared in-flight ceiling across concurrent refreshes", async () => {
    let active = 0;
    let peak = 0;
    proxyAwareFetch.mockImplementation(async (url) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const href = String(url);
      if (href.includes("/usage/summary")) return jsonResponse(TODAY_SUMMARY);
      if (href.includes("/usage/by-model")) return jsonResponse(TODAY_BY_MODEL);
      if (href.includes("/usage/by-provider")) return jsonResponse(TODAY_BY_PROVIDER);
      return jsonResponse(MODELS);
    });

    await Promise.all([
      getUsageForProvider({ provider: "volceapi", apiKey: "sk-a" }),
      getUsageForProvider({ provider: "volceapi", apiKey: "sk-b" }),
      getUsageForProvider({ provider: "volceapi", apiKey: "sk-c" }),
    ]);
    // Pinned to the deployed ceiling: 70 requests at 12 in flight fail upstream.
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("parseQuotaData(volceapi)", () => {
  it("keeps local-cap rows out of depleted auto-disable", () => {
    const rows = parseQuotaData("volceapi", {
      quotas: {
        "Credits (today)": { used: 149, total: 150, remainingPercentage: 1, budgetKind: "local-cap" },
        "Tokens (today)": { used: 10, total: 0, unlimited: true, budgetKind: "tokens" },
      },
    });
    expect(rows[0]).toMatchObject({ name: "Credits (today)", budgetKind: "local-cap" });
    expect(filterQuotasForCard("volceapi", rows).map((row) => row.name)).toEqual(["Credits (today)"]);
    expect(isDepletedQuotaRow(rows[0])).toBe(false);
    expect(isDepletedQuotaRow({ used: 99, total: 100 })).toBe(true);
  });
});

describe("mergeTransientQuotaRows", () => {
  const previousRows = [
    { name: "Credits (today)", used: 1 },
    { name: "Credits (week)", used: 2 },
    { name: "Credits (month)", used: 3 },
  ];

  it("keeps the previous row for a window a transient failure dropped", () => {
    const { rows, staleWindows } = mergeTransientQuotaRows({
      previousRows,
      incomingRows: [{ name: "Credits (today)", used: 9 }],
      transient: true,
    });
    expect(rows.map((row) => row.name)).toEqual([
      "Credits (today)", "Credits (week)", "Credits (month)",
    ]);
    // The fresh value wins; only the dropped windows are the old snapshot.
    expect(rows[0].used).toBe(9);
    expect(rows[1].used).toBe(2);
    expect(staleWindows).toEqual(["Credits (week)", "Credits (month)"]);
  });

  it("does nothing without the transient marker or with no gap", () => {
    expect(mergeTransientQuotaRows({
      previousRows,
      incomingRows: [{ name: "Credits (today)", used: 9 }],
      transient: false,
    })).toEqual({ rows: [{ name: "Credits (today)", used: 9 }], staleWindows: [] });

    const complete = mergeTransientQuotaRows({
      previousRows,
      incomingRows: previousRows.map((row) => ({ ...row, used: row.used + 10 })),
      transient: true,
    });
    expect(complete.staleWindows).toEqual([]);
    expect(complete.rows[0].used).toBe(11);
  });

  it("appends windows that only the new answer carries", () => {
    const { rows } = mergeTransientQuotaRows({
      previousRows: [{ name: "Credits (today)", used: 1 }],
      incomingRows: [{ name: "Credits (today)", used: 2 }, { name: "Tokens (today)", used: 30 }],
      transient: true,
    });
    expect(rows.map((row) => row.name)).toEqual(["Credits (today)", "Tokens (today)"]);
  });
});

describe("volceapi quota limit editor helpers", () => {
  it("accepts positive finite numbers (including decimal strings) and rejects the rest", () => {
    expect(sanitizeVolceapiQuotaLimits({ today: 300, week: "900", month: 0.5 }))
      .toEqual({ today: 300, week: 900, month: 0.5 });
    expect(sanitizeVolceapiQuotaLimits({ today: -1, week: 0, month: "abc" }))
      .toEqual({ today: null, week: null, month: null });
    expect(sanitizeVolceapiQuotaLimits({ today: "" }))
      .toEqual({ today: null, week: null, month: null });
    expect(sanitizeVolceapiQuotaLimits(null))
      .toEqual({ today: null, week: null, month: null });
  });

  it("builds a payload only when every window is valid — PUT merges shallowly", () => {
    expect(buildVolceapiQuotaLimitsPayload({ today: 300, week: 900, month: 2000 }))
      .toEqual({ today: 300, week: 900, month: 2000 });
    expect(buildVolceapiQuotaLimitsPayload({ today: 300, week: "", month: 2000 })).toBeNull();
    expect(buildVolceapiQuotaLimitsPayload({})).toBeNull();
  });
});
