import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness, newRun, ownTask, recruit } from "./helpers.ts";
import { writeMemberThread } from "../../src/terminal/bb.ts";
import { teamOwner } from "../../src/terminal/view.ts";
import { projectName } from "../../src/shared/readable-id.ts";

test("thread graph is operator-only and exposes current links and bb associations, not host metadata", async () => {
	const h = await harness();
	try {
		const lead = await newRun(h), child = await newRun(h);
		const ok = async (method: string, path: string, token: string, body?: unknown) => {
			const r = await h.call(method, path, { token, body });
			assert.equal(r.status, 200, JSON.stringify(r.body));
			return r.body;
		};
		await ok("POST", `/runs/${child.run_id}/settings`, child.token, { name: "plux-biosignals-capture" });
		await ok("POST", "/sessions/host", lead.token, {
			host: "bb", label: "private host label", leader: "thr_toplevel", sessions: true, beside: true,
			verified: true, candidates: [], detected_at: new Date().toISOString(),
		});
		await ok("POST", `/runs/${child.run_id}/reporting`, child.token, { action: "connect", parent_run_id: lead.run_id });
		assert.equal((await h.call("GET", "/thread-graph")).status, 401);
		assert.equal((await h.call("GET", "/thread-graph", { token: child.token })).status, 403);
		const snapshot = await ok("GET", "/thread-graph", h.op);
		assert.deepEqual(snapshot.agents.find((a: any) => a.id === child.root), { id: child.root, parentId: lead.root, threadId: null, label: "plux-biosignals-capture", status: "RUNNING" });
		assert.equal(snapshot.agents.find((a: any) => a.id === lead.root).threadId, "thr_toplevel");
		assert.equal(snapshot.agents.find((a: any) => a.id === lead.root).label, projectName(h.dir, 40));
		assert.equal(JSON.stringify(snapshot).includes("private host label"), false);
		assert.deepEqual(Object.keys(snapshot.agents[0]).sort(), ["id", "label", "parentId", "status", "threadId"]);
		await ok("POST", `/runs/${child.run_id}/reporting`, child.token, { action: "disconnect" });
		const disconnected = (await ok("GET", "/thread-graph", h.op)).agents.find((a: any) => a.id === child.root);
		assert.equal(disconnected.parentId, null);
		assert.equal(disconnected.label, "plux-biosignals-capture");
		await ok("POST", `/runs/${child.run_id}/stop`, h.op, {});
		assert.equal((await ok("GET", "/thread-graph", h.op)).agents.find((a: any) => a.id === child.root).status, "PAUSED");
		await ok("POST", `/runs/${child.run_id}/remove`, h.op, { confirm_run_id: child.run_id });
		assert.equal((await ok("GET", "/thread-graph", h.op)).agents.some((a: any) => a.id === child.root), false);
	} finally { await h.cleanup(); }
});

test("terminal mappings are retired without transferring identity; active mappings always win", async () => {
	const h = await harness();
	try {
		const lead = await newRun(h);
		const [old, current, shared] = await recruit(h, lead.token, lead.token, await ownTask(h, lead.token, lead.root), [{ title: "anki-setup", count: 3 }]);
		const owner = teamOwner(h.dir, lead.run_id);
		writeMemberThread(h.dir, owner, old, "thr_old");
		const snapshot = async () => {
			const r = await h.call("GET", "/thread-graph", { token: h.op });
			assert.equal(r.status, 200);
			return r.body;
		};
		for (const status of ["CANCELLED", "RETIRED", "COMPLETED", "FAILED"]) {
			h.h.db.prepare("UPDATE agents SET status=? WHERE id=?").run(status, old);
			const result = await snapshot();
			assert.deepEqual(result.retiredThreadIds, ["thr_old"]);
			assert.equal(result.agents.some((a: any) => a.id === old), false);
			assert.equal(result.agents.find((a: any) => a.id === current).threadId, null);
		}
		writeMemberThread(h.dir, owner, shared, "thr_old");
		for (const status of ["RUNNING", "PAUSED"]) {
			h.h.db.prepare("UPDATE agents SET status=? WHERE id=?").run(status, shared);
			assert.deepEqual((await snapshot()).retiredThreadIds, []);
		}
		// Protect persisted active mappings even when a newer host report takes precedence.
		h.h.db.prepare("UPDATE agents SET metadata_json=? WHERE id=?").run(JSON.stringify({ host: { host: "bb", leader: "thr_new" } }), shared);
		assert.deepEqual((await snapshot()).retiredThreadIds, []);
		h.h.db.prepare("UPDATE agents SET status='CANCELLED' WHERE id=?").run(shared);
		assert.deepEqual(new Set((await snapshot()).retiredThreadIds), new Set(["thr_old", "thr_new"]));
	} finally { await h.cleanup(); }
});

test("thread graph resolves managed bb members by persisted identity, never by title", async () => {
	const h = await harness();
	try {
		const lead = await newRun(h), other = await newRun(h);
		const [member, sameTitle] = await recruit(h, lead.token, lead.token, await ownTask(h, lead.token, lead.root), [{ title: "anki-setup", count: 2 }]);
		const owner = teamOwner(h.dir, lead.run_id);
		writeMemberThread(h.dir, owner, member, "thr_managed");
		// A same-titled agent must not inherit this association, even from another run's map.
		writeMemberThread(h.dir, teamOwner(h.dir, other.run_id), sameTitle, "thr_wrongrun");
		const snapshot = async () => {
			const r = await h.call("GET", "/thread-graph", { token: h.op });
			assert.equal(r.status, 200);
			return r.body.agents;
		};
		let agents = await snapshot();
		assert.deepEqual(agents.find((a: any) => a.id === member), { id: member, parentId: lead.root, threadId: "thr_managed", label: "anki-setup", status: "RUNNING" });
		assert.equal(agents.find((a: any) => a.id === sameTitle).threadId, null);
		assert.equal(agents.filter((a: any) => a.label === "anki-setup").length, 2);
		// A valid host report takes precedence over the older persisted association.
		const host = await h.call("POST", "/sessions/host", { token: h.ex.tokens.get(member)!, body: {
			host: "bb", label: "bb", leader: "thr_reported", sessions: true, beside: true,
			verified: true, candidates: [], detected_at: new Date().toISOString(),
		} });
		assert.equal(host.status, 200);
		assert.equal((await snapshot()).find((a: any) => a.id === member).threadId, "thr_reported");
		// Invalid records must leave the agent threadless, not break the projection.
		const file = join(h.dir, "bb-threads", owner, `${sameTitle}.json`);
		for (const content of ['{"thread":"not-a-thread"}', '{']) {
			writeFileSync(file, content);
			agents = await snapshot();
			assert.equal(agents.find((a: any) => a.id === sameTitle).threadId, null);
		}
	} finally { await h.cleanup(); }
});
