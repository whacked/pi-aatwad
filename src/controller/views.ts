// A bounded, allowlisted read projection shared by Pi's browse/brief/history commands and future views.
// In particular, linked teams are traversed only through active reporting edges; their event log is
// never exposed via the generic /events endpoint.
import type { Ctx, Principal } from "./context.ts";
import type { TeamViewResponse, TeamViewEvent, TeamViewMember } from "../shared/protocol.ts";
import { all, get, parseJson } from "./db.ts";
import { fail } from "./errors.ts";
import { getAgent, getRun, inLinkedSubtree } from "./queries.ts";
import { headSeq } from "./history.ts";

const MAX_PAGE = 25;
const MAX_TEXT = 240;
const EVENT_WINDOW = 2_000;
const SUMMARY_WINDOW = 100;
function integer(value: string | null, fallback: number): number {
	if (value === null) return fallback;
	if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) fail("INVALID", "invalid view cursor or limit");
	return Number(value);
}
function page(q: URLSearchParams): number {
	return Math.min(Math.max(integer(q.get("limit"), 10), 1), MAX_PAGE);
}
function clipped(value: unknown, max = MAX_TEXT): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").slice(0, max) : "";
}
function eventView(row: Record<string, unknown>): TeamViewEvent {
	const payload = parseJson<Record<string, unknown>>(row.payload_json as string, {});
	// Explicitly select public display fields. Never forward payload_json or arbitrary metadata.
	const detail = clipped(payload.headline ?? payload.summary ?? payload.note ?? payload.text ?? payload.title);
	return { seq: Number(row.seq), at: String(row.created_at), kind: String(row.type), source: "event", ...(detail ? { detail } : {}),
		...(row.type === "task.completed" ? { task_id: String(row.entity_id), briefing_available: !!payload.briefing } : {}) };
}

function directLinkedRoot(db: Ctx["db"], leadId: string, parentRun: string, childId: string): boolean {
	const edge = get(db, `SELECT e.parent_id FROM reporting_edges e JOIN runs child ON child.id = e.run_id
		WHERE e.child_id = ? AND e.parent_run_id = ? AND e.valid_to IS NULL AND child.root_agent_id = ?`, childId, parentRun, childId);
	return !!edge && String(getAgent(db, String(edge.parent_id)).run_id) === parentRun && inLinkedSubtree(db, leadId, String(edge.parent_id));
}

