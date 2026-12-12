import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(!module.registerHooks).each(["disconnect", "crash"])("prevents replay after %s, process restart and delayed inventory", async (fault) => {
  const home = mkdtempSync(join(tmpdir(), "codex-restart-"));
  const posts = [];
  const expires = new Date(Date.now() + 240000).toISOString();
  let visible = false;
  let primaryProcess;
  const server = createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push({ path: req.url, body });
      // A hard kill leaves only the pre-dispatch SQLite write on disk.
      if (fault === "crash" && posts.length === 1) primaryProcess.kill("SIGKILL");
      req.socket.destroy();
      return;
    }
    res.end(JSON.stringify({ available_count: visible ? 1 : 2, credits: [
      { id: "first", status: visible ? "redeemed" : "available", expires_at: expires },
      { id: "second", status: "available", expires_at: expires },
    ] }));
  });
  async function poll(role, expectCrash = false) {
    const child = fork(new URL("./codex-reset-node.mjs", import.meta.url), [], {
      execArgv: [], timeout: 10000,
      env: { HOME: home, DATA_DIR: join(home, role), PORT: String(server.address().port), CODEX_RESET_CREDIT_ROLE: role },
    });
    if (role === "primary") primaryProcess = child;
    let outcome;
    child.once("message", result => { outcome = result; });
    const [code, signal] = await once(child, "exit");
    if (expectCrash) {
      expect(signal).toBe("SIGKILL");
      return;
    }
    expect(code).toBe(0);
    return outcome;
  }
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const crash = fault === "crash";
    const [primary, monitor] = await Promise.all([poll("primary", crash), poll("monitor")]);
    expect(monitor).toEqual({ manual: "monitor_only" });
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe("/consume");
    expect(JSON.parse(posts[0].body).redeem_request_id).toBeTruthy();
    const restarted = await poll("primary");
    expect(restarted).toMatchObject({ lastAttempt: { status: crash ? "dispatching" : "unknown" }, manual: "unknown" });
    if (!crash) expect(restarted).toEqual(primary);
    visible = true;
    const reconciled = await poll("primary");
    expect(reconciled).toMatchObject({ lastAttempt: { id: restarted.lastAttempt.id, status: "confirmed" }, manual: "cooldown" });
    expect(await poll("primary")).toEqual(reconciled);
    expect(posts).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 45000);
