import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, realpathSync, unlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { harness, newRun, sql, waitFor, type Harness } from "./helpers.ts";
import { enableRootGuard } from "../../src/shared/root-session.ts";
import { processStartTimeSync } from "../../src/executor/proc.ts";

async function configured(hs: Harness) {
 const r = await newRun(hs), cwd = realpathSync(hs.dir), path = join(cwd, "root.jsonl"), id = "saved-root";
 writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n");
 const saved = enableRootGuard({ path, id, cwd });
 // Configuration records the real caller PID; the fake executor must recognize
 // that live process too, or a background reconciliation tick revokes its token.
 hs.ex.alive.add(process.pid);
 const attached = await hs.call("POST", `/runs/${r.run_id}/attach`, { token: hs.op, body: { pi_session_id: id, pi_session_path: path } });
 assert.equal(attached.status, 200);
 const cfg = await hs.call("POST", `/runs/${r.run_id}/root-revival`, { token: hs.op, body: { enabled: true, saved, pid: process.pid } });
 assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
 return { ...r, token: attached.body.token, saved };
}
function dead(path: string) { writeFileSync(`${path}.pi-team-writer.json`, JSON.stringify({ pid: 2147483647, started: "2000-01-01T00:00:00.000Z" })); }

test("root permission is operator-only, separate from link permission, live owner fails closed", async () => {
 const hs = await harness();
 try {
  const r = await configured(hs), parent = await newRun(hs);
  const denied = await hs.call("POST", `/runs/${r.run_id}/root-revival`, { token: r.token, body: { enabled: false } });
  assert.equal(denied.status, 403);
  assert.notEqual((await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} })).status, 200);
  assert.equal(hs.ex.launches.length, 0);
  const link = await hs.call("POST", `/runs/${r.run_id}/reporting`, { token: r.token, body: { action: "connect", parent_run_id: parent.run_id } });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  const off = await hs.call("POST", `/runs/${r.run_id}/root-revival`, { token: hs.op, body: { enabled: false } });
  assert.equal(off.status, 200);
  dead(r.saved.path);
  assert.equal((await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: parent.token, body: {} })).status, 403);
 } finally { await hs.cleanup(); }
});

test("revival keeps team/root/conversation identity and creates one new attempt without retry loops", async () => {
 const hs = await harness(); hs.ex.mode = "silent";
 try {
  const r = await configured(hs), parent = await newRun(hs);
  await hs.call("POST", `/runs/${r.run_id}/reporting`, { token: r.token, body: { action: "connect", parent_run_id: parent.run_id } });
  const before = sql(hs, "SELECT COUNT(*) n FROM sessions WHERE agent_id=?", r.root)[0].n;
  dead(r.saved.path);
  const invalid = await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: parent.token, body: { external: { backend: "bb" } } });
  assert.equal(invalid.status, 400);
  const requested = await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: parent.token, body: { external: { backend: "tmux" } } });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  await waitFor(() => hs.ex.launchesFor(r.root).length === 1);
  await hs.h.reconciler.idle();
  const spec = hs.ex.launchesFor(r.root)[0].spec;
  assert.equal(spec.run_id, r.run_id); assert.equal(spec.agent_id, r.root);
  assert.equal(spec.pi_session_path, r.saved.path); assert.equal(spec.cwd, r.saved.cwd);
  assert.equal(spec.resume, true); assert.deepEqual(spec.saved_root, r.saved);
  assert.deepEqual(spec.root_external, { backend: "tmux" }, "dedicated presentation survives API and reconciler without changing conversation");
  assert.equal(sql(hs, "SELECT COUNT(*) n FROM sessions WHERE agent_id=?", r.root)[0].n, before + 1);
  for (let i = 0; i < 3; i++) await hs.h.reconciler.tick();
  assert.equal(hs.ex.launchesFor(r.root).length, 1);
  assert.equal(sql(hs, "SELECT status FROM agents WHERE id=?", r.root)[0].status, "RUNNING");
 } finally { await hs.cleanup(); }
});

test("missing transcript and unknown owner never launch; failed launch does not terminate identity", async () => {
 const hs = await harness(); hs.ex.mode = "fail";
 try {
  const r = await configured(hs);
  writeFileSync(`${r.saved.path}.pi-team-writer.json`, JSON.stringify({ pid: process.pid, started: "" }));
  assert.notEqual((await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} })).status, 200);
  dead(r.saved.path);
  const accepted = await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  await waitFor(() => sql(hs, "SELECT status FROM spawn_intents WHERE agent_id=?", r.root)[0]?.status === "FAILED");
  assert.equal(sql(hs, "SELECT status FROM agents WHERE id=?", r.root)[0].status, "RUNNING");
  unlinkSync(r.saved.path);
  assert.notEqual((await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} })).status, 200);
 } finally { await hs.cleanup(); }
});

async function ownedAttempt(hs: Harness, r: Awaited<ReturnType<typeof configured>>) {
 hs.ex.mode = "silent";
 const launch = hs.ex.launch.bind(hs.ex);
 hs.ex.launch = async (spec) => {
  const result = await launch(spec);
  result.pid = process.pid; result.process_started_at = processStartTimeSync(process.pid)!;
  hs.ex.alive.add(process.pid);
  enableRootGuard(r.saved);
  return result;
 };
 dead(r.saved.path);
 const response = await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} });
 assert.equal(response.status, 200, JSON.stringify(response.body));
 await waitFor(() => hs.ex.launchesFor(r.root).length);
 await hs.h.reconciler.idle();
 const spec = hs.ex.launchesFor(r.root)[0].spec;
 const enrollment = JSON.parse(readFileSync(spec.enroll_file, "utf8"));
 const body = { token: enrollment.token, agent_id: r.root, spawn_intent_id: enrollment.spawn_intent_id, pid: process.pid, process_started_at: processStartTimeSync(process.pid), pi_session_id: r.saved.id, pi_session_path: r.saved.path };
 const wrong = await hs.call("POST", "/enroll", { body: { ...body, pi_session_id: "wrong" } });
 assert.equal(wrong.status, 409);
 const enrolled = await hs.call("POST", "/enroll", { body });
 assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
 return enrolled.body.token as string;
}

