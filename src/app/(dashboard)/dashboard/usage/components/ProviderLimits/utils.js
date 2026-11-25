import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { CODEX_QUOTA_WINDOWS } from "open-sse/config/codexQuota.js";
import { VOLCEAPI_WINDOWS } from "open-sse/config/volceapi.js";
import { isCodexFamilyProvider } from "open-sse/providers/codexFamily.js";
export {
  DEFAULT_CODEX_RESET_AUTO_USE_MINUTES,
  codexResetAutoUseSettingsKey,
  normalizeCodexResetAutoUseMinutes,
} from "@/shared/services/codexResetCreditUtils.js";

// ─── Constants ───────────────────────────────────────────────────────────────
export const QUOTA_CACHE_KEY = "quotaCacheData";
export const QUOTA_PROVIDER_GROUPS_KEY = "quotaProviderGroupsCollapsed";
export const REFRESH_INTERVAL_MS = 60000;
// Claude usage/quota endpoint rate-limits; poll it less often than other providers
export const CLAUDE_REFRESH_INTERVAL_MS = 600000;
export const DEPLETED_QUOTA_THRESHOLD = 5;
export const AUTO_REFRESH_STORAGE_KEY = "quotaAutoRefresh";
export const CONNECTIONS_PAGE_SIZE = 20;
export const ACCOUNT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
export const ACCOUNT_PAGE_SIZE_MAX = 500;
export const ACCOUNT_FILTER_OPTIONS = [
  { value: "all", label: "All accounts" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Turned off" },
];
export const QUOTA_SORT_OPTIONS = [
  { value: "default", label: "Default quota order" },
  { value: "remaining-asc", label: "% quota: low to high" },
  { value: "remaining-desc", label: "% quota: high to low" },
];

// ─── Pure helpers ─────────────────────────────────────────────────────────────
export function getConnectionLabel(connection) {
  return connection.name?.trim()
    || connection.email?.trim()
    || connection.displayName?.trim()
    || null;
}

export function getConnectionQuotaRemaining(connection, quotaData) {
  const quota = quotaData[connection.id]?.quotas?.[0];
  if (!quota) return Number.POSITIVE_INFINITY;
  if (typeof quota.remaining === "number") return quota.remaining;
  return Number.POSITIVE_INFINITY;
}

// Stable group-by-provider: first-seen provider order, original order within group.
function groupByProviderStable(connections) {
  const seen = new Map();
  for (const conn of connections) {
    const key = conn.provider || "";
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(conn);
  }
  return Array.from(seen.values()).flat();
}

export function getEarliestQuotaResetTime(quotas = []) {
  return quotas.reduce((earliest, { resetAt }) => {
    const time = resetAt ? new Date(resetAt).getTime() : NaN;
    return Number.isFinite(time) ? Math.min(earliest, time) : earliest;
  }, Number.POSITIVE_INFINITY);
}

export function getQuotaAvailability(quotas = []) {
  const measured = quotas.filter((quota) => !quota.unlimited && quota.total > 0 && Number.isFinite(quota.used));
  if (measured.length === 0) return "unknown";
  return measured.some(({ used, total }) => calculatePercentage(used, total) <= DEPLETED_QUOTA_THRESHOLD)
    ? "depleted"
    : "available";
}

export function groupConnectionsByProvider(connections) {
  const groups = [];
  const index = new Map();
  for (const conn of connections || []) {
    const key = conn.provider || "";
    if (!index.has(key)) {
      const group = { provider: key, connections: [] };
      index.set(key, group);
      groups.push(group);
    }
    index.get(key).connections.push(conn);
  }
  return groups;
}

export function isProviderGroupCollapsed(provider, collapsedMap, options = {}) {
  if (collapsedMap && Object.prototype.hasOwnProperty.call(collapsedMap, provider)) {
    return collapsedMap[provider] === true;
  }
  if (options.onlyGroup) return false;
  return true;
}

export function readCollapsedProviderGroups() {
  if (typeof window === "undefined") return {};
  try {
    const cached = window.localStorage.getItem(QUOTA_PROVIDER_GROUPS_KEY);
    return cached ? JSON.parse(cached) : {};
  } catch (error) {
    console.error("Error reading quota provider group state:", error);
    return {};
  }
}

export function writeCollapsedProviderGroups(collapsedMap) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(QUOTA_PROVIDER_GROUPS_KEY, JSON.stringify(collapsedMap || {}));
  } catch (error) {
    console.error("Error writing quota provider group state:", error);
  }
}

