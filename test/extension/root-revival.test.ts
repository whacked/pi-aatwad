import { test } from "node:test";
import assert from "node:assert/strict";
import { detectRevivalHost, matchesRevivalHost } from "../../src/extension/root-revival.ts";
import { registerTools } from "../../src/extension/tools.ts";
import { TeamRuntime } from "../../src/extension/runtime.ts";
import type { HostProbe } from "../../src/terminal/hosts.ts";

test("sleep tool persists before shutdown, terminates one-shot turns, suppresses settle continuation", async () => {
 const tools = new Map<string, any>(), calls: string[] = [];
 const rt = { identity: { agent_id: "root", run_id: "run" }, rootSleeping: false,
  agentCall: (fn: () => unknown) => fn(), client: { post: async () => { calls.push("persist"); return { saved: { path: "/saved/root.jsonl", id: "pi", cwd: "/work dir" } }; } } };
 registerTools({ registerTool: (t: any) => tools.set(t.name, t) } as any, rt as any);
 const result = await tools.get("team_root_sleep").execute("sleep-call", { reason: "Need login" }, undefined, undefined, { shutdown: () => calls.push("shutdown") });
 assert.deepEqual(calls, ["persist", "shutdown"]);
 assert.equal(result.terminate, true);
 assert.equal(rt.rootSleeping, true);
 assert.match(result.content[0].text, /cd -- '\/work dir' && 'pi' --session '\/saved\/root.jsonl'/);
 assert.equal(await TeamRuntime.prototype.onBeforeSettle.call(rt as any, { outcome: "completed" }), undefined);
});

const probe: HostProbe = {
 tty: async () => "ttys001", contains: async () => true,
 rexBlockPid: async () => 1234, tmuxPaneTty: async () => "/dev/ttys001",
 bbThread: async () => { throw new Error("bb must not be used for exact-session revival"); },
};
const env = { BB_THREAD_ID: "thr_abcd", BB_CLI: "/bb", REX_SERVER: "/rex.sock", REX_BLOCK: "block:abcd", TMUX: "/tmux.sock,123,0", TMUX_PANE: "%1", PI_TEAM_HOST_VERIFY: "markers" };

test("revival host choice is Rex then tmux, ignoring bb and unsafe marker-only override", async () => {
 const rex = await detectRevivalHost(true, env, probe);
 assert.equal(rex?.host, "rex");
 const tmux = await detectRevivalHost(true, env, { ...probe, contains: async () => false });
 assert.equal(tmux?.host, "tmux");
 const absent = await detectRevivalHost(false, env, { ...probe, tty: async () => undefined });
 assert.equal(absent, undefined);
});

test("bb without an external host goes headless, native requires a real interactive caller", async () => {
 assert.equal(await detectRevivalHost(false, { BB_THREAD_ID: "thr_abcd", BB_CLI: "/bb" }, probe), undefined);
 const native = await detectRevivalHost(true, {}, probe);
 // Native support depends on the platform; no unsupported host is invented.
 assert.ok(native === undefined || native.host === "native");
});

test("saved presentation must match caller's current server and leader, not just backend", async () => {
 const rex = (await detectRevivalHost(true, env, probe))!;
 const current = { backend: "rex" as const, socket: "/rex.sock", location: { window: "window:abcd", leader: "block:abcd" } };
 assert.equal(matchesRevivalHost(rex, current, false, env), true);
 assert.equal(matchesRevivalHost(rex, { ...current, socket: "/old.sock" }, false, env), false);
 assert.equal(matchesRevivalHost(rex, { ...current, location: { ...current.location, leader: "block:dead" } }, true, env), false);
});
