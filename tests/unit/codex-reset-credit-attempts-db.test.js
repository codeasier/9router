import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-attempt-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function plannedAttempt(id, redeemRequestId) {
  return {
    id,
    accountIdentity: "workspace-1",
    connectionId: "connection-1",
    creditFingerprint: "credit-1",
    creditExpiresAt: "2026-07-31T12:10:00.000Z",
    availableCountBefore: 1,
    redeemRequestId,
    status: "planned",
    result: null,
    createdAt: "2026-07-31T12:00:00.000Z",
    updatedAt: "2026-07-31T12:00:00.000Z",
  };
}

describe("Codex reset-credit attempt repository", () => {
  it("allows only one review and rejects a late response after verified non-use", async () => {
    const repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");
    const active = await repo.createCodexResetCreditAttempt({ ...plannedAttempt("one", "request"), status: "unknown" });
    const review = { status: "reviewed_unused", updatedAt: "2026-07-31T12:04:00.000Z" };
    expect(await repo.updateCodexResetCreditAttempt(active.id, review, { ...active, accountIdentity: "wrong" })).toBeNull();
    const reviewed = await repo.updateCodexResetCreditAttempt(active.id, review, active);
    expect(reviewed).toMatchObject(review);
    expect(await repo.updateCodexResetCreditAttempt(active.id, { status: "confirmed" }, active)).toBeNull();
    expect(await repo.getLatestCodexResetCreditAttempt(active.accountIdentity)).toEqual(reviewed);
    const next = { ...plannedAttempt("two", "second"), createdAt: "2026-07-31T12:33:59.999Z" };
    expect(await repo.createCodexResetCreditAttempt(next, 1800000)).toEqual(reviewed);
  });

  it("survives adapter restart and allows only one active attempt per account", async () => {
    let repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");
    const first = await repo.createCodexResetCreditAttempt(plannedAttempt("attempt-1", "redeem-1"));
    expect(first.redeemRequestId).toBe("redeem-1");

    global._dbAdapter.instance.close?.();
    delete global._dbAdapter;
    vi.resetModules();
    repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");

    expect((await repo.getActiveCodexResetCreditAttempt("workspace-1"))?.redeemRequestId).toBe("redeem-1");
    const duplicate = await repo.createCodexResetCreditAttempt(plannedAttempt("attempt-2", "redeem-2"));
    expect(duplicate.id).toBe("attempt-1");

    await repo.updateCodexResetCreditAttempt("attempt-1", {
      status: "confirmed",
      result: { code: "reset" },
      updatedAt: "2026-07-31T12:01:00.000Z",
    });
    const next = await repo.createCodexResetCreditAttempt(plannedAttempt("attempt-2", "redeem-2"));
    expect(next.id).toBe("attempt-2");
  });

  it("reuses confirmations across fingerprints after reopen until the exact cooldown boundary", async () => {
    let repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");
    await repo.createCodexResetCreditAttempt(plannedAttempt("first", "request-1"));
    const confirmed = await repo.updateCodexResetCreditAttempt("first", {
      status: "confirmed",
      result: { code: "reset" },
      updatedAt: "2026-07-31T12:01:00.000Z",
    });
    global._dbAdapter.instance.close?.();
    delete global._dbAdapter;
    vi.resetModules();
    repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");

    const next = {
      ...plannedAttempt("next", "request-2"),
      creditFingerprint: "credit-2",
      createdAt: "2026-07-31T12:02:00.000Z",
      updatedAt: "2026-07-31T12:02:00.000Z",
    };
    expect(await repo.createCodexResetCreditAttempt(next, 60_001)).toEqual(confirmed);
    expect(await repo.getActiveCodexResetCreditAttempt(next.accountIdentity)).toBeNull();
    const other = { ...next, id: "other", redeemRequestId: "request-3", accountIdentity: "workspace-2" };
    expect(await repo.createCodexResetCreditAttempt(other, 60_001)).toEqual(other);
    expect(await repo.createCodexResetCreditAttempt(next, 60_000)).toEqual(next);
    expect(await repo.createCodexResetCreditAttempt(plannedAttempt("third", "request-4"), 60_001)).toEqual(next);
  });

  it("shares one active attempt across concurrent calls and rejects a late downgrade", async () => {
    const repo = await import("@/lib/db/repos/codexResetCreditAttemptsRepo.js");
    const [first, second] = await Promise.all([
      repo.createCodexResetCreditAttempt(plannedAttempt("first", "request-1"), 60_000),
      repo.createCodexResetCreditAttempt(plannedAttempt("second", "request-2"), 60_000),
    ]);
    expect(second).toEqual(first);
    const confirmed = await repo.updateCodexResetCreditAttempt(first.id, {
      status: "confirmed", result: { code: "reset" }, updatedAt: "2026-07-31T12:01:00.000Z",
    });
    const stale = await repo.updateCodexResetCreditAttempt(second.id, {
      status: "unknown", result: null, updatedAt: "2026-07-31T12:02:00.000Z",
    });
    expect(stale).toEqual(confirmed);
    expect(await repo.getLatestCodexResetCreditAttempt(first.accountIdentity, first.creditFingerprint)).toEqual(confirmed);
  });
});
