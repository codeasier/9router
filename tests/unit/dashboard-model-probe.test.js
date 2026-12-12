import { expect, it, vi } from "vitest";
import { POST as single } from "@/app/api/models/test/route.js";
import { POST as batch } from "@/app/api/providers/[id]/test-models/route.js";
import { pingModelByKind } from "@/app/api/models/test/ping.js";
import { isManagementAuthenticated } from "@/dashboardGuard.js";

vi.mock("@/dashboardGuard.js", () => ({ isManagementAuthenticated: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: vi.fn() }));
vi.mock("@/app/api/models/test/ping.js", () => ({ pingModelByKind: vi.fn() }));

it.each([single, batch])("rejects ordinary API consumers before probing", async (post) => {
  isManagementAuthenticated.mockResolvedValueOnce(false);
  const request = new Request("http://localhost/", {
    method: "POST", headers: { authorization: "Bearer sk-user" }, body: JSON.stringify({ model: "codex/test" }),
  });
  expect((await post(request, { params: { id: "test" } })).status).toBe(401);
  expect(pingModelByKind).not.toHaveBeenCalled();
});

it("passes only the selected model and kind to the internal probe", async () => {
  isManagementAuthenticated.mockResolvedValueOnce(true);
  pingModelByKind.mockResolvedValueOnce({ ok: true });
  const request = new Request("http://localhost/", {
    method: "POST", body: JSON.stringify({ model: "codex/test", baseUrl: "https://example.org" }),
  });
  expect(await (await single(request)).json()).toEqual({ ok: true });
  expect(pingModelByKind).toHaveBeenCalledWith("codex/test", "llm");
});