export function sortVisibleConnections(
  connections,
  quotaData,
  expiringFirst,
  providerFilter,
  quotaSortMode,
) {
  if (isCodexFamilyProvider(providerFilter) && quotaSortMode !== "default") {
    return [...connections].sort((a, b) => {
      const remainingA = getConnectionQuotaRemaining(a, quotaData);
      const remainingB = getConnectionQuotaRemaining(b, quotaData);
      const remainingDiff =
        quotaSortMode === "remaining-asc"
          ? remainingA - remainingB
          : remainingB - remainingA;
      if (remainingDiff !== 0) return remainingDiff;
      return (getConnectionLabel(a) || "").localeCompare(
        getConnectionLabel(b) || "",
      );
    });
  }

  if (!expiringFirst) return groupByProviderStable(connections);

  return [...connections].sort((a, b) => {
    const aReset = getEarliestQuotaResetTime(quotaData[a.id]?.quotas);
    const bReset = getEarliestQuotaResetTime(quotaData[b.id]?.quotas);
    if (aReset !== bReset) return aReset - bReset;
    if (!Number.isFinite(aReset)) return 0;
    return (
      (a.provider || "").localeCompare(b.provider || "") ||
      (getConnectionLabel(a) || "").localeCompare(getConnectionLabel(b) || "")
    );
  });
}

export function buildLoadingState(connections) {
  const nextLoadingState = {};
  connections.forEach((connection) => {
    nextLoadingState[connection.id] = true;
  });
  return nextLoadingState;
}

export function filterQuotaStateByConnections(state, connections) {
  const visibleIds = new Set(connections.map((connection) => connection.id));
  return Object.fromEntries(
    Object.entries(state).filter(([id]) => visibleIds.has(id)),
  );
}

export function getConnectionsPageRange(pagination) {
  if (!pagination.total) {
    return { start: 0, end: 0 };
  }
  const start = (pagination.page - 1) * pagination.pageSize + 1;
  const end = Math.min(pagination.page * pagination.pageSize, pagination.total);
  return { start, end };
}

export function getConnectionsEmptyMessage(totals, providerFilter, accountFilter) {
  if (!totals.eligibleConnections) {
    return {
      icon: "cloud_off",
      title: "No Providers Connected",
      description:
        "Connect to providers with OAuth to track your API quota limits and usage.",
    };
  }
  if (!totals.providerFilteredConnections) {
    return {
      icon: "filter_alt_off",
      title: "No Accounts Match Current Filters",
      description:
        providerFilter === "all"
          ? "Try changing the account status filter to see more quota trackers."
          : `No ${accountFilter === "inactive" ? "turned off" : accountFilter === "active" ? "active" : "matching"} accounts found for ${providerFilter}.`,
    };
  }
  return {
    icon: "filter_alt_off",
    title: "No Accounts On This Page",
    description:
      "Try moving to another page or refreshing the current filters.",
  };
}

export function sortRequestFromExpiringFirst(expiringFirst) {
  return expiringFirst ? "expiring" : "priority";
}

export function getPageSizeLabel(pageSize, isCustomPageSize) {
  return isCustomPageSize ? `Custom: ${pageSize} / page` : `${pageSize} / page`;
}

export function getConnectionsPaginationSummary(pagination) {
  const { start, end } = getConnectionsPageRange(pagination);
  return `Showing ${start}-${end} of ${pagination.total}`;
}

export function getSafePagination(pagination, fallbackPageSize) {
  return (
    pagination || {
      page: 1,
      pageSize: fallbackPageSize,
      total: 0,
      totalPages: 1,
    }
  );
}

export function getSafeTotals(totals, fallbackTotal = 0) {
  return (
    totals || {
      eligibleConnections: fallbackTotal,
      providerFilteredConnections: fallbackTotal,
    }
  );
}

export function shouldResetPage(previousValue, nextValue) {
  return previousValue !== nextValue;
}

