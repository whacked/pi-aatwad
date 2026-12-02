import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, newRun, sql } from "./helpers.ts";

const ok = (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

test("read capability is team-bound, read-only, expires and follows exact active reporting link", async () => {
 const h = await harness();
 try {
  const lead = await newRun(h), linked = await newRun(h), unrelated = await newRun(h);
  const mint = (runId: string, token = h.op) => h.call("POST", `/runs/${runId}/read-capability`, { token });
  assert.equal((await mint(lead.run_id, lead.token)).status, 403);
  assert.equal((await mint("nonexistent")).status, 404);
  const cap = ok(await mint(lead.run_id));
  assert.equal(cap.run_id, lead.run_id);
  assert.match(cap.token, /^ptr_/);
  const view = (runId: string, token: string, query = "kind=browse") => h.call("GET", `/runs/${runId}/panel-view?${query}`, { token });
  assert.equal(ok(await view(lead.run_id, cap.token)).member_id, lead.root);
  assert.equal((await view(unrelated.run_id, cap.token)).status, 403);
  assert.equal((await h.call("GET", "/runs", { token: cap.token })).status, 401);
  assert.equal((await h.call("GET", "/events", { token: cap.token })).status, 401);
  assert.equal((await h.call("POST", "/members", { token: cap.token, body: { name: "No", responsibility: "No" } })).status, 401);
  assert.notEqual((await view(lead.run_id, h.op)).status, 200, "operator credential cannot service detail route");
  assert.equal((await view(lead.run_id, cap.token, `kind=browse&member=${unrelated.root}`)).status, 403);

  ok(await h.call("POST", `/runs/${linked.run_id}/reporting`, { token: h.op, body: { action: "connect", parent_run_id: lead.run_id } }));
  const hidden = ok(await h.call("POST", "/members", { token: linked.token, body: { name: "Private report", responsibility: "private" } })).spawned_agent_ids[0];
  const childWork = ok(await h.call("POST", "/tasks", { token: linked.token, body: { owner_id: hidden, title: "Private work" } }));
  const linkedRoot = ok(await view(lead.run_id, cap.token, `kind=brief&member=${linked.root}`));
  assert.equal(linkedRoot.member_id, linked.root);
  assert.deepEqual(linkedRoot.members, [], "linked root internals are not in its parent's read capability");
  assert.deepEqual(linkedRoot.events, []);
  assert.deepEqual(linkedRoot.tasks, []);
  assert.deepEqual(linkedRoot.summaries, []);
  assert.equal(linkedRoot.needs_you, undefined);
  assert.equal((await view(lead.run_id, cap.token, `kind=history&member=${hidden}`)).status, 403);
  assert.equal((await view(lead.run_id, cap.token, `kind=history&member=${linked.root}&detail=${childWork.task_id}`)).status, 403);
  const childCap = ok(await mint(linked.run_id));
  assert.equal(ok(await view(linked.run_id, childCap.token)).member_id, linked.root);
  ok(await h.call("POST", `/runs/${linked.run_id}/reporting`, { token: h.op, body: { action: "disconnect" } }));
  assert.equal((await view(lead.run_id, cap.token, `kind=browse&member=${linked.root}`)).status, 403);
  assert.equal((await view(linked.run_id, childCap.token)).status, 403, "incoming reporting edge removed");
  ok(await h.call("POST", `/runs/${linked.run_id}/reporting`, { token: h.op, body: { action: "connect", parent_run_id: lead.run_id } }));
  assert.equal((await view(linked.run_id, childCap.token)).status, 403, "replacement edge cannot reuse an old capability");

  sql(h, "UPDATE team_read_capabilities SET expires_at = ? WHERE run_id = ?", "2000-01-01T00:00:00.000Z", lead.run_id);
  assert.equal((await view(lead.run_id, cap.token)).status, 403);
  const fresh = ok(await mint(lead.run_id));
  await h.restart();
  assert.equal(ok(await view(lead.run_id, fresh.token)).member_id, lead.root, "hashed capabilities survive controller restart");
 } finally { await h.cleanup(); }
});
