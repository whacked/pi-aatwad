import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverExternalRevival, allocateExternalRevival, releaseExternalAnchor, launchExternalRevival, type RevivalCommands } from "../../src/terminal/revival.ts";
import type { LaunchSpec } from "../../src/executor/types.ts";
import { externalRevivalFor } from "../../src/extension/root-revival.ts";

test("external executor orchestration cleans successful/split-failed anchors and never reallocates on fallback", async () => {
 for (const failure of [false, true]) {
  const calls: string[] = [];
  const spec = { root_external: { backend: "rex", socket: "/tmp/rex" }, saved_root: {}, state_dir: "/state", run_id: "root", cwd: "/cwd" } as LaunchSpec;
  const terminal = { backend: "rex" as const, socket: "/tmp/rex", location: { leader: "block:abcd", window: "window:abcd" } };
  const result = launchExternalRevival(spec, async () => {
   calls.push("gated-launch"); assert.equal(spec.root_external, undefined); assert.deepEqual(spec.terminal, terminal);
   if (failure) throw new Error("split failed before gate");
   return "owned-root-process";
  }, () => {}, async () => { calls.push("allocate"); return terminal; }, async () => { calls.push("release-anchor"); });
  if (failure) await assert.rejects(result, /split failed/);
  else assert.equal(await result, "owned-root-process");
  assert.deepEqual(calls, ["allocate", "gated-launch", "release-anchor"]);
  assert.equal(spec.root_external, undefined, "reconciler headless fallback must not allocate again");
 }
});

test("allocation timeout falls back without trying to clean unknown IDs or retry creation", async () => {
 const spec = { root_external: { backend: "tmux" }, state_dir: "/state", run_id: "root", cwd: "/cwd" } as LaunchSpec;
 let allocations = 0, launches = 0;
 const messages: string[] = [];
 assert.equal(await launchExternalRevival(spec, async () => { launches++; assert.equal(spec.terminal, undefined); return "headless"; }, (s) => messages.push(s),
  async () => { allocations++; throw new Error("timeout"); }, async () => { assert.fail("unknown anchor must not be guessed"); }), "headless");
 assert.equal(allocations, 1); assert.equal(launches, 1);
 assert.match(messages[0], /noninteractive/);
});

test("cleanup signals only the dedicated anchor after checking ownership", async () => {
 const { api, calls } = commands();
 api.run = async (bin, args) => { calls.push([bin, ...args]); return ""; };
 const terminal = { backend: "rex" as const, socket: "/tmp/rex", location: { leader: "block:abcd", window: "window:abcd" } };
 const factory = (async () => ({ owner: "ours", readTag: async () => ({ owner: "ours", agent: "leader" }) })) as any;
 await releaseExternalAnchor(terminal, "/state", "run", api, factory);
 assert.deepEqual(calls[0], ["/bin/rex", "-S", "/tmp/rex", "--autostart=false", "block", "close", "block:abcd"]);
 await assert.rejects(releaseExternalAnchor(terminal, "/state", "run", api, (async () => ({ owner: "ours", readTag: async () => ({ owner: "someone-else", agent: "leader" }) })) as any), /ownership changed/);
 assert.equal(calls.length, 1);
});

function commands(rex = true, tmux = true) {
 const calls: string[][] = [];
 const api: RevivalCommands = {
  find: (name) => (name === "rex" ? rex : tmux) ? `/bin/${name}` : undefined,
  run: async (binary, args) => {
   calls.push([binary, ...args]);
   if (args.includes("whoami")) return JSON.stringify({ endpoint: "unix:///tmp/rex%20server.sock" });
   if (args.includes("-V")) return "tmux 3.6";
   if (args.includes("new")) return JSON.stringify({ session_id: "session:abcd", initial_windows: [{ block_ids: ["block:abcd"] }] });
   if (args.includes("new-session")) return "/tmp/tmux.sock\t%12";
   throw new Error("unexpected command");
  },
 };
 return { api, calls };
}

test("bb/no inherited markers discovers reachable local Rex before tmux", async () => {
 const { api, calls } = commands();
 const selected = await externalRevivalFor(undefined, (backend) => discoverExternalRevival(backend, api));
 assert.deepEqual(selected, { backend: "rex", socket: "/tmp/rex server.sock" });
 assert.equal(calls.length, 1);
 assert.deepEqual(calls[0], ["/bin/rex", "--autostart=false", "whoami", "--json"]);
});

test("bb uses dedicated tmux fallback when Rex is absent/unreachable; neither means headless", async () => {
 const { api } = commands(false, true);
 assert.deepEqual(await externalRevivalFor(undefined, (b) => discoverExternalRevival(b, api)), { backend: "tmux" });
 const missing = commands(false, false).api;
 assert.equal(await externalRevivalFor(undefined, (b) => discoverExternalRevival(b, missing)), undefined);
 const unavailable = commands().api, run = unavailable.run;
 unavailable.run = async (binary, args) => { if (args.includes("whoami")) throw new Error("no server"); return run(binary, args); };
 assert.deepEqual(await externalRevivalFor(undefined, (b) => discoverExternalRevival(b, unavailable)), { backend: "tmux" });
 unavailable.run = async () => JSON.stringify({ endpoint: "https://remote.example:8000" });
 assert.equal(await discoverExternalRevival("rex", unavailable), undefined, "saved local transcript cannot launch remotely");
});

test("external allocation creates only a new background dedicated session and tags only its returned anchor", async () => {
 for (const backend of ["rex", "tmux"] as const) {
  const { api, calls } = commands();
  let opened: string | undefined;
  const target = backend === "rex" ? { backend, socket: "/tmp/rex.sock" } : { backend };
  const terminal = await allocateExternalRevival(target, "/tmp/state", "root-run", "/work dir", api, (async (opts: any) => ({
   opts, backend, open: async (leader: string) => { opened = leader; opts.location = { window: backend === "rex" ? "window:abcd" : "@1", leader }; },
   serverAddress: async () => opts.socket,
  })) as any);
  assert.equal(terminal.backend ?? "tmux", backend);
  assert.equal(opened, backend === "rex" ? "block:abcd" : "%12");
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes("focus") && !calls[0].includes("attach-session") && !calls[0].includes("select-window"));
  if (backend === "rex") {
   assert.ok(calls[0].includes("--autostart=false"));
   assert.ok(calls[0].includes("new"));
   assert.ok(!calls[0].includes("-s"), "must not target an existing session");
  } else {
   assert.deepEqual(calls[0].slice(1, 5), ["-L", "pi-team-revival", "new-session", "-d"]);
  }
  assert.ok(calls[0].some((s) => s.startsWith("pi-revival-root-run-")));
 }
});

test("uncertain external creation is not retried or redirected at existing user panes", async () => {
 const { api, calls } = commands();
 api.run = async (_binary, args) => { calls.push(args); throw new Error("timeout; outcome unknown"); };
 await assert.rejects(allocateExternalRevival({ backend: "rex", socket: "/tmp/rex.sock" }, "/tmp/state", "run", "/cwd", api), /outcome unknown/);
 assert.equal(calls.length, 1);
});
