import { afterEach, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { fetch } from "undici";
import { notifyCodexReset } from "@/shared/services/codexResetNotify.js";

vi.mock("undici", () => ({ fetch: vi.fn() }));
const url = "https://open.feishu.cn/open-apis/bot/v2/hook/example";
const attempt = { id: "12345678-private", status: "unknown", result: { message: "private" }, updatedAt: "2026-12-13T00:00:00Z" };
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it("sends a signed, redacted alert to the configured bot", async () => {
  vi.stubEnv("CODEX_RESET_FEISHU_WEBHOOK", url);
  vi.stubEnv("CODEX_RESET_FEISHU_SECRET", "signing-key");
  fetch.mockResolvedValueOnce(Response.json({ code: 0 }));
  await notifyCodexReset(attempt, "codex-backup");
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.sign).toBe(createHmac("sha256", `${body.timestamp}\nsigning-key`).digest("base64"));
  expect(body.content.text).toContain("codex-backup 刷新卡 #12345678");
  expect(body.content.text).not.toContain("private");
});

it("isolates failed delivery and keeps webhook credentials out of logs", async () => {
  vi.stubEnv("CODEX_RESET_FEISHU_WEBHOOK", url);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  fetch.mockRejectedValueOnce(new Error(url)).mockResolvedValueOnce(Response.json({ code: 19021 }));
  await notifyCodexReset(attempt, "codex");
  await notifyCodexReset(attempt, "codex");
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(url);
});
