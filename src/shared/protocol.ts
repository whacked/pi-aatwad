// Wire contract between the Pi extension (client) and the local controller.
// Single source of truth: controller and extension both import from here.
// Erasable TypeScript only (runs under Node type stripping and under Pi's jiti).

export const PROTOCOL_VERSION = 1;
/** Number of applied SQL migrations (db/001, db/002, ...). */
export const SCHEMA_VERSION = 7;

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
// HTTP/1.1 + JSON over a per-user Unix domain socket (see paths.ts).
// Request headers:
//   x-team-protocol: <PROTOCOL_VERSION>      required on every request; mismatch -> 426 PROTOCOL_MISMATCH
//   authorization: Bearer <token>            operator token OR agent session token (see Auth)
//   idempotency-key: <opaque string>         required on every mutating request (POST)
// Every response body is JSON: either the result object (2xx) or ApiError (4xx/5xx).

export const HDR_PROTOCOL = "x-team-protocol";
export const HDR_IDEMPOTENCY = "idempotency-key";

export type ErrorCode =
	| "PROTOCOL_MISMATCH"
	| "UNAUTHENTICATED"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "INVALID" // schema/validation failure
	| "CONFLICT" // state-machine violation, stale topology version, cycle, etc.
	| "IDEMPOTENCY_MISMATCH" // same key reused with different payload
	| "BUDGET_EXCEEDED"
	| "HARD_CAP"
	| "STALE_SESSION" // fenced session attempt
	| "INTERNAL";

/**
 * HTTP status per error code. Clients should branch on `error.code`, not on the status
 * (several codes share 401 / 409).
 */
export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
	PROTOCOL_MISMATCH: 426,
	UNAUTHENTICATED: 401,
	STALE_SESSION: 401,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	INVALID: 400,
	CONFLICT: 409,
	IDEMPOTENCY_MISMATCH: 409,
	BUDGET_EXCEEDED: 409,
	HARD_CAP: 409,
	INTERNAL: 500,
};

/** Well-known fields of ApiError.error.details (all optional; other fields may appear). */
export interface ApiErrorDetails {
	/** FORBIDDEN (per-decision grant exceeded) / BUDGET_EXCEEDED at the reviewer: escalating may help. */
	hint?: "ESCALATE";
	/** CONFLICT on a decision by a stale reviewer: the proposal was returned (PENDING) to this reviewer. */
	new_reviewer_id?: string;
	/** HARD_CAP: violated global caps; the proposal is already REJECTED (audited). */
	violations?: string[];
	proposal_status?: ProposalStatus;
	/** BUDGET_EXCEEDED: the ancestor whose subtree envelope would be exceeded. */
	agent_id?: string;
	max_grant_slots?: number;
	max_grant_usd?: number;
	/** INVALID (schema): individual validation messages. */
	errors?: string[];
	[k: string]: unknown;
}

