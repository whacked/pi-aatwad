import { test } from "node:test";
import assert from "node:assert/strict";
import { agentTooltip, graphRpc, linkedAgentNodes, omitRetiredThreads, parseAgents, parseRetiredThreadIds, retiredThreadIds, threadTooltip, withAgentParents, type TeamAgent } from "./graph-data.ts";
import { inProjectView, layoutThreads } from "./layout.ts";

const a = (id: string, parentId: string | null, threadId: string | null = null): TeamAgent => ({ id, parentId, threadId, label: id, status: "RUNNING" });
test("threadless linked teams and nested members attach under visible threads without duplicates", () => {
	const agents = [a("top", null, "thr_top"), a("pi", "top"), a("worker", "pi"), a("bb", "top", "thr_bb"), a("alsoTop", null, "thr_top")];
	const nodes = linkedAgentNodes(["thr_top", "thr_bb"], [...agents, agents[1]]);
	assert.deepEqual(nodes.map((n) => [n.id, n.parentThreadId]), [["team-agent:pi", "thr_top"], ["team-agent:worker", "team-agent:pi"]]);
	const layout = layoutThreads([{ id: "thr_top", title: "Top", parentThreadId: null, createdAt: 0, updatedAt: 0 }, ...nodes]);
	assert.equal(layout.edges.length, 2);
	assert.match(agentTooltip(nodes[0].agent), /No bb thread.*own terminal.*cannot be opened/s);
});
test("project filtering remains anchored to visible bb threads; no hidden or unrelated resurrection", () => {
	const threads = [
		{ id: "thr_top", projectId: "one", parentThreadId: null },
		{ id: "thr_other", projectId: "two", parentThreadId: null },
		{ id: "thr_link", projectId: "two", parentThreadId: "thr_top" },
	];
	const agents = [
		a("top", null, "thr_top"), a("pi", "top"), a("other", null, "thr_other"), a("otherPi", "other"),
		a("hidden", "top", "thr_hidden"), a("belowHidden", "hidden"),
		a("linked", "top", "thr_link"), a("belowLinked", "linked"), a("unrelated", null),
	];
	const ids = inProjectView(threads, "one").map((t) => t.id);
	assert.deepEqual(linkedAgentNodes(ids, agents).map((n) => n.agent.id), ["pi", "belowLinked"]);
	assert.deepEqual(linkedAgentNodes(["thr_other"], agents).map((n) => n.agent.id), ["otherPi"]);
	assert.equal(linkedAgentNodes([], agents).length, 0);
});
test("missing parents, cycles and conflicting synthetic IDs cannot create duplicate nodes", () => {
	assert.deepEqual(linkedAgentNodes(["thr_top"], [a("x", "y"), a("y", "x"), a("z", "missing")]), []);
	assert.deepEqual(linkedAgentNodes(["thr_top", "team-agent:pi"], [a("top", null, "thr_top"), a("pi", "top")]), []);
});
test("bb-backed descendants of synthetic agents keep their identity and regain the parent edge", () => {
	const agents = [a("top", null, "thr_top"), a("pi", "top"), a("bb", "pi", "thr_bb")];
	const threads = ["thr_top", "thr_bb"].map((id) => ({ id, title: id, parentThreadId: null, createdAt: 0, updatedAt: 0 }));
	const nodes = linkedAgentNodes(threads.map((t) => t.id), agents);
	const merged = withAgentParents(threads, nodes, agents);
	assert.equal(merged.length, 3);
	assert.equal(merged.find((t) => t.id === "thr_bb")!.parentThreadId, "team-agent:pi");
	assert.equal(threads[1].parentThreadId, null, "does not mutate bb data");
	const cyclic = withAgentParents([{ ...threads[0], parentThreadId: "thr_bb" }, threads[1]], nodes, agents);
	assert.equal(cyclic.find((t) => t.id === "thr_bb")!.parentThreadId, null, "rejects inconsistent cycle");
});
test("retired bb threads are omitted before project selection; active mappings win", () => {
	const threads = [
		{ id: "thr_top", projectId: "one", parentThreadId: null },
		{ id: "thr_old", projectId: "one", parentThreadId: null },
		{ id: "thr_child", projectId: "two", parentThreadId: "thr_old" },
		{ id: "thr_shared", projectId: "one", parentThreadId: null },
	];
	const agents = [a("top", null, "thr_top"), a("anki-setup", "top"), a("active", "top", "thr_shared")];
	const snapshot = { available: true, agents, retiredThreadIds: ["thr_old", "thr_shared"] };
	const filtered = omitRetiredThreads(threads, snapshot);
	assert.deepEqual(filtered.map((t) => t.id), ["thr_top", "thr_child", "thr_shared"]);
	const visible = inProjectView(filtered, "one");
	assert.deepEqual(visible.map((t) => t.id), ["thr_top", "thr_shared"]);
	const nodes = linkedAgentNodes(visible.map((t) => t.id), agents);
	assert.equal(nodes[0].agent.threadId, null);
	assert.match(agentTooltip(nodes[0].agent), /cannot be opened in bb/);
	assert.equal(threads.length, 4, "bb input remains untouched");
});
test("history labels distinguish navigation from process and team revival; active mappings win", () => {
	const snapshot = { available: true, agents: [a("current", null, "shared")], retiredThreadIds: ["old", "shared"] };
	assert.deepEqual([...retiredThreadIds(snapshot)], ["old"]);
	assert.match(threadTooltip("anki", true), /Former team agent.*does not restore/s);
	assert.match(threadTooltip("anki", true), /Do not submit work here/);
	assert.match(threadTooltip("work log", false), /not proof.*process is running/s);
	assert.match(agentTooltip(a("standalone", null)), /not a live-process check/);
	assert.match(agentTooltip(a("standalone", null)), /former agent/);
	assert.deepEqual(snapshot.retiredThreadIds, ["old", "shared"], "classification never mutates snapshot");
});
test("retirement field survives RPC validation and accepts older controllers", async () => {
	assert.deepEqual(parseRetiredThreadIds({ agents: [] }), []);
	assert.throws(() => parseRetiredThreadIds({ retiredThreadIds: [42] }));
	const snapshot = { available: true, agents: [], retiredThreadIds: ["thr_old"] };
	assert.deepEqual(await graphRpc.snapshot.output["~standard"].validate({ ...snapshot, token: "secret" }), { value: snapshot });
	assert.ok("issues" in await graphRpc.snapshot.output["~standard"].validate({ ...snapshot, retiredThreadIds: "bad" }));
});
test("snapshot validation projects allowlisted fields and rejects malformed agents", () => {
	assert.deepEqual(parseAgents({ agents: [{ ...a("pi", null), token: "secret" }], token: "secret" }), [a("pi", null)]);
	assert.throws(() => parseAgents({ agents: [{ id: "bad" }] }));
});
