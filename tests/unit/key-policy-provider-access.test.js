import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let mockKeyRecord = null;
vi.mock("@/lib/localDb", () => ({
  getApiKeyByKey: async () => mockKeyRecord,
}));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => { throw new Error("Unexpected database access in provider policy unit tests"); },
}));

let keyPolicy;
let querySpent;
const KEY = "sk-test-provider-access";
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

async function expectProviderDenied(response) {
  expect(response.status).toBe(403);
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({
    error: { code: "provider_not_allowed", type: "invalid_request_error" },
  });
}

describe("provider policy normalization", () => {
  it.each([undefined, null, "invalid", "ALLOWLIST"])("defaults %s to unlimited on nonempty policies", (providerAccess) => {
    expect(keyPolicy.normalizePolicy({ providerAccess, maxConcurrent: 2 })).toEqual({
      providerAccess: "unlimited",
      maxConcurrent: 2,
    });
  });

  it.each(["allowlist", "unlimited"])("retains explicit %s without any budgets", (providerAccess) => {
    expect(keyPolicy.normalizePolicy({ providerAccess })).toEqual({ providerAccess });
  });

  it("keeps the null contract for empty/no-policy records", () => {
    for (const raw of [null, undefined, [], {}, { budgets: [], blockedCombos: [] }]) {
      expect(keyPolicy.normalizePolicy(raw)).toBeNull();
      expect(keyPolicy.checkProviderAccess(keyPolicy.normalizePolicy(raw), "codex")).toEqual({ ok: true });
    }
  });

  it("trims and case-insensitively deduplicates blocked combo strings, retaining the first spelling", () => {
    const raw = {
      blockedCombos: ["  Work Combo  ", "work combo", "WORK COMBO", " Night ", "night", "", "  ", null, 42, {}, "gpt/5"],
    };
    const policy = keyPolicy.normalizePolicy(raw);
    expect(policy).toEqual({
      providerAccess: "unlimited",
      blockedCombos: ["Work Combo", "Night", "gpt/5"],
    });
    expect(raw.blockedCombos[0]).toBe("  Work Combo  ");
    expect(keyPolicy.normalizePolicy(policy)).toEqual(policy);
  });

  it("ignores non-array blockedCombos and non-string entries", () => {
    for (const blockedCombos of ["combo", {}, [null, 2, false, " "]]) {
      expect(keyPolicy.normalizePolicy({ providerAccess: "allowlist", blockedCombos })).toEqual({
        providerAccess: "allowlist",
      });
    }
  });

  it("retains zero budgets, clamps negatives to zero, and rejects invalid entries", () => {
    const policy = keyPolicy.normalizePolicy({
      budgets: [
        budget(" codex ", 0),
        budget("cursor", -5, "week"),
        budget("*", "2.5", "month"),
        budget("xai", "invalid"),
        budget("", 5),
        budget("missing", undefined),
        budget("infinite", Infinity),
        null,
      ],
    });
    expect(policy).toEqual({
      providerAccess: "unlimited",
      budgets: [budget("codex", 0), budget("cursor", 0, "week"), budget("*", 2.5, "month")],
    });
    expect(keyPolicy.normalizePolicy(policy)).toEqual(policy);
  });
});

const accessCases = [
  ["missing budgets", undefined, false],
  ["empty budgets", [], false],
  ["invalid budgets", [budget("codex", "invalid")], false],
  ["another provider only", [budget("cursor", 5)], false],
  ["missing limit", [budget("codex", undefined)], false],
  ["zero provider", [budget("codex", 0)], false],
  ["negative provider", [budget("codex", -5)], false],
  ["positive provider", [budget("codex", 5)], true],
  ["zero wildcard", [budget("*", 0)], false],
  ["negative wildcard", [budget("*", -5)], false],
  ["positive wildcard", [budget("*", 5)], true],
  ["explicit zero overrides positive wildcard", [budget("*", 5), budget("codex", 0)], false],
  ["explicit negative overrides positive wildcard", [budget("codex", -5), budget("*", 5)], false],
  ["zero wildcard denies even with positive provider", [budget("*", 0), budget("codex", 5)], false],
  ["zero in another provider period denies", [budget("codex", 5), budget("codex", 0, "week")], false],
  ["zero in another wildcard period denies", [budget("*", 5), budget("*", 0, "week")], false],
];

