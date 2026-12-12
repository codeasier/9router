import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  createCodexResetCreditAttempt: vi.fn(),
  getActiveCodexResetCreditAttempt: vi.fn(),
  getLatestCodexResetCreditAttempt: vi.fn(),
  getProviderConnections: vi.fn(),
  getSettings: vi.fn(),
  updateCodexResetCreditAttempt: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: vi.fn() }));
vi.mock("open-sse/services/usage.js", () => ({
  consumeCodexRateLimitResetCredit: vi.fn(),
  getCodexRateLimitResetCredits: vi.fn(),
}));

const dueCredit = {
  id: "credit-1",
  status: "available",
  grantedAt: "2026-07-31T11:00:00.000Z",
  expiresAt: "2026-07-31T12:05:00.000Z",
};

function connection(id = "conn-1", providerSpecificData = { workspaceId: "workspace-1" }) {
  return {
    id,
    provider: "codex",
    authType: "access_token",
    accessToken: "token",
    providerSpecificData,
  };
}

function createHarness() {
  const activeAttempts = new Map();
  const attempts = [];
  const deps = {
    getSettings: vi.fn().mockResolvedValue({ codexResetCreditAutoUseMinutes: 10 }),
    getProviderConnections: vi.fn(),
    resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
    refreshAndUpdateCredentials: vi.fn(async (value) => ({ connection: value })),
    getResetCredits: vi.fn().mockResolvedValue({ availableCount: 1, credits: [dueCredit] }),
    consumeResetCredit: vi.fn().mockResolvedValue({ ok: true, status: 200, code: "reset", windowsReset: 1 }),
    getActiveAttempt: vi.fn(async (accountIdentity) => activeAttempts.get(accountIdentity) || null),
    getLatestAttempt: vi.fn(async (accountIdentity, creditFingerprint) =>
      [...attempts].reverse().find((attempt) =>
        attempt.accountIdentity === accountIdentity && (creditFingerprint === undefined || attempt.creditFingerprint === creditFingerprint)
      ) || null
    ),
    createAttempt: vi.fn(async (attempt) => {
      const active = activeAttempts.get(attempt.accountIdentity);
      if (active) return active;
      const created = { ...attempt };
      activeAttempts.set(attempt.accountIdentity, created);
      attempts.push(created);
      return created;
    }),
    updateAttempt: vi.fn(async (id, updates) => {
      const entry = [...activeAttempts.entries()].find(([, attempt]) => attempt.id === id);
      if (entry) {
        const [accountIdentity, attempt] = entry;
        const updated = Object.assign(attempt, updates);
        if (["planned", "dispatching", "unknown", "auth_required"].includes(updated.status)) activeAttempts.set(accountIdentity, updated);
        else activeAttempts.delete(accountIdentity);
        return updated;
      }
      return null;
    }),
    randomUUID: vi.fn()
      .mockReturnValueOnce("attempt-1")
      .mockReturnValueOnce("redeem-1")
      .mockReturnValueOnce("attempt-2")
      .mockReturnValueOnce("redeem-2"),
    now: () => Date.parse("2026-07-31T12:00:00.000Z"),
  };
  return { deps, attempts, getActive: (identity = "workspace-1") => activeAttempts.get(identity) || null };
}

