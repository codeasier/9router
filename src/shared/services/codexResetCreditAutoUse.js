import "open-sse/index.js";
import { notifyCodexReset } from "./codexResetNotify.js";

import {
  createCodexResetCreditAttempt,
  getActiveCodexResetCreditAttempt,
  getLatestCodexResetCreditAttempt,
  getProviderConnections,
  getSettings,
  updateCodexResetCreditAttempt,
} from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import {
  consumeCodexRateLimitResetCredit,
  getCodexRateLimitResetCredits,
} from "open-sse/services/usage.js";
import { getCodexAccountIdentity } from "open-sse/services/usage/codex.js";
import {
  codexResetAutoUseSettingsKey,
  findExpiringCodexResetCredit,
  MAX_CODEX_RESET_AUTO_USE_MINUTES,
  normalizeCodexResetAutoUseMinutes,
} from "./codexResetCreditUtils.js";

export {
  codexResetAutoUseSettingsKey,
  findExpiringCodexResetCredit,
  MAX_CODEX_RESET_AUTO_USE_MINUTES,
  normalizeCodexResetAutoUseMinutes,
};
export const CODEX_RESET_AUTO_USE_POLL_MS = 60000;
export const CODEX_RESET_AUTO_USE_CONCURRENCY = 3;
const COOLDOWN_MS = 30 * 60 * 1000;
const STALE_DISPATCH_MS = 5 * 60 * 1000;

export function isCodexResetExecutor() {
  return process.env.CODEX_RESET_CREDIT_ROLE === "primary";
}

const AUTH_EXPIRED_PATTERNS = [
  "token_expired",
  "token expired",
  "session expired",
  "authentication failed",
  "authentication required",
  "invalid token",
  "invalid_token",
  "unauthorized",
  "re-authorize",
  "reauthorize",
];
const ACTIVE_ATTEMPT_STATES = new Set(["planned", "dispatching", "unknown", "auth_required"]);
const CONFIRMED_CREDIT_STATES = new Set(["redeemed", "consumed", "used", "applied"]);

const g = (global.__codexResetCreditService ??= {
  locks: new Map(),
  interval: null,
  running: false,
});

function getCreditFingerprint(credit) {
  return credit?.id || `${credit?.grantedAt || "unknown"}|${credit?.expiresAt || "unknown"}`;
}

function findCreditByFingerprint(inventory, fingerprint) {
  return (inventory?.credits || []).find((credit) => getCreditFingerprint(credit) === fingerprint) || null;
}

function findManualCredit(inventory) {
  return (inventory?.credits || [])
    .filter((credit) => String(credit?.status || "").toLowerCase() === "available")
    .sort((a, b) => (new Date(a.expiresAt).getTime() || Infinity) - (new Date(b.expiresAt).getTime() || Infinity))[0] || null;
}

function isAuthExpired(value) {
  const status = Number(value?.status);
  if (Number.isFinite(status) && status > 0) return status === 401 || status === 403;
  const text = [value?.message, value?.code, value?.raw?.detail, value?.raw?.error]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((pattern) => text.includes(pattern));
}

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config?.connectionProxyEnabled === true,
    connectionProxyUrl: config?.connectionProxyUrl || "",
    connectionNoProxy: config?.connectionNoProxy || "",
    vercelRelayUrl: config?.vercelRelayUrl || "",
    strictProxy: false,
  };
}

async function withAccountLock(accountIdentity, action, state = g) {
  const previous = state.locks.get(accountIdentity) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  state.locks.set(accountIdentity, current);
  await previous.catch(() => {});
  try {
    return await action();
  } finally {
    release();
    if (state.locks.get(accountIdentity) === current) state.locks.delete(accountIdentity);
  }
}

function createDefaultDeps() {
  return {
    createAttempt: createCodexResetCreditAttempt,
    getActiveAttempt: getActiveCodexResetCreditAttempt,
    getLatestAttempt: getLatestCodexResetCreditAttempt,
    updateAttempt: updateCodexResetCreditAttempt,
    getProviderConnections,
    getSettings,
    resolveConnectionProxyConfig,
    refreshAndUpdateCredentials,
    getResetCredits: getCodexRateLimitResetCredits,
    consumeResetCredit: consumeCodexRateLimitResetCredit,
    randomUUID: () => crypto.randomUUID(),
    now: () => Date.now(),
  };
}

