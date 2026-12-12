import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import {
  getCodexResetCreditInventory,
  reviewCodexResetAttempt,
  MAX_CODEX_RESET_AUTO_USE_MINUTES,
  useCodexResetCredit as consumeResetCredit,
} from "@/shared/services/codexResetCreditAutoUse";
import { isCodexFamilyProvider } from "open-sse/providers/codexFamily.js";

async function clearLocalRateLimitLocks(connection) {
  // A consumed reset credit frees every Codex window. The stored model locks
  // still carry the old resets_at and would keep rejecting requests until then.
  await updateProviderConnection(connection.id, {
    testStatus: "active",
    ...buildClearModelLocksUpdate(connection),
  });
}

async function getCodexConnection(connectionId) {
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) {
    return { response: Response.json({ error: "Connection not found" }, { status: 404 }) };
  }
  if (!isCodexFamilyProvider(connection.provider)) {
    return { response: Response.json({ error: "Codex reset credits are only available for Codex connections." }, { status: 400 }) };
  }
  if (!["oauth", "access_token"].includes(connection.authType)) {
    return { response: Response.json({ error: "Codex reset credits require an OAuth or access-token connection." }, { status: 400 }) };
  }
  return { connection };
}

function responseForUse(outcome) {
  if (outcome.state === "confirmed") {
    const result = outcome.result || {};
    return Response.json({
      code: result.code || "reconciled_confirmed",
      reset: true,
      windows_reset: result.windowsReset || 0,
      redeemRequestId: outcome.attempt?.redeemRequestId,
      credit: result.raw?.credit || null,
    });
  }
  if (outcome.state === "no_credit") {
    return Response.json({
      code: "no_credit",
      reset: false,
      windows_reset: outcome.result?.windowsReset || 0,
      message: "No Codex reset credits available.",
    }, { status: 409 });
  }
  if (outcome.state === "monitor_only") {
    return Response.json({
      code: outcome.state, reset: false,
      message: "Codex reset credits are read-only on this monitor. Use the primary server.",
    }, { status: 403 });
  }
  if (outcome.state === "cooldown") {
    return Response.json({
      code: outcome.state, reset: false, retryAt: outcome.retryAt,
      message: `Codex reset is on cooldown. Try again at ${outcome.retryAt}.`,
    }, { status: 409 });
  }
  if (outcome.state === "unstable_identity" && !outcome.auto) {
    return Response.json({
      code: outcome.state, reset: false, auto: false,
      message: "A stable Codex workspace or account ID is required to use a reset credit.",
    }, { status: 409 });
  }
  if (["not_due", "unstable_identity", "already_consumed", "disabled"].includes(outcome.state)) {
    return Response.json({ code: outcome.state, reset: false, auto: outcome.auto === true });
  }
  if (outcome.state === "auth_required") {
    return Response.json({
      code: "auth_required",
      reset: false,
      redeemRequestId: outcome.attempt?.redeemRequestId,
      message: outcome.result?.message || "Codex authorization must be refreshed before this attempt can continue.",
    }, { status: 401 });
  }
  if (["unknown", "expired_unresolved"].includes(outcome.state)) {
    return Response.json({
      code: outcome.state,
      reset: false,
      redeemRequestId: outcome.attempt?.redeemRequestId,
      message: "The reset-credit outcome is unknown. Do not resend the request. Check the credit inventory instead.",
    }, { status: 503 });
  }
  const result = outcome.result || {};
  return Response.json({
    code: result.code || outcome.state || "unknown_response",
    reset: false,
    windows_reset: result.windowsReset || 0,
    message: result.message || "Codex reset credit consume returned an unexpected response.",
  }, { status: result.status >= 400 && result.status < 500 ? result.status : 502 });
}

export async function GET(_request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const resolved = await getCodexConnection(connectionId);
    if (resolved.response) return resolved.response;
    connection = resolved.connection;
    return Response.json(await getCodexResetCreditInventory(connection));
  } catch (error) {
    console.warn(`[Codex Reset Credits] ${connection?.id || "unknown"}: ${error.message}`);
    const status = error?.status === 401 || error?.status === 403 ? 401 : 500;
    return Response.json({ error: error.message }, { status });
  }
}

// Review never dispatches a consume request, including on stale or malformed input.
export async function PATCH(request, { params }) {
  const body = await request.json().catch(() => null);
  if (!body || ![body.id, body.status, body.updatedAt].every(value => typeof value === "string" && value.length)
    || !["used", "unused"].includes(body.decision) || body.verified !== true) {
    return Response.json({ error: "Verify the original attempt and its outcome first." }, { status: 400 });
  }
  const resolved = await getCodexConnection((await params).connectionId);
  if (resolved.response) return resolved.response;
  const result = await reviewCodexResetAttempt(resolved.connection, body);
  if (result.state === "conflict") {
    return Response.json({ error: "This attempt changed or is still in progress. Refresh the details." }, { status: 409 });
  }
  if (result.state !== "reviewed") return responseForUse(result);
  return Response.json(result);
}

export async function POST(request, { params }) {
  let connection;
  try {
    const rawBody = await request.text();
    let body = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return Response.json({ error: "Invalid JSON body." }, { status: 400 });
      }
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "autoUseBeforeExpiryMinutes")) {
      return Response.json({ error: "Invalid consumption request." }, { status: 400 });
    }
    const auto = Object.prototype.hasOwnProperty.call(body, "autoUseBeforeExpiryMinutes");
    const rawThreshold = auto ? Number(body.autoUseBeforeExpiryMinutes) : 0;
    const thresholdMinutes = Math.round(rawThreshold);
    if (auto && !Number.isFinite(rawThreshold)) {
      return Response.json({ error: "autoUseBeforeExpiryMinutes must be a number." }, { status: 400 });
    }
    if (auto && (thresholdMinutes < 1 || thresholdMinutes > MAX_CODEX_RESET_AUTO_USE_MINUTES)) {
      return Response.json({ error: `autoUseBeforeExpiryMinutes must be between 1 and ${MAX_CODEX_RESET_AUTO_USE_MINUTES}.` }, { status: 400 });
    }

    const { connectionId } = await params;
    const resolved = await getCodexConnection(connectionId);
    if (resolved.response) return resolved.response;
    connection = resolved.connection;
    const outcome = await consumeResetCredit(connection, {
      auto,
      thresholdMinutes,
      respectSetting: auto,
    });
    if (outcome.state === "confirmed") {
      await clearLocalRateLimitLocks(connection).catch(() => console.warn("Failed to clear local Codex locks after reset"));
    }
    return responseForUse(outcome);
  } catch (error) {
    console.warn(`[Codex Reset Credits] ${connection?.id || "unknown"}: ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
