import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, newRun, sql, waitFor } from "./helpers.ts";

const ok = (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

test("view pages are allowlisted, bounded, scoped across active links and never mark brief read", async () => {
	const h = await harness();
	try {
		const lead = await newRun(h);
		const other = await newRun(h);
		const alien = await newRun(h);
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) ids.push(ok(await h.call("POST", "/members", { token: lead.token, body: { name: `Member ${i}`, responsibility: "read test" } })).spawned_agent_ids[0]);
		await waitFor(() => ids.every((id) => h.ex.tokens.has(id)));
		const view = (path: string, token = lead.token) => h.call("GET", `/agents/${lead.root}/view${path}`, { token });
		const first = ok(await view("?kind=browse&limit=2"));
		assert.equal(first.members.length, 2);
		assert.equal(first.next_member, first.members[1].agent_id);
		const second = ok(await view(`?kind=browse&limit=2&after_member=${encodeURIComponent(first.next_member)}`));
		assert.equal(second.members.length, 2);
		assert.deepEqual([...first.members, ...second.members].map((m: any) => m.agent_id).sort(), ids.sort());
		assert.ok(first.members.every((m: any) => m.source === "agent"));
		assert.equal(ok(await view("?kind=browse&limit=999")).members.length, 4);
		for (const bad of ["NaN", "-1", "1.2", "99999999999999999999"]) assert.equal((await view(`?limit=${bad}`)).status, 400);
		assert.equal((await view("?kind=else")).status, 400);
		assert.equal((await view(`?member=${alien.root}`)).status, 403);
		assert.equal((await view("?kind=brief", alien.token)).status, 403);
		assert.equal(ok(await view("?kind=brief", h.op)).kind, "brief", "unattached operator is allowed");

		h.h.db.prepare("INSERT INTO summaries(id,run_id,from_seq,to_seq,window_text,overview_text,model,created_at) VALUES (?,?,?,?,?,?,?,?)")
			.run("whole-team", lead.run_id, 0, 1, "private sibling discussion", "private sibling discussion", "test/model", new Date().toISOString());
		for (const kind of ["brief", "history"]) {
			const workerView = ok(await h.call("GET", `/agents/${ids[0]}/view?kind=${kind}`, { token: h.ex.tokens.get(ids[0])! }));
			assert.deepEqual(workerView.summaries, [], `worker's ${kind} must not include run-wide sibling summaries`);
		}
		assert.equal(ok(await view("?kind=history")).summaries[0].text, "private sibling discussion");
		const message = ok(await h.call("POST", "/messages", { token: lead.token, body: { to: ids[0], type: "question", payload: { text: "Status?", credential: "never-leak" } } }));
		const task = ok(await h.call("POST", "/tasks", { token: lead.token, body: { owner_id: ids[0], title: "Proof" } }));
		ok(await h.call("POST", `/tasks/${task.task_id}/complete`, { token: h.ex.tokens.get(ids[0])!, body: { summary: "Finished", briefing: "private long briefing" } }));
		const b = ok(await view("?kind=brief&limit=1"));
		assert.equal(b.events.length, 1);
		assert.ok(b.next_event !== null);
		assert.equal(ok(await view(`?kind=brief&limit=1&before_seq=${b.next_event}`)).events.length, 1);
		assert.equal(sql(h, "SELECT json_extract(metadata_json, '$.brief_seen_seq_human') AS seen FROM agents WHERE id = ?", lead.root)[0].seen, null);
		const hist = ok(await view(`?kind=history&member=${ids[0]}&limit=25`));
		assert.ok(hist.events.some((e: any) => e.source === "message" && e.detail === "Status?"));
		assert.ok(hist.events.some((e: any) => e.source === "event" && e.kind === "task.completed"));
		assert.ok(!JSON.stringify(hist).includes("never-leak"));
		assert.ok(!JSON.stringify(hist).includes("private long briefing"));
		assert.ok(!JSON.stringify(hist).includes("payload_json"));
		assert.ok(hist.events.some((e: any) => e.kind === "task.completed" && e.task_id === task.task_id && e.briefing_available));
		assert.equal(ok(await view(`?kind=history&member=${ids[0]}&detail=${task.task_id}`)).detail.briefing, "private long briefing");
		assert.equal((await view(`?kind=history&member=${ids[1]}&detail=${task.task_id}`)).status, 404);
		assert.equal((await view(`?kind=browse&member=${ids[0]}&detail=${task.task_id}`)).status, 400);
		assert.ok(message.message_id);
		for (let i = 0; i < 28; i++) ok(await h.call("POST", "/tasks", { token: lead.token, body: { owner_id: ids[0], title: `Page ${i}` } }));
		const capped = ok(await view("?kind=browse&limit=999"));
		assert.equal(capped.events.length, 25);
		assert.ok(capped.next_event !== null);
		const older = ok(await view(`?kind=browse&limit=999&before_seq=${capped.next_event}`));
		assert.ok(older.events.every((e: any) => e.seq < capped.next_event));
		// A sparse team never scans the entire global event history merely to fill one page.
		h.h.db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 2100)
			INSERT INTO events(id,run_id,actor_id,type,entity_id,payload_json) SELECT 'view-noise-'||x, ?, ?, 'noise', NULL, '{}' FROM n`).run(alien.run_id, alien.root);
		const sparse = ok(await view("?kind=browse"));
		assert.equal(sparse.events.length, 0);
		assert.equal(sparse.truncated, true);
		assert.ok(sparse.next_event !== null);
		assert.ok(ok(await view(`?kind=browse&before_seq=${sparse.next_event}`)).events.length > 0);

		// A linked lead can see only the linked team; an unrelated team and former links cannot.
		ok(await h.call("POST", `/runs/${other.run_id}/reporting`, { token: h.op, body: { action: "connect", parent_run_id: lead.run_id } }));
		const linkedMember = ok(await h.call("POST", "/members", { token: other.token, body: { name: "Hidden colleague", responsibility: "private child team work" } })).spawned_agent_ids[0];
		const linked = ok(await view(`?member=${other.root}&kind=brief`, lead.token));
		assert.equal(linked.member_id, other.root);
		assert.deepEqual(linked.members, [], "linked root does not expose its own team members through parent's token");
		assert.deepEqual(linked.events, []);
		assert.deepEqual(linked.tasks ?? [], []);
		assert.equal(linked.needs_you, undefined);
		assert.equal((await view(`?member=${linkedMember}&kind=history`, lead.token)).status, 403);
		assert.equal((await h.call("GET", `/agents/${other.root}/view?kind=history&member=${linkedMember}`, { token: lead.token })).status, 403, "switching view root cannot bypass link boundary");
		const nested = await newRun(h);
		ok(await h.call("POST", `/runs/${nested.run_id}/reporting`, { token: h.op, body: { action: "connect", parent_run_id: other.run_id } }));
		assert.equal((await view(`?member=${nested.root}`, lead.token)).status, 403, "no implicit transitive detail access");
		assert.equal((await view(`?member=${alien.root}`, lead.token)).status, 403);
		const scoped = ok(await view(`?member=${other.root}&kind=brief&run_id=${alien.run_id}`, lead.token));
		assert.equal(scoped.run_id, other.run_id, "a forged run_id cannot change the selected member's run");
		assert.ok(!JSON.stringify(scoped).includes(alien.run_id));
		ok(await h.call("POST", `/runs/${other.run_id}/reporting`, { token: h.op, body: { action: "disconnect" } }));
		assert.equal((await view(`?member=${other.root}`, lead.token)).status, 403);
	} finally { await h.cleanup(); }
});
