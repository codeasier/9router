// Real editor payloads, route normalization and SQLite persistence. Only the
// Next response adapter and machine identity are stubbed; no upstream requests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { policyFromEditorState, policyPatchFromForm, policyToEditorState } from "@/app/(dashboard)/dashboard/endpoint/components/policyForm.js";

vi.mock("next/server", () => ({ NextResponse: { json: (body, init) => Response.json(body, init) } }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "policy-test-machine" }));

const originalDataDir = process.env.DATA_DIR;
const PROCESS_EVENTS = ["beforeExit", "SIGINT", "SIGTERM"];
let tempDir;
let listeners;
let db;
let keysRoute;
let keyRoute;
let bulkRoute;
let engine;

const request = (body) => ({ json: async () => JSON.parse(JSON.stringify(body)) });
const context = (id) => ({ params: Promise.resolve({ id }) });

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-policy-roundtrip-"));
  process.env.DATA_DIR = tempDir;
  listeners = new Map(PROCESS_EVENTS.map((event) => [event, new Set(process.listeners(event))]));
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  keysRoute = await import("@/app/api/keys/route.js");
  keyRoute = await import("@/app/api/keys/[id]/route.js");
  bulkRoute = await import("@/app/api/keys/bulk/policy/route.js");
  engine = await import("@/sse/services/keyPolicy.js");
  engine._resetKeyPolicyState();
});

