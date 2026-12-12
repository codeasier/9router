// A fresh Node process per poll. Only test accounts, an isolated DATA_DIR and
// the loopback fake are available, including when the scheduler runs on boot.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";

const { HOME, DATA_DIR, PORT, CODEX_RESET_CREDIT_ROLE: role } = process.env;
assert.equal(DATA_DIR, join(HOME, role));
assert.match(PORT, /^\d+$/);
const origin = `http://127.0.0.1:${PORT}`;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert.equal(opts.host, "127.0.0.1");
  assert.equal(String(opts.port), PORT);
  return connect.apply(this, args);
};

const root = new URL("../../", import.meta.url);
const stubs = {
  "open-sse/index.js": "",
  "@/lib/network/connectionProxy": "export const resolveConnectionProxyConfig = () => ({});",
  "@/app/api/usage/[connectionId]/route.js": "export function refreshAndUpdateCredentials() { throw Error('unexpected OAuth') }",
  "@/lib/localDb": `
    export * from '${new URL("src/lib/db/repos/codexResetCreditAttemptsRepo.js", root)}';
    const connection = provider => ({ id: provider, provider, authType: 'access_token',
      accessToken: 'fixture', providerSpecificData: { workspaceId: 'fake-workspace' } });
    export const getProviderConnections = ({ provider }) => [connection(provider)];
    export const getProviderConnectionById = connection;
    export const updateProviderConnection = () => {};
    export const getSettings = () => ({ codexResetCreditAutoUseMinutes: 5, codexBackupResetCreditAutoUseMinutes: 5 });`,
  "../../providers/index.js": `export const PROVIDERS = { codex: { usage: {
    resetCreditsUrl: '${origin}/credits', resetCreditsConsumeUrl: '${origin}/consume' } } };`,
};
registerHooks({ resolve(spec, context, next) {
  if (Object.hasOwn(stubs, spec)) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stubs[spec])}` };
  if (spec === "open-sse/services/usage.js") spec = "open-sse/services/usage/codex.js";
  if (spec.startsWith("@/") || spec.startsWith("open-sse/")) {
    const path = spec.replace(/^@\//, "src/");
    return next(new URL(path.endsWith(".js") ? path : `${path}.js`, root).href, context);
  }
  return next(spec, context);
} });

const service = await import("@/shared/services/codexResetCreditAutoUse.js");
const route = await import("@/app/api/usage/[connectionId]/codex-reset-credits/route.js");
const params = { connectionId: "codex-backup" };
try {
  await service.runCodexResetCreditAutoUseTick();
  const response = await route.GET(null, { params });
  assert.equal(response.status, 200);
  const { lastAttempt } = await response.json();
  const manual = await route.POST(new Request(origin, { method: "POST" }), { params });
  const { code } = await manual.json();
  process.send({ lastAttempt, manual: code });
} finally {
  globalThis._dbAdapter?.instance?.close?.();
}