async function prepareConnection(connection, deps) {
  const proxyConfig = await deps.resolveConnectionProxyConfig(connection.providerSpecificData);
  const proxyOptions = buildProxyOptions(proxyConfig);
  if (connection.authType !== "oauth") return { connection, proxyOptions };
  try {
    const refreshed = await deps.refreshAndUpdateCredentials(connection, false, proxyOptions);
    return { connection: refreshed.connection, proxyOptions };
  } catch (error) {
    const refreshError = error instanceof Error ? error : new Error(String(error));
    refreshError.status ||= 401;
    throw refreshError;
  }
}

async function fetchInventory(connection, proxyOptions, deps) {
  try {
    const inventory = await deps.getResetCredits(connection.accessToken, proxyOptions, connection.providerSpecificData);
    return { connection, inventory };
  } catch (error) {
    if (connection.authType !== "oauth" || !connection.refreshToken || !isAuthExpired(error)) throw error;
    const refreshed = await deps.refreshAndUpdateCredentials(connection, true, proxyOptions);
    const next = refreshed.connection;
    const inventory = await deps.getResetCredits(next.accessToken, proxyOptions, next.providerSpecificData);
    return { connection: next, inventory };
  }
}

async function finishAttempt(attempt, status, result, deps) {
  if (status === "unknown") {
    console.warn(`[Codex Reset Credits] ${attempt.connectionId}: outcome unknown for attempt ${attempt.id}; redemption paused pending reconciliation`);
  }
  const saved = await deps.updateAttempt(attempt.id, {
    status,
    result,
    updatedAt: new Date(deps.now()).toISOString(),
  }, attempt);
  if (!saved) return { attempt, state: "unknown" };
  void notifyCodexReset(saved, deps.provider);
  return { attempt: saved, state: status, result };
}

async function reconcileAttempt(attempt, inventory, deps) {
  if (!attempt || !ACTIVE_ATTEMPT_STATES.has(attempt.status)) return null;
  const credit = findCreditByFingerprint(inventory, attempt.creditFingerprint);
  const creditStatus = String(credit?.status || "").toLowerCase();

  if (credit?.id && CONFIRMED_CREDIT_STATES.has(creditStatus)) {
    return await finishAttempt(attempt, "confirmed", { reconciledFromCreditStatus: creditStatus }, deps);
  }
  // Legacy explicit refusals are safe to close. Never take over an in-flight
  // dispatch: even an available card can be a stale inventory observation.
  if (attempt.status === "auth_required") return finishAttempt(attempt, "rejected", attempt.result, deps);
  return { attempt, state: "unknown" };
}

async function dispatchAttempt(attempt, connection, proxyOptions, deps) {
  const saved = await deps.updateAttempt(attempt.id, {
    connectionId: connection.id,
    status: "dispatching",
    updatedAt: new Date(deps.now()).toISOString(),
  }, attempt);

  if (saved?.status !== "dispatching") return { attempt, state: "unknown" };
  attempt = { ...attempt, ...saved };
  let result;
  try {
    result = await deps.consumeResetCredit(
      connection.accessToken,
      attempt.redeemRequestId,
      proxyOptions,
      connection.providerSpecificData,
    );
    if (result.status === 401 && connection.authType === "oauth" && connection.refreshToken) {
      const refreshed = await deps.refreshAndUpdateCredentials(connection, true, proxyOptions);
      connection = refreshed.connection;
      result = await deps.consumeResetCredit(
        connection.accessToken,
        attempt.redeemRequestId,
        proxyOptions,
        connection.providerSpecificData,
      );
    }
  } catch (error) {
    return await finishAttempt(attempt, "unknown", { message: error.message }, deps);
  }

  if (result.ok) return await finishAttempt(attempt, "confirmed", result, deps);
  if (result.noCredit) return await finishAttempt(attempt, "no_credit", result, deps);
  if ([401, 403].includes(result.status)) {
    const denied = await finishAttempt(attempt, "rejected", result, deps);
    return { ...denied, state: "auth_required" };
  }
  if (result.code === "credit_expired" && result.status === 409) return finishAttempt(attempt, "rejected", result, deps);
  return finishAttempt(attempt, "unknown", result, deps);
}

