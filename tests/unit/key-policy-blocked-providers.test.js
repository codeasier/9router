import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockKeyRecord = null;
vi.mock("@/lib/localDb", () => ({
  getApiKeyByKey: async () => mockKeyRecord,
}));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected database access in blocked-provider tests"); },
}));

let keyPolicy;
let querySpent;
const KEY = "sk-test-blocked-providers";
const budget = (provider, limitUsd, period = "day") => ({ provider, limitUsd, period });

beforeEach(async () => {
  vi.resetModules();
  mockKeyRecord = null;
  keyPolicy = await import("@/sse/services/keyPolicy.js");
  keyPolicy._resetKeyPolicyState();
  querySpent = vi.fn(async () => 0);
  keyPolicy._setBudgetQuery(querySpent);
});

afterEach(() => {
  keyPolicy?._resetKeyPolicyState();
});

async function expectBlocked(response) {
  expect(response.status).toBe(403);
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({
    error: {
      message: 'API key policy blocks provider "xai"',
      type: "invalid_request_error",
      code: "provider_blocked",
    },
  });
}

describe("blockedProviders normalization", () => {
  it("trims and case-insensitively deduplicates patterns, retaining the first spelling", () => {
    const raw = {
      blockedProviders: ["  XAI  ", "xai", "Xai", " *-backup ", "*-BACKUP", "", "  ", null, 42, {}],
    };
    const policy = keyPolicy.normalizePolicy(raw);
    expect(policy).toEqual({
      providerAccess: "unlimited",
      blockedProviders: ["XAI", "*-backup"],
    });
    expect(raw.blockedProviders[0]).toBe("  XAI  ");
    expect(keyPolicy.normalizePolicy(policy)).toEqual(policy);
  });

  it("ignores non-array fields and non-string entries", () => {
    for (const blockedProviders of ["xai", {}, [null, 2, false, " "]]) {
      expect(keyPolicy.normalizePolicy({ blockedProviders })).toBeNull();
    }
    expect(keyPolicy.normalizePolicy({ providerAccess: "allowlist", blockedProviders: [] }))
      .toEqual({ providerAccess: "allowlist" });
  });
});

describe("blockedProviders matching and authorization", () => {
  it.each([
    ["exact", "xai", "xai"],
    ["case-insensitive", "XAI", "xai"],
    ["all providers", "*", "xai"],
    ["suffix wildcard", "*-backup", "codex-backup"],
    ["prefix wildcard", "x*", "xai"],
  ])("blocks %s pattern", async (_label, pattern, provider) => {
    const policy = keyPolicy.normalizePolicy({ blockedProviders: [pattern] });
    expect(keyPolicy.checkProviderAccess(policy, provider)).toMatchObject({
      ok: false, status: 403, code: "provider_blocked",
    });
  });

  it.each(["x.ai", "x+", "x?", "x[ai]", "^xai$"])("treats regex syntax in %s literally", async (pattern) => {
    const policy = keyPolicy.normalizePolicy({ blockedProviders: [pattern] });
    expect(keyPolicy.checkProviderAccess(policy, "xai")).toEqual({ ok: true });
  });

  it("allows other providers while one is blocked in unlimited mode", () => {
    const policy = keyPolicy.normalizePolicy({ blockedProviders: ["xai"] });
    expect(keyPolicy.checkProviderAccess(policy, "xai").code).toBe("provider_blocked");
    expect(keyPolicy.checkProviderAccess(policy, "codex")).toEqual({ ok: true });
    expect(keyPolicy.checkProviderAccess(policy, "codex-backup")).toEqual({ ok: true });
  });

  it("blocks in allowlist mode before budget authorization", () => {
    const policy = keyPolicy.normalizePolicy({
      providerAccess: "allowlist",
      budgets: [budget("xai", 5), budget("codex", 5)],
      blockedProviders: ["xai"],
    });
    expect(keyPolicy.checkProviderAccess(policy, "xai").code).toBe("provider_blocked");
    expect(keyPolicy.checkProviderAccess(policy, "codex")).toEqual({ ok: true });
  });

  it("denies before spend queries and breakers", async () => {
    const policy = keyPolicy.normalizePolicy({
      blockedProviders: ["xai"],
      budgets: [budget("xai", 5)],
    });
    querySpent.mockResolvedValue(100);
    expect(await keyPolicy.checkBudget(KEY, policy, "xai")).toMatchObject({
      ok: false, status: 403, code: "provider_blocked",
    });
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("defers unknown-at-entry providers, then denies the resolved attempt", async () => {
    mockKeyRecord = { policy: { blockedProviders: ["xai"] } };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, null);
    expect(guard.ok).toBe(true);
    guard.release();
    await expectBlocked(await keyPolicy.checkProviderBudgetResponse(KEY, "xai"));
    await expectBlocked((await keyPolicy.evaluateProviderBudget(KEY, "xai", { costUsd: 0 })).rejectionResponse);
  });
});

describe("provider guard authorization", () => {
  it("blocks skipBudget requests and does not acquire a concurrency slot", async () => {
    mockKeyRecord = { policy: { blockedProviders: ["xai"], maxConcurrent: 1 } };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, "xai", { skipBudget: true });
    expect(guard.ok).toBe(false);
    await expectBlocked(guard.response);
    expect(global._keyPolicyState.inflight.size).toBe(0);
  });

  it("allows other providers while the blocked provider is denied", async () => {
    mockKeyRecord = { policy: { blockedProviders: ["xai"] } };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, "codex");
    expect(guard.ok).toBe(true);
    guard.release();
    await expectBlocked(await keyPolicy.checkProviderBudgetResponse(KEY, "xai"));
  });

  it("denies fixed-cost attempts before reserving budget", async () => {
    mockKeyRecord = { policy: { blockedProviders: ["xai"] } };
    const result = await keyPolicy.evaluateProviderBudget(KEY, "xai", { costUsd: 0.25, operation: "web search" });
    await expectBlocked(result.rejectionResponse);
    expect(result.budgetMatched).toBe(false);
    expect(result.releaseReservation()).toBeUndefined();
  });

  it("applies immediately after the policy cache is invalidated", async () => {
    mockKeyRecord = { policy: {} };
    expect(await keyPolicy.checkProviderBudgetResponse(KEY, "xai")).toBeNull();
    mockKeyRecord = { policy: { blockedProviders: ["xai"] } };
    keyPolicy.invalidateKeyPolicy(KEY);
    await expectBlocked(await keyPolicy.checkProviderBudgetResponse(KEY, "xai"));
  });
});
