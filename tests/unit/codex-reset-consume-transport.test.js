import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockAgent } from "undici";

const { originalFetch, direct, proxied } = vi.hoisted(() => ({
  originalFetch: globalThis.fetch, direct: vi.fn(), proxied: vi.fn(),
}));
vi.mock("undici", async (load) => ({
  ...await load(),
  Agent: class { dispatch = direct; },
  ProxyAgent: class { dispatch = proxied; },
}));

import { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "open-sse/services/usage/codex.js";

const proxy = { enabled: true, url: "http://proxy.invalid" };
const consume = (route) => consumeCodexRateLimitResetCredit("test", "request-id", route);
let agent;
beforeEach(() => {
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("FETCH_FRESH_RETRY", "on");
  vi.stubEnv("STRICT_SSL", "false");
  agent = new MockAgent();
  agent.disableNetConnect();
  direct.mockReset().mockImplementation(agent.dispatch.bind(agent));
  proxied.mockReset().mockImplementation(agent.dispatch.bind(agent));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await agent.close();
});
afterAll(() => { globalThis.fetch = originalFetch; });

function failOnce(dispatch, code) {
  dispatch.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
}

it.each(["ECONNRESET", "SELF_SIGNED_CERT_IN_CHAIN", "ECONNREFUSED"])("never replays consume after %s", async (code) => {
  failOnce(direct, code);
  await expect(consume()).rejects.toThrow();
  expect(direct).toHaveBeenCalledTimes(1);
  direct.mockClear();
  failOnce(proxied, code);
  await expect(consume(proxy)).rejects.toThrow();
  expect(proxied).toHaveBeenCalledTimes(1);
  expect(direct).not.toHaveBeenCalled();
});

it.each([307, 308, 421])("blocks internal fetch replay for HTTP %i", async (status) => {
  agent.get("https://chatgpt.com").intercept({ method: "POST", path: /consume$/ })
    .reply(status, "", { headers: { location: "/retry" } });
  await expect(consume()).rejects.toThrow();
  expect(agent.pendingInterceptors()).toHaveLength(0);
  expect(direct).toHaveBeenCalledTimes(1);
});

it("sends one consume POST through the relay", async () => {
  agent.get("https://relay.invalid").intercept({ method: "POST", path: "/" })
    .reply(200, { code: "reset" });
  await expect(consume({ vercelRelayUrl: "https://relay.invalid" })).resolves.toMatchObject({ ok: true });
  expect(direct).toHaveBeenCalledTimes(1);
});

it("still recovers a stale socket for the credits GET", async () => {
  failOnce(direct, "ECONNRESET");
  agent.get("https://chatgpt.com").intercept({ path: /reset-credits$/ }).reply(200, { available_count: 2 });
  await expect(getCodexRateLimitResetCredits("test")).resolves.toMatchObject({ availableCount: 2 });
  expect(direct).toHaveBeenCalledTimes(2);
});
