// A distinct, read-only bearer for a single locally selected team. It never authenticates
// an ordinary agent/operator route and is never returned by a browser-facing plugin RPC.
import type { Ctx, Principal } from "./context.ts";
import type { DB } from "./db.ts";
import { get, nowIso, run } from "./db.ts";
import { hashToken, mintSecret } from "./auth.ts";
import { fail } from "./errors.ts";
import { getAgent, getRun, runConfig } from "./queries.ts";
import { isRemoved } from "./team-lifecycle.ts";
import { teamView } from "./views.ts";

const LIFETIME_MS = 60 * 60 * 1000;
export interface ReadCapability { runId: string; rootAgentId: string }

function incomingLink(db: DB, rootAgentId: string): string | null {
	return (get(db, "SELECT id FROM reporting_edges WHERE child_id = ? AND parent_run_id IS NOT NULL AND valid_to IS NULL", rootAgentId)?.id as string | undefined) ?? null;
}

/** Operator-only enrollment, not a general operator-backed detail read. Never store the secret in idempotency. */
export function mintReadCapability(ctx: Ctx, p: Principal, runId: string): { run_id: string; token: string; expires_at: string } {
	if (p.kind !== "operator") fail("FORBIDDEN", "only the local operator may select a team for the browser");
	const row = getRun(ctx.db, runId);
	if (isRemoved(runConfig(ctx.db, runId))) fail("NOT_FOUND", `team ${runId} was permanently removed`);
	const token = mintSecret("ptr");
	const expires = new Date(Date.now() + LIFETIME_MS).toISOString();
	run(ctx.db, "INSERT INTO team_read_capabilities(token_hash, run_id, incoming_link_id, created_at, expires_at) VALUES (?,?,?,?,?)",
		hashToken(token), runId, incomingLink(ctx.db, String(row.root_agent_id)), nowIso(), expires);
	return { run_id: runId, token, expires_at: expires };
}

/** Called only by the dedicated read-capability route, never by resolvePrincipal. */
export function resolveReadCapability(db: DB, authorization: string | undefined, runId: string): ReadCapability {
	const token = /^Bearer\s+(ptr_[A-Za-z0-9_-]+)\s*$/i.exec(authorization ?? "")?.[1];
	if (!token) fail("UNAUTHENTICATED", "read-only team capability required");
	const row = get(db, "SELECT run_id, incoming_link_id, expires_at, revoked_at FROM team_read_capabilities WHERE token_hash = ?", hashToken(token));
	if (!row || row.revoked_at || row.run_id !== runId || String(row.expires_at) <= nowIso()) fail("FORBIDDEN", "team capability unavailable or expired");
	const selected = getRun(db, runId);
	if (isRemoved(runConfig(db, runId)) || incomingLink(db, String(selected.root_agent_id)) !== row.incoming_link_id)
		fail("FORBIDDEN", "team capability scope changed");
	return { runId, rootAgentId: String(selected.root_agent_id) };
}

/** Allow only the selected run's own members or the roots of teams directly linked under them.
 * Generic inLinkedSubtree deliberately allows deeper descendants; a viewer may not inherit those. */
export function readCapabilityView(ctx: Ctx, cap: ReadCapability, q: URLSearchParams) {
	const memberId = q.get("member") ?? cap.rootAgentId;
	const member = getAgent(ctx.db, memberId);
	if (member.run_id !== cap.runId) {
		const linked = get(ctx.db, `SELECT 1 FROM reporting_edges edge JOIN runs child ON child.id = edge.run_id
			JOIN agents parent ON parent.id = edge.parent_id
			WHERE edge.child_id = ? AND edge.valid_to IS NULL AND edge.parent_run_id = ?
			AND child.root_agent_id = ? AND parent.run_id = ?`, memberId, cap.runId, memberId, cap.runId);
		if (!linked) fail("FORBIDDEN", "member is outside the selected team scope");
	}
	// An operator principal is confined to this already checked projection, never exposed to a
	// capability elsewhere. For a linked child, hide its own direct reports (another team's internals).
	const response = teamView(ctx, { kind: "operator", actor_id: "operator" }, cap.rootAgentId, q);
	if (member.run_id !== cap.runId) {
		// Linked-root status is visible, not the child run's team history or work.
		response.members = [];
		response.events = [];
		response.summaries = [];
		response.tasks = [];
		delete response.needs_you;
	}
	return response;
}