export function getPaginationPageValue(dataPagination, fallbackPage) {
  return dataPagination?.page || fallbackPage;
}

export function getProviderOptions(dataProviderOptions) {
  return dataProviderOptions || [];
}

export async function reconcileConnectionsPage(fetchConnections, targetPage) {
  return await fetchConnections(targetPage);
}

export function getQuotaCache() {
  if (typeof window === "undefined") return {};
  try {
    const cached = window.localStorage.getItem(QUOTA_CACHE_KEY);
    return cached ? JSON.parse(cached) : {};
  } catch (error) {
    console.error("Error reading quota cache:", error);
    return {};
  }
}

export function setQuotaCache(connectionId, quotaEntry) {
  if (typeof window === "undefined") return;
  try {
    const cache = getQuotaCache();
    cache[connectionId] = {
      ...quotaEntry,
      cachedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(QUOTA_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.error("Error writing quota cache:", error);
  }
}

/**
 * Format ISO date string to countdown format (inspired by vscode-antigravity-cockpit)
 * @param {string|Date} date - ISO date string or Date object
 * @returns {string} Formatted countdown (e.g., "2d 5h 30m", "4h 40m", "15m") or "-"
 */
export function formatResetTime(date) {
  if (!date) return "-";

  try {
    const resetDate = typeof date === "string" ? new Date(date) : date;
    const now = new Date();
    const diffMs = resetDate - now;

    if (diffMs <= 0) return "-";

    const totalMinutes = Math.ceil(diffMs / (1000 * 60));
    
    // < 60 minutes: show only minutes
    if (totalMinutes < 60) {
      return `${totalMinutes}m`;
    }
    
    const totalHours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;
    
    // < 24 hours: show hours and minutes
    if (totalHours < 24) {
      return `${totalHours}h ${remainingMinutes}m`;
    }
    
    // >= 24 hours: show days, hours, and minutes
    const days = Math.floor(totalHours / 24);
    const remainingHours = totalHours % 24;
    return `${days}d ${remainingHours}h ${remainingMinutes}m`;
  } catch (error) {
    return "-";
  }
}

/**
 * Get Tailwind color class based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Color name: "green" | "yellow" | "red"
 */
export function getStatusColor(percentage) {
  if (percentage > 70) return "green";
  if (percentage >= 30) return "yellow";
  return "red"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Get status emoji based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Emoji: "🟢" | "🟡" | "🔴"
 */
export function getStatusEmoji(percentage) {
  if (percentage > 70) return "🟢";
  if (percentage >= 30) return "🟡";
  return "🔴"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Calculate remaining percentage
 * @param {number} used - Used amount
 * @param {number} total - Total amount
 * @returns {number} Remaining percentage (0-100)
 */
export function calculatePercentage(used, total) {
  if (!total || total === 0) return 0;
  if (!used || used < 0) return 100;
  if (used >= total) return 0;

  return Math.round(((total - used) / total) * 100);
}

/**
 * Get remaining percentage from a normalized quota row
 * @param {Object} quota - Normalized quota object
 * @returns {number} Remaining percentage (0-100)
 */
export function getRemainingPercentage(quota) {
  if (quota?.percentage !== undefined) {
    // Providers may report the used share; the UI renders the remaining one.
    const value = quota.percentageIsUsed === true ? 100 - quota.percentage : quota.percentage;
    return Math.max(0, Math.round(value));
  }

  if (quota?.remaining !== undefined) {
    return Math.max(0, Math.round(quota.remaining));
  }

  if (quota?.remainingPercentage !== undefined) {
    return Math.round(quota.remainingPercentage);
  }

  return calculatePercentage(quota?.used, quota?.total);
}

export function isDepletedQuotaRow(quota, threshold = DEPLETED_QUOTA_THRESHOLD) {
  if (!quota || quota.budgetKind === "local-cap" || quota.incomplete === true) return false;
  if (!quota.total || quota.total <= 0) return false;
  return calculatePercentage(quota.used, quota.total) <= threshold;
}

export function isTokenUsageQuotaRow(quota) {
  return quota?.budgetKind === "tokens";
}

// ─── Volceapi local credit caps ──────────────────────────────────────────────
// Mirrors resolveVolceapiLimits (open-sse/services/usage/volceapiCredit.js):
// only positive finite numbers are accepted; anything else is invalid here and
// falls back to the stored/default value on the server side.
export function sanitizeVolceapiQuotaLimits(raw) {
  const sanitized = {};
  for (const key of VOLCEAPI_WINDOWS) {
    const value = Number(raw?.[key]);
    sanitized[key] = Number.isFinite(value) && value > 0 ? value : null;
  }
  return sanitized;
}

// PUT /api/providers/[id] shallow-merges providerSpecificData, so quotaLimits
// must always be sent as one complete object — never partially.
export function buildVolceapiQuotaLimitsPayload(raw) {
  const sanitized = sanitizeVolceapiQuotaLimits(raw);
  if (VOLCEAPI_WINDOWS.some((key) => sanitized[key] == null)) return null;
  return sanitized;
}

export function filterQuotasForCard(provider, quotas = [], quotaVisibility = {}) {
  return filterQuotasByVisibility(provider, quotas, quotaVisibility)
    .filter((quota) => !isTokenUsageQuotaRow(quota));
}

/**
 * Keep the last rendered rows for windows a transient upstream failure dropped.
 * Providers that report `transient` on a flaky usage API would otherwise erase
 * a day/week/month row (or the whole card) on a single failed request.
 * Returns the rows to render plus the names that came from the older snapshot.
 */
export function mergeTransientQuotaRows({ previousRows = [], incomingRows = [], transient = false } = {}) {
  const incomingNames = new Set(incomingRows.map((row) => row?.name));
  const staleWindows = transient
    ? previousRows.filter((row) => !incomingNames.has(row?.name)).map((row) => row?.name)
    : [];
  if (!staleWindows.length) return { rows: incomingRows, staleWindows };

  const incomingByName = new Map(incomingRows.map((row) => [row?.name, row]));
  const merged = previousRows.map((row) => incomingByName.get(row?.name) || row);
  const previousNames = new Set(previousRows.map((row) => row?.name));
  for (const row of incomingRows) {
    if (!previousNames.has(row?.name)) merged.push(row);
  }
  return { rows: merged, staleWindows };
}

export function getGroupLowestRemaining(connections, quotaData) {
  let lowest = Number.POSITIVE_INFINITY;
  for (const conn of connections || []) {
    const rows = (quotaData?.[conn.id]?.quotas || []).filter((quota) => !isTokenUsageQuotaRow(quota) && quota.unlimited !== true && quota.incomplete !== true);
    for (const quota of rows) {
      const remaining = getRemainingPercentage(quota);
      if (Number.isFinite(remaining)) lowest = Math.min(lowest, remaining);
    }
  }
  return Number.isFinite(lowest) && lowest !== Number.POSITIVE_INFINITY ? lowest : null;
}

export function getQuotaVisibilityKey(quota) {
  if (!quota || typeof quota !== "object") return "";
  return String(quota.modelKey || quota.name || "").trim();
}

/**
 * Trim hidden quota keys to only those matching currently valid quotas.
 * Stale or obsolete model keys are dropped.
 */
export function trimHiddenQuotaKeys(hidden = [], quotas = []) {
  if (!Array.isArray(hidden) || hidden.length === 0) return [];
  const validKeys = new Set(quotas.map(getQuotaVisibilityKey).filter(Boolean));
  return [...new Set(hidden.map((k) => String(k).trim()).filter((k) => validKeys.has(k)))];
}

function getProviderHiddenQuotaSet(provider, quotaVisibility, quotas = []) {
  const hidden = quotaVisibility?.[provider]?.hidden;
  if (!Array.isArray(hidden) || hidden.length === 0) return new Set();
  const trimmed = quotas.length > 0 ? trimHiddenQuotaKeys(hidden, quotas) : hidden;
  return new Set(trimmed.map(String));
}

export function filterQuotasByVisibility(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility, quotas);
  if (hidden.size === 0) return quotas;
  return quotas.filter((quota) => !hidden.has(getQuotaVisibilityKey(quota)));
}

export function getHiddenQuotaRows(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility, quotas);
  if (hidden.size === 0) return [];
  return quotas.filter((quota) => !isTokenUsageQuotaRow(quota) && hidden.has(getQuotaVisibilityKey(quota)));
}

/**
 * Parse provider-specific quota structures into normalized array
 * @param {string} provider - Provider name (github, antigravity, codex, kiro, claude)
 * @param {Object} data - Raw quota data from provider
 * @returns {Array<Object>} Normalized quota objects with { name, used, total, resetAt }
 */
export function parseQuotaData(provider, data) {
  if (!data || typeof data !== "object") return [];

  const normalizedQuotas = [];

  try {
    switch (provider.toLowerCase()) {
      case "github":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "antigravity":
        if (data.quotas) {
          const entries = Object.entries(data.quotas);
          const weeklyKeys = new Set(["gemini_weekly", "claude_gpt_weekly", "gemini_argon_weekly"]);
          const sessionKeys = new Set(["gemini_session", "claude_gpt_session", "gemini_argon_session"]);
          const summaryKeys = new Set([...weeklyKeys, ...sessionKeys]);
          const argonModels = entries.filter(([k]) => k.startsWith("gemini-") && k.includes("argon"));
          const geminiModels = entries.filter(([k]) => k.startsWith("gemini-") && !k.includes("image") && !k.includes("argon"));
          const claudeModels = entries.filter(([k]) => k.startsWith("claude-"));
          const imageModels = entries.filter(([k]) => k.includes("image"));
          const summaryModels = entries.filter(([k]) => summaryKeys.has(k));
          const otherModels = entries.filter(([k]) => !k.startsWith("gemini-") && !k.startsWith("claude-") && !k.includes("image") && !summaryKeys.has(k));

          // Summary keys from retrieveUserQuotaSummary
          const hasGeminiWeekly = Boolean(data.quotas.gemini_weekly);
          const hasGeminiSession = Boolean(data.quotas.gemini_session);
          const hasArgonWeekly = Boolean(data.quotas.gemini_argon_weekly);
          const hasArgonSession = Boolean(data.quotas.gemini_argon_session);
          const hasClaudeWeekly = Boolean(data.quotas.claude_gpt_weekly);
          const hasClaudeSession = Boolean(data.quotas.claude_gpt_session);

          // 1. Gemini Family (Flash / Pro):
          if (hasGeminiSession) {
            summaryModels.filter(([k]) => k === "gemini_session").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          } else if (geminiModels.length > 0) {
            const rep = geminiModels.reduce((min, cur) =>
              (cur[1].remainingPercentage ?? 100) < (min[1].remainingPercentage ?? 100) ? cur : min
            )[1];
            // Only show synthesized Gemini row if its resetAt differs from weekly (i.e. it represents a separate 5h window)
            const weeklyResetAt = data.quotas.gemini_weekly?.resetAt;
            const isDuplicateOfWeekly = hasGeminiWeekly && rep.resetAt === weeklyResetAt && (rep.remainingPercentage ?? 0) === 0;

            if (!isDuplicateOfWeekly) {
              normalizedQuotas.push({
                name: "Gemini (Flash / Pro)",
                modelKey: "gemini",
                used: rep.used || 0,
                total: rep.total || 0,
                resetAt: rep.resetAt || null,
                remainingPercentage: rep.remainingPercentage,
              });
            }
          }

          // Show Gemini weekly row if present
          if (hasGeminiWeekly) {
            summaryModels.filter(([k]) => k === "gemini_weekly").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          }

          // 1b. Gemini 4 Argon Family (separate quota bucket on Pro plans):
          if (hasArgonSession) {
            summaryModels.filter(([k]) => k === "gemini_argon_session").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          } else if (!hasArgonWeekly && argonModels.length > 0) {
            const rep = argonModels.reduce((min, cur) =>
              (cur[1].remainingPercentage ?? 100) < (min[1].remainingPercentage ?? 100) ? cur : min
            )[1];
            const geminiSessionResetAt = data.quotas.gemini_session?.resetAt;
            const geminiWeeklyResetAt = data.quotas.gemini_weekly?.resetAt;
            const sharesMainGeminiPool =
              (hasGeminiSession && rep.resetAt === geminiSessionResetAt && rep.remainingPercentage === data.quotas.gemini_session?.remainingPercentage) ||
              (hasGeminiWeekly && rep.resetAt === geminiWeeklyResetAt && rep.remainingPercentage === data.quotas.gemini_weekly?.remainingPercentage);

            if (!sharesMainGeminiPool) {
              normalizedQuotas.push({
                name: "Gemini 4 Argon",
                modelKey: "gemini_argon",
                used: rep.used || 0,
                total: rep.total || 0,
                resetAt: rep.resetAt || null,
                remainingPercentage: rep.remainingPercentage,
              });
            }
          }

          if (hasArgonWeekly) {
            summaryModels.filter(([k]) => k === "gemini_argon_weekly").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          }

          // 2. Claude & GPT Family:
          if (hasClaudeSession) {
            summaryModels.filter(([k]) => k === "claude_gpt_session").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          } else if (claudeModels.length > 0) {
            const rep = claudeModels.reduce((min, cur) =>
              (cur[1].remainingPercentage ?? 100) < (min[1].remainingPercentage ?? 100) ? cur : min
            )[1];
            const weeklyResetAt = data.quotas.claude_gpt_weekly?.resetAt;
            const isDuplicateOfWeekly = hasClaudeWeekly && rep.resetAt === weeklyResetAt && (rep.remainingPercentage ?? 0) === 0;

            if (!isDuplicateOfWeekly) {
              normalizedQuotas.push({
                name: "Claude (Sonnet / Opus)",
                modelKey: "claude",
                used: rep.used || 0,
                total: rep.total || 0,
                resetAt: rep.resetAt || null,
                remainingPercentage: rep.remainingPercentage,
              });
            }
          }

          // Show Claude & GPT weekly row if present
          if (hasClaudeWeekly) {
            summaryModels.filter(([k]) => k === "claude_gpt_weekly").forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          }

          // 3. Standalone Image Generation Models (unique usage)
          imageModels.forEach(([modelKey, quota]) => {
            normalizedQuotas.push({
              name: quota.displayName || modelKey,
              modelKey,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });

          // 4. Other models:
          // In Antigravity, GPT-OSS is explicitly documented by Google as part of the "Claude and GPT models" group:
          // ("Models within this group: Claude Opus, Claude Sonnet, GPT-OSS").
          // When summary quotas (claude_gpt_session / claude_gpt_weekly) are present, GPT-OSS is already represented
          // by the "Claude & GPT" family rows. We only include otherModels if no summary exists for that pool.
          if (!hasClaudeWeekly && !hasClaudeSession) {
            otherModels.forEach(([modelKey, quota]) => {
              normalizedQuotas.push({
                name: quota.displayName || modelKey,
                modelKey,
                used: quota.used || 0,
                total: quota.total || 0,
                resetAt: quota.resetAt || null,
                remainingPercentage: quota.remainingPercentage,
              });
            });
          }
        }
        break;

      case "codex":
      case "codex-backup":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            const family = quotaType.startsWith("spark_") ? "Spark" : quotaType.startsWith("review_") ? "Review" : null;
            const windowType = (family ? quotaType.slice(quotaType.indexOf("_") + 1) : quotaType).replace(/_(primary|secondary)$/, "");
            const windowSeconds = Number(quota.windowSeconds);
            const durationLabel = Object.values(CODEX_QUOTA_WINDOWS).find((window) => window.seconds === windowSeconds)?.label;
            const windowLabel = durationLabel || (Number.isFinite(windowSeconds) && windowSeconds > 0
              ? `${windowSeconds}s`
              : CODEX_QUOTA_WINDOWS[windowType]?.label || windowType);
            const displayName = family ? `${family} (${windowLabel})` : windowLabel;
            // Same-duration windows need independent hide keys; single rows keep legacy name keys.
            const sameNameRow = normalizedQuotas.find((row) => row.name === displayName);
            if (sameNameRow) sameNameRow.modelKey = sameNameRow.quotaType;

            normalizedQuotas.push({
              name: displayName,
              quotaType,
              ...(sameNameRow ? { modelKey: quotaType } : {}),
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining,
              windowSeconds: quota.windowSeconds ?? null,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "kiro":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            normalizedQuotas.push({
              name: quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "qoder":
      case "qoder-cn":
        // Qoder ships a `user` quota, an optional `organization` quota and —
        // when the account has redeemed a free-credit promo — an `addOn`
        // bucket. All share the shape {total, used, remaining, unit, resetAt}.
        // Skip any bucket whose total is 0: `personal_standard` accounts
        // report `user` as 0/0 (their grant lives in `addOn`) and most
        // accounts never have an organization bucket, so rendering "0/0"
        // rows is noise. Buckets holding an actual grant always have
        // total > 0 and are kept.
        // Don't forward Qoder's `remaining` field: it's an absolute credit
        // count, but getRemainingPercentage / QuotaTable interpret
        // `remaining` as a 0-100 percentage and would render 348 credits
        // as "348%". The percentage is computed from used/total instead.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            if (!quota || (Number(quota.total) || 0) === 0) {
              return;
            }
            normalizedQuotas.push({
              name:
                quotaType === "user"
                  ? "Personal"
                  : quotaType === "organization"
                    ? "Organization"
                    : quotaType === "addOn"
                      ? "Add-on"
                      : quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              // Qoder reports open-ended plans as a 9999 sentinel; the service
              // turns that into neverExpires so the row can read
              // "Never expires" instead of "N/A" or a year-9999 date.
              neverExpires: quota.neverExpires === true,
              // Present on add-on credits: links to Qoder's own usage page.
              detailUrl: quota.detailUrl || null,
            });
          });
        }
        break;

      case "claude":
        if (data.message) {
          // Handle error message case
          normalizedQuotas.push({
            name: "error",
            used: 0,
            total: 0,
            resetAt: null,
            message: data.message,
          });
        } else if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining !== undefined ? quota.remaining : Math.max(0, (quota.total || 100) - (quota.used || 0)),
              remainingPercentage: quota.remainingPercentage !== undefined ? quota.remainingPercentage : calculatePercentage(quota.used, quota.total),
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "vercel-ai-gateway":
        // Vercel returns currency credit balance, not request quotas.
        // The 'Remaining (USD)' row needs explicit remainingPercentage because
        // its used/total values would otherwise compute the wrong direction
        // (e.g. used=95.5 / total=100 → 4% instead of 96%).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "codebuddy-cn":
      case "codebuddy-intl":
        // CodeBuddy CN/Intl mix recurring refill packs ("Monthly"/"Weekly"/...)
        // with one-shot bonus packs ("Bonus Pack N"). Forward `recurring`
        // so the UI can show "Expires in" for bonus packs (whose resetAt is
        // a hard expiry, not a refresh) instead of "Reset in".
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              recurring: quota.recurring !== false,
            });
          });
        }
        break;

      case "grok-cli":
        // Grok Build credits (on-demand window + prepaid balance).
        // Do NOT forward absolute `remaining` — getRemainingPercentage treats
        // it as a 0–100 percentage (same as Qoder). Use remainingPercentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "kimi":
        // Weekly / Ratelimit from /v1/usages. Prefer remainingPercentage only.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "deepseek":
        // Credit balance — remainingPercentage only (no absolute remaining).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              isCreditBalance: quota.isCreditBalance ?? true,
              currency: quota.currency || (name.includes("(") ? name.slice(name.indexOf("(") + 1, name.indexOf(")")) : "USD"),
            });
          });
        }
        break;

      case "cursor":
        // Plan spend is USD (cents from GetCurrentPeriodUsage). Forward
        // remainingPercentage only — do not pass absolute remaining (UI treats it as %).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "groq":
        // Requests/Tokens rate-limit windows from response headers — absolute
        // used/total (calculatePercentage derives the bar), like Codex/Kiro.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "ollama":
        // Session (5h) / Weekly (7d) / Monthly usage % from ollama.com/api/balance (or /api/usage).
        // remainingPercentage only — no absolute remaining (UI treats remaining as %).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              isCreditBalance: quota.isCreditBalance,
              currency: quota.currency,
              unit: quota.unit,
              unlimited: quota.unlimited,
            });
          });
        }
        break;

      case "clinepass":
        // five_hour / weekly / monthly percentUsed windows from
        // /api/v1/users/me/plan/usage-limits. remainingPercentage only.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "zed":
        // Edit predictions + optional hosted model_requests; unlimited uses remainingPercentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              unlimited: quota.unlimited,
            });
          });
        }
        break;

      case "minimax-code":
      case "minimax-code-global":
        // Service already returns dashboard-shaped rows: a credits balance
        // (isCreditBalance → 💰 with the amount as total) plus M Plan rate
        // windows as 0-100 percent rows. Pass through, preserving extras.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining,
              remainingPercentage: quota.remainingPercentage,
              resetAt: quota.resetAt || null,
              message: quota.message,
              isCreditBalance: quota.isCreditBalance,
              currency: quota.currency,
            });
          });
        }
        break;

      case "opendesign-go":
      case "deeprelay":
      case "synthetic":
        // Gateway quota rows: windows carry remainingPercentage; wallet/spend
        // rows also carry a currency unit and an explicit unlimited flag.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name: quota.name || name,
              used: quota.used || 0,
              total: quota.total || 0,
              remainingPercentage: quota.remainingPercentage,
              resetAt: quota.resetAt || null,
              unlimited: quota.unlimited,
              unit: quota.unit,
              windowStart: quota.windowStart,
            });
          });
        }
        break;

      case "trae":
        // CN personal credits. Packs expire instead of refreshing, so resetAt
        // is an expiry and recurring stays false ("Expires in").
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              recurring: quota.recurring === true,
            });
          });
        }
        break;

      case "volceapi":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              unlimited: quota.unlimited,
              budgetKind: quota.budgetKind,
              incomplete: quota.incomplete,
              share: quota.share,
              cacheHitRate: quota.cacheHitRate,
              requestCount: quota.requestCount,
            });
          });
        }
        break;

      default:
        // Generic fallback for unknown providers
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name: quota.name || name,
              used: quota.used || 0,
              total: quota.total || 0,
              percentage: quota.percentage,
              colorPercentage: quota.colorPercentage,
              percentageIsUsed: quota.percentageIsUsed === true,
              resetAt: quota.resetAt || null,
              emptyMessage: quota.emptyMessage || null,
            });
          });
        }
    }
  } catch (error) {
    console.error(`Error parsing quota data for ${provider}:`, error);
    return [];
  }

  if (provider?.toLowerCase() === "claude") {
    const CLAUDE_QUOTA_ORDER = {
      "session (5h)": 0,
      "weekly (7d)": 1,
      "weekly fable (7d)": 2,
      "weekly opus (7d)": 3,
      "weekly sonnet (7d)": 4,
    };
    normalizedQuotas.sort((a, b) => (CLAUDE_QUOTA_ORDER[a.name] ?? 99) - (CLAUDE_QUOTA_ORDER[b.name] ?? 99));
    return normalizedQuotas;
  }

  // Sort quotas according to PROVIDER_MODELS order
  const modelOrder = getModelsByProviderId(provider);
  if (modelOrder.length > 0) {
    const orderMap = new Map(modelOrder.map((m, i) => [m.id, i]));
    
    normalizedQuotas.sort((a, b) => {
      // Use modelKey for antigravity (mapped to family anchor), otherwise use name
      let keyA = a.modelKey || a.name;
      let keyB = b.modelKey || b.name;
      if (keyA === "gemini_argon" || keyA === "gemini_argon_session") keyA = "gemini-4-argon-high";
      if (keyA === "gemini" || keyA === "gemini_session") keyA = "gemini-3.8-flash-high";
      if (keyA === "claude" || keyA === "claude_gpt_session") keyA = "claude-sonnet-4-6";
      if (keyB === "gemini_argon" || keyB === "gemini_argon_session") keyB = "gemini-4-argon-high";
      if (keyB === "gemini" || keyB === "gemini_session") keyB = "gemini-3.8-flash-high";
      if (keyB === "claude" || keyB === "claude_gpt_session") keyB = "claude-sonnet-4-6";
      const orderA = orderMap.get(keyA) ?? 999;
      const orderB = orderMap.get(keyB) ?? 999;
      return orderA - orderB;
    });
  }

  return normalizedQuotas;
}