afterEach(() => {
  engine?._resetKeyPolicyState();
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  for (const event of PROCESS_EVENTS) {
    for (const listener of process.listeners(event)) {
      if (!listeners.get(event).has(listener)) process.removeListener(event, listener);
    }
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function create(policy) {
  const response = await keysRoute.POST(request({ name: "policy test", ...(policy !== undefined ? { policy } : {}) }));
  expect(response.status).toBe(201);
  return response.json();
}

async function read(id) {
  const response = await keyRoute.GET(null, context(id));
  expect(response.status).toBe(200);
  return (await response.json()).key;
}

async function bulk(ids, policy, merge = true) {
  const response = await bulkRoute.POST(request({ ids, policy, merge }));
  expect(response.status).toBe(200);
  return (await response.json()).results;
}

describe("key policy dashboard/API/SQLite round-trip", () => {
  it("leaves no unrestricted key behind when SQLite rejects policy-bearing creation", async () => {
    const existing = await db.createApiKey("existing key", "machine-test");
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    adapter.exec(`
      CREATE TRIGGER reject_policy_insert BEFORE INSERT ON apiKeys
      WHEN NEW.policy IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'forced policy INSERT rejection'); END;
      CREATE TRIGGER reject_policy_update BEFORE UPDATE OF policy ON apiKeys
      WHEN NEW.policy IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'forced policy UPDATE rejection'); END;
    `);

    // Reject both policy-write paths: the former INSERT-without-policy followed
    // by UPDATE would return 500 but leave an active unrestricted key behind.
    const errorLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await keysRoute.POST(request({
        name: "rejected restricted key", policy: { providerAccess: "allowlist" },
      }));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to create key" });
      expect(adapter.all("SELECT id FROM apiKeys WHERE name = ?", ["rejected restricted key"])).toEqual([]);
      expect((await db.getApiKeys()).map((key) => key.id)).toEqual([existing.id]);
      expect(await db.validateApiKey(existing.key)).toBe(true);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("keeps two-argument repository creation compatible with policy-free keys", async () => {
    const legacy = await db.createApiKey("legacy caller", "machine-test");
    const defaults = await db.createApiKey("empty options", "machine-test", {});
    for (const key of [legacy, defaults]) {
      expect(key.isActive).toBe(true);
      expect(await db.validateApiKey(key.key)).toBe(true);
      expect((await db.getApiKeyById(key.id)).policy).toBeNull();
    }
  });

  it("creates and reads the new fields, zero limits and negative-to-zero normalization", async () => {
    const raw = {
      providerAccess: "allowlist",
      blockedCombos: ["GPT-Pro-*", "private"],
      blockedProviders: ["XAI", "*-backup"],
      budgets: [
        { provider: "*", limitUsd: 40, period: "week" },
        { provider: "codex", limitUsd: 0, period: "day" },
        { provider: "xai", limitUsd: -1, period: "month" },
      ],
    };
    const created = await create(raw);
    const expected = { ...raw, budgets: raw.budgets.map((b) => ({ ...b, limitUsd: Math.max(0, b.limitUsd) })) };
    expect(created.policy).toEqual(expected);
    expect((await read(created.id)).policy).toEqual(expected);
    expect((await keysRoute.GET()).status).toBe(200);
    const listed = (await (await keysRoute.GET()).json()).keys;
    expect(listed.find((key) => key.id === created.id).policy).toEqual(expected);
  });

  it("persists an empty allowlist through create, single editor save and reopening SQLite", async () => {
    const created = await create({ providerAccess: "allowlist" });
    const policy = policyFromEditorState(policyToEditorState((await read(created.id)).policy));
    const response = await keyRoute.PUT(request({ policy }), context(created.id));
    expect(response.status).toBe(200);
    expect((await response.json()).key.policy).toEqual({ providerAccess: "allowlist" });

    global._dbAdapter.instance.close();
    delete global._dbAdapter;
    vi.resetModules();
    const reopened = await import("@/lib/db/repos/apiKeysRepo.js");
    expect((await reopened.getApiKeyById(created.id)).policy).toEqual({ providerAccess: "allowlist" });
  });

  it("preserves access and zero rules when saving a concurrency edit, and on unrelated key updates", async () => {
    const created = await create({
      providerAccess: "allowlist", blockedCombos: ["GPT-Pro-*"], blockedProviders: ["xai"],
      budgets: [{ provider: "codex", limitUsd: 0, period: "week" }],
      maxConcurrent: 2, breaker: { mode: "period", durationMinutes: 30 },
    });
    const before = (await read(created.id)).policy;
    const form = policyToEditorState(before);
    form.maxConcurrent = "6";
    const response = await keyRoute.PUT(request({ policy: policyFromEditorState(form) }), context(created.id));
    expect(response.status).toBe(200);
    expect((await read(created.id)).policy).toEqual({ ...before, maxConcurrent: 6 });
    expect((await keyRoute.PUT(request({ isActive: false }), context(created.id))).status).toBe(200);
    expect((await read(created.id)).policy).toEqual({ ...before, maxConcurrent: 6 });
  });

  it("merges selected fields with each current policy rather than a stale dashboard copy", async () => {
    const a = await create({ providerAccess: "allowlist", blockedCombos: ["private-*"], blockedProviders: ["xai"], budgets: [{ provider: "codex", limitUsd: 0, period: "day" }] });
    const b = await create({ budgets: [{ provider: "*", limitUsd: 20, period: "month" }], blockedCombos: ["other"], blockedProviders: ["*-backup"] });
    // A later write after the dashboard loaded must also survive the bulk edit.
    await db.updateApiKey(a.id, { policy: { ...a.policy, blockedCombos: ["new-block"] } });
    const before = await Promise.all([read(a.id), read(b.id)]);
    const form = { ...policyToEditorState(null), maxConcurrent: "3" };
    const results = await bulk([a.id, b.id, "missing"], policyPatchFromForm(form, { maxConcurrent: true }));
    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
    for (const key of before) expect((await read(key.id)).policy).toEqual({ ...key.policy, maxConcurrent: 3 });
  });

  it("can clear selected lists/concurrency while retaining an empty deny-all allowlist", async () => {
    const key = await create({ providerAccess: "allowlist", blockedCombos: ["private"], blockedProviders: ["xai"], budgets: [{ provider: "codex", limitUsd: 5, period: "day" }], maxConcurrent: 2 });
    const patch = policyPatchFromForm(policyToEditorState(null), { budgets: true, blockedCombos: true, blockedProviders: true, maxConcurrent: true });
    await bulk([key.id], patch);
    expect((await read(key.id)).policy).toEqual({ providerAccess: "allowlist" });
  });

  it("updates access mode and combo blocks independently while preserving budgets and breaker", async () => {
    const key = await create({ budgets: [{ provider: "codex", limitUsd: 0, period: "day" }], breaker: { mode: "period", durationMinutes: 30 } });
    const form = { ...policyToEditorState(null), providerAccess: "allowlist", blockedCombosText: "GPT-Pro-*" };
    const patch = policyPatchFromForm(form, { providerAccess: true, blockedCombos: true });
    await bulk([key.id], patch);
    expect((await read(key.id)).policy).toEqual({ ...key.policy, providerAccess: "allowlist", blockedCombos: ["GPT-Pro-*"] });
  });

  it("retains existing bulk replacement/clear semantics for API callers", async () => {
    const key = await create({ providerAccess: "allowlist", blockedCombos: ["private"] });
    await bulk([key.id], { maxConcurrent: 4 }, false);
    expect((await read(key.id)).policy).toEqual({ providerAccess: "unlimited", maxConcurrent: 4 });
    await bulk([key.id], null, false);
    expect((await read(key.id)).policy).toBeNull();
    const legacy = await create();
    expect((await read(legacy.id)).policy).toBeNull();
  });

  it("rejects a null merge payload instead of unintentionally clearing access rules", async () => {
    const key = await create({ providerAccess: "allowlist" });
    const response = await bulkRoute.POST(request({ ids: [key.id], policy: null, merge: true }));
    expect(response.status).toBe(400);
    expect((await read(key.id)).policy).toEqual({ providerAccess: "allowlist" });
  });
});