test("owned revival sleeps durably, notifies supervisor with exact handoff, and cannot restart itself", async () => {
 const hs = await harness();
 try {
  const r = await configured(hs), parent = await newRun(hs);
  await hs.call("POST", `/runs/${r.run_id}/reporting`, { token: r.token, body: { action: "connect", parent_run_id: parent.run_id } });
  const token = await ownedAttempt(hs, r);
  const sleeping = await hs.call("POST", `/runs/${r.run_id}/root-sleep`, { token, body: { reason: "Need human login" } });
  assert.equal(sleeping.status, 200, JSON.stringify(sleeping.body));
  const status = await hs.call("GET", `/runs/${r.run_id}/root-revival`, { token: parent.token });
  assert.equal(status.body.policy.sleeping, "Need human login");
  assert.match(status.body.handoff, /cd -- .* && 'pi' --session /);
  const notices = sql(hs, "SELECT payload_json FROM messages WHERE recipient_id=? AND sender_id=?", parent.root, r.root);
  assert.ok(notices.some((m) => JSON.parse(m.payload_json).text?.includes(status.body.handoff)));
  await hs.h.reconciler.tick(); await hs.h.reconciler.tick();
  assert.equal(hs.ex.launchesFor(r.root).length, 1);
  assert.equal((await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token, body: {} })).status, 403);
  await hs.call("POST", `/runs/${r.run_id}/stop`, { token: hs.op, body: {} });
  await waitFor(() => hs.ex.stopped.includes(process.pid)); // Fake executor only; no real signal.
 } finally { await hs.cleanup(); }
});

test("permission revoked during launch stops only the returned owned attempt", async () => {
 const hs = await harness(); hs.ex.mode = "silent";
 try {
  const r = await configured(hs); dead(r.saved.path);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const launch = hs.ex.launch.bind(hs.ex);
  hs.ex.launch = async (spec) => { const id = await launch(spec); id.process_started_at = "2000-01-01T00:00:00.000Z"; await gate; return id; };
  await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} });
  await waitFor(() => hs.ex.launchesFor(r.root).length);
  await hs.call("POST", `/runs/${r.run_id}/root-revival`, { token: hs.op, body: { enabled: false } });
  release(); await hs.h.reconciler.idle();
  assert.ok(hs.ex.stopped.includes(hs.ex.launchesFor(r.root)[0].id.pid));
  assert.ok(!hs.ex.stopped.includes(process.pid));
  assert.equal(sql(hs, "SELECT status FROM spawn_intents WHERE agent_id=?", r.root)[0].status, "CANCELLED");
  enableRootGuard(r.saved);
  const manual = await hs.call("POST", `/runs/${r.run_id}/attach`, { token: hs.op, body: { pi_session_id: r.saved.id, pi_session_path: r.saved.path, pid: process.pid } });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
 } finally { await hs.cleanup(); }
});

test("linked resume queues opted absent root but does not grant launch permission", async () => {
 const hs = await harness(); hs.ex.mode = "fail";
 try {
  const r = await configured(hs), parent = await newRun(hs);
  await hs.call("POST", `/runs/${r.run_id}/reporting`, { token: r.token, body: { action: "connect", parent_run_id: parent.run_id } });
  await hs.call("POST", `/runs/${r.run_id}/stop`, { token: hs.op, body: {} });
  dead(r.saved.path);
  const resumed = await hs.call("POST", `/agents/${r.root}/resume-team`, { token: parent.token, body: {} });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.root_revival.state, "PENDING");
  assert.equal(resumed.body.root_revival.conversation_id, r.saved.id);
 } finally { await hs.cleanup(); }
});

test("manual root attach after revival is never stopped by deadlines, terminal promotion or team stop", async () => {
 const hs = await harness(); hs.ex.mode = "fail";
 try {
  const r = await configured(hs); dead(r.saved.path);
  await hs.call("POST", `/runs/${r.run_id}/root-revive`, { token: hs.op, body: {} });
  await waitFor(() => sql(hs, "SELECT status FROM spawn_intents WHERE agent_id=?", r.root)[0]?.status === "FAILED");
  enableRootGuard(r.saved);
  const attached = await hs.call("POST", `/runs/${r.run_id}/attach`, { token: hs.op, body: { pi_session_id: r.saved.id, pi_session_path: r.saved.path, pid: process.pid } });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  hs.h.db.prepare("UPDATE allocations SET limits_json = json_set(limits_json, '$.max_session_seconds', 1) WHERE agent_id=?").run(r.root);
  hs.h.db.prepare("UPDATE sessions SET started_at='2000-01-01T00:00:00Z' WHERE agent_id=?").run(r.root);
  await hs.h.reconciler.enforceDeadlines(); await hs.h.reconciler.promoteTerminals();
  await hs.call("POST", `/runs/${r.run_id}/stop`, { token: hs.op, body: {} });
  assert.ok(!hs.ex.stopped.includes(process.pid));
  assert.equal(sql(hs, "SELECT process_started_at FROM sessions WHERE id=(SELECT current_session_id FROM agents WHERE id=?)", r.root)[0].process_started_at, processStartTimeSync(process.pid));
 } finally { await hs.cleanup(); }
});
