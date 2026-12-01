"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input } from "@/shared/components";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { translate } from "@/i18n/runtime";
import { UTC_WINDOW_RULE } from "../budgetWindow.js";
import { policyPatchFromForm } from "./policyForm.js";

const PROVIDER_OPTIONS = Object.values(AI_PROVIDERS)
  .filter((p) => !p.hidden)
  .map((p) => ({ id: p.id, name: p.name || p.id }))
  .sort((a, b) => a.name.localeCompare(b.name));

export default function BulkPolicyEditorModal({ isOpen, selectedIds, keys, onClose, onSaved }) {
  const selectedCount = selectedIds?.size || 0;
  const selectedKeys = keys?.filter((k) => selectedIds?.has(k.id)) || [];

  const [budgets, setBudgets] = useState([]);
  const [providerAccess, setProviderAccess] = useState("unlimited");
  const [blockedCombosText, setBlockedCombosText] = useState("");
  const [blockedProvidersText, setBlockedProvidersText] = useState("");
  const [fields, setFields] = useState({});
  const [maxConcurrent, setMaxConcurrent] = useState("");
  const [breakerMode, setBreakerMode] = useState("fixed");
  const [breakerMinutes, setBreakerMinutes] = useState("5");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  // Reset form when opening
  useEffect(() => {
    if (!isOpen) return;
    // Every field is opt-in: selected keys may have different access rules.
    setFields({});
    setBudgets([]);
    setProviderAccess("unlimited");
    setBlockedCombosText("");
    setBlockedProvidersText("");
    setMaxConcurrent("");
    setBreakerMode("fixed");
    setBreakerMinutes("5");
    setError(null);
  }, [isOpen, selectedCount]);

  const updateBudget = (i, field, value) => {
    setBudgets((prev) => prev.map((b, idx) => (idx === i ? { ...b, [field]: value } : b)));
  };
  const addBudget = () => setBudgets((prev) => [...prev, { provider: "*", limitUsd: "", period: "day" }]);
  const removeBudget = (i) => setBudgets((prev) => prev.filter((_, idx) => idx !== i));
  const toggleField = (field, checked) => setFields((prev) => ({ ...prev, [field]: checked }));
  const hasChanges = Object.values(fields).some(Boolean);

  const handleSave = async () => {
    setError(null);
    if (!hasChanges) {
      setError("Select at least one policy field to update.");
      return;
    }
    let payload;
    try {
      payload = policyPatchFromForm({
        budgets, providerAccess, blockedCombosText, blockedProvidersText, maxConcurrent, breakerMode, breakerMinutes,
      }, fields);
    } catch (e) {
      setError(e.message);
      return;
    }

    if (!selectedCount) {
      setError("No keys selected");
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/api/keys/bulk/policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: Array.from(selectedIds), policy: payload, merge: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to apply policy");
        return;
      }
      // data.results contains per-key updated records
      onSaved?.(data.results);
      onClose();
    } catch (e) {
      setError(e.message || "Failed to apply policy");
    } finally {
      setSaving(false);
    }
  };

  const handleClearPolicy = async () => {
    if (!selectedCount || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/keys/bulk/policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: Array.from(selectedIds), policy: null }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to clear policy");
        return;
      }
      onSaved?.(data.results);
      onClose();
    } catch (e) {
      setError(e.message || "Failed to clear policy");
    } finally {
      setSaving(false);
    }
  };

  const selectClass =
    "px-3 py-2 rounded-lg border border-black/10 dark:border-white/10 bg-surface text-sm text-text-main focus:outline-none focus:ring-1 focus:ring-primary";

  if (!isOpen) return null;

  return (
    <Modal isOpen={isOpen} size="xl" title={`${translate("Bulk Policy")} — ${selectedCount} ${translate("keys selected")}`} onClose={onClose}>
      <div className="flex flex-col gap-5 max-h-[70vh] overflow-y-auto">
        {selectedCount > 0 && (
          <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 flex flex-col gap-1">
            <p className="text-sm font-medium flex items-center gap-1.5 text-primary">
              <span className="material-symbols-outlined text-[16px]">group</span>
              {translate("Applying to")} {selectedCount} {translate("keys")}:
              <span className="font-normal text-text-muted text-xs ml-1">{selectedKeys.map((k) => k.name).join(", ")}</span>
            </p>
            <p className="text-xs text-text-muted">Only checked fields are updated. Each checked list replaces that list for every selected key; unchecked fields keep their current values.</p>
          </div>
        )}

        <PolicyField label="Update provider access" enabled={!!fields.providerAccess} onChange={(checked) => toggleField("providerAccess", checked)}>
          <select aria-label="Provider access" value={providerAccess} onChange={(e) => setProviderAccess(e.target.value)} className={selectClass + " w-full mb-2"}>
            <option value="unlimited">Unlimited (legacy behavior)</option>
            <option value="allowlist">Allowlist (positive budgets required)</option>
          </select>
          <p className="text-xs text-text-muted">Unlimited allows unbudgeted providers and ignores $0 budgets. Allowlist requires positive matching budgets; missing or $0 budgets deny even free models. No budgets means deny all.</p>
        </PolicyField>

        {/* Budgets */}
        <PolicyField label="Update provider budgets" enabled={!!fields.budgets} onChange={(checked) => toggleField("budgets", checked)}>
          <div className="flex items-center justify-between mb-2">
            <p className="text-sm font-medium">Provider Budgets (USD / period, UTC)</p>
            <Button size="sm" icon="add" onClick={addBudget}>Add</Button>
          </div>
          <p className="text-xs text-text-muted mb-2">{translate(UTC_WINDOW_RULE)}</p>
          <p className="text-xs text-text-muted mb-2">In allowlist mode, a provider&apos;s $0 budget overrides a positive * budget; a $0 * budget denies all providers. Negative amounts save as $0.</p>
          {budgets.length === 0 && (
            <p className="text-xs text-text-muted">When checked, saving an empty list clears budgets. Keys in allowlist mode will deny all providers; keys in unlimited mode will have unlimited spend.</p>
          )}
          {budgets.map((b, i) => (
            <div key={i} className="grid grid-cols-[minmax(180px,1fr)_110px_130px_36px] gap-2 items-center mb-2">
              {(() => {
                const known = b.provider === "*" || PROVIDER_OPTIONS.some((p) => p.id === b.provider);
                return (
                  <div className="flex items-center gap-2 min-w-0">
                    <select
                      value={known ? (b.provider || "*") : "custom"}
                      aria-label={`Budget ${i + 1} provider`}
                      onChange={(e) => updateBudget(i, "provider", e.target.value === "custom" ? "" : e.target.value)}
                      className={selectClass + " flex-1 min-w-0"}
                    >
                      <option value="*">{translate("All providers")} (*)</option>
                      {PROVIDER_OPTIONS.map((p) => (
                        <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
                      ))}
                      <option value="custom">{translate("Custom")}…</option>
                    </select>
                    {!known && (
                      <Input
                        value={b.provider}
                        onChange={(e) => updateBudget(i, "provider", e.target.value)}
                        placeholder={translate("provider id")}
                        className="flex-1 min-w-[120px]"
                      />
                    )}
                  </div>
                );
              })()}
              <Input
                value={b.limitUsd}
                aria-label={`Budget ${i + 1} USD limit`}
                onChange={(e) => updateBudget(i, "limitUsd", e.target.value)}
                placeholder="$"
                type="number"
                min="0"
                step="0.5"
                className="w-full"
              />
              <select
                value={b.period}
                aria-label={`Budget ${i + 1} period`}
                onChange={(e) => updateBudget(i, "period", e.target.value)}
                className={selectClass + " w-full"}
              >
                <option value="day">{translate("daily")}</option>
                <option value="week">{translate("weekly")}</option>
                <option value="month">{translate("monthly")}</option>
              </select>
              <button
                onClick={() => removeBudget(i)}
                className="p-2 hover:bg-red-500/10 rounded text-red-500 justify-self-center"
                title={translate("Remove budget")}
              >
                <span className="material-symbols-outlined text-[18px]">delete</span>
              </button>
            </div>
          ))}
        </PolicyField>

        {/* Breaker */}
        <PolicyField label="Update circuit breaker recovery" enabled={!!fields.breaker} onChange={(checked) => toggleField("breaker", checked)}>
          <p className="text-sm font-medium mb-1">Circuit Breaker Recovery</p>
          <p className="text-xs text-text-muted mb-2">Applied when a budget is exceeded. Access denials are not lifted by a cooldown or reset.</p>
          <div className="flex flex-wrap items-center gap-3">
            <select value={breakerMode} onChange={(e) => setBreakerMode(e.target.value)} className={selectClass + " min-w-[280px] flex-1 max-w-[360px]"}>
              <option value="fixed">{translate("Fixed duration (re-check after cooldown)")}</option>
              <option value="period">{translate("Until period ends (day/week/month rollover)")}</option>
            </select>
            {breakerMode === "fixed" && (
              <div className="flex items-center gap-2 shrink-0">
                <Input
                  value={breakerMinutes}
                  onChange={(e) => setBreakerMinutes(e.target.value)}
                  type="number"
                  min="0.5"
                  step="0.5"
                  className="w-24"
                />
                <span className="text-sm text-text-muted">{translate("min")}</span>
              </div>
            )}
          </div>
        </PolicyField>

        <PolicyField label="Update blocked combos" enabled={!!fields.blockedCombos} onChange={(checked) => toggleField("blockedCombos", checked)}>
          <p className="text-xs text-text-muted mb-2">One combo name or pattern per line. Matching ignores case; * matches any characters (for example gpt-pro-*). Includes aliases resolving to blocked combos. When checked, an empty list clears combo blocks.</p>
          <textarea aria-label="Blocked combos" value={blockedCombosText} onChange={(e) => setBlockedCombosText(e.target.value)} rows={3} placeholder="gpt-pro-*" className={selectClass + " w-full font-mono"} />
        </PolicyField>

        <PolicyField label="Update blocked providers" enabled={!!fields.blockedProviders} onChange={(checked) => toggleField("blockedProviders", checked)}>
          <p className="text-xs text-text-muted mb-2">One provider ID or pattern per line. Matching ignores case; * matches any characters (for example xai or *-backup). Blocked providers return 403 in both access modes. When checked, an empty list clears provider blocks.</p>
          <textarea aria-label="Blocked providers" value={blockedProvidersText} onChange={(e) => setBlockedProvidersText(e.target.value)} rows={3} placeholder="xai" className={selectClass + " w-full font-mono"} />
        </PolicyField>

        {/* Concurrency */}
        <PolicyField label="Update max concurrent requests" enabled={!!fields.maxConcurrent} onChange={(checked) => toggleField("maxConcurrent", checked)}>
          <p className="text-sm font-medium mb-1">Max Concurrent Requests</p>
          <p className="text-xs text-text-muted mb-2">Fast-fail with 429 when this key has more requests in flight. When checked, blank removes the concurrency limit.</p>
          <Input
            value={maxConcurrent}
            onChange={(e) => setMaxConcurrent(e.target.value)}
            placeholder={translate("unlimited")}
            type="number"
            min="1"
            className="w-32"
          />
        </PolicyField>

        {error && <p className="text-sm text-red-500">{error}</p>}

        <div className="flex gap-2 justify-between items-center pt-2 border-t border-border/30">
          <Button variant="ghost" onClick={handleClearPolicy} disabled={saving} icon="block">
            {translate("Clear policy (unlimited)")}
          </Button>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !hasChanges}>{saving ? translate("Saving…") : translate("Apply to selected")}</Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function PolicyField({ label, enabled, onChange, children }) {
  return (
    <fieldset disabled={!enabled} className="min-w-0 border-t border-border/50 pt-2">
      <legend className="pr-2">
        <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
          <input type="checkbox" checked={enabled} onChange={(e) => onChange(e.target.checked)} className="accent-primary" />
          {label}
        </label>
      </legend>
      <div className={enabled ? "" : "opacity-50"}>{children}</div>
    </fieldset>
  );
}

PolicyField.propTypes = {
  label: PropTypes.string.isRequired,
  enabled: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
  children: PropTypes.node,
};

BulkPolicyEditorModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  selectedIds: PropTypes.object, // Set
  keys: PropTypes.array,
  onClose: PropTypes.func.isRequired,
  onSaved: PropTypes.func,
};