describe("Codex reset-credit server service", () => {
  let service;

  beforeEach(async () => {
    vi.stubEnv("CODEX_RESET_CREDIT_ROLE", "primary");
    vi.stubEnv("CODEX_RESET_FEISHU_WEBHOOK", "");
    vi.resetModules();
    delete global.__codexResetCreditService;
    service = await import("../../src/shared/services/codexResetCreditAutoUse.js");
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(["used", "unused"])("reviews a timeout as %s without replaying the request", async (decision) => {
    const { deps } = createHarness();
    deps.consumeResetCredit.mockRejectedValueOnce(new Error("timeout"));
    await service.useCodexResetCredit(connection(), {}, deps);
    const { lastAttempt } = await service.getCodexResetCreditInventory(connection(), deps);
    expect(lastAttempt).toMatchObject({ status: "unknown", canReview: true });
    expect(lastAttempt).not.toHaveProperty("redeemRequestId");
    expect(lastAttempt).not.toHaveProperty("result");
    const review = { ...lastAttempt, decision };
    for (const change of [{ id: "old" }, { updatedAt: "old" }, { status: "planned" }]) {
      expect((await service.reviewCodexResetAttempt(connection(), { ...review, ...change }, deps)).state).toBe("conflict");
    }
    expect(await service.reviewCodexResetAttempt(connection(), review, deps)).toMatchObject({
      state: "reviewed", attempt: { canReview: false, cooldownUntil: "2026-07-31T12:30:00.000Z" },
    });
    expect((await service.reviewCodexResetAttempt(connection(), review, deps)).state).toBe("conflict");
    expect(deps.consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it("keeps fresh in-flight attempts locked and limits stale recovery to primary", async () => {
    const { deps } = createHarness();
    const attempt = { id: "inflight", updatedAt: "2026-07-31T12:00:00.000Z", status: "dispatching", accountIdentity: "workspace-1" };
    await deps.createAttempt(attempt);
    const review = { ...attempt, decision: "used" };
    expect((await service.reviewCodexResetAttempt(connection(), review, deps)).state).toBe("conflict");
    deps.now = () => Date.parse("2026-07-31T12:05:00.000Z");
    vi.stubEnv("CODEX_RESET_CREDIT_ROLE", "monitor");
    expect((await service.reviewCodexResetAttempt(connection(), review, deps)).state).toBe("monitor_only");
    vi.stubEnv("CODEX_RESET_CREDIT_ROLE", "primary");
    expect((await service.reviewCodexResetAttempt(connection(), review, deps)).state).toBe("reviewed");
    expect(deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it("defaults to monitoring even when auto-use was previously enabled", async () => {
    vi.stubEnv("CODEX_RESET_CREDIT_ROLE", undefined);
    const { deps } = createHarness();
    await service.runCodexResetCreditAutoUseTick(deps);
    expect(deps.getSettings).not.toHaveBeenCalled();
    expect(await service.useCodexResetCredit(connection(), {}, deps)).toMatchObject({ state: "monitor_only" });
    expect(deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it("runs from server settings and groups duplicate connections by canonical account", async () => {
    const harness = createHarness();
    harness.deps.getProviderConnections.mockResolvedValue([
      connection("conn-workspace", { workspaceId: "workspace-1", chatgptAccountId: "chatgpt-other", accountId: "account-other" }),
      connection("conn-duplicate", { workspaceId: "workspace-1" }),
      connection("conn-chatgpt", { chatgptAccountId: "chatgpt-2", accountId: "account-other" }),
      connection("conn-unstable", {}),
    ]);

    await service.runCodexResetCreditAutoUseTick(harness.deps, { running: false, locks: new Map() });

    // One scheduler read plus a pre-dispatch disable check for each account.
    expect(harness.deps.getSettings).toHaveBeenCalledTimes(3);
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(2);
    expect(harness.deps.consumeResetCredit.mock.calls.map((call) => call[3])).toEqual([
      expect.objectContaining({ workspaceId: "workspace-1" }),
      expect.objectContaining({ chatgptAccountId: "chatgpt-2" }),
    ]);
  });

  it("only reconciles an ambiguous dispatch after restart, even with stale inventory", async () => {
    const harness = createHarness();
    harness.deps.consumeResetCredit
      .mockRejectedValueOnce(new Error("request timed out"))
      .mockResolvedValueOnce({ ok: true, status: 200, code: "reset", windowsReset: 1 });

    const first = await service.useCodexResetCredit(
      connection(),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );
    expect(first.state).toBe("unknown");
    expect(harness.getActive()?.redeemRequestId).toBe("redeem-1");

    const second = await service.useCodexResetCredit(
      connection("conn-after-restart"),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );
    expect(second.state).toBe("unknown");
    harness.deps.getResetCredits.mockResolvedValue({ availableCount: 0, credits: [] });
    expect((await service.useCodexResetCredit(connection(), {}, harness.deps)).state).toBe("unknown");
    harness.deps.getResetCredits.mockResolvedValue({ availableCount: 0, credits: [{ ...dueCredit, status: "redeemed" }] });
    expect((await service.useCodexResetCredit(connection(), {}, harness.deps)).state).toBe("confirmed");
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
    expect(harness.attempts).toHaveLength(1);
  });

  it("does not consume again while successful inventory remains stale", async () => {
    const harness = createHarness();

    const first = await service.useCodexResetCredit(
      connection(),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );
    const second = await service.useCodexResetCredit(
      connection("conn-next-tick"),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(first.state).toBe("confirmed");
    expect(second.state).toBe("already_consumed");
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
    expect(harness.attempts).toHaveLength(1);
  });

  it("allows a fresh attempt after an explicit authorization refusal", async () => {
    const harness = createHarness();
    harness.deps.consumeResetCredit
      .mockResolvedValueOnce({ ok: false, status: 401, code: "token_expired", message: "Unauthorized" })
      .mockResolvedValueOnce({ ok: true, status: 200, code: "reset", windowsReset: 1 });

    const first = await service.useCodexResetCredit(
      connection(),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );
    const second = await service.useCodexResetCredit(
      connection("conn-reauthorized"),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(first.state).toBe("auth_required");
    expect(second.state).toBe("confirmed");
    expect(harness.deps.consumeResetCredit.mock.calls.map((call) => call[1])).toEqual(["redeem-1", "redeem-2"]);
    expect(harness.attempts).toHaveLength(2);
  });

  it("does not treat an expired credit response as an auth failure", async () => {
    const harness = createHarness();
    harness.deps.consumeResetCredit.mockResolvedValue({
      ok: false,
      status: 409,
      code: "credit_expired",
      message: "The reset credit expired",
    });

    const result = await service.useCodexResetCredit(
      connection(),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(result.state).toBe("rejected");
    expect(harness.deps.refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });

  it("does not unlock an unresolved account based on elapsed time", async () => {
    const harness = createHarness();
    harness.deps.consumeResetCredit.mockRejectedValueOnce(new Error("connection reset"));
    await service.useCodexResetCredit(connection(), { auto: true, thresholdMinutes: 10 }, harness.deps, { locks: new Map() });
    harness.attempts[0].createdAt = "2026-07-30T11:59:59.000Z";
    harness.deps.getResetCredits.mockResolvedValue({ availableCount: 1, credits: [] });

    const result = await service.useCodexResetCredit(
      connection("conn-after-timeout"),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(result.state).toBe("unknown");
    expect(harness.getActive()).toBeTruthy();
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
  });

  it("blocks a new consume when an ambiguous credit disappears without count evidence", async () => {
    const harness = createHarness();
    harness.deps.consumeResetCredit.mockRejectedValueOnce(new Error("connection reset"));
    await service.useCodexResetCredit(connection(), { auto: true, thresholdMinutes: 10 }, harness.deps, { locks: new Map() });
    harness.deps.getResetCredits.mockResolvedValue({ availableCount: 1, credits: [] });

    const reconciled = await service.useCodexResetCredit(
      connection("conn-after-restart"),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(reconciled.state).toBe("unknown");
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
    expect(harness.attempts).toHaveLength(1);
  });

  it("does not dispatch a competing worker's attempt or a new credit during cooldown", async () => {
    const { deps } = createHarness();
    deps.createAttempt.mockResolvedValueOnce({ id: "winner", status: "dispatching" })
      .mockResolvedValueOnce({ id: "winner", status: "confirmed", updatedAt: "2026-07-31T11:59:00Z" });
    expect((await service.useCodexResetCredit(connection(), {}, deps)).state).toBe("unknown");
    expect(await service.useCodexResetCredit(connection(), { auto: true, thresholdMinutes: 5 }, deps))
      .toMatchObject({ state: "cooldown", retryAt: "2026-07-31T12:29:00.000Z" });
    expect(deps.createAttempt).toHaveBeenCalledWith(expect.anything(), 1800000);
    expect(deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it("does not auto-run without a stable Codex account identity", async () => {
    const harness = createHarness();
    const result = await service.useCodexResetCredit(
      connection("unstable", {}),
      { auto: true, thresholdMinutes: 10 },
      harness.deps,
      { locks: new Map() },
    );

    expect(result.state).toBe("unstable_identity");
    expect(harness.deps.getResetCredits).not.toHaveBeenCalled();
    expect(harness.deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it("spends only the Codex pool whose auto-use setting is enabled", async () => {
    const harness = createHarness();
    harness.deps.getSettings.mockResolvedValue({
      codexResetCreditAutoUseMinutes: 0,
      codexBackupResetCreditAutoUseMinutes: 10,
    });
    harness.deps.getProviderConnections.mockImplementation(async ({ provider }) => {
      if (provider === "codex-backup") {
        return [{ ...connection("backup-1", { chatgptAccountId: "chatgpt-backup" }), provider: "codex-backup" }];
      }
      return [connection("codex-1", { chatgptAccountId: "chatgpt-main" })];
    });

    await service.runCodexResetCreditAutoUseTick(harness.deps, { running: false, locks: new Map() });

    expect(harness.deps.getProviderConnections).toHaveBeenCalledTimes(1);
    expect(harness.deps.getProviderConnections).toHaveBeenCalledWith({ provider: "codex-backup", isActive: true });
    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
    expect(harness.deps.consumeResetCredit.mock.calls[0][3]).toEqual(
      expect.objectContaining({ chatgptAccountId: "chatgpt-backup" }),
    );
  });

  it("consumes one shared ChatGPT account once across both Codex providers", async () => {
    const harness = createHarness();
    harness.deps.getSettings.mockResolvedValue({
      codexResetCreditAutoUseMinutes: 10,
      codexBackupResetCreditAutoUseMinutes: 10,
    });
    harness.deps.getProviderConnections.mockImplementation(async ({ provider }) => {
      if (provider === "codex-backup") {
        return [{ ...connection("backup-shared", { chatgptAccountId: "chatgpt-shared" }), provider: "codex-backup" }];
      }
      return [connection("codex-shared", { chatgptAccountId: "chatgpt-shared" })];
    });

    await service.runCodexResetCreditAutoUseTick(harness.deps, { running: false, locks: new Map() });

    expect(harness.deps.consumeResetCredit).toHaveBeenCalledTimes(1);
    expect(harness.deps.consumeResetCredit.mock.calls[0][3]).toEqual(
      expect.objectContaining({ chatgptAccountId: "chatgpt-shared" }),
    );
  });

  it("normalizes persisted scheduler configuration", () => {
    expect(service.normalizeCodexResetAutoUseMinutes(undefined)).toBe(0);
    expect(service.normalizeCodexResetAutoUseMinutes("1.6")).toBe(2);
    expect(service.normalizeCodexResetAutoUseMinutes(20000)).toBe(10080);
  });

  it("starts an immediate server poll and stops dynamically", async () => {
    vi.useFakeTimers();
    const db = await import("@/lib/localDb");
    db.getSettings.mockResolvedValue({ codexResetCreditAutoUseMinutes: 10 });
    db.getProviderConnections.mockResolvedValue([]);

    service.configureCodexResetCreditAutoUse({ codexResetCreditAutoUseMinutes: 10 });
    await vi.waitFor(() => expect(db.getSettings).toHaveBeenCalledOnce());
    expect(vi.getTimerCount()).toBe(1);

    service.configureCodexResetCreditAutoUse({ codexResetCreditAutoUseMinutes: 0 });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("keeps the scheduler up while either Codex pool has auto-use enabled", async () => {
    vi.useFakeTimers();
    const db = await import("@/lib/localDb");
    db.getSettings.mockResolvedValue({ codexBackupResetCreditAutoUseMinutes: 10 });
    db.getProviderConnections.mockResolvedValue([]);

    service.configureCodexResetCreditAutoUse({
      codexResetCreditAutoUseMinutes: 0,
      codexBackupResetCreditAutoUseMinutes: 10,
    });
    await vi.waitFor(() => expect(db.getProviderConnections).toHaveBeenCalledWith({
      provider: "codex-backup",
      isActive: true,
    }));
    expect(vi.getTimerCount()).toBe(1);

    service.configureCodexResetCreditAutoUse({
      codexResetCreditAutoUseMinutes: 0,
      codexBackupResetCreditAutoUseMinutes: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
