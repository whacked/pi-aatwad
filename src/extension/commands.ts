import { enableRootGuard } from "../shared/root-session.ts";
import { handoff, revivalPresentation } from "./root-revival.ts";
import { resolveAvailableModel } from "./models.ts";
import { leaveToLeader, openTerminals } from "./terminals.ts";
import { terminalView } from "../terminal/view.ts";
import type { NativeView } from "../terminal/native.ts";
import { attachMember } from "./attach.ts";
import { currentHost, describeHost } from "../terminal/hosts.ts";
import { BACKENDS } from "../terminal/backends.ts";
import { bbControlFrom, showThread } from "../terminal/bb-cli.ts";
// `/team` command with subcommands. Human-facing; uses the operator token unless this is a managed worker.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ReportingRequest, RunConfig, TerminalBackend, TerminalLocation, TeamViewResponse } from "../shared/protocol.ts";
import { ping, rawRequest, isUnavailable, TeamApiError, ControllerIncompatibleError } from "../shared/client.ts";
import type { RunSummary } from "../shared/protocol.ts";
import { GLOBAL_HINT, inScope, orphansLine, formatRoster, formatAway, formatBudget, formatEvents, formatInspect, formatProposal, formatTree, listTeams, openLeaderHints, projectFirst, shortPath, teamLabel, type AwaySummary } from "./format.ts";
import { projectRoot } from "../shared/readable-id.ts";
import { readSummarizer, setupSummarizer, SUMMARIZER_OFFER, summarizerLine, writeSummarizer } from "./summarizer.ts";
import type { TeamRuntime } from "./runtime.ts";
import { TOOL_NAMES } from "./names.ts";
import { LOADED_SOURCE, LOADED_VERSION } from "../shared/version.ts";

export const SUBCOMMANDS: { name: string; args: string; help: string }[] = [
	{ name: "revival", args: "[status [run_id]|on|off|revive <run_id>]", help: "operator opt-in to exact saved root revival (separate from close permission); inspect or revive as its direct supervisor" },
	{ name: "join", args: "<run_id|agent_id|none> [--parent-can-close-me]", help: "link this team under another team's leader or agent: it can assign you work and dismiss you (only detaching, unless --parent-can-close-me); none detaches. In a member: leave its team (leading your own), then join" },
	{ name: "report-to", args: "<run_id|agent_id|none> [--parent-can-close-me]", help: "alias for join" },
	{ name: "dismiss", args: "<name|agent_id> [--stop|--keep] [reason]", help: "end a team linked under you: it detaches, or stops (resumably) when its link is terminatable; --stop/--keep override" },
	{ name: "roster", args: "[all] [words...]", help: "your current members; all: everyone ever linked under you; words: search what current and former members worked on" },
	{ name: "recall", args: "<name|agent_id>", help: "bring a former member back with its context (a dismissed team resumes and links again)" },
	{ name: "rehire", args: "<name|agent_id>", help: "fill a former member's position with a new agent and a fresh context" },
	{ name: "link", args: "<name|agent_id> terminatable on|off", help: "human operator: whether dismissing this linked team or joined member may stop it" },
	{ name: "reporting", args: "[--all|dismiss|transfer [run_id]|wake on|off]", help: "inspect, dismiss or transfer reporting links (wake on|off = /team attention on-message)" },
	{ name: "attention", args: "[team|name|agent_id] [on-message wake|next-turn] [batch 15s] [stall 3m|off] [tick 10m|off] [cap N] [reset]", help: "when idle leaders/members get automatic turns (message wake, stall alerts, check-ins)" },
	{ name: "help", args: "", help: "show this help" },
	{ name: "init", args: "[--unlimited] [--name <name>] [config-json-path]", help: "create a new organization with this session as root" },
	{ name: "resume", args: "[run_id] [name|agent_id]", help: "choose a resumable team or attach to one directly; init is not required" },
	{ name: "tree", args: "[run_id] [--all]", help: "live logical hierarchy" },
	{ name: "status", args: "", help: "controller, run, agent and pending work" },
	{ name: "summarizer", args: "[status|setup|use <provider/model>|off]", help: "team summaries for this project (recommended, opt-in): which small model condenses team activity; setup detects a suitable one" },
	{ name: "browse", args: "[member] [--after-member <id>] [--before-seq <seq>]", help: "read-only team → member → events, compact pages with provenance labels" },
	{ name: "history", args: "[summaries [words...]|<member> [--before <time>|--before-seq <seq>|--detail <task-id>]]", help: "read-only paged model summaries or one member's messages, events and explicit task briefing" },
	{ name: "brief", args: "[--all] [--before-seq <seq>]", help: "read-only snapshot of your team, newest events and summary; page with --before-seq" },
	{ name: "version", args: "", help: "loaded extension and controller versions, source and state paths" },
	{ name: "budget", args: "[name|agent_id] [total_usd|none] [--resume]", help: "show budget, set a total spend ceiling, or remove it with none" },
	{ name: "inbox", args: "", help: "deliver pending team messages into this session" },
	{ name: "proposals", args: "", help: "expansion proposals to review / mine" },
	{ name: "events", args: "[run_id]", help: "recent audit events" },
	{ name: "model", args: "[name|agent_id] <provider/model>", help: "switch an existing member model when idle" },
	{ name: "inspect", args: "[name|agent_id]", help: "tasks, sessions, history, budget of an agent" },
	{ name: "list", args: "[all]", help: "teams for this project with what they did last; all includes other projects, empty, closed and old teams" },
	{ name: "prune", args: "[--yes]", help: "close this team's idle members that have no open tasks (history kept; /team recall brings one back)" },
	{ name: "host", args: "[refresh]", help: "show which host this Pi detected (bb > Rex > tmux > built-in > detached) and why; refresh detects again" },
	{ name: "rename", args: "<name>", help: "set this team's name (default: the project folder)" },
	{ name: "exit-policy", args: "[stop|keep]", help: "what quitting Pi does to this team: stop it resumably (default) or keep it running in the background" },
	{ name: "admin", args: "[status|limits|clear-limits|clear-deadlines|unlimited|bounded] [run_id]", help: "human operator resource policy: list or remove limits" },
	{ name: "stop", args: "[run_id]", help: "stop a whole team resumably; preserve identities and transcripts" },
	{ name: "remove", args: "[run_id] [--yes]", help: "permanently remove a whole team; preserve Pi and worktrees" },
	{ name: "watch", args: "[open|status|close|off|debug|focus [name|agent_id]] [run_id]", help: "manage live Pi member terminals (tmux panes, Rex blocks, or the built-in session host); focus switches to a member" },
	{ name: "send", args: "[name|agent_id] <message>", help: "send directions to a team member" },
	{ name: "back", args: "", help: "in a member's terminal: return to the leader; the member keeps running" },
	{ name: "leave", args: "[--yes]", help: "alias for join none: detach this team from its lead, or in a member leave its team to lead your own" },
];

export { formatAttention, parseAttention, parseDuration } from "../shared/attention-format.ts";
import { formatAttention, parseAttention } from "../shared/attention-format.ts";

/** Subcommand aliases, resolved before dispatch, completion and --yes handling. */
export const ALIASES: Record<string, string> = { "report-to": "join" };
/** Commands whose typed form is their own confirmation where no dialog can be shown (bb). */
const CONFIRMED_BY_TYPING = new Set(["join"]);
export const COMMAND_OUTPUT_MESSAGE = "pi-recursive-team/command-output";

export function helpText(pi: Pick<ExtensionAPI, "getAllTools">, rt: TeamRuntime): string {
	const w = Math.max(...SUBCOMMANDS.map((s) => `${s.name} ${s.args}`.length));
	const lines = ["pi-recursive-team — /team <subcommand>", ...SUBCOMMANDS.map((s) => `  /team ${`${s.name} ${s.args}`.padEnd(w)}  ${s.help}`)];
	let registered: string[] = [];
	try {
		registered = pi.getAllTools().map((t) => t.name).filter((n) => (TOOL_NAMES as readonly string[]).includes(n));
	} catch {
		registered = [];
	}
	lines.push(`tools (${registered.length}/${TOOL_NAMES.length}): ${registered.join(", ")}`);
	lines.push("Omitted targets use the current team or select the sole viable candidate; multiple candidates prompt. Destructive commands confirm; --yes explicitly authorizes them (required without UI).");
	const id = rt.identity;
	lines.push(id ? `identity: ${id.role ?? "agent"} ${id.agent_id} in run ${id.run_id}${id.managed ? " (managed worker)" : ""}` : `identity: not enrolled${rt.notice ? ` — ${rt.notice}` : ""}`);
	return lines.join("\n");
}

