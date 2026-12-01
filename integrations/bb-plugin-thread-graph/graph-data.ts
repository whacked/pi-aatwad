// Browser-safe contract and merge logic. Never import the controller client here.
import type { StandardSchemaV1 } from "@get-bb/plugin-sdk";
import type { GraphThread } from "./layout.js";

export interface TeamAgent {
	id: string;
	parentId: string | null;
	threadId: string | null;
	label: string;
	status: string;
}
export interface TeamSnapshot { available: boolean; agents: TeamAgent[]; retiredThreadIds: string[] }
export function parseRetiredThreadIds(value: unknown): string[] {
	if (!record(value)) throw new Error("Invalid graph");
	// Older controllers have no retirement projection.
	if (value.retiredThreadIds === undefined) return [];
	if (!Array.isArray(value.retiredThreadIds) || !value.retiredThreadIds.every((id) => typeof id === "string")) throw new Error("Invalid retired threads");
	return [...value.retiredThreadIds];
}
/** A saved bb thread is history, not evidence of a live team agent or Pi process. */
export function retiredThreadIds(snapshot: TeamSnapshot): Set<string> {
	const retired = new Set(snapshot.retiredThreadIds);
	for (const agent of snapshot.agents) if (agent.threadId) retired.delete(agent.threadId);
	return retired;
}
/** Graph-only omission: never mutate bb threads or their persisted associations. */
export function omitRetiredThreads<T extends { id: string }>(threads: readonly T[], snapshot: TeamSnapshot): T[] {
	const retired = retiredThreadIds(snapshot);
	return threads.filter((thread) => !retired.has(thread.id));
}
export function threadTooltip(title: string, historical: boolean): string {
	return `${title}\n${historical ? "Former team agent’s saved bb thread. Opening history does not restore its former team authority. Do not submit work here as a substitute for resuming the current agent." : "Open saved bb chat; opening a chat is not proof that its Pi process is running."}\nClick to open · ⌘/Ctrl-click to open in a split`;
}
function record(v: unknown): v is Record<string, unknown> { return !!v && typeof v === "object" && !Array.isArray(v); }
export function parseAgents(value: unknown): TeamAgent[] {
	if (!record(value) || !Array.isArray(value.agents)) throw new Error("Invalid graph");
	return value.agents.map((a: unknown) => {
		if (!record(a) || typeof a.id !== "string" || typeof a.label !== "string" || typeof a.status !== "string"
			|| !(a.parentId === null || typeof a.parentId === "string")
			|| !(a.threadId === null || typeof a.threadId === "string")) throw new Error("Invalid agent");
		// Explicit projection also strips unexpected fields from older/newer controllers.
		return { id: a.id, parentId: a.parentId, threadId: a.threadId, label: a.label, status: a.status };
	});
}
const input: StandardSchemaV1<null, null> = {
	"~standard": { version: 1, vendor: "thread-graph", validate: (v) => v === null ? { value: null } : { issues: [{ message: "Expected null" }] } },
};
const output: StandardSchemaV1<TeamSnapshot, TeamSnapshot> = {
	"~standard": { version: 1, vendor: "thread-graph", validate: (v) => {
		try {
			if (!record(v) || typeof v.available !== "boolean") throw new Error();
			return { value: { available: v.available, agents: parseAgents(v), retiredThreadIds: parseRetiredThreadIds(v) } };
		} catch { return { issues: [{ message: "Invalid graph snapshot" }] }; }
	} },
};
export const graphRpc = { snapshot: { input, output } };

export interface TeamGraphNode extends GraphThread { agent: TeamAgent }
/** Add only threadless descendants of visible bb threads. Never resurrect hidden/archived threads,
 * duplicate a known thread (even one outside the view), or infer bb project IDs from cwd. */
export function linkedAgentNodes(visibleThreadIds: readonly string[], agents: readonly TeamAgent[]): TeamGraphNode[] {
	const visible = new Set(visibleThreadIds);
	const byId = new Map(agents.map((a) => [a.id, a]));
	const resolved = new Map<string, string | null>();
	const visiting = new Set<string>();
	const nodes: TeamGraphNode[] = [];
	function resolve(id: string): string | null {
		if (resolved.has(id)) return resolved.get(id)!;
		const a = byId.get(id);
		if (!a || visiting.has(id)) return null;
		if (a.threadId) return visible.has(a.threadId) ? a.threadId : null;
		visiting.add(id);
		const parent = a.parentId ? resolve(a.parentId) : null;
		visiting.delete(id);
		const nodeId = "team-agent:" + id;
		if (!parent || visible.has(nodeId)) { resolved.set(id, null); return null; }
		resolved.set(id, nodeId);
		nodes.push({ id: nodeId, title: a.label, parentThreadId: parent, createdAt: 0, updatedAt: 0, agent: a });
		return nodeId;
	}
	for (const a of byId.values()) resolve(a.id);
	return nodes;
}
/** Fill the gap when a bb-backed descendant reports to a synthetic node. Other bb links win.
 * Reject cycles caused by stale host reports or bb parent links. */
export function withAgentParents(threads: readonly GraphThread[], nodes: readonly TeamGraphNode[], agents: readonly TeamAgent[]): GraphThread[] {
	const result = [...threads.map((t) => ({ ...t })), ...nodes];
	const byId = new Map(result.map((n) => [n.id, n]));
	const synthetic = new Map(nodes.map((n) => [n.agent.id, n.id]));
	for (const a of agents) {
		const child = a.threadId ? byId.get(a.threadId) : undefined;
		const parent = a.parentId ? synthetic.get(a.parentId) : undefined;
		if (!child || !parent) continue;
		let ancestor: string | null = parent;
		const seen = new Set([child.id]);
		while (ancestor && !seen.has(ancestor)) {
			seen.add(ancestor);
			ancestor = byId.get(ancestor)?.parentThreadId ?? null;
		}
		if (!ancestor) child.parentThreadId = parent;
	}
	return result;
}

export function agentTooltip(agent: TeamAgent): string {
	return `${agent.label} · controller status: ${agent.status} (not a live-process check)\nController agent: ${agent.id}\nNo bb thread is reported for this agent. Open it in its own terminal or harness; this node cannot be opened in bb. Its presence here tracks team membership, not pane visibility. A similarly named saved bb chat may belong to a former agent.`;
}
