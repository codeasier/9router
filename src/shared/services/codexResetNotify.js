import { createHmac } from "node:crypto";
import { fetch as send } from "undici";

const labels = {
  confirmed: "已确认用卡，冷却 30 分钟",
  reviewed_unused: "人工确认未扣卡，冷却 30 分钟",
  unknown: "扣卡结果未知，已暂停。请在 Quota 刷新卡详情核对",
  rejected: "用卡请求被拒绝，请检查授权和有效期",
  no_credit: "上游返回无可用刷新卡",
};

// Use a direct HTTPS request: the general gateway transport logs URLs on retries.
export async function notifyCodexReset(attempt, provider) {
  const url = process.env.CODEX_RESET_FEISHU_WEBHOOK;
  if (!url || !labels[attempt.status]) return;
  try {
    if (!/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(url)) throw new Error();
    const ref = String(attempt.id).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8);
    const pool = provider === "codex-backup" ? "codex-backup" : "codex";
    const text = `9Router · ${pool} 刷新卡 #${ref}\n${labels[attempt.status]}\n${attempt.updatedAt}`;
    const payload = { msg_type: "text", content: { text } };
    const secret = process.env.CODEX_RESET_FEISHU_SECRET;
    if (secret) {
      payload.timestamp = String(Math.floor(Date.now() / 1000));
      payload.sign = createHmac("sha256", `${payload.timestamp}\n${secret}`).digest("base64");
    }
    const response = await send(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok || data?.code !== 0) throw new Error();
  } catch {
    console.warn("[Codex Reset Credits] Feishu notification failed; check bot configuration and connectivity");
  }
}
