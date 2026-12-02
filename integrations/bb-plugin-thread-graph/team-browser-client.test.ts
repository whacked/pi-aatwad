import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createTeamBrowser } from "./team-browser-client.ts";
import { parseQuery, parseView } from "./team-browser-data.ts";

const view = { kind: "browse", agent_id: "root", member_id: "root", run_id: "run-1", role: "Lead", status: "RUNNING", as_of_seq: 2,
 truncated: false, members: [], events: [], summaries: [], next_member: null, next_event: null, next_summary: null };
test("sanitizes view and rejects unsafe query parameters", () => {
 assert.deepEqual(parseView({ ...view, token: "secret", events: [{ seq: 1, at: "today", kind: "task", source: "event", detail: "ok", token: "secret" }] }).events,
  [{ seq: 1, at: "today", kind: "task", source: "event", detail: "ok" }]);
 assert.throws(() => parseView({ ...view, events: [{ seq: 1, source: "unknown" }] }));
 for (const query of [{ kind: "history", limit: 999 }, { kind: "browse", member: "x".repeat(129) }, { kind: "history", q: "x".repeat(121) }, { kind: "history", before_seq: -1 }]) assert.throws(() => parseQuery(query));
});
test("no detail GET before selection or after expiry/revocation; never use operator credential for detail", async () => {
 const dir = await mkdtemp("/tmp/bb-team-browser-");
 await writeFile(join(dir, "operator.token"), "operator-secret");
 let mode: "ok" | "expired" | "revoked" | "invalid" = "ok";
 const requests: { path: string; auth: string; method: string }[] = [];
 const server = createServer((req, res) => {
  const path = req.url ?? ""; const auth = req.headers.authorization ?? "";
  requests.push({ path, auth, method: req.method ?? "" });
  if (path === "/runs") { assert.equal(auth, "Bearer operator-secret"); res.end(JSON.stringify({ runs: [{ run_id: "run-1", root_agent_id: "root", name: "Demo", status: "RUNNING", token: "secret" }] })); return; }
  if (path === "/runs/run-1/read-capability") { assert.equal(auth, "Bearer operator-secret"); assert.equal(req.method, "POST"); assert.ok(req.headers["idempotency-key"]); res.end(JSON.stringify({ run_id: "run-1", token: "read-secret", expires_at: new Date(Date.now() + 100000).toISOString() })); return; }
  assert.match(path, /^\/runs\/run-1\/panel-view\?/); assert.equal(auth, "Bearer read-secret");
  if (mode === "expired") { res.writeHead(401); res.end("{}"); return; }
  if (mode === "revoked") { res.writeHead(403); res.end("{}"); return; }
  res.end(JSON.stringify(mode === "invalid" ? { ...view, members: [{ bad: true }] } : { ...view, token: "secret" }));
 });
 try {
  await new Promise<void>((resolve) => server.listen(join(dir, "c.sock"), resolve));
  const browser = createTeamBrowser(dir);
  assert.deepEqual(await browser.view({ kind: "browse" }), { state: "select" }); assert.equal(requests.length, 0);
  assert.deepEqual(await browser.runs(), [{ run_id: "run-1", root_agent_id: "root", name: "Demo", status: "RUNNING", reports_to_run_id: null }]);
  const ready = await browser.select("run-1"); assert.equal(ready.state, "ready"); assert.ok(!JSON.stringify(ready).includes("secret"));
  mode = "invalid"; assert.deepEqual(await browser.view({ kind: "browse" }), { state: "unavailable" });
  mode = "expired"; assert.deepEqual(await browser.view({ kind: "browse" }), { state: "expired" });
  assert.deepEqual(await browser.view({ kind: "browse" }), { state: "select" });
  mode = "ok"; assert.equal((await browser.select("run-1")).state, "ready");
  mode = "revoked"; assert.deepEqual(await browser.view({ kind: "browse" }), { state: "revoked" });
  assert.deepEqual(await browser.view({ kind: "browse" }), { state: "select" });
  assert.ok(requests.filter((r) => r.path.includes("panel-view")).every((r) => r.auth === "Bearer read-secret" && r.method === "GET"));
  assert.equal((await browser.select("not-in-picker")).state, "unavailable");
 } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});