class SelectionCancelled extends Error {}

function splitArgs(args: string): string[] {
	return (args.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? []).map((part) => part.startsWith('"') ? JSON.parse(part) : part.startsWith("'") ? part.slice(1, -1) : part);
}

function errText(e: unknown): string {
	if (e instanceof TeamApiError) return `${e.code}: ${e.message.replace(/^[A-Z_]+: /, "")}`;
	if (e instanceof ControllerIncompatibleError) return e.message;
	return (e as Error)?.message ?? String(e);
}

const TERMINAL_STATUSES = new Set(["CANCELLED", "COMPLETED", "FAILED", "RETIRED"]);
function resumable(run: RunSummary): boolean {
	return !TERMINAL_STATUSES.has(run.status) && !TERMINAL_STATUSES.has(run.root_status ?? "");
}
/**
 * One line per team in a completion menu, which cuts long lines: name, state and folder first. The
 * raw run status is left out: it only changes when a team is closed for good (closed teams are not
 * offered here), so it said RUNNING even for stopped teams.
 */
function completionLabel(r: RunSummary): string {
	return teamLabel(r, Date.now(), { folder: true });
}

function runLabel(run: RunSummary): string {
	return `${teamLabel(run)} · ${run.run_id}${run.cwd ? ` · ${shortPath(run.cwd)}` : ""}`;
}

/** The project a session works in: its git top-level, else its working directory (shared with team ID stamps). */
export { projectRoot };

/** "≤$5" for a cap, "no limit" for an unlimited (null) one. */
function cap(unit: string, value: number | null | undefined): string {
	return value === null || value === undefined ? "no limit" : `≤${unit}${value}`;
}

/** A bb thread's title, once bb has given it one. */
async function bbThreadTitle(thread: string): Promise<string | undefined> {
	try { return (await showThread(bbControlFrom(process.env), thread))?.thread.title?.trim() || undefined; }
	catch { return undefined; }
}