describe("checkProviderAccess and checkBudget", () => {
  it.each(accessCases)("allowlist: %s", async (_label, budgets, shouldAllow) => {
    const policy = keyPolicy.normalizePolicy({ providerAccess: "allowlist", budgets });
    for (const result of [
      keyPolicy.checkProviderAccess(policy, "codex"),
      await keyPolicy.checkBudget(KEY, policy, "codex"),
    ]) {
      if (shouldAllow) expect(result).toEqual({ ok: true });
      else expect(result).toMatchObject({ ok: false, status: 403, code: "provider_not_allowed" });
    }
    if (!shouldAllow) expect(querySpent).not.toHaveBeenCalled();
    expect(global._keyPolicyState.breaker.size).toBe(0);
    expect(global._keyPolicyState.pb.size).toBe(0);
  });

  it.each([undefined, "unlimited"])("legacy/explicit %s ignores nonpositive spend limits", async (providerAccess) => {
    const policy = keyPolicy.normalizePolicy({
      providerAccess,
      budgets: [budget("codex", 0), budget("cursor", -5), budget("*", 0)],
    });
    querySpent.mockResolvedValue(100);
    for (const provider of ["codex", "cursor", "unlisted", null]) {
      expect(await keyPolicy.checkBudget(KEY, policy, provider)).toEqual({ ok: true });
    }
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("defers unresolved provider authorization but still enforces wildcard spend at entry", async () => {
    const denyAll = keyPolicy.normalizePolicy({ providerAccess: "allowlist" });
    expect(keyPolicy.checkProviderAccess(denyAll, null)).toEqual({ ok: true });
    expect(await keyPolicy.checkBudget(KEY, denyAll, null)).toEqual({ ok: true });
    expect(keyPolicy.checkProviderAccess(denyAll, "not-in-registry").code).toBe("provider_not_allowed");

    querySpent.mockResolvedValue(6);
    const wildcard = keyPolicy.normalizePolicy({ providerAccess: "allowlist", budgets: [budget("*", 5)] });
    expect(await keyPolicy.checkBudget(KEY, wildcard, null)).toMatchObject({ ok: false, status: 429 });
  });

  it("returns authorization denial before a stale whole-key breaker", async () => {
    querySpent.mockResolvedValue(6);
    await keyPolicy.checkBudget(KEY, { budgets: [budget("*", 5)] }, null);
    expect(await keyPolicy.checkBudget(KEY, { providerAccess: "allowlist" }, "codex")).toMatchObject({
      ok: false, status: 403, code: "provider_not_allowed",
    });
  });
});

describe("provider guard authorization", () => {
  it.each([false, true])("enforceKeyPolicy authorizes with skipBudget=%s before acquiring a slot", async (skipBudget) => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", maxConcurrent: 1 } };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, "codex", { skipBudget });
    expect(guard.ok).toBe(false);
    await expectProviderDenied(guard.response);
    expect(global._keyPolicyState.inflight.size).toBe(0);
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("skipBudget preserves explicit zero denial even under a positive wildcard", async () => {
    mockKeyRecord = {
      policy: { providerAccess: "allowlist", budgets: [budget("*", 5), budget("codex", 0)] },
    };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, "cx", { skipBudget: true });
    expect(guard.ok).toBe(false);
    await expectProviderDenied(guard.response);
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("skipBudget bypasses spend/breakers while retaining concurrency for an authorized provider", async () => {
    mockKeyRecord = {
      policy: { providerAccess: "allowlist", budgets: [budget("*", 5)], maxConcurrent: 1 },
    };
    querySpent.mockResolvedValue(6);
    expect((await keyPolicy.enforceKeyPolicy(KEY, "codex")).response.status).toBe(429);
    const guard = await keyPolicy.enforceKeyPolicy(KEY, "codex", { skipBudget: true });
    expect(guard.ok).toBe(true);
    const concurrent = await keyPolicy.enforceKeyPolicy(KEY, "codex", { skipBudget: true });
    expect(concurrent.ok).toBe(false);
    expect(concurrent.response.status).toBe(429);
    guard.release();
    expect(global._keyPolicyState.inflight.size).toBe(0);
  });

  it("defers provider authorization at entry and denies the resolved attempt", async () => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", maxConcurrent: 1 } };
    const guard = await keyPolicy.enforceKeyPolicy(KEY, null);
    expect(guard.ok).toBe(true);
    await expectProviderDenied(await keyPolicy.checkProviderBudgetResponse(KEY, "codex"));
    guard.release();
    expect(global._keyPolicyState.inflight.size).toBe(0);
  });

  it("does not invoke withKeyPolicy handlers after authorization fails", async () => {
    mockKeyRecord = { policy: { providerAccess: "allowlist" } };
    const handler = vi.fn();
    await expectProviderDenied(await keyPolicy.withKeyPolicy(KEY, "codex", handler, { skipBudget: true }));
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(accessCases)("checkProviderBudgetResponse: %s", async (_label, budgets, shouldAllow) => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets } };
    const response = await keyPolicy.checkProviderBudgetResponse(KEY, "codex");
    if (shouldAllow) expect(response).toBeNull();
    else await expectProviderDenied(response);
  });

  it("keeps wildcard authorization without rechecking wildcard spend per attempt", async () => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets: [budget("*", 5)] } };
    querySpent.mockResolvedValue(6);
    expect(await keyPolicy.checkProviderBudgetResponse(KEY, "codex")).toBeNull();
    expect(querySpent).not.toHaveBeenCalled();
  });

  it.each(["entry", "attempt", "fixed-cost"])("resolves aliases for %s authorization and spend checks", async (guardKind) => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets: [budget("codex", 5)] } };
    if (guardKind === "entry") {
      const guard = await keyPolicy.enforceKeyPolicy(KEY, "cx");
      expect(guard.ok).toBe(true);
      guard.release();
      await expectProviderDenied((await keyPolicy.enforceKeyPolicy(KEY, "cu")).response);
    } else if (guardKind === "attempt") {
      expect(await keyPolicy.checkProviderBudgetResponse(KEY, "cx")).toBeNull();
      await expectProviderDenied(await keyPolicy.checkProviderBudgetResponse(KEY, "cu"));
    } else {
      const result = await keyPolicy.evaluateProviderBudget(KEY, "cx", { costUsd: 0 });
      expect(result.rejectionResponse).toBeNull();
      result.releaseReservation();
      await expectProviderDenied((await keyPolicy.evaluateProviderBudget(KEY, "cu", { costUsd: 0 })).rejectionResponse);
    }
    expect(querySpent).toHaveBeenCalledWith(KEY, "codex", expect.any(Number), expect.any(Number));
    expect(querySpent).not.toHaveBeenCalledWith(KEY, "cx", expect.anything(), expect.anything());
  });

  it("enforces spend exhaustion and provider breakers after authorization", async () => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets: [budget("codex", 5)] } };
    querySpent.mockResolvedValue(6);
    const exhausted = await keyPolicy.checkProviderBudgetResponse(KEY, "cx");
    expect(exhausted.status).toBe(429);
    expect(exhausted.headers.has("retry-after")).toBe(true);
    const breaker = await keyPolicy.checkProviderBudgetResponse(KEY, "codex");
    expect(breaker.status).toBe(429);
    expect((await breaker.json()).error.message).toContain("Circuit breaker open");
    expect(querySpent).toHaveBeenCalledTimes(1);
    await expectProviderDenied(await keyPolicy.checkProviderBudgetResponse(KEY, "cursor"));
  });

  it("applies changed authorization immediately after invalidating the policy cache", async () => {
    mockKeyRecord = { policy: { providerAccess: "unlimited" } };
    expect(await keyPolicy.checkProviderBudgetResponse(KEY, "codex")).toBeNull();
    mockKeyRecord = { policy: { providerAccess: "allowlist" } };
    keyPolicy.invalidateKeyPolicy(KEY);
    await expectProviderDenied(await keyPolicy.checkProviderBudgetResponse(KEY, "codex"));
  });
});

