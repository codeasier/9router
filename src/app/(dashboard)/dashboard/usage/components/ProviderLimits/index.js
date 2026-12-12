"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import ProviderIcon from "@/shared/components/ProviderIcon";
import ConnectionQuotaCard, { formatClaudeResetClears, claudeGrantStatus } from "./ConnectionQuotaCard";
import QuotaTable from "./QuotaTable";
import Toggle from "@/shared/components/Toggle";
import Tooltip from "@/shared/components/Tooltip";
import { useDialogBehavior } from "@/shared/components/Modal";
import {
  parseQuotaData,
  filterQuotasByVisibility,
  getHiddenQuotaRows,
  mergeTransientQuotaRows,
  getQuotaVisibilityKey,
  getConnectionLabel,
  getConnectionQuotaRemaining,
  getEarliestQuotaResetTime,
  getQuotaAvailability,
  sortVisibleConnections,
  groupConnectionsByProvider,
  isProviderGroupCollapsed,
  readCollapsedProviderGroups,
  writeCollapsedProviderGroups,
  getGroupLowestRemaining,
  buildLoadingState,
  filterQuotaStateByConnections,
  getConnectionsEmptyMessage,
  getPageSizeLabel,
  getConnectionsPaginationSummary,
  getSafePagination,
  getSafeTotals,
  shouldResetPage,
  getPaginationPageValue,
  getProviderOptions,
  reconcileConnectionsPage,
  getQuotaCache,
  setQuotaCache,
  QUOTA_CACHE_KEY,
  REFRESH_INTERVAL_MS,
  CLAUDE_REFRESH_INTERVAL_MS,
  AUTO_REFRESH_STORAGE_KEY,
  DEFAULT_CODEX_RESET_AUTO_USE_MINUTES,
  codexResetAutoUseSettingsKey,
  normalizeCodexResetAutoUseMinutes,
  CONNECTIONS_PAGE_SIZE,
  ACCOUNT_PAGE_SIZE_OPTIONS,
  ACCOUNT_PAGE_SIZE_MAX,
  ACCOUNT_FILTER_OPTIONS,
  QUOTA_SORT_OPTIONS,
} from "./utils";
import Card from "@/shared/components/Card";
import { ConfirmModal, EditConnectionModal } from "@/shared/components";
import AutoPingScheduleModal from "@/app/(dashboard)/dashboard/providers/[id]/AutoPingScheduleModal";
import { USAGE_SUPPORTED_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import { isCodexFamilyProvider } from "open-sse/providers/codexFamily.js";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import VolceapiLimitsEditor from "./VolceapiLimitsEditor";

const AUTO_PING_SETTINGS_KEYS = {
  claude: "claudeAutoPing",
  codex: "codexAutoPing",
  "codex-backup": "codexBackupAutoPing",
};

const EMPTY_RESET_AUTO_USE_MINUTES = { codex: 0, "codex-backup": 0 };

function defaultResetAutoUseInput() {
  const fallback = String(DEFAULT_CODEX_RESET_AUTO_USE_MINUTES);
  return { codex: fallback, "codex-backup": fallback };
}


function formatVolceShare(value) {
  if (!Number.isFinite(Number(value))) return "—";
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function VolceapiDetailsModal({ state, onClose, onLimitsSaved }) {
  const [windowKey, setWindowKey] = useState("today");
  if (!state) return null;
  const details = state.details || {};
  const models = details.byModel?.[windowKey] || [];
  const providers = details.byProvider?.[windowKey] || [];
  const windowInfo = details.windows?.[windowKey] || {};
  const tokens = windowInfo.tokens;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm">
      <div className="w-full max-w-3xl overflow-hidden rounded-2xl border border-black/15 bg-white shadow-2xl ring-1 ring-black/10 dark:border-white/15 dark:bg-neutral-950 dark:ring-white/10">
        <div className="flex items-start justify-between gap-3 border-b border-black/10 bg-black/[0.03] px-4 py-3 dark:border-white/10 dark:bg-white/[0.04]">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-text-primary">火山网关 usage</h3>
            <p className="mt-0.5 truncate text-xs text-text-muted">
              {getConnectionLabel(state.connection) || "volceapi"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-text-primary dark:hover:bg-white/5"
            aria-label="Close 火山网关 usage details"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
        <div className="max-h-[70vh] overflow-auto bg-white p-4 dark:bg-neutral-950">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {["today", "week", "month"].map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setWindowKey(key)}
                className={`rounded-lg border px-2 py-1 text-xs ${
                  windowKey === key
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-black/10 text-text-muted dark:border-white/10"
                }`}
              >
                {key}
              </button>
            ))}
            <span className="text-[11px] text-text-muted">
              {windowInfo.creditComplete
                ? `Credits ${windowInfo.credit ?? 0} / local ${details.limits?.[windowKey] ?? "—"}`
                : windowInfo.credit != null
                  ? `Credits ${windowInfo.credit} partial · incomplete`
                  : "Credit estimate incomplete"}
            </span>
          </div>
          {state.note && (
            <p className="mb-3 text-[11px] leading-relaxed text-text-muted">{state.note}</p>
          )}
          <VolceapiLimitsEditor
            connectionId={state.connection?.id}
            limits={details.limits}
            onSaved={(payload) => onLimitsSaved?.(state.connection, payload)}
          />
          {tokens && (
            <div className="mb-4 rounded-xl border border-black/10 bg-black/[0.02] p-3 dark:border-white/10 dark:bg-white/[0.03]">
              <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">Tokens</h4>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                <div>
                  <div className="text-text-muted">Total</div>
                  <div className="font-medium text-text-primary">{Number(tokens.totalTokens || 0).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-text-muted">Request</div>
                  <div className="font-medium text-text-primary">{Number(tokens.reqTokens || 0).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-text-muted">Response</div>
                  <div className="font-medium text-text-primary">{Number(tokens.rspTokens || 0).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-text-muted">Cached</div>
                  <div className="font-medium text-text-primary">{Number(tokens.cachedTokens || 0).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-text-muted">Requests</div>
                  <div className="font-medium text-text-primary">{Number(tokens.requestCount || 0).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-text-muted">Cache hit</div>
                  <div className="font-medium text-text-primary">{formatVolceShare(tokens.cacheHitRate)}</div>
                </div>
              </div>
            </div>
          )}
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">By model (credit)</h4>
          <div className="mb-4 overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                <tr>
                  <th className="px-3 py-2 font-medium">Model</th>
                  <th className="px-3 py-2 font-medium">Credit</th>
                  <th className="px-3 py-2 font-medium">Tokens</th>
                  <th className="px-3 py-2 font-medium">Share</th>
                  <th className="px-3 py-2 font-medium">Cache</th>
                </tr>
              </thead>
              <tbody>
                {models.length ? models.map((row) => (
                  <tr key={row.model} className="border-t border-black/5 dark:border-white/5">
                    <td className="px-3 py-2 font-medium text-text-primary">{row.model}</td>
                    <td className="px-3 py-2 text-text-primary">{row.creditComplete ? row.credit : "unavailable"}</td>
                    <td className="px-3 py-2 text-text-muted">{Number(row.totalTokens || 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-text-muted">{formatVolceShare(row.share)}</td>
                    <td className="px-3 py-2 text-text-muted">{formatVolceShare(row.cacheHitRate)}</td>
                  </tr>
                )) : (
                  <tr><td className="px-3 py-4 text-sm text-text-muted" colSpan={5}>No by-model data for this window.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">By provider (tokens only)</h4>
          <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
            <table className="w-full min-w-[480px] text-left text-sm">
              <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                <tr>
                  <th className="px-3 py-2 font-medium">Provider</th>
                  <th className="px-3 py-2 font-medium">Tokens</th>
                  <th className="px-3 py-2 font-medium">Requests</th>
                  <th className="px-3 py-2 font-medium">Token share</th>
                </tr>
              </thead>
              <tbody>
                {providers.length ? providers.map((row) => (
                  <tr key={row.provider} className="border-t border-black/5 dark:border-white/5">
                    <td className="px-3 py-2 font-medium text-text-primary">{row.provider}</td>
                    <td className="px-3 py-2 text-text-muted">{Number(row.totalTokens || 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-text-muted">{Number(row.requestCount || 0).toLocaleString()}</td>
                    <td className="px-3 py-2 text-text-muted">{formatVolceShare(row.share)}</td>
                  </tr>
                )) : (
                  <tr><td className="px-3 py-4 text-sm text-text-muted" colSpan={4}>No by-provider data for this window. Provider credit is not computed.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

function providerLabel(providerId) {
  return AI_PROVIDERS[providerId]?.name || providerId;
}

function formatCreditDate(value) {
  if (!value) return "N/A";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "N/A";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatTimeRemaining(value) {
  if (!value) return "N/A";
  const diffMs = new Date(value).getTime() - Date.now();
  if (!Number.isFinite(diffMs)) return "N/A";
  if (diffMs <= 0) return "Expired";
  const totalHours = Math.ceil(diffMs / (60 * 60 * 1000));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return days > 0 ? `${days}d ${hours}h` : `${hours}h`;
}

function providerDisplayName(provider) {
  return AI_PROVIDERS[provider]?.name || provider;
}

function ProviderQuotaGroup({ provider, accountCount, lowestRemaining, collapsed, onToggle, children }) {
  return (
    <section className="space-y-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-2 rounded-xl border border-black/10 bg-black/[0.02] px-3 py-2 text-left transition-colors hover:bg-black/5 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/5"
      >
        <span className="material-symbols-outlined text-[18px] text-text-muted">
          {collapsed ? "chevron_right" : "expand_more"}
        </span>
        <ProviderIcon
          src={`/providers/${provider}.png`}
          alt={provider}
          size={24}
          className="size-6 rounded-md object-contain"
          fallbackText={provider?.slice(0, 2).toUpperCase() || "PR"}
        />
        <span className="min-w-0 truncate text-sm font-semibold capitalize text-text-primary">
          {providerDisplayName(provider)}
        </span>
        <span className="text-xs text-text-muted">
          {accountCount} account{accountCount === 1 ? "" : "s"}
        </span>
        {lowestRemaining != null && (
          <span className="ml-auto text-xs tabular-nums text-text-muted">
            lowest {lowestRemaining}%
          </span>
        )}
      </button>
      {!collapsed && children}
    </section>
  );
}

function ResetAttemptReview({ attempt, connectionId, onReviewed, onRefresh }) {
  const [decision, setDecision] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    if (!decision || busy) return;
    setBusy(true);
    try {
      const { id, updatedAt, status } = attempt;
      const response = await fetch(`/api/usage/${connectionId}/codex-reset-credits`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, updatedAt, status, decision, verified: true }),
      });
      const result = await response.json();
      if (!response.ok || !result.attempt) throw new Error(result.error || result.message || "Refresh to verify the outcome.");
      onReviewed(result.attempt);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="mb-4 space-y-2 rounded-xl border border-primary/20 p-3 text-sm">
      <div className="flex flex-wrap justify-between gap-2">
        <strong>Reset #{attempt.id.slice(0, 8)} · {attempt.status.replaceAll("_", " ")}</strong>
        <button type="button" disabled={busy} className="text-primary" onClick={onRefresh}>Refresh details</button>
      </div>
      <p>Requested {new Date(attempt.createdAt).toLocaleString()} · {attempt.availableCountBefore} available before reset</p>
      {attempt.cooldownUntil && <p role="status">Resets paused until {new Date(attempt.cooldownUntil).toLocaleString()}.</p>}
      {attempt.canReview && (
        <>
          <p>Resets paused. Check the upstream account first. If unsure, leave this unresolved. Either decision starts a 30-minute cooldown without using a credit.</p>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Verified reset outcome" className="rounded border bg-transparent p-1" value={decision} disabled={busy} onChange={event => setDecision(event.target.value)}>
              <option value="">Select verified outcome…</option>
              <option value="used">Credit was used</option>
              <option value="unused">Credit was not used</option>
            </select>
            <button type="button" disabled={busy || !decision || !!error} onClick={confirm} className="rounded bg-primary px-3 py-1 text-white disabled:opacity-50">Confirm review</button>
          </div>
          {error && <p role="alert">{error} Refresh details before continuing.</p>}
        </>
      )}
    </section>
  );
}

export default function ProviderLimits() {
  const { copied, copy } = useCopyToClipboard();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [connections, setConnections] = useState([]);
  const [quotaData, setQuotaData] = useState({});
  const [loading, setLoading] = useState({});
  const [errors, setErrors] = useState({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [autoPingConfigs, setAutoPingConfigs] = useState({ claude: {}, codex: {}, "codex-backup": {} });
  const [scheduleConnection, setScheduleConnection] = useState(null);
  const [codexResetExecutor, setCodexResetExecutor] = useState(false);
  const [resetAutoUseMinutesByProvider, setResetAutoUseMinutesByProvider] = useState(EMPTY_RESET_AUTO_USE_MINUTES);
  const [resetAutoUseInputByProvider, setResetAutoUseInputByProvider] = useState(defaultResetAutoUseInput);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [hasHydratedAutoRefresh, setHasHydratedAutoRefresh] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [countdown, setCountdown] = useState(60);
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [deletingId, setDeletingId] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [resettingLimitId, setResettingLimitId] = useState(null);
  const [resetConfirmState, setResetConfirmState] = useState(null);
  const [resetCreditsState, setResetCreditsState] = useState(null);
  const resetCreditsPanelRef = useRef(null);
  useDialogBehavior({
    isOpen: Boolean(resetCreditsState),
    onClose: () => setResetCreditsState(null),
    panelRef: resetCreditsPanelRef,
  });
  const [volceapiDetails, setVolceapiDetails] = useState(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [selectedConnection, setSelectedConnection] = useState(null);
  const [proxyPools, setProxyPools] = useState([]);
  // Initialize providerFilter from URL ?provider= param so the page
  // can be bookmarked / deep-linked to a specific provider (#4217).
  const [providerFilter, _setProviderFilter] = useState(
    () => searchParams?.get("provider") || "all"
  );
  const resetAutoUseProvider = isCodexFamilyProvider(providerFilter) ? providerFilter : null;
  const codexResetAutoUseMinutes = resetAutoUseProvider
    ? (resetAutoUseMinutesByProvider[resetAutoUseProvider] || 0)
    : 0;
  const codexResetAutoUseInput = resetAutoUseProvider
    ? (resetAutoUseInputByProvider[resetAutoUseProvider] ?? String(DEFAULT_CODEX_RESET_AUTO_USE_MINUTES))
    : String(DEFAULT_CODEX_RESET_AUTO_USE_MINUTES);
  // Wrapper: keeps URL in sync with the selected provider so the view can be
  // bookmarked. Replaces the URL without adding to browser history.
  const setProviderFilter = useCallback((value) => {
    _setProviderFilter(value);
    try {
      const params = new URLSearchParams(searchParams?.toString() || "");
      if (value === "all") {
        params.delete("provider");
      } else {
        params.set("provider", value);
      }
      const newUrl = params.toString() ? `${pathname}?${params.toString()}` : pathname;
      router.replace(newUrl, { scroll: false });
    } catch { /* non-fatal: URL sync is best-effort */ }
  }, [pathname, router, searchParams]);
  const [providerOptions, setProviderOptions] = useState([]);
  const [accountFilter, setAccountFilter] = useState("all");
  const [quotaSortMode, setQuotaSortMode] = useState("default");
  const [quotaVisibility, setQuotaVisibility] = useState({});
  const [expiringFirst, setExpiringFirst] = useState(false);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [collapsedProviders, setCollapsedProviders] = useState({});
  const [bulkToggling, setBulkToggling] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(CONNECTIONS_PAGE_SIZE);
  const [customPageSizeInput, setCustomPageSizeInput] = useState(
    String(CONNECTIONS_PAGE_SIZE),
  );
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: CONNECTIONS_PAGE_SIZE,
    total: 0,
    totalPages: 1,
  });
  const [totals, setTotals] = useState({
    eligibleConnections: 0,
    providerFilteredConnections: 0,
  });

  const intervalRef = useRef(null);
  const countdownRef = useRef(null);
  const tickCountRef = useRef(0);
  // Last non-empty snapshot per connection — the fallback when a refresh only
  // brings a transient upstream failure.
  const quotaGoodRef = useRef({});

  const fetchConnections = useCallback(
    async (targetPage = page) => {
      try {
        const params = new URLSearchParams({
          page: String(targetPage),
          pageSize: String(pageSize),
          accountStatus: accountFilter,
          sort: "priority",
        });

        if (providerFilter !== "all") {
          params.set("provider", providerFilter);
        }

        const response = await fetch(
          `/api/providers/client?${params.toString()}`,
        );
        if (!response.ok) throw new Error("Failed to fetch connections");

        const data = await response.json();
        const connectionList = data.connections || [];
        const nextPagination = getSafePagination(data.pagination, pageSize);
        const nextTotals = getSafeTotals(data.totals, connectionList.length);

        setConnections(connectionList);
        setProviderOptions(getProviderOptions(data.providerOptions));
        setPagination(nextPagination);
        setTotals(nextTotals);
        setPage(getPaginationPageValue(data.pagination, targetPage));
        return connectionList;
      } catch (error) {
        console.error("Error fetching connections:", error);
        setConnections([]);
        setProviderOptions([]);
        setPagination({ page: 1, pageSize, total: 0, totalPages: 1 });
        setTotals({ eligibleConnections: 0, providerFilteredConnections: 0 });
        return [];
      }
    },
    [accountFilter, expiringFirst, page, pageSize, providerFilter],
  );

  // Fetch quota for a specific connection
  const fetchQuota = useCallback(async (connectionId, provider, { force = false } = {}) => {
    setLoading((prev) => ({ ...prev, [connectionId]: true }));
    setErrors((prev) => ({ ...prev, [connectionId]: null }));

    try {
      console.log(
        `[ProviderLimits] Fetching quota for ${provider} (${connectionId})`,
      );
      const url = `/api/usage/${connectionId}${force ? "?force=1" : ""}`;
      const response = await fetch(url);

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMsg = errorData.error || response.statusText;

        // Handle different error types gracefully
        if (response.status === 404) {
          // Connection not found - skip silently
          console.warn(
            `[ProviderLimits] Connection not found for ${provider}, skipping`,
          );
          return;
        }

        if (response.status === 401) {
          // Auth error - show message instead of throwing
          console.warn(
            `[ProviderLimits] Auth error for ${provider}:`,
            errorMsg,
          );
          const quotaEntry = {
            quotas: [],
            message: errorMsg,
          };
          setQuotaData((prev) => ({
            ...prev,
            [connectionId]: quotaEntry,
          }));
          setQuotaCache(connectionId, quotaEntry);
          return;
        }

        throw new Error(`HTTP ${response.status}: ${errorMsg}`);
      }

      const data = await response.json();
      console.log(`[ProviderLimits] Got quota for ${provider}:`, data);

      // Parse quota data using provider-specific parser
      const parsedQuotas = parseQuotaData(provider, data);

      const quotaEntry = {
        quotas: parsedQuotas,
        plan: data.plan || null,
        message: data.message || null,
        raw: data,
        fetchedAt: new Date().toISOString(),
      };

      // An upstream blip must not erase numbers that were just on screen. When
      // the provider marks the answer transient, fill every missing window from
      // the last good snapshot and say which rows are old.
      const previousGood = quotaGoodRef.current[connectionId];
      const { rows, staleWindows } = mergeTransientQuotaRows({
        previousRows: previousGood?.quotas || [],
        incomingRows: parsedQuotas,
        transient: data.transient === true,
      });
      let entry = quotaEntry;
      if (staleWindows.length > 0) {
        entry = {
          ...quotaEntry,
          quotas: rows,
          stale: true,
          staleAt: previousGood.staleAt || previousGood.fetchedAt || null,
          staleWindows,
          message: quotaEntry.message || previousGood.message,
          raw: { ...data, note: data.note || previousGood.raw?.note },
        };
      } else if (parsedQuotas.length > 0) {
        quotaGoodRef.current[connectionId] = quotaEntry;
      }

      setQuotaData((prev) => ({
        ...prev,
        [connectionId]: entry,
      }));
      setQuotaCache(connectionId, entry);
      return entry;
    } catch (error) {
      console.error(
        `[ProviderLimits] Error fetching quota for ${provider} (${connectionId}):`,
        error,
      );
      setErrors((prev) => ({
        ...prev,
        [connectionId]: error.message || "Failed to fetch quota",
      }));
    } finally {
      setLoading((prev) => ({ ...prev, [connectionId]: false }));
    }
  }, []);

  // Refresh quota for a specific provider
  const refreshProvider = useCallback(
    async (connectionId, provider) => {
      await fetchQuota(connectionId, provider, { force: true });
      setLastUpdated(new Date());
    },
    [fetchQuota],
  );

  // Volceapi local credit caps were saved — sync the open details modal and
  // force a quota refresh so the card recalculates remaining% with the new caps.
  const handleVolceapiLimitsSaved = useCallback(
    async (connection, limits) => {
      if (!connection?.id) return;
      setVolceapiDetails((prev) => (
        prev && prev.connection?.id === connection.id
          ? { ...prev, details: { ...prev.details, limits } }
          : prev
      ));
      await fetchQuota(connection.id, connection.provider, { force: true });
      setLastUpdated(new Date());
    },
    [fetchQuota],
  );

  const handleResetCodexLimit = useCallback(
    async (connectionId, provider) => {
      if (resettingLimitId || (provider !== "claude" && (!isCodexFamilyProvider(provider) || !codexResetExecutor))) return;

      setResettingLimitId(connectionId);
      setErrors((prev) => ({ ...prev, [connectionId]: null }));

      try {
        const response = provider === "claude"
          ? await fetch(`/api/usage/${connectionId}/claude-reset`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ grantId: quotaData[connectionId]?.raw?.resetCredits?.nextGrantId }),
          })
          : await fetch(`/api/usage/${connectionId}/codex-reset-credits`, { method: "POST" });
        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
          throw new Error(result.message || result.error || result.code || "Failed to reset limit");
        }

        await fetchQuota(connectionId, provider, { force: true });
        setLastUpdated(new Date());
      } catch (error) {
        setErrors((prev) => ({ ...prev, [connectionId]: error.message || "Failed to reset limit" }));
      } finally {
        setResettingLimitId(null);
      }
    },
    [fetchQuota, resettingLimitId, quotaData, codexResetExecutor],
  );

  // Claude grants already arrive with the usage read; no extra fetch
  const handleViewClaudeResets = useCallback((connection, resetCredits) => {
    setResetCreditsState({ connection, loading: false, error: null, data: { kind: "claude", ...resetCredits } });
  }, []);

  const handleViewCodexResetCredits = useCallback(async (connection) => {
    setResetCreditsState({ connection, loading: true, error: null, data: null });
    try {
      const response = await fetch(`/api/usage/${connection.id}/codex-reset-credits`, { cache: "no-store" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "Failed to load Codex reset credits");
      }
      const credits = Array.isArray(result.credits) ? [...result.credits] : [];
      credits.sort((a, b) => {
        const aTime = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        const bTime = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        return aTime - bTime;
      });
      setResetCreditsState(current => current?.connection.id === connection.id
        ? { connection, loading: false, error: null, data: { ...result, credits } } : current);
    } catch (error) {
      setResetCreditsState(current => current?.connection.id === connection.id
        ? { connection, loading: false, error: error.message || "Failed to load Codex reset credits", data: null } : current);
    }
  }, []);

  const handleDeleteConnection = useCallback(
    async (id) => {
      if (!confirm("Delete this connection?")) return;
      setDeletingId(id);
      try {
        const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
        if (res.ok) {
          setQuotaData((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setLoading((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setErrors((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          delete quotaGoodRef.current[id];

          if (typeof window !== "undefined") {
            try {
              const cache = getQuotaCache();
              if (cache[id]) {
                delete cache[id];
                window.localStorage.setItem(
                  QUOTA_CACHE_KEY,
                  JSON.stringify(cache),
                );
              }
            } catch (e) {
              console.error("Error deleting cache entry:", e);
            }
          }

          await reconcileConnectionsPage(fetchConnections, page);
        }
      } catch (error) {
        console.error("Error deleting connection:", error);
      } finally {
        setDeletingId(null);
      }
    },
    [fetchConnections, page],
  );

  const handleToggleConnectionActive = useCallback(
    async (id, isActive) => {
      setTogglingId(id);
      try {
        const res = await fetch(`/api/providers/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive }),
        });
        if (res.ok) {
          setQuotaData((prev) => {
            const next = { ...prev };
            return next;
          });
          await reconcileConnectionsPage(fetchConnections, page);
        }
      } catch (error) {
        console.error("Error updating connection status:", error);
      } finally {
        setTogglingId(null);
      }
    },
    [fetchConnections, page],
  );

  const handleUpdateConnection = useCallback(
    async (formData) => {
      if (!selectedConnection?.id) return;
      const connectionId = selectedConnection.id;
      const provider = selectedConnection.provider;
      try {
        const res = await fetch(`/api/providers/${connectionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(formData),
        });
        if (res.ok) {
          await fetchConnections();
          setShowEditModal(false);
          setSelectedConnection(null);
          if (USAGE_SUPPORTED_PROVIDERS.includes(provider)) {
            await fetchQuota(connectionId, provider);
          }
        }
      } catch (error) {
        console.error("Error saving connection:", error);
      }
    },
    [selectedConnection, fetchConnections, fetchQuota],
  );

  useEffect(() => {
    let cancelled = false;
    fetch("/api/proxy-pools?isActive=true", { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled && data?.proxyPools) {
          setProxyPools(data.proxyPools);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshAll = useCallback(async (force = false) => {
    if (refreshingAll) return;

    setRefreshingAll(true);
    setCountdown(60);

    // Throttle Claude: poll its quota every Nth auto-tick (manual force bypasses)
    const tick = (tickCountRef.current += 1);
    const claudeEvery = Math.round(CLAUDE_REFRESH_INTERVAL_MS / REFRESH_INTERVAL_MS);
    const shouldFetch = (conn) =>
      force || conn.provider !== "claude" || tick % claudeEvery === 0;

    try {
      const visibleConnections = await fetchConnections(page);

      setLoading(buildLoadingState(visibleConnections));
      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      setQuotaData((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );

      await Promise.all(
        visibleConnections
          .filter(shouldFetch)
          .map((conn) => fetchQuota(conn.id, conn.provider)),
      );

      setLastUpdated(new Date());
    } catch (error) {
      console.error("Error refreshing all providers:", error);
    } finally {
      setRefreshingAll(false);
    }
  }, [refreshingAll, fetchConnections, fetchQuota, page]);

  useEffect(() => {
    const initializeData = async () => {
      setConnectionsLoading(true);
      const visibleConnections = await fetchConnections(page);
      setConnectionsLoading(false);

      // Always fetch fresh quota on mount, no cache display
      setLoading(buildLoadingState(visibleConnections));
      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      setQuotaData((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );

      await Promise.all(
        visibleConnections.map((conn) => fetchQuota(conn.id, conn.provider)),
      );
      setLastUpdated(new Date());
    };

    initializeData();
  }, [fetchConnections, fetchQuota, page]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY);
    setAutoRefresh(stored === null ? true : stored === "true");
    setHasHydratedAutoRefresh(true);
    setCollapsedProviders(readCollapsedProviderGroups());
  }, []);

  // Persist auto-refresh preference
  useEffect(() => {
    if (typeof window === "undefined" || !hasHydratedAutoRefresh) return;
    window.localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, String(autoRefresh));
  }, [autoRefresh, hasHydratedAutoRefresh]);

  // Load auto-ping per-connection configs
  useEffect(() => {
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((s) => {
        setAutoPingConfigs({
          claude: s?.claudeAutoPing || {},
          codex: s?.codexAutoPing || {},
          "codex-backup": s?.codexBackupAutoPing || {},
        });
        setQuotaVisibility(s?.quotaVisibility || {});
        setCodexResetExecutor(s?.codexResetExecutor === true);
        const codexMinutes = normalizeCodexResetAutoUseMinutes(s?.codexResetCreditAutoUseMinutes);
        const backupMinutes = normalizeCodexResetAutoUseMinutes(s?.codexBackupResetCreditAutoUseMinutes);
        setResetAutoUseMinutesByProvider({ codex: codexMinutes, "codex-backup": backupMinutes });
        setResetAutoUseInputByProvider({
          codex: String(codexMinutes || DEFAULT_CODEX_RESET_AUTO_USE_MINUTES),
          "codex-backup": String(backupMinutes || DEFAULT_CODEX_RESET_AUTO_USE_MINUTES),
        });
      })
      .catch(() => {});
  }, []);

  const updateCodexResetAutoUse = useCallback(async (provider, minutes) => {
    if (!codexResetExecutor) return;
    const settingsKey = codexResetAutoUseSettingsKey(provider);
    const normalized = normalizeCodexResetAutoUseMinutes(minutes);
    const previous = resetAutoUseMinutesByProvider[provider] || 0;
    setResetAutoUseMinutesByProvider((current) => ({ ...current, [provider]: normalized }));
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [settingsKey]: normalized }),
      });
      if (!response.ok) throw new Error("Failed to update Codex reset-credit auto-use");
    } catch (error) {
      console.error("Error updating Codex reset-credit auto-use:", error);
      setResetAutoUseMinutesByProvider((current) => ({ ...current, [provider]: previous }));
    }
  }, [codexResetExecutor, resetAutoUseMinutesByProvider]);

  const handleSaveAutoPing = useCallback(async (connectionId, provider, { reactive, schedule }) => {
    const settingsKey = AUTO_PING_SETTINGS_KEYS[provider];
    if (!settingsKey) return;

    const previous = autoPingConfigs;
    const prevCfg = autoPingConfigs[provider] || {};
    const nextProviderCfg = {
      ...prevCfg,
      connections: { ...(prevCfg.connections || {}), [connectionId]: reactive },
      schedules: { ...(prevCfg.schedules || {}), [connectionId]: schedule },
    };
    const nextConfigs = { ...autoPingConfigs, [provider]: nextProviderCfg };
    setAutoPingConfigs(nextConfigs);

    try {
      const r = await fetch("/api/settings", { cache: "no-store" });
      const s = r.ok ? await r.json() : {};
      const fullCfg = {
        ...(s[settingsKey] || {}),
        connections: nextProviderCfg.connections,
        schedules: nextProviderCfg.schedules,
      };
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [settingsKey]: fullCfg }),
      });
    } catch {
      setAutoPingConfigs(previous);
    }
  }, [autoPingConfigs]);

  const updateQuotaVisibility = useCallback(async (nextVisibility, previousVisibility) => {
    setQuotaVisibility(nextVisibility);
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quotaVisibility: nextVisibility }),
      });
      if (!response.ok) throw new Error("Failed to update quota visibility");
    } catch (error) {
      console.error("Error updating quota visibility:", error);
      setQuotaVisibility(previousVisibility);
    }
  }, []);

  const handleHideQuota = useCallback((provider, quota) => {
    const key = getQuotaVisibilityKey(quota);
    if (!provider || !key) return;

    const previous = quotaVisibility;
    const providerVisibility = previous[provider] || {};
    const hidden = new Set(providerVisibility.hidden || []);
    hidden.add(key);
    if (provider === "antigravity") {
      if (key === "gemini") {
        for (const k of hidden) {
          if (k.startsWith("gemini-") && !k.includes("image")) hidden.delete(k);
        }
      } else if (key === "claude") {
        for (const k of hidden) {
          if (k.startsWith("claude-")) hidden.delete(k);
        }
      }
    }
    const next = {
      ...previous,
      [provider]: {
        ...providerVisibility,
        hidden: [...hidden],
      },
    };
    updateQuotaVisibility(next, previous);
  }, [quotaVisibility, updateQuotaVisibility]);

  const handleShowQuota = useCallback((provider, quota) => {
    const key = getQuotaVisibilityKey(quota);
    if (!provider || !key) return;

    const previous = quotaVisibility;
    const providerVisibility = previous[provider] || {};
    const hidden = new Set(providerVisibility.hidden || []);
    hidden.delete(key);
    if (provider === "antigravity") {
      if (key === "gemini") {
        for (const k of hidden) {
          if (k.startsWith("gemini-") && !k.includes("image")) hidden.delete(k);
        }
      } else if (key === "claude") {
        for (const k of hidden) {
          if (k.startsWith("claude-")) hidden.delete(k);
        }
      }
    }
    const next = {
      ...previous,
      [provider]: {
        ...providerVisibility,
        hidden: [...hidden],
      },
    };
    updateQuotaVisibility(next, previous);
  }, [quotaVisibility, updateQuotaVisibility]);

  // Auto-refresh interval
  useEffect(() => {
    if (!hasHydratedAutoRefresh || !autoRefresh) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (countdownRef.current) {
        clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
      return;
    }

    // Main refresh interval
    intervalRef.current = setInterval(() => {
      refreshAll();
    }, REFRESH_INTERVAL_MS);

    // Countdown interval
    countdownRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) return 60;
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  }, [autoRefresh, refreshAll, hasHydratedAutoRefresh]);

  // Pause auto-refresh when tab is hidden (Page Visibility API)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        if (countdownRef.current) {
          clearInterval(countdownRef.current);
          countdownRef.current = null;
        }
      } else if (autoRefresh && hasHydratedAutoRefresh) {
        // Resume auto-refresh when tab becomes visible
        intervalRef.current = setInterval(() => refreshAll(), REFRESH_INTERVAL_MS);
        countdownRef.current = setInterval(() => {
          setCountdown((prev) => (prev <= 1 ? 60 : prev - 1));
        }, 1000);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [autoRefresh, refreshAll, hasHydratedAutoRefresh]);

  const sortedConnections = useMemo(
    () =>
      sortVisibleConnections(
        connections,
        quotaData,
        expiringFirst,
        providerFilter,
        quotaSortMode,
      ),
    [connections, quotaData, expiringFirst, providerFilter, quotaSortMode],
  );
  const groupedConnections = useMemo(
    () => groupConnectionsByProvider(sortedConnections),
    [sortedConnections],
  );
  const showProviderGroups = providerFilter === "all";

  const updateCollapsedProviders = useCallback((nextMap) => {
    setCollapsedProviders(nextMap);
    writeCollapsedProviderGroups(nextMap);
  }, []);

  const toggleProviderGroup = useCallback((provider) => {
    setCollapsedProviders((prev) => {
      const next = {
        ...prev,
        [provider]: !isProviderGroupCollapsed(provider, prev, {
          onlyGroup: groupedConnections.length === 1,
        }),
      };
      writeCollapsedProviderGroups(next);
      return next;
    });
  }, [groupedConnections.length]);

  const expandAllProviderGroups = useCallback(() => {
    const next = { ...collapsedProviders };
    for (const group of groupedConnections) next[group.provider] = false;
    updateCollapsedProviders(next);
  }, [collapsedProviders, groupedConnections, updateCollapsedProviders]);

  const collapseAllProviderGroups = useCallback(() => {
    const next = { ...collapsedProviders };
    for (const group of groupedConnections) next[group.provider] = true;
    updateCollapsedProviders(next);
  }, [collapsedProviders, groupedConnections, updateCollapsedProviders]);

  const bulkSetActive = useCallback(
    async (targetIds, isActive) => {
      if (!targetIds.length || bulkToggling) return;
      setBulkToggling(true);
      try {
        await Promise.all(
          targetIds.map((id) =>
            fetch(`/api/providers/${id}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ isActive }),
            }),
          ),
        );
        await reconcileConnectionsPage(fetchConnections, page);
      } catch (error) {
        console.error("Error bulk toggling connections:", error);
      } finally {
        setBulkToggling(false);
      }
    },
    [bulkToggling, fetchConnections, page],
  );

  const depletedIds = sortedConnections
    .filter((conn) => conn.isActive !== false && getQuotaAvailability(quotaData[conn.id]?.quotas) === "depleted")
    .map((conn) => conn.id);
  const availableIds = sortedConnections
    .filter((conn) => conn.isActive === false && getQuotaAvailability(quotaData[conn.id]?.quotas) === "available")
    .map((conn) => conn.id);
  const hasQuotaReset = sortedConnections.some((conn) => Number.isFinite(getEarliestQuotaResetTime(quotaData[conn.id]?.quotas)));

  const renderConnectionCard = (conn) => (
    <ConnectionQuotaCard
      key={conn.id}
      conn={conn}
      quota={quotaData[conn.id]}
      isLoading={loading[conn.id]}
      error={errors[conn.id]}
      quotaVisibility={quotaVisibility}
      quotaSortMode={quotaSortMode}
      autoPingConfigs={autoPingConfigs}
      copied={copied}
      copy={copy}
      deletingId={deletingId}
      togglingId={togglingId}
      resettingLimitId={resettingLimitId}
      codexResetExecutor={codexResetExecutor}
      onResetConfirm={setResetConfirmState}
      onViewCodexResetCredits={handleViewCodexResetCredits}
      onViewClaudeResets={handleViewClaudeResets}
      onOpenSchedule={setScheduleConnection}
      onOpenVolceapiDetails={setVolceapiDetails}
      onRefresh={refreshProvider}
      onEdit={(connection) => {
        setSelectedConnection(connection);
        setShowEditModal(true);
      }}
      onDelete={handleDeleteConnection}
      onToggleActive={handleToggleConnectionActive}
      onHideQuota={handleHideQuota}
      onShowQuota={handleShowQuota}
    />
  );

  const selectedProviderLabel =
    providerFilter === "all" ? "All providers" : providerLabel(providerFilter);
  const hasEligibleConnections = totals.eligibleConnections > 0;
  const hasVisibleConnections = sortedConnections.length > 0;
  const emptyState = getConnectionsEmptyMessage(
    totals,
    providerFilter,
    accountFilter,
  );
  const connectionsPageSummary = getConnectionsPaginationSummary(pagination);
  const isCustomPageSize = !ACCOUNT_PAGE_SIZE_OPTIONS.includes(pageSize);
  const pageSizeLabel = getPageSizeLabel(pageSize, isCustomPageSize);

  if (!connectionsLoading && !hasEligibleConnections) {
    return (
      <Card padding="lg">
        <div className="text-center py-12">
          <span className="material-symbols-outlined text-[64px] text-text-muted opacity-20">
            cloud_off
          </span>
          <h3 className="mt-4 text-lg font-semibold text-text-primary">
            No Providers Connected
          </h3>
          <p className="mt-2 text-sm text-text-muted max-w-md mx-auto">
            Connect to providers with OAuth to track your API quota limits and
            usage.
          </p>
        </div>
      </Card>
    );
  }

  if (!connectionsLoading && !hasVisibleConnections) {
    return (
      <Card padding="lg">
        <div className="text-center py-12">
          <span className="material-symbols-outlined text-[64px] text-text-muted opacity-20">
            {emptyState.icon}
          </span>
          <h3 className="mt-4 text-lg font-semibold text-text-primary">
            {emptyState.title}
          </h3>
          <p className="mt-2 text-sm text-text-muted max-w-md mx-auto">
            {emptyState.description}
          </p>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header Controls */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-end">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <button
              type="button"
              onClick={() => setProviderMenuOpen((prev) => !prev)}
              className="flex h-9 items-center justify-between gap-1.5 rounded-full px-3 text-xs text-text-primary lg-inset transition-colors hover:bg-black/5 dark:hover:bg-white/10"
              aria-haspopup="menu"
              aria-expanded={providerMenuOpen}
              title="Filter quota providers"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {providerFilter === "all" ? (
                  <span className="material-symbols-outlined text-text-muted" style={{ fontSize: "16px" }}>
                    apps
                  </span>
                ) : (
                  <ProviderIcon
                    src={`/providers/${providerFilter}.png`}
                    alt={providerFilter}
                    size={18}
                    className="size-[18px] rounded object-contain"
                    fallbackText={providerFilter.slice(0, 2).toUpperCase()}
                  />
                )}
                <span className="truncate hidden lg:inline">
                  {selectedProviderLabel}
                </span>
              </span>
              <span className="material-symbols-outlined text-text-muted" style={{ fontSize: "12px" }}>
                expand_more
              </span>
            </button>

            {providerMenuOpen && (
              <>
                <button
                  type="button"
                  className="fixed inset-0 z-30 bg-transparent"
                  aria-label="Close provider filter"
                  onClick={() => setProviderMenuOpen(false)}
                />
                <div className="absolute left-0 z-40 mt-2 w-64 overflow-hidden rounded-[16px] lg-menu lg-materialize p-1.5 sm:w-72">
                  <button
                    type="button"
                    onClick={() => {
                      if (shouldResetPage(providerFilter, "all")) {
                        setPage(1);
                      }
                      setProviderFilter("all");
                      setProviderMenuOpen(false);
                    }}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${providerFilter === "all" ? "bg-primary/10 text-primary" : "text-text-primary hover:bg-black/5 dark:hover:bg-white/10"}`}
                  >
                    <span className="material-symbols-outlined text-[22px]">
                      apps
                    </span>
                    <span className="font-medium">All providers</span>
                    {providerFilter === "all" && (
                      <span className="material-symbols-outlined ml-auto text-[20px]">
                        check
                      </span>
                    )}
                  </button>
                  <div className="my-1 h-px bg-black/10 dark:bg-white/10" />
                  <div className="max-h-72 overflow-y-auto pr-1">
                    {providerOptions.map((provider) => (
                      <button
                        key={provider}
                        type="button"
                        onClick={() => {
                          if (shouldResetPage(providerFilter, provider)) {
                            setPage(1);
                          }
                          setProviderFilter(provider);
                          setProviderMenuOpen(false);
                        }}
                        className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${providerFilter === provider ? "bg-primary/10 text-primary" : "text-text-primary hover:bg-black/5 dark:hover:bg-white/10"}`}
                      >
                        <ProviderIcon
                          src={`/providers/${provider}.png`}
                          alt={provider}
                          size={24}
                          className="size-6 rounded-md object-contain"
                          fallbackText={provider.slice(0, 2).toUpperCase()}
                        />
                        <span className="font-medium">
                          {providerLabel(provider)}
                        </span>
                        {providerFilter === provider && (
                          <span className="material-symbols-outlined ml-auto text-[20px]">
                            check
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
          <div className="relative">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" style={{ fontSize: "16px" }}>
              account_circle
            </span>
            <select
              value={accountFilter}
              onChange={(event) => {
                const nextValue = event.target.value;
                if (shouldResetPage(accountFilter, nextValue)) {
                  setPage(1);
                }
                setAccountFilter(nextValue);
              }}
              className="h-9 rounded-full pl-9 text-xs text-text-primary lg-inset outline-none transition-colors hover:bg-black/5 dark:hover:bg-white/10"
              aria-label="Filter accounts by status"
            >
              {ACCOUNT_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          {isCodexFamilyProvider(providerFilter) && (
            <>
              <select
                value={quotaSortMode}
                onChange={(event) => setQuotaSortMode(event.target.value)}
                className="h-8 rounded-lg border border-black/10 bg-black/[0.02] px-2 text-xs text-text-primary outline-none transition-colors hover:bg-black/5 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/10"
                aria-label="Sort Codex quotas by remaining"
              >
                {QUOTA_SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <div
                className={`flex min-h-8 flex-wrap items-center gap-1 rounded-lg border px-2 text-xs transition-colors ${codexResetAutoUseMinutes > 0 ? "border-primary/30 bg-primary/5 text-primary" : "border-black/10 text-text-muted dark:border-white/10"}`}
                title="Server-side protection that uses the earliest-expiring Codex reset credit before it expires"
              >
                {!codexResetExecutor && <span>Monitor · Read-only</span>}
                <button
                  disabled={!codexResetExecutor}
                  type="button"
                  onClick={() => {
                    if (codexResetAutoUseMinutes > 0) {
                      updateCodexResetAutoUse(providerFilter, 0);
                    } else {
                      const minutes = normalizeCodexResetAutoUseMinutes(codexResetAutoUseInput)
                        || DEFAULT_CODEX_RESET_AUTO_USE_MINUTES;
                      setResetAutoUseInputByProvider((current) => ({ ...current, [providerFilter]: String(minutes) }));
                      updateCodexResetAutoUse(providerFilter, minutes);
                    }
                  }}
                  className="flex items-center gap-1"
                  aria-pressed={codexResetAutoUseMinutes > 0}
                  aria-label="Toggle automatic Codex reset credit use"
                >
                  <span className="material-symbols-outlined text-[15px]">
                    {codexResetAutoUseMinutes > 0 ? "autoplay" : "motion_photos_off"}
                  </span>
                  <span>Auto-use reset: {codexResetAutoUseMinutes > 0 ? "On" : "Off"}</span>
                </button>
                <label className="flex items-center gap-1 border-l border-primary/20 pl-1">
                  <input
                    type="number"
                    min="1"
                    max="10080"
                    step="1"
                    value={codexResetAutoUseInput}
                    disabled={!codexResetExecutor}
                    onChange={(event) => setResetAutoUseInputByProvider((current) => ({
                      ...current,
                      [providerFilter]: event.target.value,
                    }))}
                    onBlur={() => {
                      const minutes = normalizeCodexResetAutoUseMinutes(codexResetAutoUseInput)
                        || DEFAULT_CODEX_RESET_AUTO_USE_MINUTES;
                      setResetAutoUseInputByProvider((current) => ({ ...current, [providerFilter]: String(minutes) }));
                      if (codexResetAutoUseMinutes > 0 && minutes !== codexResetAutoUseMinutes) {
                        updateCodexResetAutoUse(providerFilter, minutes);
                      }
                    }}
                    className="h-6 w-12 rounded border border-primary/20 bg-transparent px-1 text-right text-xs tabular-nums outline-none"
                    aria-label="Minutes before Codex reset credit expiry"
                  />
                  <span>min before expiry</span>
                </label>
              </div>
            </>
          )}

          <button
            type="button"
            onClick={() => setExpiringFirst((prev) => !prev)}
            disabled={!expiringFirst && !hasQuotaReset}
            aria-pressed={expiringFirst}
            className={`flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs transition-colors ${expiringFirst ? "border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400" : "text-text-muted lg-inset hover:text-text-primary"}`}
            title="Sort accounts by earliest quota reset time"
          >
            <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>
              hourglass_top
            </span>
            <span className="hidden sm:inline">Expiring first</span>
          </button>

          {showProviderGroups && (
            <>
              <button
                type="button"
                onClick={expandAllProviderGroups}
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-black/10 px-2 text-xs text-text-primary transition-colors hover:bg-black/5 dark:border-white/10 dark:hover:bg-white/5"
                title="Expand all provider groups"
              >
                <span className="material-symbols-outlined text-[14px]">unfold_more</span>
                <span className="hidden sm:inline">Expand all</span>
              </button>
              <button
                type="button"
                onClick={collapseAllProviderGroups}
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-black/10 px-2 text-xs text-text-primary transition-colors hover:bg-black/5 dark:border-white/10 dark:hover:bg-white/5"
                title="Collapse all provider groups"
              >
                <span className="material-symbols-outlined text-[14px]">unfold_less</span>
                <span className="hidden sm:inline">Collapse all</span>
              </button>
            </>
          )}

          {/* Bulk: disable depleted */}
          <button
            type="button"
            onClick={() => bulkSetActive(depletedIds, false)}
            disabled={bulkToggling || !depletedIds.length}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs text-red-500 lg-inset transition-colors disabled:opacity-50"
            title="Disable connections with depleted quota on the current page"
          >
            <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>block</span>
            <span className="hidden sm:inline">Turn off Empty</span>
          </button>

          {/* Bulk: enable available */}
          <button
            type="button"
            onClick={() => bulkSetActive(availableIds, true)}
            disabled={bulkToggling || !availableIds.length}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs text-emerald-500 lg-inset transition-colors disabled:opacity-50"
            title="Enable connections that still have quota on the current page"
          >
            <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>
              check_circle
            </span>
            <span className="hidden sm:inline">Turn on Available</span>
          </button>

          {/* Auto-refresh toggle */}
          <button
            onClick={() => setAutoRefresh((prev) => !prev)}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs text-text-muted transition-colors hover:text-text-primary lg-inset"
            title={autoRefresh ? "Disable auto-refresh" : "Enable auto-refresh"}
          >
            <span
              className={`material-symbols-outlined ${
                autoRefresh ? "text-primary" : "text-text-muted"
              }`}
              style={{ fontSize: "16px" }}
            >
              {autoRefresh ? "toggle_on" : "toggle_off"}
            </span>
            <span className="hidden text-text-primary sm:inline">
              Auto-refresh
            </span>
            {autoRefresh && (
              <span className="text-[10px] text-text-muted tabular-nums">
                ({countdown}s)
              </span>
            )}
          </button>


          {/* Refresh all button */}
          <button
            type="button"
            onClick={() => refreshAll(true)}
            disabled={refreshingAll}
            className="flex size-9 shrink-0 items-center justify-center rounded-full text-text-primary transition-colors hover:bg-black/5 lg-inset disabled:opacity-50 dark:hover:bg-white/5"
            title="Refresh all"
          >
            <span
              className={`material-symbols-outlined ${refreshingAll ? "animate-spin" : ""}`}
              style={{ fontSize: "16px" }}
            >
              refresh
            </span>
          </button>
        </div>
      </div>

      {/* Provider cards: 2 columns, compact */}
      {expiringFirst && (
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          Expiring-first currently reorders accounts inside the current page.
          Cross-page ordering still follows backend pagination.
        </div>
      )}

      {showProviderGroups ? (
        <div className="space-y-3">
          {groupedConnections.map((group) => (
            <ProviderQuotaGroup
              key={group.provider || "unknown"}
              provider={group.provider}
              accountCount={group.connections.length}
              lowestRemaining={getGroupLowestRemaining(group.connections, quotaData)}
              collapsed={isProviderGroupCollapsed(group.provider, collapsedProviders, {
                onlyGroup: groupedConnections.length === 1,
              })}
              onToggle={() => toggleProviderGroup(group.provider)}
            >
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {group.connections.map(renderConnectionCard)}
              </div>
            </ProviderQuotaGroup>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {sortedConnections.map(renderConnectionCard)}
        </div>
      )}

      <div className="rounded-xl border border-border bg-surface-2 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-text-muted">{connectionsPageSummary}</span>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={isCustomPageSize ? "custom" : String(pageSize)}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  if (nextValue === "custom") return;
                  const nextPageSize = Number.parseInt(nextValue, 10);
                  if (Number.isFinite(nextPageSize)) {
                    setPage(1);
                    setPageSize(nextPageSize);
                    setCustomPageSizeInput(String(nextPageSize));
                  }
                }}
                className="h-9 rounded-full px-3 text-xs text-text-primary lg-inset outline-none transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                aria-label="Accounts per page"
              >
                {ACCOUNT_PAGE_SIZE_OPTIONS.map((option) => (
                  <option key={option} value={String(option)}>
                    {option} / page
                  </option>
                ))}
                <option value="custom">Custom</option>
              </select>
              <input
                type="number"
                min="1"
                max={String(ACCOUNT_PAGE_SIZE_MAX)}
                inputMode="numeric"
                value={customPageSizeInput}
                onChange={(event) => setCustomPageSizeInput(event.target.value)}
                onBlur={() => {
                  const parsedValue = Number.parseInt(customPageSizeInput, 10);
                  if (!Number.isFinite(parsedValue)) {
                    setCustomPageSizeInput(String(pageSize));
                    return;
                  }
                  const nextPageSize = Math.min(ACCOUNT_PAGE_SIZE_MAX, Math.max(1, parsedValue));
                  setPage(1);
                  setPageSize(nextPageSize);
                  setCustomPageSizeInput(String(nextPageSize));
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  const parsedValue = Number.parseInt(customPageSizeInput, 10);
                  if (!Number.isFinite(parsedValue)) {
                    setCustomPageSizeInput(String(pageSize));
                    return;
                  }
                  const nextPageSize = Math.min(ACCOUNT_PAGE_SIZE_MAX, Math.max(1, parsedValue));
                  setPage(1);
                  setPageSize(nextPageSize);
                  setCustomPageSizeInput(String(nextPageSize));
                }}
                className="h-8 w-20 rounded-[12px] lg-inset px-2 text-xs text-text-primary outline-none transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                aria-label="Custom accounts per page"
                placeholder="Custom"
              />
              <span className="text-xs text-text-muted">Page {pagination.page} / {pagination.totalPages}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPage(1)}
                disabled={
                  pagination.page <= 1 || connectionsLoading || refreshingAll
                }
                className="flex h-8 items-center rounded-lg border border-black/10 px-3 text-xs text-text-primary transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
              >
                First Page
              </button>
              <button
                type="button"
                onClick={() =>
                  setPage((currentPage) => Math.max(1, currentPage - 1))
                }
                disabled={
                  pagination.page <= 1 || connectionsLoading || refreshingAll
                }
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-black/10 text-text-primary transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
                aria-label="Previous accounts page"
              >
                <span className="material-symbols-outlined text-[16px]">
                  chevron_left
                </span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setPage((currentPage) =>
                    Math.min(pagination.totalPages, currentPage + 1),
                  )
                }
                disabled={
                  pagination.page >= pagination.totalPages ||
                  connectionsLoading ||
                  refreshingAll
                }
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-black/10 text-text-primary transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
                aria-label="Next accounts page"
              >
                <span className="material-symbols-outlined text-[16px]">
                  chevron_right
                </span>
              </button>
              <button
                type="button"
                onClick={() => setPage(pagination.totalPages)}
                disabled={
                  pagination.page >= pagination.totalPages ||
                  connectionsLoading ||
                  refreshingAll
                }
                className="flex h-8 items-center rounded-lg border border-black/10 px-3 text-xs text-text-primary transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
              >
                Last Page
              </button>
            </div>
          </div>
        </div>

      <ConfirmModal
        isOpen={Boolean(resetConfirmState)}
        onClose={() => {
          if (!resettingLimitId) setResetConfirmState(null);
        }}
        onConfirm={async () => {
          const connection = resetConfirmState?.connection;
          if (!connection) return;
          await handleResetCodexLimit(connection.id, connection.provider);
          setResetConfirmState(null);
        }}
        title={resetConfirmState?.connection?.provider === "claude" ? "Reset Claude limits?" : "Reset Codex limit?"}
        message={resetConfirmState?.connection?.provider === "claude"
          ? `Refills your ${formatClaudeResetClears(quotaData[resetConfirmState.connection.id]?.raw?.resetCredits?.clears)} now for ${getConnectionLabel(resetConfirmState.connection) || "this account"} · your weekly reset day stays ${formatCreditDate(quotaData[resetConfirmState.connection.id]?.raw?.resetCredits?.weeklyResetsAt)}. This cannot be undone. Resets left: ${resetConfirmState.resetCreditCount ?? 0}.`
          : `Use 1 Codex reset credit for ${getConnectionLabel(resetConfirmState?.connection || {}) || "this account"}. This cannot be undone. Remaining credits: ${resetConfirmState?.resetCreditCount ?? 0}.`}
        confirmText="Reset limit"
        cancelText="Cancel"
        variant="danger"
        loading={Boolean(resettingLimitId)}
      />

      {resetCreditsState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
          <div className="absolute inset-0 lg-scrim" aria-hidden="true" onClick={() => setResetCreditsState(null)} />
          <div
            ref={resetCreditsPanelRef}
            role="dialog"
            aria-modal="true"
            aria-label="Reset credit expiry"
            tabIndex={-1}
            className="relative lg-glass-strong w-full max-w-2xl overflow-hidden rounded-[28px] border border-border lg-materialize"
          >
            <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-text-primary">
                  {resetCreditsState.data?.kind === "claude" ? "Claude Code Limit Resets" : "Codex Reset Credit Expiry"}
                </h3>
                <p className="mt-0.5 truncate text-xs text-text-muted">
                  {getConnectionLabel(resetCreditsState.connection) || (resetCreditsState.data?.kind === "claude" ? "Claude account" : "Codex account")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setResetCreditsState(null)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-text-primary dark:hover:bg-white/5"
                aria-label="Close reset credit expiry modal"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="max-h-[70vh] overflow-auto p-4">
              {codexResetExecutor && resetCreditsState.data?.lastAttempt && (
                <ResetAttemptReview
                  key={`${resetCreditsState.connection.id}:${resetCreditsState.data.lastAttempt.id}`}
                  connectionId={resetCreditsState.connection.id}
                  attempt={resetCreditsState.data.lastAttempt}
                  onRefresh={() => handleViewCodexResetCredits(resetCreditsState.connection)}
                  onReviewed={lastAttempt => setResetCreditsState(current => current === resetCreditsState
                    ? { ...current, data: { ...current.data, lastAttempt } } : current)}
                />
              )}
              {resetCreditsState.loading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-[20px]">progress_activity</span>
                  Loading reset credits...
                </div>
              ) : resetCreditsState.error ? (
                <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-300">
                  {resetCreditsState.error}
                </div>
              ) : resetCreditsState.data?.kind === "claude" && resetCreditsState.data.grants?.length ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-xl border border-border bg-surface-2 px-3 py-2 text-xs text-text-muted">
                    <span>{resetCreditsState.data.availableCount ?? 0} reset{resetCreditsState.data.availableCount === 1 ? "" : "s"} left</span>
                    <span>Weekly reset day: {formatCreditDate(resetCreditsState.data.weeklyResetsAt)}</span>
                  </div>
                  <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
                    <table className="w-full min-w-[560px] text-left text-sm">
                      <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                        <tr>
                          <th className="px-3 py-2 font-medium">Reset</th>
                          <th className="px-3 py-2 font-medium">Left</th>
                          <th className="px-3 py-2 font-medium">Refills</th>
                          <th className="px-3 py-2 font-medium">Use By</th>
                          <th className="px-3 py-2 font-medium">Remaining</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(resetCreditsState.data.grants || []).map((grant) => (
                          <tr key={grant.id} className="border-t border-black/5 dark:border-white/5">
                            <td className="px-3 py-2">
                              <div className="text-text-primary">{grant.label || grant.id}</div>
                              <span className="mt-1 inline-block rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                {claudeGrantStatus(grant)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-medium tabular-nums text-text-primary">{grant.resetsLeft} / {grant.resetsTotal}</td>
                            <td className="px-3 py-2 text-text-muted">{formatClaudeResetClears(grant.clears)}</td>
                            <td className="px-3 py-2 text-text-primary">{formatCreditDate(grant.endsAt)}</td>
                            <td className="whitespace-nowrap px-3 py-2 font-medium text-text-primary">{formatTimeRemaining(grant.endsAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : resetCreditsState.data?.credits?.length ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-xl border border-border bg-surface-2 px-3 py-2 text-xs text-text-muted">
                    <span>{resetCreditsState.data.credits.length} reset credit{resetCreditsState.data.credits.length === 1 ? "" : "s"}</span>
                    <span>{resetCreditsState.data.availableCount ?? 0} available</span>
                  </div>
                  <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
                    <table className="w-full min-w-[560px] text-left text-sm">
                      <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                        <tr>
                          <th className="px-3 py-2 font-medium">Status</th>
                          <th className="px-3 py-2 font-medium">Granted At</th>
                          <th className="px-3 py-2 font-medium">Expires At</th>
                          <th className="px-3 py-2 font-medium">Remaining</th>
                        </tr>
                      </thead>
                      <tbody>
                        {resetCreditsState.data.credits.map((credit, index) => (
                          <tr key={`${credit.status}-${credit.expiresAt || index}`} className="border-t border-black/5 dark:border-white/5">
                            <td className="px-3 py-2">
                              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                {credit.status || "unknown"}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-text-muted">{formatCreditDate(credit.grantedAt)}</td>
                            <td className="px-3 py-2 text-text-primary">{formatCreditDate(credit.expiresAt)}</td>
                            <td className="px-3 py-2 font-medium text-text-primary">{formatTimeRemaining(credit.expiresAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-border bg-surface-2 px-3 py-8 text-center text-sm text-text-muted">
                  {resetCreditsState.data?.kind === "claude" ? "No limit resets available for this account." : "No reset credit details returned for this account."}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <VolceapiDetailsModal
        state={volceapiDetails}
        onClose={() => setVolceapiDetails(null)}
        onLimitsSaved={handleVolceapiLimitsSaved}
      />

      <EditConnectionModal
        isOpen={showEditModal}
        connection={selectedConnection}
        proxyPools={proxyPools}
        onSave={handleUpdateConnection}
        onClose={() => {
          setShowEditModal(false);
          setSelectedConnection(null);
        }}
      />

      {scheduleConnection && (
        <AutoPingScheduleModal
          isOpen={!!scheduleConnection}
          onClose={() => setScheduleConnection(null)}
          connection={scheduleConnection}
          reactive={autoPingConfigs[scheduleConnection.provider]?.connections?.[scheduleConnection.id] === true}
          schedule={autoPingConfigs[scheduleConnection.provider]?.schedules?.[scheduleConnection.id] || null}
          onSave={(result) => handleSaveAutoPing(scheduleConnection.id, scheduleConnection.provider, result)}
        />
      )}
    </div>
  );
}
