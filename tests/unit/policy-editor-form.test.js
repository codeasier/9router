import { describe, expect, it } from "vitest";
import {
  policyToEditorState,
  policyFromEditorState,
  policyPatchFromForm,
} from "@/app/(dashboard)/dashboard/endpoint/components/policyForm.js";

describe("key policy editor serialization", () => {
  it("keeps the legacy unlimited default when editing an unconfigured key", () => {
    const form = policyToEditorState(null);
    expect(form.providerAccess).toBe("unlimited");
    expect(form.blockedCombosText).toBe("");
    expect(form.blockedProvidersText).toBe("");
    expect(policyFromEditorState(form)).toBeNull();
  });

  it("saves an empty allowlist as a real policy", () => {
    const form = { ...policyToEditorState(null), providerAccess: "allowlist" };
    expect(policyFromEditorState(form)).toEqual({ providerAccess: "allowlist" });
    expect(policyFromEditorState(policyToEditorState(policyFromEditorState(form))))
      .toEqual({ providerAccess: "allowlist" });
  });

  it("round-trips access rules, zero budgets, concurrency and breaker when another value changes", () => {
    const original = {
      providerAccess: "allowlist",
      budgets: [
        { provider: "*", limitUsd: 40, period: "week" },
        { provider: "codex", limitUsd: 0, period: "day" },
      ],
      blockedCombos: ["GPT-Pro-*", "private"],
      blockedProviders: ["XAI", "*-backup"],
      maxConcurrent: 8,
      breaker: { mode: "period", durationMinutes: 30 },
    };
    const form = policyToEditorState(original);
    expect(form.budgets[1].limitUsd).toBe("0");
    form.maxConcurrent = "12";
    expect(policyFromEditorState(form)).toEqual({ ...original, maxConcurrent: 12 });
    expect(original.maxConcurrent).toBe(8);
  });

  it("retains zero and clamps negative budgets even in legacy mode", () => {
    const form = policyToEditorState({ budgets: [
      { provider: "codex", limitUsd: 0, period: "day" },
      { provider: "*", limitUsd: -5, period: "week" },
    ] });
    expect(policyFromEditorState(form).budgets).toEqual([
      { provider: "codex", limitUsd: 0, period: "day" },
      { provider: "*", limitUsd: 0, period: "week" },
    ]);
  });

  it.each(["", "   ", "not-a-number", "Infinity"])("rejects an incomplete/invalid budget %j instead of dropping it", (value) => {
    const form = policyToEditorState({ budgets: [{ provider: "codex", limitUsd: value }] });
    expect(() => policyFromEditorState(form)).toThrow(/Budget 1/);
  });

  it("saves a combo-only policy and deduplicates patterns without losing their spelling", () => {
    const form = { ...policyToEditorState(null), blockedCombosText: "  GPT-Pro-*\r\n\nprivate\ngpt-pro-*  " };
    expect(policyFromEditorState(form)).toEqual({ providerAccess: "unlimited", blockedCombos: ["GPT-Pro-*", "private"] });
  });

  it("saves provider blocks and deduplicates them without losing their spelling", () => {
    const form = { ...policyToEditorState(null), blockedProvidersText: "  XAI \r\n\n*-backup\nxai  " };
    expect(policyFromEditorState(form)).toEqual({ providerAccess: "unlimited", blockedProviders: ["XAI", "*-backup"] });
  });
});

describe("bulk key policy field selection", () => {
  it("omits unselected access fields and does not validate unselected inputs", () => {
    const form = {
      ...policyToEditorState(null),
      budgets: [{ provider: "*", limitUsd: "", period: "day" }],
      maxConcurrent: "4",
    };
    expect(policyPatchFromForm(form, {})).toEqual({});
    expect(policyPatchFromForm(form, { maxConcurrent: true })).toEqual({ maxConcurrent: 4 });
  });

  it("distinguishes intentional clears from omitted fields", () => {
    expect(policyPatchFromForm(policyToEditorState(null), {
      budgets: true, blockedCombos: true, blockedProviders: true, maxConcurrent: true,
    })).toEqual({ budgets: [], blockedCombos: [], blockedProviders: [], maxConcurrent: null });
  });

  it("updates provider mode independently of budgets and breaker", () => {
    const form = { ...policyToEditorState(null), providerAccess: "allowlist" };
    expect(policyPatchFromForm(form, { providerAccess: true })).toEqual({ providerAccess: "allowlist" });
  });
});