export { redeemResetCredit as useCodexResetCredit };
async function redeemResetCredit(connection, options = {}, injectedDeps = null, state = g) {
  if (!isCodexResetExecutor()) return { state: "monitor_only" };
  const deps = { ...(injectedDeps || createDefaultDeps()), provider: connection.provider };
  const auto = options.auto === true;
  const accountIdentity = getCodexAccountIdentity(connection?.providerSpecificData);
  if (!accountIdentity) return { state: "unstable_identity", auto };

  return await withAccountLock(accountIdentity, async () => {
    let prepared = await prepareConnection(connection, deps);
    let currentConnection = prepared.connection;
    const fetched = await fetchInventory(currentConnection, prepared.proxyOptions, deps);
    currentConnection = fetched.connection;
    const inventory = fetched.inventory;

    const active = await deps.getActiveAttempt(accountIdentity);
    if (active) return reconcileAttempt(active, inventory, deps);

    const threshold = normalizeCodexResetAutoUseMinutes(options.thresholdMinutes);
    const credit = auto
      ? findExpiringCodexResetCredit(inventory, threshold, deps.now())
      : findManualCredit(inventory);
    if (!credit) return { state: auto ? "not_due" : "no_credit", auto };

    const creditFingerprint = getCreditFingerprint(credit);
    const latest = await deps.getLatestAttempt?.(accountIdentity, creditFingerprint);
    const fallbackIdentityCanAdvance = !credit.id
      && inventory.availableCount < latest?.availableCountBefore;
    if (latest?.status === "confirmed" && !fallbackIdentityCanAdvance) {
      return { attempt: latest, state: "already_consumed", auto };
    }
    if (options.respectSetting === true && !(await resetAutoUseStillEnabled(deps, currentConnection?.provider))) {
      return { state: "disabled", auto: true };
    }

    const now = new Date(deps.now()).toISOString();
    const planned = {
      id: deps.randomUUID(),
      accountIdentity,
      connectionId: currentConnection.id,
      creditFingerprint,
      creditExpiresAt: credit.expiresAt || null,
      availableCountBefore: inventory.availableCount,
      redeemRequestId: deps.randomUUID(),
      status: "planned",
      result: null,
      createdAt: now,
      updatedAt: now,
    };
    const attempt = await deps.createAttempt(planned, COOLDOWN_MS);
    if (attempt.id !== planned.id) {
      if (["confirmed", "reviewed_unused"].includes(attempt.status)) {
        return { state: "cooldown", retryAt: new Date(Date.parse(attempt.updatedAt) + COOLDOWN_MS).toISOString() };
      }
      return { state: "unknown", attempt };
    }
    return await dispatchAttempt(attempt, currentConnection, prepared.proxyOptions, deps);
  }, state);
}

function canReview(attempt, now) {
  return attempt.status === "unknown" || (
    ["planned", "dispatching"].includes(attempt.status) && now - Date.parse(attempt.updatedAt) >= STALE_DISPATCH_MS
  );
}

function publicAttempt(attempt, now) {
  const { id, status, updatedAt, createdAt, creditExpiresAt, availableCountBefore } = attempt;
  const until = Date.parse(updatedAt) + COOLDOWN_MS;
  return {
    id, status, updatedAt, createdAt, creditExpiresAt, availableCountBefore,
    canReview: canReview(attempt, now),
    cooldownUntil: ["confirmed", "reviewed_unused"].includes(status) && until > now ? new Date(until).toISOString() : null,
  };
}

export async function reviewCodexResetAttempt(connection, review, injectedDeps = null, state = g) {
  if (!isCodexResetExecutor()) return { state: "monitor_only" };
  const identity = getCodexAccountIdentity(connection.providerSpecificData);
  if (!identity) return { state: "unstable_identity" };
  const deps = { ...(injectedDeps || createDefaultDeps()), provider: connection.provider };
  return withAccountLock(identity, async () => {
    const active = await deps.getActiveAttempt(identity);
    if (!active || active.id !== review.id || active.updatedAt !== review.updatedAt || active.status !== review.status
      || !canReview(active, deps.now()) || !["used", "unused"].includes(review.decision)) return { state: "conflict" };
    const status = review.decision === "used" ? "confirmed" : "reviewed_unused";
    const saved = await finishAttempt(active, status, { manualReview: review.decision, previousStatus: active.status }, deps);
    if (saved.state !== status) return { state: "conflict" };
    return { state: "reviewed", attempt: publicAttempt(saved.attempt, deps.now()) };
  });
}

