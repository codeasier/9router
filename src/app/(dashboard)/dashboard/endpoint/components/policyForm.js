import { policyToFormState } from "../budgetWindow.js";

export function policyToEditorState(policy) {
  return {
    ...policyToFormState(policy),
    providerAccess: policy?.providerAccess === "allowlist" ? "allowlist" : "unlimited",
    blockedCombosText: Array.isArray(policy?.blockedCombos) ? policy.blockedCombos.join("\n") : "",
    blockedProvidersText: Array.isArray(policy?.blockedProviders) ? policy.blockedProviders.join("\n") : "",
  };
}

function budgetsFromForm(budgets) {
  return budgets.map((budget, index) => {
    const value = String(budget.limitUsd ?? "").trim();
    const limitUsd = Number(value);
    if (!value || !Number.isFinite(limitUsd)) {
      throw new Error(`Budget ${index + 1}: enter a USD amount (0 is allowed) or remove the row.`);
    }
    return {
      provider: budget.provider.trim() || "*",
      limitUsd: Math.max(0, limitUsd),
      period: budget.period === "week" || budget.period === "month" ? budget.period : "day",
    };
  });
}

function concurrencyFromForm(value) {
  if (!String(value).trim()) return null;
  const maxConcurrent = Number(value);
  if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1) {
    throw new Error("Max concurrent requests must be at least 1, or blank for unlimited.");
  }
  return Math.min(500, Math.floor(maxConcurrent));
}

function breakerFromForm(form) {
  return {
    mode: form.breakerMode === "period" ? "period" : "fixed",
    durationMinutes: Math.min(1440, Math.max(0.5, Number(form.breakerMinutes) || 5)),
  };
}

function linesFromForm(value) {
  const seen = new Set();
  return String(value ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => {
    const key = line.toLowerCase();
    if (!line || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Only selected fields are serialized for bulk updates. Empty arrays/null are
// intentional clears; omitted fields must survive the server-side merge.
export function policyPatchFromForm(form, fields) {
  const patch = {};
  if (fields.providerAccess) patch.providerAccess = form.providerAccess === "allowlist" ? "allowlist" : "unlimited";
  if (fields.budgets) patch.budgets = budgetsFromForm(form.budgets);
  if (fields.blockedCombos) patch.blockedCombos = linesFromForm(form.blockedCombosText);
  if (fields.blockedProviders) patch.blockedProviders = linesFromForm(form.blockedProvidersText);
  if (fields.maxConcurrent) patch.maxConcurrent = concurrencyFromForm(form.maxConcurrent);
  if (fields.breaker) patch.breaker = breakerFromForm(form);
  return patch;
}

export function policyFromEditorState(form) {
  const policy = policyPatchFromForm(form, {
    providerAccess: true, budgets: true, blockedCombos: true, blockedProviders: true, maxConcurrent: true,
  });
  if (!policy.budgets.length) delete policy.budgets;
  if (!policy.blockedCombos.length) delete policy.blockedCombos;
  if (!policy.blockedProviders.length) delete policy.blockedProviders;
  if (policy.maxConcurrent == null) delete policy.maxConcurrent;
  if (policy.budgets || policy.maxConcurrent) policy.breaker = breakerFromForm(form);
  // An empty allowlist is a real deny-all policy and must never become null.
  return policy.providerAccess === "allowlist" || Object.keys(policy).length > 1 ? policy : null;
}
