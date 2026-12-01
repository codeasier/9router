import { isRequestAbortError, cancelResponseBody } from "open-sse/utils/requestDeadline.js";
import { getModelInfo } from "../services/model.js";
import { getProviderCredentials } from "../services/auth.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { checkProviderAccess, getPolicyForApiKey } from "./keyPolicy.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import {
  DEFAULT_SYSTEMONE_ROUTER_MODEL,
  DEFAULT_SYSTEMONE_TIMEOUT_MS,
  extractPromptState,
  buildChoiceCriteria,
  parseSystemOneRouteAnswer,
} from "open-sse/services/systemoneRouter.js";

/**
 * Dispatch an in-process System One decision evaluation for a combo request.
 * Resolves the configured router model's provider and credentials, sends the choice
 * query with a short timeout, and returns the parsed routing decision.
 *
 * On provider denial, missing credentials, timeout, or upstream failure, returns null
 * so combo dispatch fails open to standard model ordering.
 *
 * @param {object} opts
 * @param {object} opts.body - Client request body
 * @param {string[]} opts.models - Combo model candidate array
 * @param {string} [opts.routerModel] - System One router model (defaults to oc/jev-1.13-free)
 * @param {string|null} [opts.apiKey] - Client key, including for nested smart combos
 * @param {object} [opts.log] - Logger
 * @param {number} [opts.timeoutMs=DEFAULT_SYSTEMONE_TIMEOUT_MS] - Hard ceiling for router evaluation
 * @returns {Promise<{ choice: string, confidence: number|null, probabilities: Record<string, number>|null } | null>}
 */
export async function resolveSmartChoice({
  body,
  models,
  routerModel = DEFAULT_SYSTEMONE_ROUTER_MODEL,
  apiKey = null,
  log,
  timeoutMs = DEFAULT_SYSTEMONE_TIMEOUT_MS,
  requestDeadline = null,
}) {
  const run = (operation, onLateResult) => requestDeadline ? requestDeadline.run(operation, onLateResult) : operation();
  requestDeadline?.throwIfAborted();
  if (!Array.isArray(models) || models.length <= 1) return null;

  const targetModel = (typeof routerModel === "string" && routerModel.trim())
    ? routerModel.trim()
    : DEFAULT_SYSTEMONE_ROUTER_MODEL;

  const state = extractPromptState(body);
  if (!state) {
    log?.debug?.("COMBO", "smart-router: empty prompt state, skipping classification");
    return null;
  }

  const criteria = buildChoiceCriteria(models);
  if (Object.keys(criteria).length === 0) return null;

  try {
    const modelInfo = await run(() => getModelInfo(targetModel));
    if (!modelInfo?.provider) {
      log?.warn?.("COMBO", `smart-router: unrecognized router model "${targetModel}"`);
      return null;
    }

    const { provider, model } = modelInfo;
    // The classifier is a real provider attempt, even on a noAuth/free lane.
    // It retains its spend/concurrency exemption; denial only skips classification.
    const policy = await run(() => getPolicyForApiKey(apiKey));
    const access = checkProviderAccess(policy, provider);
    if (!access.ok) {
      log?.warn?.("COMBO", `smart-router: ${access.message}; using standard model ordering`);
      return null;
    }

    const credentials = await run(() => getProviderCredentials(provider, new Set(), model));
    if (!credentials || credentials.allRateLimited) {
      log?.warn?.("COMBO", `smart-router: no credentials available for router provider "${provider}"`);
      return null;
    }

    const refreshedCredentials = await run(() => checkAndRefreshToken(provider, credentials));
    const systemoneBody = {
      model,
      state,
      questions: {
        route: {
          type: "choice",
          instructions: "Which of these configured models is the most appropriate for this request?",
          criteria,
        },
      },
    };

    let timeoutId;
    const timeoutController = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const error = new Error(`System One router timed out after ${timeoutMs}ms`);
        timeoutController.abort(error);
        reject(error);
      }, timeoutMs);
    });

    const corePromise = run(() => handleSystemoneCore({
      signal: requestDeadline ? AbortSignal.any([requestDeadline.signal, timeoutController.signal]) : timeoutController.signal,
      requestDeadline,
      body: systemoneBody,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      onRequestSuccess: () => {},
    }), (late) => cancelResponseBody(late?.response));

    let result;
    try {
      result = await run(() => Promise.race([corePromise, timeoutPromise]));
    } finally {
      clearTimeout(timeoutId);
    }

    if (!result?.success || !result.response) {
      log?.warn?.("COMBO", `smart-router: evaluation failed (${result?.status || "error"})`);
      return null;
    }

    const json = await run(() => result.response.json());
    const route = parseSystemOneRouteAnswer(json);
    if (!route || !route.choice) {
      log?.warn?.("COMBO", "smart-router: response missing valid route choice");
      return null;
    }

    return route;
  } catch (err) {
    if (isRequestAbortError(err)) throw err;
    requestDeadline?.throwIfAborted();
    log?.warn?.("COMBO", `smart-router: evaluation aborted (${err?.message || String(err)})`);
    return null;
  }
}
