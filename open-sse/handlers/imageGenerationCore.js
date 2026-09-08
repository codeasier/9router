import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, IMAGE_EDIT_LIMITS } from "../config/runtimeConfig.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { getExecutor } from "../executors/index.js";
import { getImageAdapter } from "./imageProviders/index.js";
import { urlToBase64 } from "./imageProviders/_base.js";
import { proxyAwareFetch, buildCredentialProxyOptions } from "../utils/proxyFetch.js";

function logImageProxy(provider, model, credentials, proxyOptions, log) {
  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl} | strict=${proxyOptions.strictProxy === true}`);
    return;
  }
  if (!proxyOptions.connectionProxyEnabled || !proxyOptions.connectionProxyUrl) return;
  let maskedProxyUrl = proxyOptions.connectionProxyUrl;
  try {
    const parsed = new URL(proxyOptions.connectionProxyUrl);
    const host = parsed.hostname || "";
    const port = parsed.port ? `:${parsed.port}` : "";
    maskedProxyUrl = `${parsed.protocol || "http:"}//${host}${port}`;
  } catch {
    // Keep raw if URL parsing fails
  }
  const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
  const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
  log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl} | strict=${proxyOptions.strictProxy === true}`);
}

function createLocalErrorResult(status, message) {
  return { ...createErrorResult(status, message), shouldFallback: false };
}

function serializeRequestBody(requestBody) {
  if (typeof FormData !== "undefined" && requestBody instanceof FormData) return requestBody;
  if (typeof requestBody === "string") return requestBody;
  return JSON.stringify(requestBody);
}

// multipart bodies must not carry a pre-set Content-Type (fetch adds the boundary itself)
function stripFormDataContentType(headers, requestBody) {
  if (typeof FormData !== "undefined" && requestBody instanceof FormData && headers) {
    delete headers["Content-Type"];
  }
  return headers;
}

/**
 * Core image generation handler — orchestrator only.
 * Provider-specific URL/headers/body/parse/normalize live in `./imageProviders/{id}.js`.
 *
 * @param {object} options
 * @param {object} options.body - Request body { model, prompt, n, size, ... } (edits: { images: [{b64, mime}], mask, ... })
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} [options.operation] - "generation" (default) or "edit"
 * @param {object} [options.log] - Logger
 * @param {boolean} [options.streamToClient] - Pipe SSE to client (codex)
 * @param {boolean} [options.binaryOutput] - Return raw image bytes
 * @param {function} [options.onCredentialsRefreshed]
 * @param {function} [options.onRequestSuccess]
 * @param {function} [options.onUsage] - Receives exact provider-reported usage when available
 * @returns {Promise<{ success: boolean, response: Response, status?: number, error?: string, shouldFallback?: boolean }>}
 */
export async function handleImageGenerationCore({
  body,
  modelInfo,
  credentials,
  log,
  streamToClient = false,
  binaryOutput = false,
  operation = "generation",
  onCredentialsRefreshed,
  onRequestSuccess,
  onUsage,
}) {
  const { provider, model } = modelInfo;
  const isEdit = operation === "edit";
  const proxyOptions = buildCredentialProxyOptions(credentials);
  logImageProxy(provider, model, credentials, proxyOptions, log);

  if (!body.prompt) {
    return createLocalErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: prompt");
  }

  if (isEdit) {
    const images = body.images || (body.image ? [body.image] : []);
    if (images.length === 0) {
      return createLocalErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: image");
    }
  }

  const adapter = getImageAdapter(provider);
  if (!adapter) {
    return createLocalErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support image generation`
    );
  }

  if (isEdit && (!adapter.buildEditUrl || !adapter.buildEditBody)) {
    return createLocalErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support image editing`
    );
  }

  if (isEdit && body.mask && !adapter.supportsMask) {
    return createLocalErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support image edit masks`
    );
  }

  // Executor-delegating adapters: skip manual URL/headers/body, use the proven executor flow
  if (adapter.useExecutor && adapter.executeViaExecutor) {
    try {
      log?.debug?.("IMAGE", `${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..." (executor)`);
      const responseBody = await adapter.executeViaExecutor(model, body, credentials, log, proxyOptions);
      if (onRequestSuccess) await onRequestSuccess();
      const normalized = adapter.normalize(responseBody, body.prompt);
      const finalBody = (normalized.created && Array.isArray(normalized.data)) ? normalized : responseBody;

      if (binaryOutput) {
        const first = finalBody.data?.[0];
        let b64 = first?.b64_json;
        if (!b64 && first?.url) {
          try { b64 = await urlToBase64(first.url, proxyOptions); } catch {}
        }
        if (b64) {
          const buf = Buffer.from(b64, "base64");
          const fmt = (body.output_format || "png").toLowerCase();
          const mime = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
          return {
            success: true,
            response: new Response(buf, {
              headers: { "Content-Type": mime, "Content-Disposition": `inline; filename="image.${fmt === "jpeg" ? "jpg" : fmt}"`, "Access-Control-Allow-Origin": "*" },
            }),
          };
        }
      }

      return {
        success: true,
        response: new Response(JSON.stringify(finalBody), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        }),
      };
    } catch (error) {
      const status = error.status || HTTP_STATUS.BAD_GATEWAY;
      const errMsg = formatProviderError(error, provider, model, status);
      log?.debug?.("IMAGE", `Executor error: ${errMsg}`);
      return createErrorResult(status, errMsg, error.resetsAtMs);
    }
  }

  let url;
  let headers;
  let requestBody;

  try {
    if (isEdit) {
      url = adapter.buildEditUrl(model, credentials, body);
      requestBody = await adapter.buildEditBody(model, body);
      headers = adapter.buildEditHeaders
        ? adapter.buildEditHeaders(credentials, requestBody, model, body)
        : adapter.buildHeaders(credentials, requestBody, model, body);
    } else {
      url = adapter.buildUrl(model, credentials, body);
      requestBody = await adapter.buildBody(model, body);
      headers = adapter.buildHeaders(credentials, requestBody, model, body);
    }
  } catch (error) {
    return createLocalErrorResult(HTTP_STATUS.BAD_REQUEST, error.message || `Invalid ${provider} image request`);
  }

  log?.debug?.("IMAGE", `${isEdit ? "IMAGE EDIT" : "IMAGE"} | ${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..."`);

  let providerResponse;
  try {
    const fetchOptions = {
      method: "POST",
      headers: stripFormDataContentType(headers, requestBody),
      body: serializeRequestBody(requestBody),
    };
    if (isEdit && IMAGE_EDIT_LIMITS.timeoutMs > 0) {
      fetchOptions.signal = AbortSignal.timeout(IMAGE_EDIT_LIMITS.timeoutMs);
    }
    providerResponse = await proxyAwareFetch(url, fetchOptions, proxyOptions);
  } catch (error) {
    if (isEdit && error?.name === "TimeoutError") {
      const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.GATEWAY_TIMEOUT);
      log?.debug?.("IMAGE", `Edit timeout: ${errMsg}`);
      return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, errMsg);
    }
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("IMAGE", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 — try token refresh (skipped for noAuth providers)
  const executor = getExecutor(provider);
  if (
    !executor?.noAuth &&
    !adapter.noAuth &&
    (providerResponse.status === HTTP_STATUS.UNAUTHORIZED ||
      providerResponse.status === HTTP_STATUS.FORBIDDEN)
  ) {
    const newCredentials = await refreshWithRetry(
      () => executor.refreshCredentials(credentials, log, proxyOptions),
      3,
      log
    );

    if (newCredentials?.accessToken || newCredentials?.apiKey) {
      log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed for image ${isEdit ? "editing" : "generation"}`);
      Object.assign(credentials, newCredentials);
      if (onCredentialsRefreshed) await onCredentialsRefreshed(newCredentials);

      try {
        let retryBody;
        let retryHeaders;
        let retryUrl;
        if (isEdit) {
          retryBody = await adapter.buildEditBody(model, body);
          retryHeaders = adapter.buildEditHeaders
            ? adapter.buildEditHeaders(credentials, retryBody, model, body)
            : adapter.buildHeaders(credentials, retryBody, model, body);
          retryUrl = adapter.buildEditUrl(model, credentials, body);
        } else {
          retryBody = await adapter.buildBody(model, body);
          retryHeaders = adapter.buildHeaders(credentials, retryBody, model, body);
          retryUrl = adapter.buildUrl(model, credentials, body);
        }
        const retryOptions = {
          method: "POST",
          headers: stripFormDataContentType(retryHeaders, retryBody),
          body: serializeRequestBody(retryBody),
        };
        if (isEdit && IMAGE_EDIT_LIMITS.timeoutMs > 0) {
          retryOptions.signal = AbortSignal.timeout(IMAGE_EDIT_LIMITS.timeoutMs);
        }
        providerResponse = await proxyAwareFetch(retryUrl, retryOptions, proxyOptions);
      } catch {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`);
      }
    } else {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
    }
  }

  // Adapter may rewrite a rejected request once, before the failure locks the account
  if (!providerResponse.ok && adapter.buildFallbackBody) {
    const errorText = await providerResponse.clone().text().catch(() => "");
    const fallbackBody = adapter.buildFallbackBody(requestBody, providerResponse.status, errorText);
    if (fallbackBody) {
      log?.warn?.("IMAGE", `${provider.toUpperCase()} | ${model} | retrying with fallback request`);
      try {
        const fallbackHeaders = adapter.buildHeaders(credentials, fallbackBody, model, body);
        providerResponse = await fetch(url, {
          method: "POST",
          headers: fallbackHeaders,
          body: serializeRequestBody(fallbackBody),
        });
        requestBody = fallbackBody;
        headers = fallbackHeaders;
      } catch {
        log?.warn?.("IMAGE", `${provider.toUpperCase()} | fallback request failed`);
      }
    }
  }

  if (!providerResponse.ok) {
    const { statusCode, message } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("IMAGE", `Provider error: ${errMsg}`);
    return createErrorResult(statusCode, errMsg);
  }

  // Parse provider response — adapter may override (codex SSE / async polling / binary)
  let parsed;
  try {
    if (adapter.parseResponse) {
      parsed = await adapter.parseResponse(providerResponse, {
        headers,
        log,
        streamToClient,
        onRequestSuccess,
        onUsage,
        url,
        requestBody,
        model,
        body,
        proxyOptions,
      });
      // Codex streaming case: returns an SSE Response directly
      if (parsed?.sseResponse) {
        return { success: true, response: parsed.sseResponse };
      }
    } else {
      parsed = await providerResponse.json();
    }
  } catch (parseError) {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, parseError.message || `Invalid response from ${provider}`);
  }

  if (onRequestSuccess) await onRequestSuccess();

  // Normalize → OpenAI-compatible shape
  const normalized = adapter.normalize(parsed, body.prompt);

  // Already in OpenAI shape? skip re-normalize
  const finalBody = (normalized.created && Array.isArray(normalized.data)) ? normalized : parsed;

  // Binary output: decode first b64_json (or fetch url) into raw bytes
  if (binaryOutput) {
    const first = finalBody.data?.[0];
    let b64 = first?.b64_json;
    if (!b64 && first?.url) {
      try { b64 = await urlToBase64(first.url, proxyOptions); } catch {}
    }
    if (b64) {
      const buf = Buffer.from(b64, "base64");
      const fmt = (body.output_format || "png").toLowerCase();
      const mime = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
      return {
        success: true,
        response: new Response(buf, {
          headers: {
            "Content-Type": mime,
            "Content-Disposition": `inline; filename="image.${fmt === "jpeg" ? "jpg" : fmt}"`,
            "Access-Control-Allow-Origin": "*",
            ...adapter.binaryResponseHeaders?.(finalBody),
          },
        }),
      };
    }
  }

  return {
    success: true,
    response: new Response(JSON.stringify(finalBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
