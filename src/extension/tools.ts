import { handoff, revivalPresentation } from "./root-revival.ts";
import type { SavedRoot } from "../shared/root-session.ts";
import { probeIdentity, processStartTime } from "../executor/proc.ts";
import { openTerminals, autoOpenTerminals } from "./terminals.ts";
import { terminalView } from "../terminal/view.ts";
import { currentHost, describeHost } from "../terminal/hosts.ts";
import { availableModels, resolveAvailableModel } from "./models.ts";
// Organization tools. Identical set for every agent; the controller authorizes each action.
// No tool accepts the caller's own identity: actor = the session credential held by the extension.
import { Type } from "typebox";
import type { TSchema } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MESSAGE_TYPES } from "../shared/protocol.ts";
import type { CreateExpansionRequest, DecisionRequest, ExpansionRole, MessageType, TerminalBackend, TerminalLocation } from "../shared/protocol.ts";
import type { TeamRuntime } from "./runtime.ts";
import { TOOL_NAMES } from "./names.ts";
import type { ToolName } from "./names.ts";
import { formatBrief, formatRoster, formatSummaries, formatThread, formatBudget, formatInbox, formatProposal, formatTree } from "./format.ts";

export { TOOL_NAMES };

/** Provider-friendly string enum ({type:"string", enum}) instead of anyOf-of-literals. */
function StringEnum<T extends readonly string[]>(values: T, opts: { description?: string } = {}) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...opts });
}

const FreeObject = (description: string) => Type.Record(Type.String(), Type.Unknown(), { description });

const RoleSchema = Type.Object({
	title: Type.String({ description: "Role title, e.g. 'test writer'" }),
	responsibility: Type.String({ description: "What this role is responsible for" }),
	count: Type.Integer({ minimum: 1, description: "How many agents of this role" }),
	capabilities: Type.Array(Type.String(), { description: "Capability tags required (see team_get_models)" }),
	preferred_model_id: Type.Optional(Type.String({ description: "Catalog model id from team_get_models" })),
	max_cost_usd: Type.Optional(Type.Number({ minimum: 0, description: "Spend ceiling in USD, only when the human asked for one; omitted shares the leader's budget pool" })),
	max_runtime_seconds: Type.Optional(Type.Integer({ minimum: 1, description: "Only when the human asked for a time limit; omit otherwise" })),
});

const PROPOSAL_WARNING =
	"IMPORTANT: an expansion proposal is only a REQUEST. It does not guarantee approval, may be rejected, amended or escalated by your manager, " +
	"and no agent exists until it is approved and the controller provisions it. Keep working on your task meanwhile and do not assume new agents will appear.";

function text(s: string, details?: unknown) {
	return { content: [{ type: "text" as const, text: s }], details };
}
export { handoffText } from "../shared/attention-format.ts";
import { handoffText } from "../shared/attention-format.ts";

function json(label: string, v: unknown) {
	return text(`${label}\n${JSON.stringify(v, null, 2)}`, v);
}