/** GET /agents/:id/view?kind=browse|brief|history: side-effect-free, scoped read projection. */
export function teamView(ctx: Ctx, p: Principal, agentId: string, q: URLSearchParams): TeamViewResponse {
	const db = ctx.db;
	const owner = getAgent(db, agentId);
	if (p.kind !== "operator" && (owner.run_id === p.run_id
		? !inLinkedSubtree(db, p.actor_id, agentId)
		: !directLinkedRoot(db, p.actor_id, p.run_id, agentId))) fail("FORBIDDEN", "view is outside your linked subtree");
	const kind = q.get("kind") ?? "browse";
	if (kind !== "browse" && kind !== "brief" && kind !== "history") fail("INVALID", "invalid view kind");
	const size = page(q);
	const targetId = q.get("member") ?? agentId;
	// A supervisor sees a linked team root, never that root's own reports by drilling
	// through a different view URL. Explicitly re-authorize the requested member.
	if (p.kind !== "operator" && owner.run_id !== p.run_id && targetId !== agentId)
		fail("FORBIDDEN", "linked team internals are outside your view");
	const target = getAgent(db, targetId);
	if (target.run_id === owner.run_id ? !inLinkedSubtree(db, agentId, targetId)
		: !directLinkedRoot(db, agentId, String(owner.run_id), targetId)) fail("FORBIDDEN", "member is outside this view");
	// Only the selected member's run is read. A linked parent's brief never combines raw events
	// from another run: drill into the linked root to authorize and page that run explicitly.
	const runId = String(target.run_id);
	const canSeeRunSummary = p.kind === "operator" || (p.run_id === runId && p.actor_id === getRun(db, runId).root_agent_id);
	const detailId = q.get("detail");
	if (detailId && (kind !== "history" || targetId === agentId || detailId.length > 128)) fail("INVALID", "task detail requires a member history and valid task ID");
	if (detailId && target.run_id !== owner.run_id) fail("FORBIDDEN", "linked team task detail is outside this view");
	const result: TeamViewResponse = {
		kind, agent_id: agentId, member_id: targetId, run_id: runId,
		role: String(target.role), status: String(target.status), as_of_seq: headSeq(db), truncated: false,
		members: [], events: [], summaries: [], next_member: null, next_event: null, next_summary: null,
	};
	if (detailId) {
		const task = get(db, "SELECT title, result_json FROM tasks WHERE id = ? AND owner_id = ? AND run_id = ? AND status IN ('DONE','FAILED','BLOCKED')", detailId, targetId, runId);
		if (!task) fail("NOT_FOUND", "completed task for this member not found");
		const briefing = parseJson<{ briefing?: string }>(task.result_json, {}).briefing;
		if (!briefing) fail("NOT_FOUND", "no briefing was recorded for this task");
		result.detail = { task_id: detailId, title: clipped(task.title), briefing: briefing.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").slice(0, 20_000) };
		return result;
	}
	// Cross-team read is a linked-root identity, not access to that team's
	// unread messages, worker tasks, summaries or activity log.
	if (p.kind !== "operator" && target.run_id !== p.run_id) return result;
	if (kind === "history" && !q.has("member")) {
		// Model summaries are run-wide. A worker's subtree view must not reveal
		// the model's discussion of siblings or ancestors in that run.
		if (!canSeeRunSummary) return result;
		const before = integer(q.get("before_seq"), Number.MAX_SAFE_INTEGER);
		const search = q.get("q") ?? "";
		if (search.length > 120) fail("INVALID", "summary search is too long");
		const words = search.trim().split(/\s+/).filter(Boolean).slice(0, 8);
		const clauses = words.map(() => "(overview_text LIKE ? ESCAPE '\\' OR window_text LIKE ? ESCAPE '\\')");
		const matches = words.flatMap((word) => { const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; return [like, like]; });
		const rows = all(db, `SELECT id, to_seq, overview_text, model, created_at FROM
			(SELECT id, to_seq, overview_text, window_text, model, created_at FROM summaries WHERE run_id = ? AND to_seq < ? ORDER BY to_seq DESC LIMIT ?)
			WHERE 1 = 1 ${clauses.length ? `AND ${clauses.join(" AND ")}` : ""} ORDER BY to_seq DESC LIMIT ?`, runId, before, SUMMARY_WINDOW, ...matches, size + 1);
		const windowEnd = get(db, "SELECT to_seq FROM summaries WHERE run_id = ? AND to_seq < ? ORDER BY to_seq DESC LIMIT 1 OFFSET ?", runId, before, SUMMARY_WINDOW - 1);
		result.truncated = !!windowEnd && !!get(db, "SELECT to_seq FROM summaries WHERE run_id = ? AND to_seq < ? ORDER BY to_seq DESC LIMIT 1", runId, Number(windowEnd.to_seq));
		result.summaries = rows.slice(0, size).map((r) => ({ summary_id: String(r.id), to_seq: Number(r.to_seq), at: String(r.created_at), source: "model-summary" as const, model: String(r.model), text: clipped(r.overview_text, 1_200) }));
		if (rows.length > size) result.next_summary = result.summaries.at(-1)!.to_seq;
		else if (result.truncated) result.next_summary = Number(windowEnd!.to_seq) + 1; // include window boundary on next page
		return result;
	}
	if ((kind === "browse" || kind === "brief") && target.run_id === owner.run_id && (p.kind === "operator" || p.run_id === owner.run_id)) {
		const after = q.get("after_member") ?? "";
		if (after.length > 128) fail("INVALID", "invalid member cursor");
		const children = all(db, `SELECT e.child_id FROM reporting_edges e JOIN agents child ON child.id = e.child_id
			WHERE e.parent_id = ? AND e.valid_to IS NULL AND e.child_id > ?
			AND (child.run_id = ? OR child.id = (SELECT root_agent_id FROM runs WHERE id = child.run_id))
			ORDER BY e.child_id LIMIT ?`, targetId, after, owner.run_id, size + 1).map((r) => String(r.child_id));
		result.members = children.slice(0, size).map((id): TeamViewMember => {
			const child = getAgent(db, id);
			return { agent_id: id, run_id: String(child.run_id), role: String(child.role), status: String(child.status), observed_state: String(child.observed_state), source: "agent" };
		});
		if (children.length > size) result.next_member = result.members.at(-1)!.agent_id;
	}
	if (kind === "history" && targetId !== agentId) {
		const before = Math.min(integer(q.get("before_seq"), result.as_of_seq + 1), result.as_of_seq + 1);
		const floor = Math.max(0, before - EVENT_WINDOW);
		result.truncated = floor > 0;
		const beforeAt = q.get("before");
		if (beforeAt && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(beforeAt) || !Number.isFinite(Date.parse(beforeAt)))) fail("INVALID", "invalid history time");
		const rows = all(db, `SELECT e.seq, e.created_at, e.type, e.entity_id, e.payload_json, e.actor_id, m.type AS message_type, m.payload_json AS message_payload
			FROM events e LEFT JOIN messages m ON e.type = 'message.sent' AND m.id = e.entity_id
			WHERE e.run_id IN (?, ?) AND e.seq < ? AND e.seq >= ? ${beforeAt ? "AND e.created_at < ?" : ""}
			AND ((e.type = 'message.sent' AND ((m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?)))
			OR (e.run_id = ? AND e.type IN ('task.assigned','task.progress','task.completed') AND e.entity_id IN (SELECT id FROM tasks WHERE owner_id = ?)))
			ORDER BY e.seq DESC LIMIT ?`, String(owner.run_id), runId, before, floor, ...(beforeAt ? [beforeAt] : []), agentId, targetId, targetId, agentId, runId, targetId, size + 1);
		result.events = rows.slice(0, size).map((r): TeamViewEvent => {
			if (r.message_type) {
				const pl = parseJson<Record<string, unknown>>(r.message_payload, {});
				return { seq: Number(r.seq), at: String(r.created_at), kind: String(r.message_type), source: "message", detail: clipped(pl.text ?? pl.headline ?? pl.note ?? pl.summary), actor: String(r.actor_id) };
			}
			return eventView(r);
		});
		if (rows.length > size) result.next_event = result.events.at(-1)!.seq;
		else if (floor > 0) result.next_event = floor + 1; // include window boundary on next page
		return result;
	}
	const before = Math.min(integer(q.get("before_seq"), result.as_of_seq + 1), result.as_of_seq + 1);
	const floor = Math.max(0, before - EVENT_WINDOW);
	result.truncated = floor > 0;
	const rows = all(db, `SELECT e.seq, e.created_at, e.type, e.entity_id, e.payload_json FROM events e
		WHERE e.run_id = ? AND e.seq < ? AND e.seq >= ? AND e.type IN ('task.assigned','task.progress','task.completed','agent.created','agent.terminated','run.stopped','run.resumed','budget.exhausted')
		AND (e.actor_id = ? OR e.entity_id = ? OR e.entity_id IN (SELECT t.id FROM tasks t WHERE t.owner_id = ?)
			OR (e.type LIKE 'run.%' AND ? = (SELECT root_agent_id FROM runs WHERE id = ?))
			${kind === "brief" ? "OR e.entity_id IN (SELECT t.id FROM tasks t JOIN reporting_edges r ON r.child_id = t.owner_id WHERE r.parent_id = ? AND r.parent_run_id IS NULL AND r.valid_to IS NULL)" : ""})
		ORDER BY e.seq DESC LIMIT ?`, runId, before, floor, targetId, targetId, targetId, targetId, runId, ...(kind === "brief" ? [targetId] : []), size + 1);
	result.events = rows.slice(0, size).map(eventView);
	if (rows.length > size) result.next_event = result.events.at(-1)!.seq;
	else if (floor > 0) result.next_event = floor + 1; // include window boundary on next page
	if (kind === "brief") {
		const unreadMessages = all(db, `SELECT m.sender_id, m.type, m.payload_json FROM deliveries d JOIN messages m ON m.id = d.message_id
			WHERE d.recipient_id = ? AND d.status <> 'ACKED' AND m.type IN ('question','answer') ORDER BY m.created_at DESC LIMIT 5`, targetId);
		result.needs_you = {
			unread: Number(get(db, "SELECT COUNT(*) AS n FROM (SELECT 1 FROM deliveries WHERE recipient_id = ? AND status <> 'ACKED' LIMIT 1001)", targetId)!.n),
			proposals: Number(get(db, "SELECT COUNT(*) AS n FROM (SELECT 1 FROM proposals WHERE reviewer_id = ? AND status IN ('PENDING','UNDER_REVIEW','ESCALATED') LIMIT 1001)", targetId)!.n),
			messages: unreadMessages.map((m) => ({ from: String(m.sender_id), type: String(m.type), preview: clipped(parseJson<Record<string, unknown>>(m.payload_json, {}).text, 140) })),
		};
		result.tasks = all(db, `SELECT t.id, t.owner_id, t.title, t.status FROM tasks t JOIN reporting_edges r ON r.child_id = t.owner_id
			WHERE r.parent_id = ? AND r.parent_run_id IS NULL AND r.valid_to IS NULL AND t.status IN ('OPEN','ASSIGNED','IN_PROGRESS','BLOCKED')
			ORDER BY t.updated_at DESC LIMIT 25`, targetId).map((t) => ({ task_id: String(t.id), owner_id: String(t.owner_id), title: clipped(t.title), status: String(t.status) }));
		const summary = canSeeRunSummary ? get(db, "SELECT id, to_seq, overview_text, model, created_at FROM summaries WHERE run_id = ? ORDER BY to_seq DESC LIMIT 1", runId) : null;
		if (summary) result.summaries = [{ summary_id: String(summary.id), to_seq: Number(summary.to_seq), at: String(summary.created_at), source: "model-summary", model: String(summary.model), text: clipped(summary.overview_text, 1_200) }];
	}
	return result;
}