export interface ApiError {
	error: { code: ErrorCode; message: string; details?: ApiErrorDetails | unknown };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
// Two principal kinds:
//  * operator: the local OS user. Proven by presenting the contents of
//    <stateDir>/operator.token (0600, created by the controller on first start).
//    Operator may create runs, attach/resume roots, stop anything, read anything.
//  * agent session: bearer token minted by the controller for exactly one
//    (agent_id, session_id, generation). Obtained by
//      - POST /runs (root bootstrap, operator)            -> returns root session token
//      - POST /runs/:id/attach (operator)                 -> new session attempt for root (or any agent) token
//      - POST /enroll (one-time enrollment credential)    -> managed child session token
//    Tokens are fenced: creating a new session attempt for an agent revokes older ones (STALE_SESSION).
//    Actor identity always comes from the token, never from request bodies.
//
// Enrollment: the controller writes a one-time credential into a 0600 file and
// passes its path to the child Pi via env PI_TEAM_ENROLL_FILE (never argv).
// The child extension reads + deletes the file, then calls POST /enroll.
// Credential expires after ENROLL_TTL_MS and is single-use.

export const ENV_ENROLL_FILE = "PI_TEAM_ENROLL_FILE";
/**
 * bb launches member Pi itself, so a member cannot be given env vars. The controller writes this file into
 * the member thread's storage dir ($BB_THREAD_STORAGE) right after spawning it: {"env": {PI_TEAM_* worker vars}}.
 * The extension consumes it once, exactly like an enrollment file.
 */
export const BB_CLAIM_FILE = "pi-team-claim.json";
/** First words of the controller's member prompts. A bb member that sees one before its claim waits for it. */
export const MEMBER_BOOTSTRAP_PREFIX = "You are a managed member of a recursive agent team";
export const MEMBER_RESUME_PREFIX = "You were restarted by the team controller.";
/** Overrides the state directory (tests, demo). */
export const ENV_STATE_DIR = "PI_TEAM_STATE_DIR";
/** Set on a controller started for a client holding a session token: start only if the team state still exists. */
export const ENV_EXISTING_STATE = "PI_TEAM_EXISTING_STATE";
/** Overrides the executor used for workers: "pi" (default) or path to a node script (tests). */
export const ENV_EXECUTOR = "PI_TEAM_EXECUTOR";
export const ENROLL_TTL_MS = 10 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_LEASE_MS = 45_000;

export interface EnrollmentFile {
	version: 1;
	socket_path: string;
	run_id: string;
	agent_id: string;
	spawn_intent_id: string;
	token: string; // one-time enrollment secret
	expires_at: string; // ISO
}

// ---------------------------------------------------------------------------
// Domain enums (mirror db/*.sql)
// ---------------------------------------------------------------------------

export type RunStatus = "RUNNING" | "PAUSED" | "COMPLETED" | "FAILED" | "CANCELLED";
export type AgentStatus = "PROVISIONING" | "RUNNING" | "PAUSED" | "COMPLETED" | "FAILED" | "CANCELLED" | "RETIRED";
export type DesiredState = "RUNNING" | "PAUSED" | "RETIRED";
export type ObservedState = "STARTING" | "LIVE" | "LOST" | "STOPPED" | "FAILED";
export type SessionStatus = "REQUESTED" | "STARTING" | "LIVE" | "STOPPED" | "FAILED" | "LOST";
export type TaskStatus = "OPEN" | "ASSIGNED" | "IN_PROGRESS" | "DONE" | "BLOCKED" | "FAILED" | "CANCELLED";
export type ProposalStatus = "PENDING" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "ESCALATED";
export type Decision = "APPROVE" | "REJECT" | "AMEND" | "ESCALATE";
export type DeliveryStatus = "PENDING" | "CLAIMED" | "ACKED";
export type SpawnIntentStatus = "PENDING" | "LAUNCHING" | "LAUNCHED" | "LIVE" | "FAILED" | "CANCELLED";
export type PendingWorkPolicy = "retain" | "reassign" | "pause";
export type LifecycleAction = "pause" | "resume" | "retire" | "cancel";
export type ChildrenPolicy = "cascade" | "transfer_children_to" | "pause_subtree";

export const MESSAGE_TYPES = [
	"task.assigned",
	"task.progress",
	"task.completed",
	"question",
	"answer",
	"team.expand.request",
	"team.expand.decision",
	"agent.lifecycle",
	"system.notice",
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------
// Contracts (JSON schemas in contracts/*.schema.json are authoritative)
// ---------------------------------------------------------------------------

export interface Envelope {
	version: 1;
	message_id: string;
	run_id: string;
	type: MessageType;
	from: string;
	to: string;
	/** The sender's role, and its team's name when it is in another team (set by the controller on delivery). */
	from_role?: string;
	from_team?: string;
	correlation_id?: string;
	causation_id?: string;
	deadline?: string;
	payload: Record<string, unknown>;
}

export interface ExpansionRole {
	title: string;
	responsibility: string;
	count: number;
	capabilities: string[];
	preferred_model_id?: string;
	max_cost_usd?: number;
	max_runtime_seconds?: number;
}

export interface ExpansionProposal {
	version: 1;
	run_id: string;
	requester_id: string;
	task_id: string;
	reason: string;
	alternatives: string;
	estimated_cost_usd: number;
	max_runtime_seconds?: number;
	roles: ExpansionRole[];
}

// ---------------------------------------------------------------------------
// Config / policy
// ---------------------------------------------------------------------------

export interface ModelCatalogEntry {
	id: string; // logical catalog id, e.g. "economy-coder"
	provider: string; // pi provider name
	model: string; // pi model id (passed as --provider/--model)
	capability_tags: string[];
	tool_support: boolean;
	context_window?: number;
	cost_per_m_input_usd: number | null;
	cost_per_m_output_usd: number | null;
	latency_class?: "fast" | "medium" | "slow";
	availability: "available" | "unavailable";
}

export interface GlobalLimits {
	max_live_agents: number | null;
	max_pending_spawns: number | null;
	emergency_max_depth: number | null;
	max_run_usd: number | null;
	max_run_seconds: number;
	max_agent_seconds: number;
	allow_providers: string[];
}

/** Delegated envelope of one agent (allocations.limits_json). Ceilings. */
export interface Envelope_Limits {
	max_subtree_slots: number | null; // live descendants this agent's subtree may hold
	max_subtree_usd: number | null; // spend ceiling for the whole subtree (incl. self)
	max_session_seconds: number;
	max_grant_slots: number | null; // most slots it may approve in a single decision without escalation
	max_grant_usd: number | null; // most usd it may approve in a single decision without escalation
	allowed_providers: string[];
	allowed_capabilities: string[]; // empty = any
}

/**
 * Model catalog conventions:
 *  - The controller always adds an entry with id LEADER_MODEL_ID mirroring the root's own provider/model
 *    ("same model as leader"), and adds that provider to limits.allow_providers.
 *  - If /team init reported no provider/model, both are DEFAULT_PROVIDER ("default"): the executor must then
 *    omit --provider/--model and let Pi use its configured default.
 *  - Null costs rank as 0 (selection) and the choice is flagged `cost_estimated` in agent metadata.
 */
export const LEADER_MODEL_ID = "leader";
export const DEFAULT_PROVIDER = "default";

/** What happens to an agent whose runtime deadline expires (see RunConfig.deadline_policy). */
export type DeadlinePolicy = "BLOCKED" | "FAILED";

export type TerminalBackend = "tmux" | "rex" | "native" | "bb";
/** Multiplexer IDs of the leader's window and terminal (tmux @n/%n, or Rex window:/block: IDs). */
export interface TerminalLocation { window: string; leader: string }
/**
 * `socket` is the multiplexer server address: a tmux socket path, a Rex or bb server URL. Omitted backend means tmux.
 * `env` is what the controller needs to reach a host through its CLI (bb: BB_CLI, BB_SERVER_URL, BB_DATA_DIR);
 * only the backend's declared keys are accepted.
 */
export interface TerminalOptions { backend?: TerminalBackend; socket?: string; location?: TerminalLocation; debug?: boolean; env?: Record<string, string> }

export interface RunConfig {
	root_revival?: import("../controller/root-revival.ts").RootRevival;
	/** Human opt-out from automatic tmux panes; /team watch open enables them again. */
	terminal_disabled?: boolean;
	/** Human operator authorization to remove numeric spend, runtime and recruitment caps. */
	operator_unlimited?: boolean;
	/** Default budget (USD) this team gives a new member; added once to a team that links under it. */
	member_default_usd?: number;
	/** Human-readable team name (default: the project folder). */
	name?: string;
	/** Controller-assigned at creation: the team's agent ID stamp `<date>.<n>` and the project it counts in. */
	id_stamp?: { project: string; date: string; n: number };
	/** What happens to this team when its leader's harness exits: stop it resumably (default) or keep it running. */
	on_leader_exit?: "stop" | "keep";
	/** Interactive Pi workers hosted beside the leader in tmux or Rex. */
	terminal?: TerminalOptions;
	limits: GlobalLimits;
	models: ModelCatalogEntry[];
	root_envelope: Envelope_Limits;
	/** What happens to descendants when the root session is lost. */
	root_failure_policy: "continue" | "pause_subtree";
	workspace_root: string; // absolute; workers get dirs/worktrees under <workspace_root>/.team-worktrees/
	/**
	 * Runtime deadline handling (envelope.max_session_seconds per session attempt; role/proposal
	 * max_runtime_seconds across all attempts). Default "BLOCKED": process stopped, open tasks BLOCKED,
	 * agent PAUSED (resumable). "FAILED": process stopped, open tasks FAILED, agent FAILED, reservations released.
	 */
	deadline_policy?: DeadlinePolicy;
	/** Latest whole-team operator operation (stop/resume/remove). Absent: never stopped. */
	team_lifecycle?: TeamLifecycleState;
	/** Run-wide attention defaults; agents may override in metadata.attention. Missing fields use DEFAULT_ATTENTION. */
	attention?: Partial<AttentionPolicy>;
}

/**
 * When an agent's model gets a turn without a human prompt. Liveness heartbeats are separate and never
 * reach the model. The controller decides wakes so every harness (Pi, Claude Code) follows the same policy.
 */
export interface AttentionPolicy {
	/** wake: start a turn for new messages; next_turn: hold them for the next human-started turn. */
	on_message: "wake" | "next_turn";
	/** Group messages: wake once the oldest undelivered message is at least this old. */
	batch_seconds: number;
	/** Wake a manager whose direct reports have all been idle this long while work is open. 0 = off. */
	stall_seconds: number;
	/** Periodic status check-in, sent only when the team status changed since the last one. 0 = off. */
	tick_seconds: number;
	/** Scheduled check-in on a fixed interval, sent even when nothing changed (still only while idle). 0 = off. */
	checkin_seconds: number;
	/** Upper bound on automatic turns per rolling hour. 0 = no automatic turns. */
	max_wakes_per_hour: number;
}
export const DEFAULT_ATTENTION: AttentionPolicy = { on_message: "wake", batch_seconds: 15, stall_seconds: 180, tick_seconds: 0, checkin_seconds: 0, max_wakes_per_hour: 20 };
export type WakeReason = "message" | "stall" | "tick" | "checkin";
export interface Wake { reason: WakeReason; /** Status digest for stall/tick wakes. */ text?: string }
/** GET|POST /runs/:id/attention and /agents/:id/attention */
export interface AttentionView {
	run_id: string;
	agent_id?: string;
	/** Fields explicitly set at this level. */
	configured: Partial<AttentionPolicy>;
	effective: AttentionPolicy;
}
/** Persisted with the run; `suspended` and `pending` are controller-internal. */
export interface TeamLifecycleState {
	operation_id: string;
	kind: "stop" | "remove";
	state: "CLEANING" | "STOPPED" | "REMOVED" | "RESUMED";
	at: string;
	error?: string;
	/** Members whose desired state was RUNNING when the team was stopped. */
	suspended?: string[];
	/** Owned worker processes still to be stopped. */
	pending?: { pid: number; process_started_at: string }[];
	/** Set when this team stopped because the team it is linked under stopped or dismissed it. */
	stopped_by_run_id?: string;
	/**
	 * Why it stopped, when only the leader's absence caused it: its exit policy ran as its session
	 * ended (leader_exit), or it was paused while the leader was gone and every member idle
	 * (leader_absent). The same leader session coming back resumes such a team by itself; a stop
	 * anyone decided on (no cause) waits for an explicit resume.
	 */
	cause?: "leader_exit" | "leader_absent";
}

/** POST /agents/:id/dismiss */
export interface DismissResponse {
	agent_id: string;
	run_id: string;
	/** The link to the lead ended. */
	severed: boolean;
	/** The child's team was stopped (resumable), not just detached. */
	stopped: boolean;
	/** Teams stopped by the cascade, child first. */
	stopped_run_ids: string[];
	/** Links below that were severed instead of stopped because they are not terminatable. */
	severed_below: string[];
}

// ---------------------------------------------------------------------------
// API: request/response shapes
// ---------------------------------------------------------------------------

/** GET /health (no auth needed, protocol header still required) */
export interface HealthResponse {
	ok: true;
	package_version?: string;
	source_root?: string;
	protocol: number;
	schema: number;
	controller_id: string;
	fencing_epoch: number;
	pid: number;
	started_at: string;
	state_dir: string;
	live_workers: number;
}

/** POST /runs (operator). Explicit /team init. */
export interface CreateRunRequest {
	config?: Partial<RunConfig>; // merged over defaults
	root: { role: string; pi_session_id?: string; pi_session_path?: string; cwd: string; provider?: string; model?: string; harness?: string };
}
export interface CreateRunResponse {
	run_id: string;
	root_agent_id: string;
	session_id: string;
	token: string;
	envelope: Envelope_Limits;
}

/** GET /runs (operator) -> RunListResponse */
export interface RunListResponse {
	runs: RunSummary[];
}
export interface RunSummary {
	reports_to_run_id?: string | null;
	reporting_teams?: number;
	root_status?: AgentStatus;
	active_members?: number;
	live_members?: number;
	/** Suspended by /team stop; identities and transcripts are kept for /team resume. */
	stopped?: boolean;
	/** Team name, defaulting to the project folder. */
	name?: string;
	/** The leader's working directory (the project). */
	cwd?: string | null;
	/** The leader's model, provider/model. */
	model?: string | null;
	/** Latest recorded activity anywhere in the team. */
	last_activity_at?: string | null;
	open_tasks?: number;
	/** One line on what the team did last: the latest completed task summary or open task. */
	summary?: string | null;
	/** Nobody was ever recruited or linked under the leader. */
	empty?: boolean;
	on_leader_exit?: "stop" | "keep";
	/** The leader's session is open right now (heartbeating). */
	leader_live?: boolean;
	run_id: string;
	status: RunStatus;
	root_agent_id: string;
	created_at: string;
	topology_version: number;
	agents: number;
}

/** POST /runs/:id/attach (operator). Explicit /team resume. New session attempt; fences the old one. */
export interface AttachRequest {
	pid?: number;
	agent_id?: string; // default: run root
	/** Harness of the attaching session (default "pi"), e.g. "claude-code". */
	harness?: string;
	pi_session_id?: string;
	pi_session_path?: string;
	/** "attach" = become this agent; "fork" = create a new agent reporting to agent_id's manager (requires approval -> not in v1, returns FORBIDDEN) */
	mode?: "attach";
}
/**
 * POST /runs/:id/join (operator): an externally started session (e.g. Claude Code) becomes a NEW member
 * under manager_id (default: root) with normal governance. The controller never launches or relaunches a
 * process for it; when it leaves, the agent stays resumable via /runs/:id/attach.
 */
export interface JoinRequest {
	manager_id?: string;
	name?: string;
	responsibility?: string;
	harness: string;
	provider: string;
	model: string;
	cwd?: string;
	max_cost_usd?: number;
}
/** POST /sessions/leave (agent): end this session. The agent and its tasks remain; managers/humans decide closure. */
export interface LeaveRequest { reason?: string }
export interface LeaveResponse { agent_id: string; session_id: string; notified: string | null }
export interface AttachResponse {
	run_id: string;
	agent_id: string;
	session_id: string;
	token: string;
}

/** POST /enroll (no bearer; one-time credential in body) */
export interface EnrollRequest {
	token: string;
	agent_id: string;
	spawn_intent_id: string;
	pi_session_id?: string;
	pi_session_path?: string;
	pid: number;
	process_started_at?: string;
	/** From env PI_TEAM_LAUNCH_TOKEN; controller matches it against the launched process identity. */
	launch_token?: string;
}
export interface EnrollResponse {
	run_id: string;
	agent_id: string;
	session_id: string;
	token: string;
	parent_id: string | null;
	task_id: string | null;
}

/** POST /sessions/heartbeat (agent). Renews lease. Returns pending-work hints. */
/** What a session's host detection found (see src/terminal/hosts.ts HostDetection). */
export interface HostReport {
	host: string;
	label: string;
	backend?: string;
	leader?: string;
	sessions: boolean;
	beside: boolean;
	verified: boolean;
	candidates: { host: string; label: string; detected: boolean; usable?: boolean; reason?: string }[];
	detected_at: string;
	unavailable?: string;
}
/** POST /sessions/host (agent) sends a HostReport after detection runs (startup or refresh).
 * GET /agents/:id/host reads the latest; POST /agents/:id/host/refresh asks the session to detect again. */
export interface HostStatusResponse {
	agent_id: string;
	/** Latest report from the agent's session; null before its first report. */
	host: HostReport | null;
	reported_at: string | null;
	/** A refresh was requested and the session has not reported since. */
	refresh_requested: boolean;
}
export interface HeartbeatRequest {
	busy?: boolean;
	pi_session_id?: string;
	pi_session_path?: string;
	last_entry_id?: string;
}
export interface ModelChange { request_id: string; provider: string; model: string }
export interface HeartbeatResponse {
	/** Legacy: true when this root's messages should start turns. Superseded by `attention` + `wake`. */
	reporting_wake?: boolean;
	/** Effective message policy for this agent. */
	attention?: { on_message: AttentionPolicy["on_message"] };
	/** Present when the controller wants this (idle) agent to take a turn now. */
	wake?: Wake;
	model_change?: ModelChange;
	/** Present when someone asked this session to detect its host again. */
	host_refresh?: boolean;
	lease_until: string;
	inbox_pending: number;
	desired_state: DesiredState;
}

/** GET /me (agent) - who am I + effective org context (bounded, fresh from SQLite). */
/** GET /agents/:id/roster: one person ever linked under a lead. */
export interface RosterEntry {
	agent_id: string;
	role: string;
	/** Set when the agent leads another team that was linked under this lead. */
	run_id?: string;
	origin: "spawned" | "joined";
	terminatable: boolean;
	active: boolean;
	status: string;
	/** Lifecycle of a linked team (STOPPED after a terminating dismissal). */
	team_state?: string;
	responsibility?: string;
	/** What this member worked on: its tasks (newest first) and their results, for finding a past member suited to a new job. */
	missions: { tasks: number; recent: { title: string; status: string; result?: string }[] };
	since: string;
	ended_at: string | null;
	close_reason: string | null;
}

/** Which model summarizes a project's teams, or that the human declined summaries there. */
export type SummarizerSetting = { state: "enabled"; model: string } | { state: "declined" };
/** Per-project settings (GET/POST /projects/settings, operator). */
export interface ProjectSettings { summarizer?: SummarizerSetting }
/** A summarized window of a team's event log: (from_seq, to_seq]. */
export interface SummaryView { summary_id: string; run_id: string; from_seq: number; to_seq: number; window: string; overview: string; model: string; cost_usd: number; created_at: string }
/** Allowlisted, bounded read-only team/member/event projection. All cursors are exclusive. */
export interface TeamViewMember { agent_id: string; run_id: string; role: string; status: string; observed_state: string; source: "agent" }
export interface TeamViewEvent { seq: number; at: string; kind: string; source: "event" | "message"; detail?: string; actor?: string; task_id?: string; briefing_available?: boolean }
export interface TeamViewSummary { summary_id: string; to_seq: number; at: string; source: "model-summary"; model: string; text: string }
export interface TeamViewResponse {
	kind: "browse" | "brief" | "history";
	agent_id: string;
	member_id: string;
	run_id: string;
	role: string;
	status: string;
	as_of_seq: number;
	/** A bounded scan window may omit older sparse activity; a cursor continues backward. */
	truncated: boolean;
	members: TeamViewMember[];
	events: TeamViewEvent[];
	summaries: TeamViewSummary[];
	next_member: string | null;
	next_event: number | null;
	next_summary: number | null;
	needs_you?: { unread: number; proposals: number; messages: { from: string; type: string; preview: string }[] };
	tasks?: { task_id: string; owner_id: string; title: string; status: string }[];
	detail?: { task_id: string; title: string; briefing: string };
}
/** GET /agents/:id/brief: the state under an agent and what changed since it last looked (no model involved). */
export interface BriefResponse {
	agent_id: string;
	/** The newest event this brief reflects; mark it seen to get only later changes next time. */
	as_of_seq: number;
	/** Changes are listed after this event; null when the reader never marked a brief seen. */
	since_seq: number | null;
	members: { agent_id: string; role: string; state: string; idle_ms: number | null; linked_run_id?: string; tasks: { task_id: string; title: string; status: string; picked_up: boolean }[] }[];
	deeper_open_tasks: number;
	/** messages: unread questions and answers; other_unread: progress, completions and notices not yet delivered. */
	needs_you: { messages: { message_id: string; type: string; from: string; preview: string; at: string }[]; other_unread: number; proposals_to_review: number; stopped_linked_teams: string[] };
	changes: { seq: number; at: string; type: string; text: string }[];
	changes_omitted: number;
	progress_reports: number;
	/** The latest model-written overview of the team, when summaries are enabled for its project. */
	summary?: { summary_id: string; to_seq: number; overview: string; created_at: string; model: string };
}
/** GET /agents/:id/thread/:member: one member's messages and task events with the agent, oldest first. */
export interface MemberThread {
	agent_id: string;
	member_id: string;
	member_role: string;
	items: { at: string; from: string; kind: string; text: string; message_id?: string }[];
	/** Pass as ?before= to page further back; null when this is the start. */
	more_before: string | null;
}
export interface LinkedBrief { agent_id: string; role: string; status: AgentStatus; observed_state: ObservedState; run_id?: string; team_name?: string; project?: string }
export interface OrgContext {
	reporting?: ReportingStatus;
	run_id: string;
	agent_id: string;
	session_id: string;
	role: string;
	is_root: boolean;
	/** Your lead: the in-team manager, or for a linked team's root the agent it is linked under (run_id set). */
	/** run_id is set when the lead is in another team; bb_thread when that lead runs in a bb thread. */
	parent: { agent_id: string; role: string; run_id?: string; bb_thread?: string } | null;
	/** Direct subs: in-team reports and agents of other teams linked under you (run_id set). */
	/** Leads of linked teams carry run_id, team_name and project (their working directory) for routing. */
	children: LinkedBrief[];
	/** Live agents with the same lead, in this team or another. Messageable directly (team_send_message). */
	peers?: LinkedBrief[];
	tasks: { task_id: string; title: string; status: TaskStatus; parent_task_id: string | null }[];
	envelope: Envelope_Limits;
	budget: BudgetView;
	pending_proposals_to_review: number;
	inbox_pending: number;
	desired_state: DesiredState;
	topology_version: number;
}

export interface ReportingLink {
	id: string;
	child_run_id: string;
	child_agent_id: string;
	parent_run_id: string;
	parent_agent_id: string;
	created_at: string;
	closed_at: string | null;
	close_reason: string | null;
	/** "joined" for links between teams; "spawned" links are a team's own recruits. */
	origin?: "spawned" | "joined";
	/** Whether dismissing the child may stop its team; otherwise dismissal only severs the link. */
	terminatable?: boolean;
}
export interface ReportingStatus {
	run_id: string;
	wake_on_message: boolean;
	links: ReportingLink[];
}
export interface ReportingRequest {
	action: "connect" | "disconnect" | "dismiss" | "transfer" | "wake";
	/** Receiving leader's run ID for connect/transfer. */
	parent_run_id?: string;
	/** connect: link under this agent of another team instead of its root. */
	parent_agent_id?: string;
	/** connect, operator only: dismissing this team may stop it (default false). */
	terminatable?: boolean;
	wake_on_message?: boolean;
	reason?: string;
}

export interface TreeNode {
	pending_model?: string;
	agent_id: string;
	role: string;
	status: AgentStatus;
	desired_state: DesiredState;
	observed_state: ObservedState;
	model: string | null;
	parent_id: string | null;
	/** Set on agents of another team shown under the lead they are linked to (tree ?linked=1). */
	run_id?: string;
	/** Linked teams only: the team's name and its working directory, so a lead can tell which team does what. */
	team_name?: string;
	project?: string;
	children: TreeNode[];
}
/** GET /runs/:id/tree */
export interface TreeResponse {
	run_id: string;
	topology_version: number;
	root: TreeNode;
	history: { child_id: string; parent_id: string; valid_from: string; valid_to: string | null }[];
}

/** POST /messages (agent). Body is the envelope minus server-assigned fields. `from` is ignored/overwritten by actor. */
export interface SendMessageRequest {
	to: string;
	type: MessageType;
	payload: Record<string, unknown>;
	correlation_id?: string;
	causation_id?: string;
	deadline?: string;
}
export interface SendMessageResponse {
	message_id: string;
}

/** GET /inbox?limit=  (agent; own inbox only). Claims deliveries with a lease. */
export interface InboxResponse {
	messages: Envelope[];
}
/** POST /messages/:id/ack (agent; recipient only) -> { acked: true } */

/** POST /tasks (agent). Delegate to a direct report (or self when parent_task_id is own task). */
export interface DelegateTaskRequest {
	owner_id: string;
	title: string;
	spec?: Record<string, unknown>;
	parent_task_id?: string;
}
export interface DelegateTaskResponse {
	task_id: string;
	message_id: string;
	/** Handoff acknowledgement: the controller stored the task; the owner claims it on its next idle heartbeat. */
	handoff?: Handoff;
}
export interface Handoff { owner_id: string; owner_live: boolean; owner_busy: boolean | null; desired_state: DesiredState }
/** POST /tasks/:id/progress (agent; task owner). Sends task.progress to the owner's manager. */
export interface TaskProgressRequest {
	note: string;
}
export interface TaskProgressResponse {
	task_id: string;
	status: "IN_PROGRESS";
	message_id: string | null; // null when the owner has no manager (root)
}
/** Artifact reference. File paths (relative or file:) must stay inside the run's workspace_root; other URI schemes (git:, https:) pass. */
export interface ArtifactRef {
	kind: string;
	uri: string;
	sha256?: string;
}
/** POST /tasks/:id/complete (agent; task owner). Sends task.completed to the owner's manager. */
export interface TaskCompleteRequest {
	summary: string;
	artifacts?: ArtifactRef[];
	status?: "DONE" | "FAILED" | "BLOCKED";
}
export interface TaskCompleteResponse {
	task_id: string;
	status: "DONE" | "FAILED" | "BLOCKED";
	message_id: string | null;
	artifact_ids: string[];
}
/** POST /messages/:id/ack (agent; recipient). Duplicate acks are harmless. */
export interface AckResponse {
	acked: true;
}

/** POST /expansions (agent). Body is ExpansionProposal minus requester_id/run_id (taken from actor). */
export type CreateExpansionRequest = Omit<ExpansionProposal, "requester_id" | "run_id">;
export interface CreateExpansionResponse {
	proposal_id: string;
	status: ProposalStatus;
	/** Nearest non-terminal manager (the root reviews its own); null = operator review (no live manager). */
	reviewer_id: string | null;
}

/** POST /expansions/:id/decision (agent = current reviewer). */
export interface DecisionRequest {
	decision: Decision;
	reason: string;
	/** AMEND only: replacement roles (new revision, returns to PENDING with requester). */
	amended_roles?: ExpansionRole[];
	/** ESCALATE: optional raised grant asked from reviewer's manager. */
	expected_topology_version?: number;
}
export interface DecisionResponse {
	proposal_id: string;
	status: ProposalStatus;
	revision: number;
	spawned_agent_ids: string[]; // agents created in PROVISIONING (spawn queued) on APPROVE
	reviewer_id: string | null; // next reviewer when ESCALATED
}

/**
 * GET /proposals?scope=review|mine (agent) -> ProposalListResponse.
 * Operator: scope=all (default, optional run_id=) or scope=review (proposals escalated past the root, reviewer_id null).
 */
export interface ProposalListResponse {
	proposals: ProposalView[];
}
export interface ProposalView {
	proposal_id: string;
	requester_id: string;
	reviewer_id: string | null;
	status: ProposalStatus;
	revision: number;
	request: ExpansionProposal;
	/** "WITHDRAW" is recorded by the controller (attributed to the run root) when the requester is terminated. */
	decisions: { reviewer_id: string; decision: Decision | "WITHDRAW"; reason: string; revision: number; created_at: string }[];
}

/** POST /agents/:id/reparent (agent with authority over both scopes, or operator) */
export interface ReparentRequest {
	new_parent_id: string;
	expected_topology_version: number;
	reason: string;
	pending_work_policy: PendingWorkPolicy;
	/** default true: subtree moves with the agent. false requires children_policy. */
	move_subtree?: boolean;
	children_policy?: { kind: "transfer_children_to"; agent_id: string };
}
export interface ReparentResponse {
	agent_id: string;
	old_parent_id: string;
	new_parent_id: string;
	topology_version: number;
}

/** Operator-only whole-team stop/resume/remove and GET /runs/:id/lifecycle. */
export interface TeamLifecycleResponse {
	/** Explicit linked resume may also queue an operator-authorized absent root. */
	root_revival?: { run_id: string; agent_id: string; state: string; conversation_id: string };
	operation_id: string;
	run_id: string;
	kind: "stop" | "remove";
	state: "CLEANING" | "STOPPED" | "REMOVED" | "RESUMED";
	error?: string;
	/** See TeamLifecycleState.cause. */
	cause?: "leader_exit" | "leader_absent";
}
export interface RemoveTeamRequest {
	confirm_run_id: string;
}

/** POST /agents/:id/lifecycle (manager-in-scope or operator) */
export interface LifecycleRequest {
	action: LifecycleAction;
	reason: string;
	children_policy?: ChildrenPolicy;
	transfer_children_to?: string;
	/** Required when transfer_children_to actually moves children (optimistic topology check; CONFLICT if stale). */
	expected_topology_version?: number;
}
export interface LifecycleResponse {
	agent_id: string;
	status: AgentStatus;
	desired_state: DesiredState;
	affected_agent_ids: string[];
}

/** GET /budgets/:agent_id (self or ancestor or operator) */
export interface BudgetView {
	own_budget_usd?: number | null;
	budget_pool_id?: string;
	pool_consumed_usd?: number;
	unlimited?: boolean;
	agent_id: string;
	limits: Envelope_Limits;
	reserved_slots: number;
	reserved_usd: number;
	/** Actual spend of terminated descendants, still charged to this subtree (bounded by max_subtree_usd with reserved_usd). Optional for older controllers. */
	settled_usd?: number;
	consumed_usd: number;
	subtree_live_agents: number;
	available_slots: number | null;
	available_usd: number | null;
}

/** GET /models (agent) */
export interface ModelsResponse {
	models: (ModelCatalogEntry & { eligible: boolean; ineligible_reason?: string })[];
}

/** GET /events?run_id=&after=&limit= (scoped read; agents: own run only) -> EventsResponse */
export interface EventsResponse {
	events: EventView[];
	/** Pass as `after` to continue. */
	next_after: number;
}
export interface EventView {
	seq: number;
	id: string;
	run_id: string;
	actor_id: string | null;
	type: string;
	entity_id: string | null;
	payload: unknown;
	created_at: string;
}

/** GET /agents/:id (inspect) */
export interface InspectResponse {
	agent: TreeNode & { metadata: Record<string, unknown>; created_at: string; last_heartbeat_at: string | null };
	sessions: { session_id: string; status: SessionStatus; provider: string; model: string; pi_session_path: string | null; pi_session_id?: string | null; started_at: string | null; ended_at: string | null; pid: number | null; process_started_at?: string | null }[];
	tasks: { task_id: string; title: string; status: TaskStatus }[];
	reporting_history: { parent_id: string; valid_from: string; valid_to: string | null }[];
	budget: BudgetView;
}

/** GET /runs/:id/recovery (operator) - get_recovery_status */
export interface RecoveryStatus {
	run_id: string;
	agents: { agent_id: string; desired_state: DesiredState; observed_state: ObservedState; session_id: string | null; pid: number | null }[];
	pending_spawn_intents: { id: string; agent_id: string; status: SpawnIntentStatus }[];
	unacked_deliveries: number;
}

/** POST /controller/shutdown (operator) { force?: boolean } -> ShutdownResponse */
export interface ShutdownResponse {
	stopping: true;
}

/**
 * POST /sessions/usage (agent): report provider usage for the caller's own allocation.
 * When consumed_usd reaches the agent's own reservation, the agent is paused (desired PAUSED) and
 * a budget.exhausted event is recorded.
 */
export interface UsageReportRequest {
	cost_usd: number;
	input_tokens?: number;
	output_tokens?: number;
	model?: string;
}
export interface UsageReportResponse {
	consumed_usd: number;
	budget_exhausted: boolean;
}

/**
 * Idempotency notes: every POST needs idempotency-key. Same key + same body replays the stored
 * response (POST /sessions/heartbeat is not stored). Responses carrying a bearer `token`
 * (POST /runs, /runs/:id/attach, /enroll) are stored redacted; a replay mints a fresh token for the
 * same session and revokes the previous one.
 */