describe("evaluateProviderBudget provider authorization", () => {
  it.each(accessCases)("zero-price attempt: %s", async (_label, budgets, shouldAllow) => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets } };
    const result = await keyPolicy.evaluateProviderBudget(KEY, "codex", { costUsd: 0 });
    if (shouldAllow) {
      expect(result).toMatchObject({ budgetMatched: true, rejectionResponse: null });
      expect(result.accountingTimestamp).toEqual(expect.any(String));
    } else {
      await expectProviderDenied(result.rejectionResponse);
      expect(result.budgetMatched).toBe(false);
      expect(result.accountingTimestamp).toBeNull();
      expect(querySpent).not.toHaveBeenCalled();
      expect(global._keyPolicyState.reservations.size).toBe(0);
    }
    result.releaseReservation();
    expect(global._keyPolicyState.reservations.size).toBe(0);
  });

  it.each([undefined, "unlimited"])("%s ignores nonpositive budgets even for unknown prices", async (providerAccess) => {
    mockKeyRecord = { policy: { providerAccess, budgets: [budget("*", 0), budget("codex", -5)] } };
    const result = await keyPolicy.evaluateProviderBudget(KEY, "codex");
    expect(result).toMatchObject({ budgetMatched: false, rejectionResponse: null, accountingTimestamp: null });
    result.releaseReservation();
    expect(querySpent).not.toHaveBeenCalled();
  });

  it("still rejects an authorized but unpriced attempt with the spend-policy error", async () => {
    mockKeyRecord = { policy: { providerAccess: "allowlist", budgets: [budget("*", 5)] } };
    const result = await keyPolicy.evaluateProviderBudget(KEY, "codex");
    expect(result.budgetMatched).toBe(true);
    expect(result.rejectionResponse.status).toBe(403);
    expect(result.rejectionResponse.headers.has("retry-after")).toBe(false);
    expect((await result.rejectionResponse.json()).error.code).toBe("policy_violation");
  });

  it("atomically reserves wildcard balance across authorized providers and releases every scope", async () => {
    mockKeyRecord = {
      policy: {
        providerAccess: "allowlist",
        budgets: [budget("*", 1), budget("codex", 2), budget("cursor", 2)],
      },
    };
    // Load the mocked policy store before concurrent calls; test reservation
    // atomicity independently of the runner's dynamic-import mock initialization.
    await keyPolicy.getPolicyForApiKey(KEY);
    const results = await Promise.all([
      keyPolicy.evaluateProviderBudget(KEY, "codex", { costUsd: 0.6 }),
      keyPolicy.evaluateProviderBudget(KEY, "cursor", { costUsd: 0.6 }),
    ]);
    expect(querySpent).toHaveBeenCalled();
    expect([...global._keyPolicyState.reservations.keys()]).toEqual(expect.arrayContaining([
      expect.stringContaining(`${KEY}|*|day|`),
    ]));
    expect(results.filter((result) => result.rejectionResponse === null)).toHaveLength(1);
    expect(results.filter((result) => result.rejectionResponse?.status === 429)).toHaveLength(1);
    expect(global._keyPolicyState.reservations.size).toBe(2);
    results.forEach((result) => result.releaseReservation());
    expect(global._keyPolicyState.reservations.size).toBe(0);
    const retry = await keyPolicy.evaluateProviderBudget(KEY, "cursor", { costUsd: 0.6 });
    expect(retry.rejectionResponse).toBeNull();
    retry.releaseReservation();
  });
});

describe("policyErrorResponse error codes and retry headers", () => {
  it.each(["provider_not_allowed", "combo_not_allowed"])("preserves %s without Retry-After on a 403", async (code) => {
    const response = keyPolicy.policyErrorResponse({ status: 403, code, message: "Forbidden", retryAfterMs: 5000 });
    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(await response.json()).toEqual({ error: { code, message: "Forbidden", type: "invalid_request_error" } });
  });

  it("retains legacy default error codes and rate-limit retry rounding", async () => {
    const rateLimit = keyPolicy.policyErrorResponse({ status: 429, message: "Slow down", retryAfterMs: 2100 });
    expect(rateLimit.headers.get("retry-after")).toBe("3");
    expect((await rateLimit.json()).error).toMatchObject({ code: "rate_limit_exceeded", type: "rate_limit_error" });
    const denied = keyPolicy.policyErrorResponse({ status: 403, message: "Unpriced" });
    expect(denied.headers.has("retry-after")).toBe(false);
    expect((await denied.json()).error.code).toBe("policy_violation");
  });
});