export async function getCodexResetCreditInventory(connection, injectedDeps = null, state = g) {
  const deps = injectedDeps || createDefaultDeps();
  const accountIdentity = getCodexAccountIdentity(connection?.providerSpecificData) || `connection:${connection.id}`;
  return await withAccountLock(accountIdentity, async () => {
    const prepared = await prepareConnection(connection, deps);
    const fetched = await fetchInventory(prepared.connection, prepared.proxyOptions, deps);
    if (isCodexResetExecutor() && getCodexAccountIdentity(connection.providerSpecificData)) {
      const latest = await deps.getLatestAttempt(accountIdentity);
      if (latest) return { ...fetched.inventory, lastAttempt: publicAttempt(latest, deps.now()) };
    }
    return fetched.inventory;
  }, state);
}

export async function runCodexResetCreditAutoUseTick(injectedDeps = null, state = g) {
  const deps = injectedDeps || createDefaultDeps();
  if (!isCodexResetExecutor() || state.running) return;
  state.running = true;
  try {
    const settings = await deps.getSettings();
    const groups = [
      { provider: "codex", thresholdMinutes: normalizeCodexResetAutoUseMinutes(settings?.codexResetCreditAutoUseMinutes) },
      { provider: "codex-backup", thresholdMinutes: normalizeCodexResetAutoUseMinutes(settings?.codexBackupResetCreditAutoUseMinutes) },
    ].filter((group) => group.thresholdMinutes);
    if (groups.length === 0) return;

    const accounts = new Map();
    for (const group of groups) {
      const connections = await deps.getProviderConnections({ provider: group.provider, isActive: true });
      for (const connection of connections) {
        if (!["oauth", "access_token"].includes(connection.authType)) continue;
        const identity = getCodexAccountIdentity(connection.providerSpecificData);
        // One ChatGPT account is consumed once even when it is saved under both providers.
        if (identity && !accounts.has(identity)) {
          accounts.set(identity, { connection, thresholdMinutes: group.thresholdMinutes });
        }
      }
    }
    const targets = [...accounts.values()];
    let nextIndex = 0;
    async function runWorker() {
      while (nextIndex < targets.length) {
        const target = targets[nextIndex++];
        try {
          await redeemResetCredit(target.connection, {
            auto: true,
            thresholdMinutes: target.thresholdMinutes,
            respectSetting: true,
          }, deps, state);
        } catch (error) {
          console.warn(`[Codex Reset Credits] ${target.connection.id}: ${error.message}`);
        }
      }
    }
    const workerCount = Math.min(CODEX_RESET_AUTO_USE_CONCURRENCY, targets.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } catch (error) {
    console.warn("[Codex Reset Credits] scheduler tick failed:", error.message);
  } finally {
    state.running = false;
  }
}

export function startCodexResetCreditAutoUse() {
  if (!isCodexResetExecutor() || g.interval) return;
  runCodexResetCreditAutoUseTick().catch(() => {});
  g.interval = setInterval(() => { runCodexResetCreditAutoUseTick().catch(() => {}); }, CODEX_RESET_AUTO_USE_POLL_MS);
  if (g.interval.unref) g.interval.unref();
}

export function stopCodexResetCreditAutoUse() {
  if (!g.interval) return;
  clearInterval(g.interval);
  g.interval = null;
}

export function configureCodexResetCreditAutoUse(settings) {
  const enabled = ["codex", "codex-backup"].some((provider) => (
    normalizeCodexResetAutoUseMinutes(settings?.[codexResetAutoUseSettingsKey(provider)])
  ));
  if (enabled) startCodexResetCreditAutoUse();
  else stopCodexResetCreditAutoUse();
}

async function resetAutoUseStillEnabled(deps, provider) {
  const settings = await deps.getSettings();
  return normalizeCodexResetAutoUseMinutes(settings?.[codexResetAutoUseSettingsKey(provider)]) > 0;
}
