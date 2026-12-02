import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { readSnapshot } from "./controller-client.ts";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";

test("backend uses only fixed authenticated GET and strips secrets; unavailable controllers fail closed", async () => {
	const dir = await mkdtemp("/tmp/bb-graph-");
	const token = "private-operator-token";
	await writeFile(join(dir, "operator.token"), token);
	let mode = "ok";
	const server = createServer((req, res) => {
		assert.equal(req.method, "GET");
		assert.equal(req.url, "/thread-graph");
		assert.equal(req.headers.authorization, "Bearer " + token);
		assert.equal(req.headers["x-team-protocol"], "1");
		if (mode === "error") { res.writeHead(403); res.end(token); return; }
		if (mode === "invalid") { res.end(JSON.stringify({ token, agents: [{}] })); return; }
		res.end(JSON.stringify({ token, retiredThreadIds: ["thr_retired"], agents: [{ id: "agent", parentId: null, threadId: null, label: "Pi", status: "RUNNING", token }] }));
	});
	try {
		await new Promise<void>((resolve) => server.listen(join(dir, "c.sock"), resolve));
		const previousDir = process.env.PI_TEAM_STATE_DIR;
		const host = createFakePluginHost({ pluginId: "thread-graph" });
		try {
			process.env.PI_TEAM_STATE_DIR = dir;
			await plugin(host.bb);
			assert.deepEqual([...host.harness.inspection.registrations.rpcMethods].sort(), ["clear", "runs", "select", "snapshot", "view"]);
			const snapshot = await host.harness.behavior.callRpc("snapshot", null);
			assert.equal(JSON.stringify(snapshot).includes(token), false);
			assert.match(JSON.stringify(snapshot), /"available":true/);
			await assert.rejects(host.harness.behavior.callRpc("snapshot", { path: "/runs", token }));
		} finally {
			if (previousDir === undefined) delete process.env.PI_TEAM_STATE_DIR;
			else process.env.PI_TEAM_STATE_DIR = previousDir;
			await host.harness.lifecycle.dispose();
		}
		const result = await readSnapshot(dir);
		assert.equal(result.available, true);
		assert.deepEqual(result.retiredThreadIds, ["thr_retired"]);
		assert.equal(JSON.stringify(result).includes(token), false);
		for (const failure of ["error", "invalid"]) {
			mode = failure;
			assert.deepEqual(await readSnapshot(dir), { available: false, agents: [], retiredThreadIds: [] });
		}
		const abort = new AbortController(); abort.abort();
		assert.deepEqual(await readSnapshot(dir, abort.signal), { available: false, agents: [], retiredThreadIds: [] });
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	}
	assert.deepEqual(await readSnapshot(dir), { available: false, agents: [], retiredThreadIds: [] });
});