export function registerTeamCommand(pi: ExtensionAPI, rt: TeamRuntime): void {
	// bb (0.50) shows neither notifications nor custom messages, and never answers dialogs (Pi then waits
	// forever). In a bb thread the typed command stands in for a confirmation where that is safe, and the
	// output is also queued for the agent's next turn, so asking the agent what happened gets the answer.
	const inBb = () => !!rt.env.BB_THREAD_ID;
	const dialogs = (ctx: ExtensionCommandContext) => ctx.hasUI && !inBb();
	let typedCommand = "";
	const out = (ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error" = "info") => {
		rt.ctx = rt.ctx ?? ctx;
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else process.stderr.write(`${text}\n`);
		if (inBb()) pi.sendMessage({ customType: COMMAND_OUTPUT_MESSAGE, content: `The human ran \`/team ${typedCommand}\` in this bb thread. bb does not display command output, so here it is; pass it on when they ask:\n${text}`, display: true }, { deliverAs: "nextTurn" });
	};

	const choose = async <T,>(ctx: ExtensionCommandContext, title: string, rows: T[], id: (row: T) => string, label: (row: T) => string): Promise<string> => {
		if (!rows.length) throw new Error(`No viable candidates: ${title}`);
		if (rows.length === 1) return id(rows[0]);
		const labels = rows.map(label);
		if (!dialogs(ctx)) throw new Error(`${title}: specify a target; candidates:\n${labels.join("\n")}`);
		const selected = await ctx.ui.select(title, labels);
		const index = selected === undefined ? -1 : labels.indexOf(selected);
		if (index < 0) throw new SelectionCancelled();
		return id(rows[index]);
	};
	const confirm = async (ctx: ExtensionCommandContext, yes: boolean | undefined, detail: string): Promise<boolean> => {
		if (yes) return true;
		// Linking (or unlinking) a team is reversible, and typing the command is a clear enough intent.
		if (inBb() && CONFIRMED_BY_TYPING.has(ALIASES[typedCommand.split(" ")[0]] ?? typedCommand.split(" ")[0])) return true;
		if (!dialogs(ctx)) throw new Error(`Confirmation required: ${detail}. ${inBb() ? "bb cannot show confirmation dialogs; " : ""}Rerun with --yes to authorize.`);
		if (await ctx.ui.confirm("Confirm team operation?", detail)) return true;
		out(ctx, "Operation cancelled; no changes made.");
		return false;
	};
	// A session acts on its own project's teams and the teams linked under its own; pi-team manages the rest.
	const scope = (ctx?: { cwd?: string }) => ({ project: projectRoot(ctx?.cwd ?? rt.ctx?.cwd ?? process.cwd()), current: rt.identity?.run_id });
	const scoped = (runs: RunSummary[], ctx?: { cwd?: string }) => runs.filter((r) => inScope(r, runs, scope(ctx)));
	const requireInScope = (runs: RunSummary[], target: string, ctx: { cwd?: string }, verb?: "stop" | "resume" | "remove" | "tree") => {
		const r = runs.find((x) => x.run_id === target);
		if (!r || inScope(r, runs, scope(ctx))) return;
		throw new Error(`team ${target} belongs to ${shortPath(r.cwd)}, outside this session's project and the teams linked under it. ` +
			(verb === "resume" ? `To lead it, open a Pi session in ${shortPath(r.cwd)} and run /team resume ${target}; to resume it without a session, run \`pi-team resume ${target}\` in a terminal.`
				: verb ? `To ${verb === "tree" ? "see" : verb} it, run \`pi-team ${verb} ${target}${verb === "remove" ? " --yes" : ""}\` in a terminal.` : GLOBAL_HINT));
	};
	const runId = async (ctx: ExtensionCommandContext, arg?: string, foreign = false): Promise<string> => {
		// Joining (foreign) only puts this team under another one, so any team may be chosen; everything else stays in scope.
		if (arg) {
			if (!foreign && arg !== rt.identity?.run_id) requireInScope((await rt.client.listRuns({ token: await rt.commandToken() })).runs, arg, ctx);
			return arg; // Invalid explicit references must never select another target.
		}
		if (!foreign && rt.identity) return rt.identity.run_id;
		const all = (await rt.client.listRuns({ token: await rt.commandToken() })).runs;
		const runs = (foreign ? all : scoped(all, ctx)).filter((r) => resumable(r) && (!foreign || r.run_id !== rt.identity?.run_id));
		return choose(ctx, "Choose a team", runs, (r) => r.run_id, runLabel);
	};
	const agent = async (ref: string | undefined, ctx: ExtensionCommandContext, selectedRun = rt.identity?.run_id): Promise<string> => {
		const token = await rt.commandToken();
		if (ref) return rt.client.resolveAgent(ref, selectedRun, { token });
		const tree = await rt.client.tree(selectedRun ?? await runId(ctx), { token });
		const flatten = (n: typeof tree.root): typeof tree.root[] => [n, ...n.children.flatMap(flatten)];
		const nodes = flatten(tree.root);
		const scope = rt.managed ? nodes.find((n) => n.agent_id === rt.identity?.agent_id) ?? tree.root : tree.root;
		const members = flatten(scope).filter((n) => n.agent_id !== scope.agent_id && !TERMINAL_STATUSES.has(n.status));
		return choose(ctx, "Choose a member", members.length ? members : [scope].filter((n) => !TERMINAL_STATUSES.has(n.status)), (n) => n.agent_id, (n) => `${n.role} [${n.agent_id}] · ${n.status}`);
	};
	let initializedRunId: string | undefined;
	const view = async (kind: TeamViewResponse["kind"], args: string[], ctx: ExtensionCommandContext): Promise<TeamViewResponse> => {
		await rt.ready;
		const token = await rt.commandToken();
		const scopeRun = rt.identity?.run_id ?? await runId(ctx);
		const base = rt.identity?.agent_id ?? (await rt.client.tree(scopeRun, { token, timeoutMs: 3_000 })).root.agent_id;
		const flags = new URLSearchParams({ kind });
		const positional: string[] = [];
		for (let i = 0; i < args.length; i++) {
			if (args[i] === "--all" && kind === "brief") continue; // old spelling: this view never marks anything read
			if (["--after-member", "--before-seq", "--before", "--limit", "--detail"].includes(args[i])) {
				if (!args[i + 1]) throw new Error(`Missing value for ${args[i]}`);
				flags.set(args[i] === "--before-seq" ? "before_seq" : args[i] === "--after-member" ? "after_member" : args[i] === "--limit" ? "limit" : args[i] === "--detail" ? "detail" : "before", args[++i]);
			} else if (args[i].startsWith("--")) throw new Error(`Unknown option ${args[i]}`);
			else positional.push(args[i]);
		}
		if (kind === "history" && (!positional.length || positional[0] === "summaries")) {
			const words = positional[0] === "summaries" ? positional.slice(1).join(" ") : "";
			if (words) flags.set("q", words);
		} else if (positional.length) {
			flags.set("member", await rt.client.resolveAgent(positional.join(" "), scopeRun, { token, timeoutMs: 3_000 }));
		}
		return rt.client.get<TeamViewResponse>(`/agents/${encodeURIComponent(base)}/view?${flags}`, { token, timeoutMs: 3_000 });
	};
	const showView = (v: TeamViewResponse, args: string[] = []): string => {
		const lines = [`${v.kind} · ${v.role} [${v.member_id}] · team ${v.run_id} · ${v.status}`];
		if (v.needs_you) {
			lines.push(`Needs you: ${v.needs_you.unread} unread, ${v.needs_you.proposals} proposals`);
			for (const m of v.needs_you.messages) lines.push(`  [unread ${m.type}] ${m.from}: ${m.preview}`);
		}
		for (const task of v.tasks ?? []) lines.push(`  [task ${task.status}] ${task.title} · ${task.owner_id} · ${task.task_id}`);
		if (v.detail) lines.push(`[task briefing ${v.detail.task_id}] ${v.detail.title}\n${v.detail.briefing}`);
		for (const m of v.members) lines.push(`  [${m.source}] ${m.role} [${m.agent_id}] · ${m.status}${m.run_id !== v.run_id ? ` · linked team ${m.run_id}` : ""}`);
		for (const s of v.summaries) lines.push(`  [${s.source} ${s.model} #${s.to_seq}] ${s.text}`);
		for (const e of v.events) lines.push(`  [${e.source} #${e.seq} ${e.at}] ${e.kind}${e.actor ? ` · ${e.actor}` : ""}${e.detail ? `: ${e.detail}` : ""}${e.briefing_available && e.task_id ? ` · briefing: /team history ${v.member_id} --detail ${e.task_id}` : ""}`);
		if (v.next_member) lines.push(`More members: /team browse ${v.member_id === v.agent_id ? "" : v.member_id + " "}--after-member ${v.next_member}`);
		if (v.next_event) lines.push(`More events: /team ${v.kind}${v.member_id === v.agent_id ? "" : ` ${v.member_id}`} --before-seq ${v.next_event}`);
		if (v.next_summary) {
			const words = args[0] === "summaries" ? args.slice(1).filter((x, i, xs) => x !== "--before-seq" && xs[i - 1] !== "--before-seq" && x !== "--limit" && xs[i - 1] !== "--limit").join(" ") : "";
			lines.push(`More summaries: /team history summaries${words ? ` ${words}` : ""} --before-seq ${v.next_summary}`);
		}
		return lines.join("\n");
	};
	const handlers: Record<string, (a: string[], ctx: ExtensionCommandContext, yes?: boolean) => Promise<void>> = {
		help: async (_a, ctx) => out(ctx, helpText(pi, rt)),
		revival: async (a, ctx) => {
			await rt.requireIdentity();
			const action = a[0] ?? "status";
			if (!["status", "on", "off", "revive"].includes(action) || a.length > 2 || (["on", "off"].includes(action) && a.length > 1)) throw new Error("usage: /team revival [status [run_id]|on|off|revive <run_id>]");
			const id = await runId(ctx, a[1]);
			if (action === "on" || action === "off") {
				const token = await rt.operatorToken();
				const me = await rt.client.me();
				if (!me.is_root || rt.managed) throw new Error("configure revival from the manually owned root conversation");
				const pis = rt.piSession();
				if (!pis.path) throw new Error("save the Pi conversation before enabling revival");
				const saved = action === "on" ? enableRootGuard({ path: pis.path, id: pis.id, cwd: ctx.sessionManager.getHeader()!.cwd }) : undefined;
				out(ctx, JSON.stringify(await rt.client.post(`/runs/${encodeURIComponent(id)}/root-revival`, { enabled: action === "on", ...(saved ? { saved, pid: process.pid } : {}) }, { token }), null, 2));
				if (saved) out(ctx, `Manual return: ${handoff(saved)}`);
			} else if (action === "revive") {
				out(ctx, JSON.stringify(await rt.client.post(`/runs/${encodeURIComponent(id)}/root-revive`, await revivalPresentation(rt, ctx), { token: await rt.commandToken() }), null, 2));
			} else out(ctx, JSON.stringify(await rt.client.get(`/runs/${encodeURIComponent(id)}/root-revival`, { token: await rt.commandToken() }), null, 2));
		},

		reporting: async (a, ctx, yes) => {
			await rt.requireIdentity();
			const id = await runId(ctx);
			const token = await rt.commandToken();
			if (!a.length || (a.length === 1 && a[0] === "--all")) {
				out(ctx, JSON.stringify(await rt.client.reporting(id, a[0] === "--all", { token }), null, 2));
				return;
			}
			let request: ReportingRequest;
			if (a.length === 1 && a[0] === "dismiss") request = { action: "dismiss" };
			else if (a.length <= 2 && a[0] === "transfer") request = { action: "transfer", parent_run_id: await runId(ctx, a[1], true) };
			else if (a.length === 2 && a[0] === "wake" && ["on", "off"].includes(a[1])) request = { action: "wake", wake_on_message: a[1] === "on" };
			else throw new Error("usage: /team reporting [--all|dismiss|transfer <run_id>|wake on|off]");
			if (request.action !== "wake" && !(await confirm(ctx, yes, `Change reporting links for ${id}: ${JSON.stringify(request)}?`))) return;
			out(ctx, JSON.stringify(await rt.client.setReporting(id, request, { token }), null, 2));
			await rt.syncBbLink();
		},

		attention: async (a, ctx) => {
			await rt.requireIdentity();
			const token = await rt.commandToken();
			const keywords = new Set(["on-message", "batch", "stall", "tick", "checkin", "cap", "reset"]);
			const first = a[0] && !keywords.has(a[0]) ? a.shift()! : "team";
			const target = first === "team" ? { run_id: await runId(ctx) } : { agent_id: await agent(first, ctx) };
			const patch = parseAttention(a);
			const view = Object.keys(patch).length ? await rt.client.setAttention(target, patch, { token }) : await rt.client.attention(target, { token });
			out(ctx, formatAttention(view));
		},

		join: async (a, ctx, yes) => {
			await rt.requireIdentity();
			const terminatable = a.includes("--parent-can-close-me");
			const args = a.filter((x) => x !== "--parent-can-close-me");
			if (args.length !== 1) throw new Error("usage: /team join <run_id|agent_id|none> [--parent-can-close-me]");
			let token = await rt.commandToken();
			// A member reroutes by leaving its team (leading its own) and then joining the target.
			const self = await rt.client.me({ token: rt.identity!.token });
			if (!self.is_root) {
				const lead = self.parent ? `${self.parent.role} [${self.parent.agent_id}]` : "its manager";
				if (!(await confirm(ctx, yes, `Leave team ${self.run_id} (manager ${lead}) and lead your own team${args[0] === "none" ? "" : `, then join under ${args[0]}`}? This session and its conversation continue; your member identity there is retired, its open tasks are cancelled and ${lead} is told.`))) return;
				const r = await rt.client.post<{ run_id: string; root_agent_id: string; session_id: string; token: string; previous_agent_id: string }>("/sessions/secede", {}, { token: rt.identity!.token });
				rt.adoptNew({ run_id: r.run_id, agent_id: r.root_agent_id, session_id: r.session_id, token: r.token, managed: rt.identity!.managed, role: self.role, pi_session_id: rt.piSession().id, ...(rt.identity!.socket_path ? { socket_path: rt.identity!.socket_path } : {}) });
				await rt.refreshRole().catch(() => {});
				rt.updateStatus();
				out(ctx, `Left team ${self.run_id}: you now lead team ${r.run_id} as ${r.root_agent_id} (was ${r.previous_agent_id}).`);
				if (args[0] === "none") return;
				token = await rt.commandToken();
			}
			const me = await runId(ctx);
			if (args[0] === "none") {
				if (!(await confirm(ctx, yes, `Detach team ${me} from its lead? Both teams keep running.`))) return;
				out(ctx, JSON.stringify(await rt.client.setReporting(me, { action: "disconnect" }, { token }), null, 2));
				await rt.syncBbLink();
				return;
			}
			// A team's run ID links under its leader; an agent ID links under that agent (the controller checks it).
			const target = /^run-/.test(args[0]) ? { parent_run_id: args[0] } : { parent_agent_id: args[0] };
			if (!(await confirm(ctx, yes, `Link team ${me} under ${args[0]}? Its lead can assign work and dismiss it (${terminatable ? "dismissal may stop the team" : "dismissal only detaches"}).`))) return;
			const result = await rt.client.setReporting(me, { action: "connect", ...target, ...(terminatable ? { terminatable } : {}) }, { token });
			await rt.syncBbLink();
			out(ctx, JSON.stringify(result, null, 2));
		},

		dismiss: async (a, ctx, yes) => {
			await rt.requireIdentity();
			if (!a.length) throw new Error("usage: /team dismiss <name|agent_id> [--stop|--keep] [reason]");
			const stop = a.includes("--stop") ? true : a.includes("--keep") ? false : undefined;
			const rest = a.filter((x) => x !== "--stop" && x !== "--keep");
			const target = await agent(rest[0], ctx);
			const reason = rest.slice(1).join(" ") || undefined;
			if (!(await confirm(ctx, yes, `Dismiss ${rest[0]}? ${stop === true ? "Its team will be stopped (resumably)." : stop === false ? "It will only be detached." : "It detaches, or stops if its link is terminatable."}`))) return;
			type Dismissed = { severed: boolean; stopped: boolean; stopped_run_ids: string[]; severed_below: string[] };
			const r = await rt.client.post<Dismissed>(`/agents/${encodeURIComponent(target)}/dismiss`, { ...(stop !== undefined ? { stop } : {}), ...(reason ? { reason } : {}) }, { token: await rt.commandToken() });
			out(ctx, r.stopped
				? `Dismissed ${rest[0]}: stopped ${r.stopped_run_ids.join(", ")} (resumable with /team resume)${r.severed_below.length ? `; detached joined teams below: ${r.severed_below.join(", ")}` : ""}.`
				: `Dismissed ${rest[0]}: detached; its team keeps running on its own.`);
		},

		roster: async (a, ctx) => {
			await rt.requireIdentity();
			const all = a[0] === "all";
			const query = (all ? a.slice(1) : a).join(" ").trim() || undefined;
			const r = await rt.client.get<{ entries: import("../shared/protocol.ts").RosterEntry[] }>(`/agents/${encodeURIComponent(rt.identity!.agent_id)}/roster${query ? `?q=${encodeURIComponent(query)}` : ""}`, { token: rt.managed ? undefined : await rt.commandToken() });
			out(ctx, formatRoster(r.entries, { all, query }));
		},

		recall: async (a, ctx) => {
			await rt.requireIdentity();
			if (a.length !== 1) throw new Error("usage: /team recall <name|agent_id>");
			const r = await rt.client.post<{ same_identity: boolean; agent_id?: string; run_id?: string; resumed?: boolean; transcript_restored?: boolean }>("/roster/recall", { agent: a[0], lead_id: rt.identity!.agent_id }, { token: await rt.commandToken() });
			out(ctx, r.same_identity ? `Recalled ${a[0]}: team ${r.run_id} is linked under you again${r.resumed ? " and resumed" : ""}.` : `Recalled ${a[0]} as ${r.agent_id}${r.transcript_restored ? ", continuing its previous transcript" : ""}.`);
		},

		rehire: async (a, ctx) => {
			await rt.requireIdentity();
			if (a.length !== 1) throw new Error("usage: /team rehire <name|agent_id>");
			const r = await rt.client.post<{ agent_id: string }>("/roster/rehire", { agent: a[0], lead_id: rt.identity!.agent_id }, { token: await rt.commandToken() });
			out(ctx, `Rehired ${a[0]}'s position as ${r.agent_id}, with a fresh context.`);
		},

		link: async (a, ctx) => {
			await rt.requireIdentity();
			if (rt.managed) throw new Error("only the human operator can change whether a link is terminatable");
			if (a.length !== 3 || a[1] !== "terminatable" || !["on", "off"].includes(a[2])) throw new Error("usage: /team link <name|agent_id> terminatable on|off");
			const target = await agent(a[0], ctx);
			await rt.client.post(`/agents/${encodeURIComponent(target)}/link`, { terminatable: a[2] === "on" }, { token: await rt.operatorToken(0) });
			out(ctx, `${a[0]}: dismissal ${a[2] === "on" ? "may stop its team" : "only detaches it"}.`);
		},

		watch: async (a, ctx, yes) => {
			await rt.ready;
			if (rt.managed) throw new Error("managed workers cannot manage team terminals; use the leader session");
			const action = a[0] ?? "open";
			if (!["open", "status", "close", "focus", "debug", "off"].includes(action)) throw new Error("usage: /team watch [open|status|close|off|debug|focus <name|agent_id>] [run_id]");
			// Missing focus target is selected from viable members below.
			const explicitRun = a[action === "focus" ? 2 : 1];
			if (!explicitRun && !rt.identity && (action === "open" || action === "focus" || action === "debug")) {
				await handlers.resume([], ctx, yes);
				if (!rt.identity) return;
			}
			const id = await runId(ctx, explicitRun);
			const focusTarget = action === "focus" ? await agent(a[1], ctx, id) : undefined;
			if (action === "off") {
				if (!(await confirm(ctx, yes, `Disable team terminals for ${id}? Existing workers may be interrupted and restarted detached.`))) return;
				await rt.client.post(`/runs/${encodeURIComponent(id)}/terminal`, { enabled: false }, { token: await rt.commandToken() });
				out(ctx, "Detached worker mode selected. Existing workers restart on their saved transcripts; automatic panes stay off until /team watch open.");
				return;
			}
			const terminal = await rt.client.get<{ enabled?: boolean; backend?: TerminalBackend; socket?: string; location?: TerminalLocation; debug?: boolean }>(`/runs/${encodeURIComponent(id)}/terminal`, { token: await rt.commandToken() });
			if (terminal.enabled === false && (action === "status" || action === "close")) {
				out(ctx, "Detached workers; use /team watch open for interactive member panes.");
				return;
			}
			const opening = action === "open" || action === "focus" || action === "debug";
			let view = await terminalView({ stateDir: rt.paths.dir, runId: id, backend: terminal.backend,
				socket: opening ? undefined : terminal.socket, location: opening ? undefined : terminal.location });
			if (action === "close") {
				if (!(await confirm(ctx, yes, `Close the team view for ${id}? Workers remain running.`))) return;
				if (terminal.debug) await rt.client.post(`/runs/${encodeURIComponent(id)}/terminal`, { backend: terminal.backend, socket: terminal.socket, location: terminal.location, debug: false }, { token: await rt.commandToken() });
				await view.close();
				out(ctx, `Member terminals left running for ${id}; your current ${BACKENDS[view.backend].label} session is unchanged`);
				return;
			}
			if (action === "status") {
				const facts = BACKENDS[view.backend], host = currentHost();
				out(ctx, await view.exists() ? `${facts.beside ? `${facts.label} ${view.opts.location!.window}` : facts.label}: ${(await view.panes()).length} member terminals` : `No member terminals for ${id}. ${host.sessions ? "Use /team watch to open them." : host.unavailable}`);
				return;
			}
			// Validate access and run existence before creating terminal resources.
			await rt.client.tree(id, { token: await rt.commandToken() });
			view = await openTerminals(rt, id, { debug: action === "debug" });
			if (view.reclaimedFrom) out(ctx, `This terminal was still tagged for ${view.reclaimedFrom}. It now hosts ${id}; nothing was stopped or deleted.`);
			const tree = action === "focus" ? await rt.client.tree(id, { token: await rt.commandToken() }) : undefined;
			const target = tree && focusTarget !== tree.root.agent_id ? focusTarget : undefined;
			// A linked team runs in its own session and terminal; there is nothing here to switch to.
			const linkedRun = target ? (await rt.client.me().catch(() => undefined))?.children.find((c) => c.agent_id === target)?.run_id : undefined;
			if (linkedRun) { out(ctx, `${a[1] ?? target} leads its own team ${linkedRun}, linked under you; it runs in its own session, so switch to that terminal or window. Message it with /team send.`); return; }
			const facts = BACKENDS[view.backend];
			if (!facts.beside) {
				// No on-screen panes: switching means handing this terminal to the member.
				if (target) { out(ctx, await attachMember(ctx, view as NativeView, target)); return; }
				out(ctx, "Members run in the built-in session host and keep running when you leave. /team watch focus <name> switches this terminal to one; type /team back there to come back. From another terminal: pi-team-attach <name>.");
				return;
			}
			await view.focus(target ?? "leader");
			out(ctx, `Member ${facts.noun}s open beside Pi in the current ${facts.label} window; interactive members appear automatically. /team watch focus <name> switches to one; /team back in a member returns here.`);
		},

		leave: async (a, ctx, yes) => handlers.join(["none", ...a], ctx, yes),

		back: async (_a, ctx) => {
			await rt.ready;
			if (!rt.managed || !rt.identity) throw new Error("/team back runs in a member's terminal and returns you to the leader; you are already in the leader");
			out(ctx, await leaveToLeader(rt));
		},

		send: async (a, ctx) => {
			await rt.requireIdentity();
			if (!a.length) throw new Error("usage: /team send [name|agent_id] <message>; use -- before multiword text to omit the target");
			const omitted = a.length === 1 || a[0] === "--";
			const to = await agent(omitted ? undefined : a[0], ctx);
			const text = omitted && a[0] !== "--" ? a[0] : a.slice(1).join(" ");
			if (!text) throw new Error("message is required");
			const sent = await rt.agentCall(async () => rt.client.sendMessage({ to, type: "question", payload: { text } }));
			out(ctx, `message ${sent.message_id} sent to ${omitted ? to : a[0]}`);
		},

		init: async (a, ctx) => {
			await rt.ready;
			if (rt.managed) throw new Error("managed workers cannot run /team init; they are enrolled by the controller");
			if (rt.identity) throw new Error(`already enrolled as ${rt.identity.agent_id} in run ${rt.identity.run_id}`);
			let config: Partial<RunConfig> | undefined;
			// --name <name>: how the team appears in /team list (default: the project folder).
			const nameAt = a.indexOf("--name");
			const name = nameAt >= 0 ? a[nameAt + 1] : undefined;
			if (nameAt >= 0 && !name) throw new Error("usage: /team init [--unlimited] [--name <name>] [config-json-path]");
			const configPath = a.find((value, i) => value !== "--unlimited" && value !== "--name" && i !== nameAt + 1);
			if (configPath) {
				const p = resolve(ctx.cwd, configPath);
				config = JSON.parse(readFileSync(p, "utf8")) as Partial<RunConfig>;
			}
			if (a.includes("--unlimited")) config = { ...config, operator_unlimited: true };
			const { spawned } = await rt.ensure();
			const op = await rt.operatorToken();
			const pis = rt.piSession();
			const r = await rt.client.createRun(
				{
					config,
					root: { role: "root", pi_session_id: pis.id, pi_session_path: pis.path, cwd: ctx.cwd, provider: ctx.model?.provider, model: ctx.model?.id },
				},
				{ token: op, idempotencyKey: `init:${pis.id}:${randomUUID()}` },
			);
			initializedRunId = r.run_id;
			// In bb the team is named after the leader's thread, the name the human already sees there.
			const teamName = name ?? (currentHost().host === "bb" ? await bbThreadTitle(process.env.BB_THREAD_ID!) : undefined);
			if (teamName) await rt.client.post(`/runs/${encodeURIComponent(r.run_id)}/settings`, { name: teamName }, { token: op }).catch(() => {});
			rt.adoptNew({ run_id: r.run_id, agent_id: r.root_agent_id, session_id: r.session_id, token: r.token, managed: false, role: "root", pi_session_id: pis.id });
			await rt.refreshRole();
			const e = r.envelope;
			out(
				ctx,
				`team run ${r.run_id} created${spawned ? " (controller started)" : ""}; you are root agent ${r.root_agent_id}.\n` +
					(config?.operator_unlimited ? "policy: UNLIMITED, authorized by the human operator (no numeric resource caps)\n" : `budget: ${cap("$", e.max_subtree_usd)} subtree spend, ${cap("", e.max_subtree_slots)} live descendants, single grant ${cap("", e.max_grant_slots)} slots/${cap("$", e.max_grant_usd)}\n`) +
					"This is a new empty team. Ask the leader to create members, or use /team resume to choose an existing team.",
			);
			const others = await rt.client.listRuns({ token: op }).then((l) => openLeaderHints(l.runs, projectRoot(ctx.cwd), r.run_id), () => undefined);
			if (others) out(ctx, others, "warning");
			const summaries = await summarizerNotice(rt, ctx.cwd, true);
			if (summaries) out(ctx, summaries);
		},

		prune: async (_a, ctx, yes) => {
			await rt.requireIdentity();
			if (rt.managed) throw new Error("only the human operator can prune a team");
			const id = await runId(ctx);
			const token = await rt.commandToken();
			type Activity = { members: { agent_id: string; role: string; run_id: string; live: boolean; busy: boolean; open_tasks: number }[] };
			const act = await rt.client.get<Activity>(`/runs/${encodeURIComponent(id)}/activity`, { token });
			// Only this team's own members: linked teams are independent (dismiss them instead).
			const idle = act.members.filter((m) => m.run_id === id && !m.busy && m.open_tasks === 0);
			if (!idle.length) { out(ctx, "Nothing to prune: every member of this team is working or has open tasks."); return; }
			if (!(await confirm(ctx, yes, `Close ${idle.length} idle member(s) with no open tasks: ${idle.map((m) => m.role).join(", ")}? Their history stays; /team recall brings one back.`))) return;
			for (const m of idle) await rt.client.lifecycle(m.agent_id, { action: "cancel", reason: "pruned: idle with no open tasks", children_policy: "cascade" }, { token });
			out(ctx, `Closed ${idle.length} idle member(s): ${idle.map((m) => m.role).join(", ")}.`);
		},

		host: async (a, ctx) => {
			if (a[0] !== undefined && a[0] !== "refresh") throw new Error("usage: /team host [refresh]");
			out(ctx, describeHost(a[0] === "refresh" ? await rt.detectHost() : currentHost()));
		},

		rename: async (a, ctx) => {
			await rt.requireIdentity();
			if (!a.length) throw new Error("usage: /team rename <name>");
			const id = await runId(ctx);
			const r = await rt.client.post<{ name: string }>(`/runs/${encodeURIComponent(id)}/settings`, { name: a.join(" ") }, { token: await rt.commandToken() });
			out(ctx, `Team ${id} is now "${r.name}".`);
		},

		"exit-policy": async (a, ctx) => {
			await rt.requireIdentity();
			if (a.length > 1 || (a[0] && !["stop", "keep"].includes(a[0]))) throw new Error("usage: /team exit-policy [stop|keep]");
			const id = await runId(ctx);
			const token = await rt.commandToken();
			const r = a[0] ? await rt.client.post<{ on_leader_exit: string }>(`/runs/${encodeURIComponent(id)}/settings`, { on_leader_exit: a[0] }, { token })
				: await rt.client.get<{ on_leader_exit: string }>(`/runs/${encodeURIComponent(id)}/activity`, { token });
			out(ctx, r.on_leader_exit === "keep"
				? "When you quit Pi, this team keeps running in the background. /team resume picks it up later, with a summary of what happened."
				: "When you quit Pi, this team stops (resumably): members finish nothing in the background. /team resume brings it back. /team exit-policy keep changes this.");
		},

		list: async (a, ctx) => {
			if (rt.managed) throw new Error("managed workers can inspect their own team with /team tree");
			const all = a[0] === "all";
			const everything = (await rt.client.listRuns({ token: await rt.commandToken() })).runs;
			const runs = scoped(everything, ctx);
			const project = projectRoot(ctx.cwd);
			const { lines, hidden } = listTeams(runs, { project, all, current: rt.identity?.run_id });
			const head = all ? `Teams for ${project} and teams linked under yours, including empty and closed ones:` : `Teams for ${project}:`;
			const tail = hidden ? `${hidden} more (empty, closed or stopped over a week ago): /team list all` : "";
			const elsewhere = everything.length - runs.length;
			const global = elsewhere ? `${elsewhere} team(s) in other projects are not shown. ${GLOBAL_HINT}` : "";
			out(ctx, [lines.length ? [head, ...lines].join("\n") : "No teams for this project. /team init [--name <name>] creates one.", tail, global].filter(Boolean).join("\n"));
		},

		admin: async (a, ctx, yes) => {
			if (rt.managed) throw new Error("only the human operator can change resource limits");
			const action = a[0] ?? "status";
			if (!["status", "limits", "unlimited", "bounded", "clear-deadlines", "clear-limits", "member-default"].includes(action)) throw new Error("usage: /team admin [status|limits|clear-limits|clear-deadlines|unlimited|bounded|member-default <usd|none>] [run_id]");
			if (action === "member-default") {
				if (!a[1] || (a[1] !== "none" && !(Number(a[1]) >= 0))) throw new Error("usage: /team admin member-default <usd|none> [run_id]");
				const id = await runId(ctx, a[2]);
				const usd = a[1] === "none" ? null : Number(a[1]);
				await rt.client.post(`/runs/${id}/admin`, { mode: "member-default", usd }, { token: await rt.commandToken() });
				out(ctx, usd === null ? `${id}: no default member budget.` : `${id}: teams that join get $${usd} added to their budget.`);
				return;
			}
			const id = await runId(ctx, a[1]);
			const token = await rt.commandToken();
			const read = action === "status" || action === "limits";
			if (!read && !(await confirm(ctx, yes, action === "clear-limits"
				? `Remove every spend, member-count, depth and time limit from ${id}, and resume members those limits paused?`
				: `Apply resource policy ${action} to ${id}? Existing limits may be removed or re-enforced.`))) return;
			type Policy = { mode: string; limits?: string[]; resumed?: string[]; still_paused?: string[] };
			const policy = read ? await rt.client.get<Policy>(`/runs/${id}/admin`, { token })
				: await rt.client.post<Policy>(`/runs/${id}/admin`, { mode: action }, { token });
			const limits = policy.limits === undefined ? [] // older controller
				: policy.limits.length ? [`Limits in force (${policy.limits.length}):`, ...policy.limits.map((l) => `  ${l}`), "Remove all with /team admin clear-limits, or one member's ceiling with /team budget <member> none."]
				: ["No limits in force: spend, member count, depth and run time are unbounded. Set one with /team budget <member> <usd>."];
			const cleared = action === "clear-limits" ? [
				`Resumed ${policy.resumed?.length ?? 0} member(s) that a limit had paused.`,
				...(policy.still_paused?.length ? [`Still paused (no limit-caused pause recorded; resume with /team budget <member> none --resume): ${policy.still_paused.join(", ")}`] : []),
			] : [];
			out(ctx, [`Human operator policy for ${id}: ${policy.mode.toUpperCase()}${action === "clear-deadlines" ? " — saved session/runtime deadlines cleared for all members; budgets unchanged; paused members remain paused" : action === "unlimited" ? " — global spend, member-count and recursion-depth caps are bypassed; explicit worker budgets and deadlines remain enforced" : ""}`, ...cleared, ...limits].join("\n"));
		},

		resume: async (a, ctx, yes) => {
			await rt.ready;
			if (rt.managed) throw new Error("managed workers cannot resume a different team; use the leader Pi");
			if (a.length > 2) throw new Error("usage: /team resume [run_id] [name|agent_id] [--yes]");
			if (!a[0] && !rt.identity) {
				try { await rt.operatorToken(0); }
				catch { out(ctx, "No resumable teams. Use /team init to create a new team, then ask the leader to add members."); return; }
			}
			const op = await rt.commandToken();
			const runs = (await rt.client.listRuns({ token: op })).runs;
			let target = a[0];
			if (!target) {
				const choices = projectFirst(scoped(runs, ctx).filter(resumable).sort((x, y) => (y.active_members ?? y.agents - 1) - (x.active_members ?? x.agents - 1) || y.created_at.localeCompare(x.created_at)), projectRoot(ctx.cwd));
				if (!choices.length) { out(ctx, `No resumable teams for this project. Use /team init to create a new team, then ask the leader to add members.${runs.some(resumable) ? ` ${GLOBAL_HINT}` : ""}`); return; }
				if (choices.length === 1) target = choices[0].run_id;
				else {
					if (!dialogs(ctx)) {
						out(ctx, `Resumable teams:\n${choices.map(runLabel).join("\n")}\nUse /team resume <run_id> to attach, then /team watch.`);
						return;
					}
					const labels = choices.map((r) => runLabel(r) + (r.run_id === rt.identity?.run_id ? " · current" : ""));
					const selected = await ctx.ui.select("Resume a team", labels);
					if (!selected) return;
					target = choices[labels.indexOf(selected)]?.run_id;
					if (!target) return;
				}
			}
			const run = runs.find((r) => r.run_id === target);
			if (!run) throw new Error(`team ${target} not found; /team resume lists resumable teams`);
			requireInScope(runs, target, ctx, "resume");
			if (!a[1] && !resumable(run)) throw new Error(`team ${target} cannot be resumed (${run.root_status ?? run.status}); /team resume lists active teams`);
			const member = a[1] ? await rt.client.resolveAgent(a[1], target, { token: op }) : undefined;
			// A healthy attached team needs no takeover; a team stopped elsewhere still resumes.
			if (rt.identity?.run_id === target && !run.stopped && (!member || member === rt.identity.agent_id)) {
				out(ctx, `Already attached to ${runLabel(run)}. Use /team watch to open its members.`);
				return;
			}
			let emptyNewRoot: string | undefined;
			if (rt.identity && rt.identity.run_id === initializedRunId && rt.identity.run_id !== target) {
				const me = await rt.client.me();
				if (me.is_root && runs.find((r) => r.run_id === initializedRunId)?.agents === 1 && !me.children.length && !me.tasks.length && !me.inbox_pending && !me.pending_proposals_to_review) emptyNewRoot = me.agent_id;
			}
			if (!(await confirm(ctx, yes, `Attach to ${target} as ${member ?? "its root"}, replacing its existing session${emptyNewRoot ? ` and cancel unused empty team ${initializedRunId}` : ""}?`))) return;
			// Resume and fresh attach share the runtime identity-transition queue.
			await rt.attach(target, member, { resume: true });
			if (emptyNewRoot) {
				try { await rt.client.lifecycle(emptyNewRoot, { action: "cancel", reason: "unused init replaced by resume", children_policy: "cascade" }, { token: op }); }
				catch (e) { out(ctx, `Attached, but could not retire the unused empty team: ${errText(e)}`, "warning"); }
			}
			initializedRunId = undefined;
			// Teams created before limits became opt-in still carry their saved caps: say so up front.
			const saved = await rt.client.get<{ limits?: string[] }>(`/runs/${target}/admin`, { token: op }).then((r) => r.limits ?? [], () => []);
			const summaries = await summarizerNotice(rt, ctx.cwd, true);
			if (summaries) out(ctx, summaries);
			out(ctx, `Resumed ${runLabel(run)}. Use /team tree to inspect members, then /team watch to open their Pi panes.${saved.length ? `\nThis team has ${saved.length} saved limit(s) that can block or pause members. /team admin limits lists them; /team admin clear-limits removes them all.` : ""}`);
			if (!member) {
				const away = await rt.client.get<AwaySummary>(`/runs/${encodeURIComponent(target)}/away`, { token: await rt.commandToken() }).catch(() => undefined);
				const text = away && formatAway(away);
				if (text) out(ctx, text);
			}
		},

		tree: async (a, ctx) => {
			const t = await rt.client.tree(await runId(ctx, a.find((arg) => arg !== "--all")), { token: await rt.commandToken() }, !a.includes("--all"), true);
			out(ctx, formatTree(t, rt.identity?.agent_id));
		},

		summarizer: async (a, ctx) => {
			await rt.ready;
			if (rt.managed) throw new Error("only the human's Pi sets up team summaries");
			const project = projectRoot(ctx.cwd);
			const sub = a[0] ?? "status";
			if (sub === "status") {
				const { project: p, setting } = await readSummarizer(rt, project);
				out(ctx, summarizerLine(setting, p) ?? SUMMARIZER_OFFER);
			} else if (sub === "setup") out(ctx, await setupSummarizer(rt, { hasUI: dialogs(ctx), ui: ctx.ui, modelRegistry: ctx.modelRegistry }, project));
			else if (sub === "use") {
				if (!a[1]) throw new Error("usage: /team summarizer use <provider/model>");
				const model = resolveAvailableModel(ctx, a[1]).id;
				await writeSummarizer(rt, project, { state: "enabled", model });
				out(ctx, `Team summaries are on for ${project}, written by ${model}.`);
			} else if (sub === "off") {
				await writeSummarizer(rt, project, { state: "declined" });
				out(ctx, `Team summaries declined for ${project}. /team summarizer setup turns them on later.`);
			} else throw new Error("usage: /team summarizer [status|setup|use <provider/model>|off]");
		},

		browse: async (a, ctx) => out(ctx, showView(await view("browse", a, ctx))),
		history: async (a, ctx) => {
			const v = await view("history", a, ctx);
			if (!v.events.length && !v.summaries.length && !v.detail) {
				if (v.member_id !== v.agent_id) { out(ctx, `No history with ${v.role}.`); return; }
				const { setting } = await readSummarizer(rt, projectRoot(ctx.cwd));
				out(ctx, a[0] === "summaries" && a.length > 1 ? `No summaries mention "${a.slice(1).filter((x) => !x.startsWith("--")).join(" ")}".` : setting?.state === "enabled" ? "No summaries yet: one is made when someone reads the brief and enough has happened." : SUMMARIZER_OFFER);
				return;
			}
			out(ctx, showView(v, a));
		},
		brief: async (a, ctx) => out(ctx, showView(await view("brief", a, ctx))),

		status: async (_a, ctx) => {
			await rt.ready;
			const lines: string[] = [];
			try {
				const h = await ping(rt.paths);
				lines.push(`controller: up pid ${h.pid} id ${h.controller_id} epoch ${h.fencing_epoch} protocol ${h.protocol}/schema ${h.schema} · live workers ${h.live_workers} · state ${h.state_dir}`);
			} catch (e) {
				lines.push(isUnavailable(e) ? `controller: not running (auto-starts on /team init or /team resume) — socket ${rt.paths.socket}` : `controller: ${errText(e)}`);
			}
			const id = rt.identity;
			if (!id) lines.push(`identity: not enrolled${rt.fenced ? " (fenced)" : ""}${rt.notice ? ` — ${rt.notice}` : ""}`);
			else {
				lines.push(`identity: ${id.role ?? "agent"} ${id.agent_id} · run ${id.run_id} · session ${id.session_id}${id.managed ? " · managed worker" : ""}`);
				try {
					const me = await rt.agentCall(() => rt.client.me());
					lines.push(
						`manager: ${me.parent ? `${me.parent.role} [${me.parent.agent_id}]` : "(root)"} · reports ${me.children.length} · tasks ${me.tasks.length} · inbox ${me.inbox_pending} · reviews ${me.pending_proposals_to_review} · desired ${me.desired_state}`,
					);
					if (me.is_root && !me.children.some((c) => !TERMINAL_STATUSES.has(c.status))) lines.push("team: no active members. Ask the leader to create members, or /team resume to choose another team.");
				} catch (e) {
					lines.push(`org context: ${errText(e)}`);
				}
			}
			lines.push(`extension: v${LOADED_VERSION} · source ${LOADED_SOURCE}`);
			out(ctx, lines.join("\n"));
		},

		version: async (_a, ctx) => {
			const lines = [`extension: v${LOADED_VERSION} · source ${LOADED_SOURCE}`];
			try {
				const health = await ping(rt.paths);
				lines.push(`controller: ${health.package_version ? `v${health.package_version}` : "unknown version (older controller; restart to update)"} · pid ${health.pid} · source ${health.source_root ?? "unknown"} · state ${health.state_dir}`);
			} catch { lines.push(`controller: not running · state ${rt.paths.dir}`); }
			out(ctx, lines.join("\n"));
		},

		budget: async (a, ctx, yes) => {
			const resume = a.includes("--resume");
			a = a.filter((arg) => arg !== "--resume");
			const isValue = (s: string | undefined) => s !== undefined && s.trim() !== "" && (s === "none" || Number.isFinite(Number(s)));
			const implicitValue = a.length === 1 && isValue(a[0]);
			const value = implicitValue ? a[0] : a[1];
			if (value !== undefined && !isValue(value)) throw new Error("usage: /team budget [name|agent_id] [total_usd|none] [--resume]");
			const target = implicitValue ? undefined : a[0] ?? rt.identity?.agent_id;
			const tok = await rt.commandToken();
			const id = await agent(target, ctx);
			if (value !== undefined && !(await confirm(ctx, yes, value === "none"
				? `Remove ${id}'s own spend ceiling${resume ? " and resume it" : ""}? It will share its lead's budget (unbounded if the lead is).`
				: `Set ${id} total spend ceiling to $${value}${resume ? " and resume it" : ""}? This is not additional credit.`))) return;
			const budget = value === undefined ? await rt.client.budget(id, { token: tok }) : await rt.client.post<import("../shared/protocol.ts").BudgetView>(`/budgets/${encodeURIComponent(id)}`, { max_cost_usd: value === "none" ? null : Number(value), resume }, { token: tok });
			out(ctx, formatBudget(budget));
		},

		model: async (a, ctx) => {
			if (!a.length) throw new Error("usage: /team model [name|agent_id] <provider/model>");
			const token = await rt.commandToken();
			const omitted = a.length === 1 || a[0] === "--";
			const id = await agent(omitted ? undefined : a[0], ctx);
			const model = omitted && a[0] !== "--" ? a[0] : a.slice(1).join(" ");
			const result = await rt.client.post(`/agents/${encodeURIComponent(id)}/model`, { model: resolveAvailableModel(ctx, model) }, { token });
			out(ctx, JSON.stringify(result, null, 2));
		},

		inbox: async (_a, ctx) => {
			await rt.requireIdentity();
			const got = await rt.deliverInbox({ triggerTurn: false });
			out(ctx, got.length ? `delivered ${got.length} message(s) into this session (next turn will see them)` : "inbox: no new messages");
		},

		proposals: async (_a, ctx) => {
			await rt.requireIdentity();
			const [rev, mine] = await Promise.all([rt.agentCall(() => rt.client.proposals("review")), rt.agentCall(() => rt.client.proposals("mine"))]);
			out(
				ctx,
				[`to review (${rev.proposals.length}):`, ...rev.proposals.map(formatProposal), `mine (${mine.proposals.length}):`, ...mine.proposals.map(formatProposal)].join("\n"),
			);
		},

		events: async (a, ctx) => {
			const r = await rt.client.events({ run_id: await runId(ctx, a[0]), limit: 500 }, { token: await rt.commandToken() });
			out(ctx, formatEvents(r.events));
		},

		inspect: async (a, ctx) => {
			out(ctx, formatInspect(await rt.client.inspect(await agent(a[0], ctx), { token: await rt.commandToken() })));
		},

		stop: async (a, ctx, yes) => {
			await rt.ready;
			if (rt.managed) throw new Error("managed workers cannot stop whole teams; use the operator Pi");
			if (a.length > 1) throw new Error("usage: /team stop [run_id] [--yes]");
			const token = await rt.commandToken();
			const runs = (await rt.client.listRuns({ token })).runs;
			const target = a[0] ?? rt.identity?.run_id ?? await choose(ctx, "Stop a whole team", scoped(runs, ctx).filter((r) => resumable(r) && !r.stopped), (r) => r.run_id, runLabel);
			// Invalid explicit references must never reach a confirmation prompt.
			if (!runs.some((r) => r.run_id === target)) throw new Error(`team ${target} not found; /team list shows active teams`);
			requireInScope(runs, target, ctx, "stop");
			if (!(await confirm(ctx, yes, `Stop whole team ${target}? Identities, tasks and transcripts are preserved for /team resume.`))) return;
			const result = await rt.client.stopTeam(target, { token });
			rt.suspendTeamIdentity(target);
			out(ctx, `Team ${target}: ${result.state} (operation ${result.operation_id}).${result.error ? ` Cleanup error: ${result.error}` : ""} Resume with /team resume ${target}.`, result.error ? "warning" : "info");
		},
		remove: async (a, ctx, yes) => {
			await rt.ready;
			if (rt.managed) throw new Error("managed workers cannot remove teams; use the operator Pi");
			if (a.length > 1) throw new Error("usage: /team remove [run_id] [--yes]");
			const token = await rt.commandToken();
			const runs = (await rt.client.listRuns({ token })).runs;
			const target = a[0] ?? await choose(ctx, "Permanently remove a whole team", scoped(runs, ctx), (r) => r.run_id, runLabel);
			if (!runs.some((r) => r.run_id === target)) throw new Error(`team ${target} not found; /team list all shows this project's teams`);
			requireInScope(runs, target, ctx, "remove");
			if (!(await confirm(ctx, yes, `Permanently remove whole team ${target}? This cannot be undone. Your root Pi session and worktrees will not be killed or deleted.`))) return;
			const result = await rt.client.removeTeam(target, { confirm_run_id: target }, { token });
			rt.removeTeamIdentity(target);
			out(ctx, `Team ${target}: ${result.state} (operation ${result.operation_id}).${result.error ? ` Cleanup error: ${result.error}` : ""} Pi and worktrees are preserved.`, result.error ? "warning" : "info");
		},
	};

	const runCompletions = async (): Promise<RunSummary[]> => {
		try {
			if (rt.managed) return [];
			const op = await rt.operatorToken(0);
			const r = await rawRequest<{ runs: RunSummary[] }>(rt.paths.socket, "GET", "/runs", { token: op, timeoutMs: 500 });
			return r.runs;
		} catch {
			return [];
		}
	};

	const agentCompletions = async (sub: string, partial: string, prefix = sub, run = rt.identity?.run_id) => {
		if (!run) return [];
		try {
			const token = rt.managed ? rt.identity?.token : await rt.operatorToken(0);
			const t = await rawRequest<import("../shared/protocol.ts").TreeResponse>(rt.paths.socket, "GET", `/runs/${encodeURIComponent(run)}/tree?active_only=1`, { token, timeoutMs: 500 });
			const flat = (n: typeof t.root): typeof t.root[] => [n, ...n.children.flatMap(flat)];
			const nodes = flat(t.root).slice(1);
			return nodes.filter((n) => n.role.toLowerCase().startsWith(partial.toLowerCase()) || n.agent_id.startsWith(partial)).map((n) => ({
				value: `${prefix} ${JSON.stringify(nodes.filter((x) => x.role.trim().toLowerCase() === n.role.trim().toLowerCase()).length > 1 ? n.agent_id : n.role)}`, label: n.role, description: `${n.agent_id} · ${n.status}`,
			}));
		} catch { return []; }
	};

	pi.registerCommand("team", {
		description: "Recursive agent team: init, resume, join/report-to, dismiss, roster, recall, rehire, link, reporting, attention, tree, status, budget, model, inbox, proposals, events, inspect, stop, remove, watch, send (see /team help)",
		getArgumentCompletions: async (prefix: string) => {
			const parts = prefix.split(/\s+/);
			if (parts.length <= 1) {
				const items = SUBCOMMANDS.filter((s) => s.name.startsWith(parts[0] ?? "")).map((s) => ({ value: s.name, label: s.name, description: `${s.args} ${s.help}`.trim() }));
				return items.length ? items : null;
			}
			const [typed, partial = ""] = parts;
			const sub = ALIASES[typed] ?? typed;
			if (["budget", "model", "inspect", "send"].includes(sub) && parts.length === 2) return await agentCompletions(sub, partial);
			if (sub === "watch" && partial === "focus" && parts.length === 3) return await agentCompletions(sub, parts[2], "watch focus");
			if (sub === "resume" && parts.length === 3) return await agentCompletions(sub, parts[2], `resume ${partial}`, partial);
			if (sub === "join" || sub === "resume" || sub === "tree" || sub === "events" || (["stop", "remove"].includes(sub) && parts.length === 2)) {
				if (parts.length > 2) return null;
				const everything = await runCompletions();
				// join only places this team under another, so it offers every team; the rest stay in scope.
				const runs = projectFirst(sub === "join" ? everything : scoped(everything), projectRoot(rt.ctx?.cwd ?? process.cwd()));
				const items = runs.filter((r) => r.run_id.startsWith(partial) &&
					((sub !== "stop" && sub !== "resume") || resumable(r)) && (sub !== "stop" || !r.stopped)).map((r) => ({ value: `${typed} ${r.run_id}`, label: r.run_id, description: completionLabel(r) }));
				return items.length ? items : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			rt.ctx = rt.ctx ?? ctx;
			let sub = "help";
			try {
				typedCommand = args.trim() || "help";
				const [typed = "help", ...rest] = splitArgs(args);
				const command = ALIASES[typed] ?? typed;
				sub = typed;
				const h = handlers[command];
				if (!h) {
					out(ctx, `unknown subcommand '${sub}'.\n${helpText(pi, rt)}`, "warning");
					return;
				}
				const supportsYes = ["stop", "remove", "admin", "budget", "join", "leave", "dismiss", "prune", "reporting", "watch", "resume"].includes(command);
				const yes = supportsYes && rest.includes("--yes");
				await h(yes ? rest.filter((arg) => arg !== "--yes") : rest, ctx, yes);
			} catch (e) {
				if (e instanceof SelectionCancelled) return;
				out(ctx, `/team ${sub}: ${errText(e)}`, "error");
			}
		},
	});
}

/** On startup in a project that already has teams, say so once (never blocks, never creates state). */
/** What summaries do in this project: on with which model, declined, or (if teams exist here) the offer. Never throws. */
export async function summarizerNotice(rt: TeamRuntime, cwd: string, offer: boolean): Promise<string | undefined> {
	try {
		if (rt.managed || !existsSync(rt.paths.db)) return undefined;
		const { project, setting } = await readSummarizer(rt, projectRoot(cwd));
		return summarizerLine(setting, project) ?? (offer ? SUMMARIZER_OFFER : undefined);
	} catch {
		return undefined;
	}
}

/** On session start: one line when teams anywhere spend with no open leader session (they would go unnoticed otherwise). */
export async function orphanNotice(rt: TeamRuntime, ctx: { hasUI: boolean; ui: { notify(text: string, level?: "info" | "warning" | "error"): void } }): Promise<void> {
	try {
		if (rt.managed || !ctx.hasUI || !existsSync(rt.paths.db)) return;
		const line = orphansLine((await rt.client.listRuns({ token: await rt.commandToken() })).runs);
		if (line) ctx.ui.notify(line, "warning");
	} catch {
		/* best effort */
	}
}

/** On session start: say which model summarizes here (or that it was declined), or offer it where teams exist. */
export async function summarizerStartNotice(rt: TeamRuntime, ctx: { cwd: string; hasUI: boolean; ui: { notify(text: string, level?: "info" | "warning" | "error"): void } }): Promise<void> {
	if (!ctx.hasUI || rt.managed) return;
	let teamsHere = !!rt.identity;
	if (!teamsHere) {
		try { teamsHere = listTeams((await rt.client.listRuns({ token: await rt.commandToken() })).runs, { project: projectRoot(ctx.cwd) }).shown.length > 0; } catch { /* no controller yet */ }
	}
	const line = await summarizerNotice(rt, ctx.cwd, teamsHere);
	if (line) ctx.ui.notify(line, "info");
}

export async function projectTeamsNotice(rt: TeamRuntime, ctx: { cwd: string; hasUI: boolean; ui: { notify(text: string, level?: "info" | "warning" | "error"): void } }): Promise<void> {
	try {
		if (rt.managed || rt.identity || !ctx.hasUI || !existsSync(rt.paths.db)) return;
		const runs = (await rt.client.listRuns({ token: await rt.commandToken() })).runs;
		const hints = openLeaderHints(runs, projectRoot(ctx.cwd));
		if (hints) { ctx.ui.notify(hints, "warning"); return; }
		const { shown } = listTeams(runs, { project: projectRoot(ctx.cwd) });
		if (!shown.length) return;
		const names = shown.slice(0, 3).map((r) => `${r.name ?? r.run_id} (${r.stopped ? "stopped" : (r.live_members ?? 0) > 0 ? `${r.live_members} live` : "idle"})`).join(", ");
		ctx.ui.notify(`${shown.length} team${shown.length > 1 ? "s" : ""} for this project: ${names}${shown.length > 3 ? ", …" : ""}. /team list shows what each did; /team resume picks one up.`, "info");
	} catch {
		/* best effort */
	}
}