export function registerTools(pi: ExtensionAPI, rt: TeamRuntime): void {
	/** Stable per tool call, so Pi-level retries of the same call are deduplicated by the controller. */
	const agent = (ref: string) => rt.client.resolveAgent(ref, rt.identity?.run_id);
	/** The run of a team linked directly under this session, when target is that team's linked agent. */
	const linkedTeamOf = async (target: string): Promise<string | undefined> => {
		const me = await rt.client.me().catch(() => undefined);
		return me?.children.find((c) => c.agent_id === target)?.run_id;
	};
	const key = (tool: string, toolCallId: string) => `tool:${rt.identity?.agent_id ?? "?"}:${tool}:${toolCallId}`;

	const reg = <P extends TSchema>(
		name: ToolName,
		label: string,
		description: string,
		parameters: P,
		run: (params: any, toolCallId: string, ctx: ExtensionContext) => Promise<{ content: { type: "text"; text: string }[]; details: unknown }>,
		snippet?: string,
	) => {
		pi.registerTool({
			name,
			label,
			description,
			promptSnippet: snippet,
			parameters,
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				rt.ctx = ctx;
				return rt.agentCall(() => run(params, toolCallId, ctx));
			},
		});
	};

	reg("team_root_revival", "Team: root revival", "Inspect root launch permission or revive an absent directly supervised root on its exact saved Pi conversation. Never grants permission: the human must run /team revival on in that root first. Use status before revive; live or unknown writers are refused.", Type.Object({ action: StringEnum(["status", "revive"] as const), run_id: Type.String() }), async (p, call, ctx) => {
		return json("Root revival", p.action === "revive"
			? await rt.client.post(`/runs/${encodeURIComponent(p.run_id)}/root-revive`, await revivalPresentation(rt, ctx), { idempotencyKey: key("team_root_revival", call) })
			: await rt.client.get(`/runs/${encodeURIComponent(p.run_id)}/root-revival`));
	});
	reg("team_root_sleep", "Team: interaction needed", "Revived root only: durably sleep when human interaction is required, stop this execution and return the exact shell-quoted manual resume command. No automatic retry. Do not use for ordinary task completion.", Type.Object({ reason: Type.String() }), async (p, call, ctx) => {
		const result = await rt.client.post<{ saved: SavedRoot }>(`/runs/${encodeURIComponent(rt.identity!.run_id)}/root-sleep`, { reason: p.reason }, { idempotencyKey: key("team_root_sleep", call) });
		rt.rootSleeping = true;
		ctx.shutdown();
		return { ...text(`Interaction needed: ${p.reason}\nResume manually: ${handoff(result.saved)}`, result), terminate: true };
	});

	reg(
		"team_host",
		"Team: terminal host",
		"Show which host this Pi runs in and where member terminals go: hosts are tried richest first (bb, Rex, tmux, then the built-in session host, then detached workers); each candidate lists whether its environment markers were found and why it was skipped. refresh=true detects again, e.g. after the user moved Pi into tmux or Rex.",
		Type.Object({ refresh: Type.Optional(Type.Boolean()) }),
		async (p) => {
			const d = p.refresh ? await rt.detectHost() : currentHost();
			return json(describeHost(d), d);
		},
	);

	reg(
		"team_reporting",
		"Team: reporting relationships",
		"Root only: manage links between teams. Linking your team under another team's leader (parent_run_id) or any of its agents (parent_agent_id) makes that agent your lead: it can assign you tasks, message you and dismiss you (dismissal only detaches unless the human made the link terminatable). status lists links (history optionally includes closed links). connect links your team under the target. disconnect ends your own reporting-parent link. transfer moves all leaders reporting to you to another leader, with reference history, while retaining your own parent link. dismiss ends all reporting links attached to you; every team and session keeps running. Use team_close_member or the human /team stop command to stop team members. wake is a legacy toggle for your root's on_message attention policy; prefer team_set_attention. Closing a session keeps links and queues reports. Use team_send_message with linked root IDs for initial reports, meaningful progress and follow-up questions. Avoid acknowledgement loops. A lead directs only the agent linked directly under it; recruitment, approvals and budgets stay with each team. Use team_close_member to dismiss a team linked under you.",
		Type.Object({
			action: StringEnum(["status", "connect", "disconnect", "dismiss", "transfer", "wake"] as const),
			parent_run_id: Type.Optional(Type.String()),
			parent_agent_id: Type.Optional(Type.String({ description: "connect: link under this agent of the other team instead of its leader" })),
			wake_on_message: Type.Optional(Type.Boolean()),
			reason: Type.Optional(Type.String()),
			history: Type.Optional(Type.Boolean()),
		}),
		async (p, id) => {
			const runId = rt.identity!.run_id;
			const { history, ...request } = p;

			const result = p.action === "status" ? await rt.client.reporting(runId, history) : await rt.client.setReporting(runId, request, { idempotencyKey: key("team_reporting", id) });
			if (p.action !== "status") await rt.syncBbLink?.();

			return json("Team reporting", result);
		},
	);

	reg(
		"team_set_attention",
		"Team: attention policy",
		"View or change when an idle agent's model gets a turn without a human prompt. scope=team sets team defaults (root only); scope=agent sets one agent (yourself or someone you manage). on_message: wake starts a turn for new messages after batch_seconds; next_turn holds them until the next human turn. stall_seconds wakes a manager whose reports are all idle with open work (0 = off). tick_seconds sends a periodic status check-in only when status changed (0 = off). checkin_seconds wakes you on a fixed schedule even when nothing changed, for scheduled status rounds (0 = off). max_wakes_per_hour caps automatic turns. Omit every field to view. Change only when the human asks.",
		Type.Object({
			scope: Type.Optional(StringEnum(["team", "agent"] as const, { description: "Default agent (yourself unless agent_id is given)" })),
			agent_id: Type.Optional(Type.String()),
			on_message: Type.Optional(StringEnum(["wake", "next_turn"] as const)),
			batch_seconds: Type.Optional(Type.Integer({ minimum: 0 })),
			stall_seconds: Type.Optional(Type.Integer({ minimum: 0 })),
			tick_seconds: Type.Optional(Type.Integer({ minimum: 0 })),
			checkin_seconds: Type.Optional(Type.Integer({ minimum: 0 })),
			max_wakes_per_hour: Type.Optional(Type.Integer({ minimum: 0 })),
			reset: Type.Optional(Type.Boolean({ description: "Clear settings at this level first (inherit again)" })),
		}),
		async (p, id) => {
			const me = rt.identity!;
			const target = p.scope === "team" ? { run_id: me.run_id } : { agent_id: p.agent_id ? await agent(p.agent_id) : me.agent_id };
			const { scope: _s, agent_id: _a, ...patch } = p;
			const r = Object.keys(patch).length ? await rt.client.setAttention(target, patch, { idempotencyKey: key("team_set_attention", id) }) : await rt.client.attention(target);
			return json("Attention policy", r);
		},
		"View or change automatic turn (wake) policy",
	);

	reg(
		"team_send_message",
		"Team: send message",
		"Send a typed, durable message to another agent in your team organization : your manager, a teammate (same manager), or anyone in your own subtree. " +
			"The sender is always you (taken from your session credential). Use type 'question'/'answer' for conversation, 'task.progress' for updates. " +
			"Leaders joined by a reporting relationship can also exchange question, answer and task.progress messages across teams using exact agent IDs from team_reporting. For new agents use team_request_expansion instead.",
		Type.Object({
			to: Type.String({ description: "Recipient name or agent_id (or 'controller')" }),
			type: StringEnum(MESSAGE_TYPES, { description: "Message type: task.progress is a status report to your lead; use question or system.notice for instructions. To hand out work, use team_delegate_task." }),
			text: Type.Optional(Type.String({ description: "Plain-text body (stored as payload.text)" })),
			payload: Type.Optional(FreeObject("Structured payload; merged with text")),
			correlation_id: Type.Optional(Type.String()),
			causation_id: Type.Optional(Type.String()),
			deadline: Type.Optional(Type.String({ description: "ISO timestamp" })),
		}),
		async (p, id) => {
			const payload: Record<string, unknown> = { ...(p.payload ?? {}) };
			if (p.text !== undefined) payload.text = p.text;
			const r = await rt.client.sendMessage(
				{ to: await agent(p.to), type: p.type as MessageType, payload, correlation_id: p.correlation_id, causation_id: p.causation_id, deadline: p.deadline },
				{ idempotencyKey: key("team_send_message", id) },
			);
			return text(`sent ${p.type} to ${p.to} (message ${r.message_id}). Delivery is durable; do not wait for a reply — replies arrive in your inbox and wake you.`, r);
		},
		"Send a durable message to another team agent",
	);

	reg(
		"team_delegate_task",
		"Team: delegate task",
		"Assign a task to one of your direct reports, including an agent of another team linked directly under you (or a subtask to yourself under your own task, including a task your lead assigned). The controller rejects owners outside your authority.",
		Type.Object({
			owner_id: Type.String({ description: "Name or agent_id of the direct report who will own the task" }),
			title: Type.String(),
			spec: Type.Optional(FreeObject("Task specification: goals, acceptance criteria, file paths")),
			parent_task_id: Type.Optional(Type.String({ description: "Your task this one is a subtask of" })),
		}),
		async (p, id) => {
			const r = await rt.client.delegateTask(
				{ owner_id: await agent(p.owner_id), title: p.title, spec: p.spec, parent_task_id: p.parent_task_id },
				{ idempotencyKey: key("team_delegate_task", id) },
			);
			return text(`${handoffText(`task ${r.task_id}`, p.owner_id, r.handoff)}`, r);
		},
		"Delegate a task to a direct report",
	);

	reg(
		"team_request_expansion",
		"Team: request expansion",
		"Propose recruiting new subordinate agents for one of your tasks. The proposal goes to your manager (or escalates further) for review against budgets and limits. " +
			PROPOSAL_WARNING,
		Type.Object({
			task_id: Type.String({ description: "Your task that needs more agents" }),
			reason: Type.String({ description: "Why the expansion is needed" }),
			alternatives: Type.String({ description: "Alternatives considered (e.g. doing it yourself) and why they are worse" }),
			estimated_cost_usd: Type.Number({ minimum: 0, description: "Informational estimate for the reviewer; it is not a spend ceiling" }),
			max_runtime_seconds: Type.Optional(Type.Integer({ minimum: 1, description: "Applies to every requested role. Only when the human asked for a time limit; omit otherwise" })),
			roles: Type.Array(RoleSchema, { minItems: 1 }),
		}),
		async (p, id) => {
			const req: CreateExpansionRequest = {
				version: 1,
				task_id: p.task_id,
				reason: p.reason,
				alternatives: p.alternatives,
				estimated_cost_usd: p.estimated_cost_usd,
				max_runtime_seconds: p.max_runtime_seconds,
				roles: p.roles as ExpansionRole[],
			};
			const r = await rt.client.requestExpansion(req, { idempotencyKey: key("team_request_expansion", id) });
			return text(
				`proposal ${r.proposal_id} is ${r.status}, awaiting review by ${r.reviewer_id}. This is NOT an approval; you will receive a team.expand.decision message.`,
				r,
			);
		},
		"Propose recruiting subordinate agents (not guaranteed to be approved)",
	);

	reg(
		"team_review_expansion",
		"Team: review expansion",
		"Review expansion proposals routed to you. Call without 'decision' to list proposals awaiting your review. " +
			"With proposal_id + decision: APPROVE (provisions agents within your delegated budget), REJECT, AMEND (send back revised roles), or ESCALATE (to your manager). " +
			"Only the current reviewer may decide; the controller re-validates budgets and topology. Approval of a proposal you cannot afford is rejected.",
		Type.Object({
			proposal_id: Type.Optional(Type.String()),
			decision: Type.Optional(StringEnum(["APPROVE", "REJECT", "AMEND", "ESCALATE"] as const)),
			reason: Type.Optional(Type.String({ description: "Required when deciding" })),
			amended_roles: Type.Optional(Type.Array(RoleSchema, { description: "AMEND only: replacement roles" })),
			expected_topology_version: Type.Optional(Type.Integer()),
		}),
		async (p, id) => {
			if (!p.decision) {
				const r = await rt.client.proposals("review");
				if (!r.proposals.length) return text("no proposals awaiting your review", r);
				return text(r.proposals.map(formatProposal).join("\n"), r);
			}
			if (!p.proposal_id) throw new Error("proposal_id is required when deciding");
			if (!p.reason) throw new Error("reason is required when deciding");
			const req: DecisionRequest = {
				decision: p.decision,
				reason: p.reason,
				amended_roles: p.amended_roles as ExpansionRole[] | undefined,
				expected_topology_version: p.expected_topology_version,
			};
			const r = await rt.client.decideExpansion(p.proposal_id, req, { idempotencyKey: key("team_review_expansion", id) });
			return json(`proposal ${r.proposal_id} → ${r.status}`, r);
		},
		"List or decide expansion proposals routed to you",
	);

	reg(
		"team_get_tree",
		"Team: org tree",
		"Show the active organization tree (roles, live status, models), fetched fresh from the controller, including teams linked under its agents (marked ⇢ team; read-only beyond the agent linked directly under you). Closed agents are hidden unless include_closed=true.",
		Type.Object({ include_closed: Type.Optional(Type.Boolean({ description: "Include cancelled/retired/completed history; default false" })) }),
		async (p) => {
			const id = rt.identity!;
			const t = await rt.client.tree(id.run_id, undefined, !p.include_closed, true);
			return text(formatTree(t, id.agent_id), t);
		},
	);

	reg(
		"team_get_inbox",
		"Team: inbox",
		"Fetch pending durable messages addressed to you (also delivered automatically when idle). Messages returned here are acknowledged.",
		Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }),
		async (p) => {
			const r = await rt.client.inbox(p.limit ?? 20);
			const seen = rt.seen();
			for (const m of r.messages) {
				seen.add(m.message_id);
				try {
					await rt.client.ack(m.message_id);
				} catch {
					/* redelivered later, deduped */
				}
			}
			if (!r.messages.length) return text("inbox empty", r);
			return text(formatInbox(r.messages, rt.identity?.agent_id), r);
		},
	);

	reg(
		"team_report_progress",
		"Team: report progress",
		"Record a progress note on one of your tasks; your manager sees it with its next turn (progress alone does not interrupt it). Lead with a headline: one line saying where things stand.",
		Type.Object({ task_id: Type.String(), note: Type.String(), headline: Type.Optional(Type.String({ description: "One line, at most 160 characters: where things stand" })) }),
		async (p, id) => {
			const r = await rt.client.reportProgress(p.task_id, p.note, { idempotencyKey: key("team_report_progress", id) }, p.headline);
			return text(`progress recorded on ${p.task_id}`, r);
		},
	);

	reg(
		"team_complete_task",
		"Team: complete task",
		"Finish one of your tasks (status DONE by default, or FAILED/BLOCKED) with a headline (one line your lead sees first), a summary, and a briefing: a fuller account (what was done, results, decisions, open issues, where things are) your lead reads when it needs detail. The briefing is kept in the team record rather than sent into your lead's inbox. Optional artifact references.",
		Type.Object({
			task_id: Type.String(),
			summary: Type.String(),
			headline: Type.Optional(Type.String({ description: "One line, at most 160 characters: the result" })),
			briefing: Type.Optional(Type.String({ description: "Fuller account for your lead, markdown, up to 20,000 characters" })),
			status: Type.Optional(StringEnum(["DONE", "FAILED", "BLOCKED"] as const)),
			artifacts: Type.Optional(
				Type.Array(Type.Object({ kind: Type.String(), uri: Type.String(), sha256: Type.Optional(Type.String()) }), {
					description: "References (paths, commits, URLs) — not file contents",
				}),
			),
		}),
		async (p, id) => {
			const r = await rt.client.completeTask(p.task_id, { summary: p.summary, status: p.status, artifacts: p.artifacts, headline: p.headline, briefing: p.briefing }, { idempotencyKey: key("team_complete_task", id) });
			return text(`task ${p.task_id} marked ${p.status ?? "DONE"}`, r);
		},
	);

	reg(
		"team_get_models",
		"Team: models",
		"List the run catalog (default), or authenticated models discovered from Pi with source=available. Discovery does not change the run or spend credits. Use exact qualified IDs when registering models. Credentials are never returned. Availability is configured authentication, not a successful live API check.",
		Type.Object({ source: Type.Optional(StringEnum(["catalog", "available"] as const)) }),
		async (p, _id, ctx) => {
			if (p.source === "available") {
				return json("Available Pi models", { models: availableModels(ctx) });
			}
			const r = await rt.client.models();
			const lines = r.models.map(
				(m) =>
					`${m.id} (${m.provider}/${m.model}) tags=[${m.capability_tags.join(",")}] in=$${m.cost_per_m_input_usd ?? "?"}/M out=$${m.cost_per_m_output_usd ?? "?"}/M ${m.eligible ? "eligible" : `INELIGIBLE: ${m.ineligible_reason ?? ""}`}`,
			);
			return text(lines.join("\n") || "no models configured", r);
		},
	);

	reg(
		"team_register_model", "Team: register model",
		"Root only: resolve an authenticated Pi model by exact provider/model ID, model ID or unique display name and add it to this run. Also permits its provider globally; delegated provider restrictions still apply. Existing members keep their models. Ask the user when a name is ambiguous; never silently substitute. No config file or reload needed.",
		Type.Object({ model: Type.String({ description: "Exact qualified Pi model ID or unique model name" }) }),
		async (p, id, ctx) => {
			const model = resolveAvailableModel(ctx, p.model);
			return json("Registered model", await rt.client.post("/models", model, { idempotencyKey: key("team_register_model", id) }));
		},
	);

	reg(
		"team_create_member", "Team: create member",
		"Root only: create one named member and assign its responsibility in one operation. If a former member did similar work, team_roster list with query finds it and recall brings it back with that experience instead. Creates a member with normal budget and governance checks. Omit model to inherit the leader session's current model. Supply model to resolve and register an authenticated Pi model on the fly, or preferred_model_id for an existing catalog entry. Returns provisioned agent IDs; workers start asynchronously. There are no implicit member limits. Omit max_cost_usd and max_runtime_seconds unless the human explicitly asked for a spend or time limit: omitted limits inherit the leader's (unbounded if the leader is unbounded), and an explicit limit pauses or stops the member when reached. Subordinate managers use team_request_expansion instead.",
		Type.Object({
			name: Type.Optional(Type.String({ description: "Optional friendly member name; defaults to Alpha, Beta, etc." })), responsibility: Type.String({ description: "Concrete task, context and acceptance criteria for this member" }),
			model: Type.Optional(Type.String()), preferred_model_id: Type.Optional(Type.String()),
			max_cost_usd: Type.Optional(Type.Number({ minimum: 0, description: "Only when the human asked for a spend limit; omit otherwise" })),
			max_runtime_seconds: Type.Optional(Type.Integer({ minimum: 1, description: "Only when the human asked for a time limit; omit otherwise" })),
		}),
		async (p, id, ctx) => {
			if (p.model && p.preferred_model_id) throw new Error("Specify model or preferred_model_id, not both");
			const inherit = !p.model && !p.preferred_model_id && ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const requested = p.model ?? inherit;
			const body = { ...p, model: requested ? resolveAvailableModel(ctx, requested) : undefined };
			const terminalWarning = await autoOpenTerminals(rt, rt.identity!.run_id);
			const result = await rt.client.post<Record<string, unknown>>("/members", body, { idempotencyKey: key("team_create_member", id) });
			return json("Member provisioned", { ...result, ...(terminalWarning ? { terminal_warning: terminalWarning } : {}) });
		},
	);

	reg(
		"team_brief", "Team: brief",
		"What needs you, who is doing what, and what changed since you last called this: completed tasks, members joining or failing, teams stopping or resuming, waiting messages and proposals. Built from team records without asking anyone, so it is instant and costs your members nothing. Read it instead of asking members for status; message a member only about something specific. Each call marks the brief read.",
		Type.Object({}),
		async () => {
			const me = rt.identity!.agent_id;
			const b = await rt.client.get<import("../shared/protocol.ts").BriefResponse>(`/agents/${encodeURIComponent(me)}/brief`);
			await rt.client.post(`/agents/${encodeURIComponent(me)}/brief/seen`, { seq: b.as_of_seq });
			return text(formatBrief(b), b);
		},
	);

	reg(
		"team_history", "Team: history",
		"Look back without asking anyone. member: one member's stream with you (messages both ways and its task progress and completions, oldest first), pulled out of everything else arriving; use it to catch up on one member instead of re-reading your whole inbox. summaries: model-written summaries of the team's activity, newest first, optionally only those mentioning query words (available when the human enabled summaries for the project). Page back with before (a time for member, an event number for summaries).",
		Type.Object({ member: Type.Optional(Type.String()), query: Type.Optional(Type.String()), before: Type.Optional(Type.String()) }),
		async (p) => {
			const me = rt.identity!;
			if (p.member) {
				const member = await agent(p.member);
				const t = await rt.client.get<import("../shared/protocol.ts").MemberThread>(`/agents/${encodeURIComponent(me.agent_id)}/thread/${encodeURIComponent(member)}${p.before ? `?before=${encodeURIComponent(p.before)}` : ""}`);
				return text(formatThread(t), t);
			}
			const qs = [p.query ? `q=${encodeURIComponent(p.query)}` : "", p.before ? `before_seq=${encodeURIComponent(p.before)}` : ""].filter(Boolean).join("&");
			const r = await rt.client.get<{ summaries: import("../shared/protocol.ts").SummaryView[] }>(`/runs/${encodeURIComponent(me.run_id)}/summaries${qs ? `?${qs}` : ""}`);
			return text(r.summaries.length ? formatSummaries(r.summaries) : p.query ? `No summaries mention "${p.query}".` : "No summaries yet (the human enables them per project with /team summarizer). Use member to read one member's stream.", r);
		},
	);

	reg(
		"team_resume_team", "Team: resume linked team",
		"Resume a team linked directly under you that was stopped (for example paused while its leader was away, or dismissed with stop). Its members restart and its leader's open session attaches again by itself; then reassign or follow up on its work. agent_id is that team's leader as it appears among your direct reports. Only for teams linked under you; it fails when the team is not stopped.",
		Type.Object({ agent_id: Type.String() }),
		async (p, id) => {
			const target = await agent(p.agent_id);
			const r = await rt.client.post<Record<string, unknown>>(`/agents/${encodeURIComponent(target)}/resume-team`, {}, { idempotencyKey: key("team_resume_team", id) });
			return json("Linked team resumed", r);
		},
	);

	reg(
		"team_close_member", "Team: close member",
		"Actually terminate a member in your subtree when requested. For a team linked under you, this dismisses it instead: it detaches, or stops resumably if its link is terminatable. For your own members it cancels its tasks, revokes credentials, stops its Pi process (and descendants), releases reservations and removes its pane. Completing tasks or setting budgets to zero does NOT close a member. agent_id accepts an exact member name, full ID, or unique whole ID words; ambiguous short references require more words or a full ID. Repeating a close is harmless. The closed member leaves the active tree; history remains inspectable. Recruit replacements with team_create_member or team_request_expansion.",
		Type.Object({ agent_id: Type.String(), reason: Type.Optional(Type.String()) }),
		async (p, id) => {
			const target = await agent(p.agent_id);
			// A team linked under you is dismissed, not cancelled: it detaches, or stops if its link is terminatable.
			if (await linkedTeamOf(target)) {
				const r = await rt.client.post<{ stopped: boolean; stopped_run_ids: string[]; severed_below: string[] }>(`/agents/${encodeURIComponent(target)}/dismiss`, { reason: p.reason ?? "lead dismissed this team" }, { idempotencyKey: key("team_close_member", id) });
				return json(r.stopped ? "Linked team dismissed and stopped (resumable)" : "Linked team dismissed: detached; it keeps running on its own", r);
			}
			const result = await rt.client.lifecycle(target, { action: "cancel", reason: p.reason ?? "manager requested member close", children_policy: "cascade" }, { idempotencyKey: key("team_close_member", id) });
			const ids = result.affected_agent_ids.length ? result.affected_agent_ids : [target];
			const sessions = (await Promise.all(ids.map((agentId: string) => rt.client.inspect(agentId)))).flatMap((r) => r.sessions.slice(-1)).filter((s) => s.pid);
			const deadline = Date.now() + 8000;
			let stopped = false;
			do {
				const running = await Promise.all(sessions.map(async (s) => s.process_started_at
					? await probeIdentity({ pid: s.pid!, process_started_at: s.process_started_at }) === "alive"
					: await processStartTime(s.pid!) !== null));
				stopped = running.every((alive) => !alive);
				if (stopped || Date.now() >= deadline) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			} while (true);
			return json(stopped ? (result.affected_agent_ids.length ? "Member closed; Pi process stopped" : "Member already closed") : "Cancellation recorded; process shutdown is still pending — do not claim fully stopped yet", { ...result, processes_stopped: stopped });
		},
	);

	reg(
		"team_roster", "Team: roster",
		"Everyone ever linked under you, with recall and rehire. list shows current members and counts former ones; all lists everyone with what they worked on; query searches current and former members' roles, tasks and results. Before recruiting someone for a job, search for a former member who did similar work: recall brings it back with its context (a closed member returns in the same position, continuing its transcript; a dismissed team resumes and links under you again). rehire fills a position with a new agent and a fresh context. Recall and rehire only when the user asks or the work clearly matches.",
		Type.Object({ action: StringEnum(["list", "recall", "rehire"] as const), agent: Type.Optional(Type.String({ description: "recall/rehire: roster name or agent ID" })), query: Type.Optional(Type.String({ description: "list: words that a member's role, tasks or results must mention" })), all: Type.Optional(Type.Boolean({ description: "list: include former members" })) }),
		async (p, id) => {
			const me = rt.identity!.agent_id;
			if (p.action === "list") {
				const r = await rt.client.get<{ entries: import("../shared/protocol.ts").RosterEntry[] }>(`/agents/${encodeURIComponent(me)}/roster${p.query ? `?q=${encodeURIComponent(p.query)}` : ""}`);
				return text(formatRoster(r.entries, { all: p.all, query: p.query }), r);
			}
			if (!p.agent) throw new Error("agent is required for recall and rehire");
			return json(p.action === "recall" ? "Recalled" : "Rehired", await rt.client.post(`/roster/${p.action}`, { agent: p.agent }, { idempotencyKey: key("team_roster", id) }));
		},
	);

	reg(
		"team_watch", "Team: member terminals",
		"Root only: open, inspect, focus, close or disable the team's live Pi terminal session when the user requests it. Normal open shows only leader/member panes; debug explicitly adds one diagnostic control pane. Member panes appear automatically as members are recruited. Closing the view leaves workers running. Member panes run separate interactive Pi harnesses and accept direct keyboard input as well as team_send_message assignments. Existing headless workers are restarted on their saved transcripts when enabling this. Panes open beside this Pi in its own terminal; open/focus/debug fail with an explanation where the terminal cannot host them (tmux panes and Rex blocks are supported; relay any other reason to the user). focus switches the human's view to that member. Debug is tmux-only and requires Node on PATH. Use action off for detached workers (no multiplexer required); live interactive workers restart on saved transcripts, interrupting any current turn. Closing only hides the view.",
		Type.Object({ action: StringEnum(["open", "status", "focus", "close", "debug", "off"] as const), agent_id: Type.Optional(Type.String({ description: "Member name, full agent ID, or unique ID words; required for focus" })) }),
		async (p) => {
			if (rt.managed || !(await rt.client.me()).is_root) throw new Error("Only the leader may manage member terminals");
			if (p.action === "off") return json("Detached worker mode selected; existing workers restart on their saved transcripts", await rt.client.post(`/runs/${encodeURIComponent(rt.identity!.run_id)}/terminal`, { enabled: false }));
			const terminal = await rt.client.get<{ enabled?: boolean; backend?: TerminalBackend; socket?: string; location?: TerminalLocation; debug?: boolean }>(`/runs/${encodeURIComponent(rt.identity!.run_id)}/terminal`);
			if (terminal.enabled === false && (p.action === "status" || p.action === "close")) return json("Detached workers; use /team watch open for interactive member panes", { mode: "headless", open: false });
			const opening = p.action === "open" || p.action === "focus" || p.action === "debug";
			let view = await terminalView({ stateDir: rt.paths.dir, runId: rt.identity!.run_id, backend: terminal.backend,
				socket: opening ? undefined : terminal.socket, location: opening ? undefined : terminal.location });
			if (p.action === "close") {
				if (terminal.debug) await rt.client.post(`/runs/${encodeURIComponent(rt.identity!.run_id)}/terminal`, { backend: terminal.backend, socket: terminal.socket, location: terminal.location, debug: false });
				await view.close();
				return text("Member terminals left running; existing multiplexer sessions are unchanged", { open: await view.exists() });
			}
			if (p.action === "focus" && !p.agent_id) throw new Error("agent_id is required for focus");
			if (p.action === "open" || p.action === "focus" || p.action === "debug") {
				view = await openTerminals(rt, rt.identity!.run_id, { debug: p.action === "debug" });
				await view.focus(p.action === "focus" ? await agent(p.agent_id) : undefined);
			}
			const open = await view.exists();
			const host = currentHost();
			return json("Member terminals", { open, host: host.host, backend: view.backend, window: view.opts.location?.window, panes: open ? await view.panes() : [], ...(open || host.sessions ? {} : { unavailable: host.unavailable }) });
		},
	);

	reg(
		"team_set_budget", "Team: change budget",
		"Change or remove a member's total spend ceiling (including already consumed spend and inheriting members), by name or ID. A number is an absolute USD total, not extra credits; null removes the member's own ceiling so it shares its lead's budget (unbounded if the lead is). Prefer null over guessing a larger number when a ceiling was not requested by the human. Normal ancestor/global/grant limits apply; only the human can lift those (/team admin clear-limits). Set resume=true to also resume a paused member; otherwise its state is unchanged.",
		Type.Object({ agent_id: Type.String(), max_cost_usd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]), resume: Type.Optional(Type.Boolean()) }),
		async (p, id) => json("Budget updated", await rt.client.post(`/budgets/${encodeURIComponent(await agent(p.agent_id))}`, { max_cost_usd: p.max_cost_usd, resume: p.resume }, { idempotencyKey: key("team_set_budget", id) })),
	);
	reg(
		"team_set_model", "Team: change model",
		"Change an existing member's model by exact name, full agent ID, or unique ID words. Resolve model from authenticated Pi models, or supply preferred_model_id from the catalog. Root may register models; managers may choose existing eligible entries. Queues an in-process switch when idle; keeps the member ID, Pi process, tasks and transcript. PENDING is not confirmation of application. Direct /model selections in member panes are persisted without messaging the leader.",
		Type.Object({ agent_id: Type.String(), model: Type.Optional(Type.String()), preferred_model_id: Type.Optional(Type.String()) }),
		async (p, id, ctx) => {
			if (!!p.model === !!p.preferred_model_id) throw new Error("Specify exactly one of model or preferred_model_id");
			return json("Model change requested", await rt.client.post(`/agents/${encodeURIComponent(await agent(p.agent_id))}/model`, p.model ? { model: resolveAvailableModel(ctx, p.model) } : { model_id: p.preferred_model_id }, { idempotencyKey: key("team_set_model", id) }));
		},
	);

	reg(
		"team_get_budget",
		"Team: budget",
		"Show budget allocation, reservations and usage for yourself (default) or an agent in your subtree.",
		Type.Object({ agent_id: Type.Optional(Type.String({ description: "Name or ID in your subtree; omit for yourself" })) }),
		async (p) => {
			const target = p.agent_id ? await agent(p.agent_id) : rt.identity!.agent_id;
			const b = await rt.client.budget(target);
			return text(formatBudget(b), b);
		},
	);
}
