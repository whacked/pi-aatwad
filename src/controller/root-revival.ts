// Root launches require a separate, explicit operator grant. Never infer it from link policy.
import { fileURLToPath } from "node:url";
import { postMessage } from "./messaging.ts";
import { rootHandoff } from "../shared/root-session.ts";
import { backendFacts } from "../terminal/backends.ts";
import type { Ctx, Principal, ReqScope } from "./context.ts";
import { get, run, newId, nowIso, emit } from "./db.ts";
import { getAgent, getRun, runConfig, isTerminal } from "./queries.ts";
import { linkOfChild } from "./reporting.ts";
import { fail } from "./errors.ts";
import { obj, onlyKeys } from "./validate.ts";
import { resumeWithCascade, teamLifecycleState } from "./team-lifecycle.ts";
import { assertRootAvailable, readWriter, validateRoot, writerState, type SavedRoot } from "../shared/root-session.ts";

export interface RootRevival { external?: import("../terminal/revival.ts").ExternalRevival; saved: SavedRoot; enabled: boolean; sleeping?: string; terminal?: import("../shared/protocol.ts").TerminalOptions; terminal_run_id?: string }
function checked<T>(fn: () => T): T {
 try { return fn(); } catch (e) { fail("CONFLICT", String((e as Error).message)); }
}
function handoff(saved: SavedRoot) { return rootHandoff(saved, fileURLToPath(new URL("../extension/index.ts", import.meta.url)), process.env.PI_TEAM_PI_BIN ?? "pi"); }
function access(ctx: Ctx, p: Principal, id: string): void {
 const root = getRun(ctx.db, id).root_agent_id;
 if (p.kind !== "operator" && p.actor_id !== root && linkOfChild(ctx.db, root)?.parent_agent_id !== p.actor_id) fail("FORBIDDEN", "only the root, its direct supervisor or operator may inspect revival");
}
export function revivalStatus(ctx: Ctx, p: Principal, id: string) {
 access(ctx, p, id);
 const policy = runConfig(ctx.db, id).root_revival;
 const root = getRun(ctx.db, id).root_agent_id;
 const intent = get(ctx.db, "SELECT status, last_error FROM spawn_intents WHERE agent_id = ?", root);
 let owner: string = "unconfigured";
 if (policy) { try { validateRoot(policy.saved); const w = readWriter(policy.saved.path); owner = w ? writerState(w) : "unknown"; } catch { owner = "unknown"; } }
 return { policy: policy ?? null, owner, intent: intent ?? null, handoff: policy ? handoff(policy.saved) : null };
}
export function configureRevival(ctx: Ctx, p: Principal, id: string, body: unknown) {
 if (p.kind !== "operator") fail("FORBIDDEN", "root launch permission requires the human operator");
 const b = obj(body); onlyKeys(b, ["enabled", "saved", "pid"]);
 if (typeof b.enabled !== "boolean") fail("INVALID", "enabled must be boolean");
 const cfg = runConfig(ctx.db, id), root = getAgent(ctx.db, getRun(ctx.db, id).root_agent_id);
 if (b.enabled) {
  const saved = checked(() => validateRoot(b.saved as SavedRoot));
  const session = get(ctx.db, "SELECT * FROM sessions WHERE id = ?", root.current_session_id);
  const owner = readWriter(saved.path);
  if (!session || session.harness !== "pi" || session.pi_session_id !== saved.id || session.pi_session_path !== saved.path || !owner || owner.pid !== b.pid || writerState(owner) !== "alive") fail("CONFLICT", "configure from the live root's exact saved Pi conversation");
  cfg.root_revival = { saved, enabled: true };
  run(ctx.db, "UPDATE sessions SET pid = ?, process_started_at = ? WHERE id = ?", owner.pid, owner.started, session.id);
 } else if (cfg.root_revival) cfg.root_revival.enabled = false;
 run(ctx.db, "UPDATE runs SET config_json = ? WHERE id = ?", JSON.stringify(cfg), id);
 if (!b.enabled) run(ctx.db, "UPDATE spawn_intents SET status = 'CANCELLED', updated_at = ? WHERE agent_id = ? AND status = 'PENDING'", nowIso(), root.id);
 emit(ctx.db, { run_id: id, actor_id: p.actor_id, type: "root.revival_configured", entity_id: root.id, payload: { enabled: b.enabled } });
 return revivalStatus(ctx, p, id);
}
export function reviveRoot(ctx: Ctx, p: Principal, scope: ReqScope, id: string, body: unknown = {}) {
 const b = obj(body); onlyKeys(b, ["terminal", "terminal_run_id", "external"]);
 const db = ctx.db, root = getAgent(db, getRun(db, id).root_agent_id);
 if (p.kind !== "operator" && linkOfChild(db, root.id)?.parent_agent_id !== p.actor_id) fail("FORBIDDEN", "only the direct supervisor or operator may revive a root");
 const cfg = runConfig(db, id), policy = cfg.root_revival;
 if (!policy?.enabled) fail("FORBIDDEN", "operator has not authorized native root revival");
 if (isTerminal(root.status)) fail("CONFLICT", "root is terminal");
 const intent = get(db, "SELECT * FROM spawn_intents WHERE agent_id = ?", root.id);
 if (intent && ["PENDING", "LAUNCHING", "LAUNCHED"].includes(intent.status)) fail("CONFLICT", "root launch already pending or outcome unknown");
 checked(() => assertRootAvailable(policy.saved));
 const state = teamLifecycleState(db, id)?.state;
 if (state === "CLEANING") fail("CONFLICT", "team cleanup must finish before revival");
 if (state === "STOPPED") resumeWithCascade(ctx, scope, id, p.actor_id);
 delete policy.sleeping;
 delete policy.terminal; delete policy.terminal_run_id; delete policy.external;
 if (b.external !== undefined) {
  if (b.terminal !== undefined) fail("INVALID", "choose current or dedicated presentation, not both");
  const external = obj(b.external); onlyKeys(external, ["backend", "socket"]);
  if (external.backend !== "rex" && external.backend !== "tmux") fail("INVALID", "external revival backend must be rex or tmux");
  if (external.backend === "rex" && (typeof external.socket !== "string" || !external.socket.startsWith("/"))) fail("INVALID", "external Rex requires a local absolute socket");
  if (external.backend === "tmux" && external.socket !== undefined) fail("INVALID", "external tmux uses only its dedicated server");
  policy.external = { backend: external.backend, ...(external.backend === "rex" ? { socket: external.socket as string } : {}) };
 }
 if (b.terminal !== undefined) {
  const t = obj(b.terminal); onlyKeys(t, ["backend", "socket", "location"]);
  if (t.backend !== undefined && !["rex", "tmux", "native"].includes(String(t.backend))) fail("INVALID", "revival requires an exact-session native terminal");
  if (typeof t.socket !== "string" || !t.socket) fail("INVALID", "terminal socket required");
  const l = obj(t.location); onlyKeys(l, ["window", "leader"]);
  if (typeof l.window !== "string" || typeof l.leader !== "string" || !backendFacts(t.backend as "rex" | "tmux" | "native" | undefined).validLocation({ window: l.window, leader: l.leader })) fail("INVALID", "invalid terminal location");
  if (typeof b.terminal_run_id !== "string" || (p.kind === "agent" && b.terminal_run_id !== p.run_id)) fail("FORBIDDEN", "presentation must belong to the caller team");
  getRun(db, b.terminal_run_id);
  policy.terminal = { backend: t.backend as "rex" | "tmux" | "native" | undefined, socket: t.socket, location: { window: l.window, leader: l.leader } };
  policy.terminal_run_id = b.terminal_run_id;
 }
 // Resume may have changed lifecycle metadata: do not overwrite it with an older snapshot.
 const fresh = runConfig(db, id); fresh.root_revival = policy;
 run(db, "UPDATE runs SET config_json = ? WHERE id = ?", JSON.stringify(fresh), id);
 run(db, "UPDATE agents SET desired_state = 'RUNNING', status = 'RUNNING', pi_session_path = ?, cwd = ? WHERE id = ?", policy.saved.path, policy.saved.cwd, root.id);
 if (intent) run(db, "UPDATE spawn_intents SET status = 'PENDING', attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?", nowIso(), intent.id);
 else run(db, "INSERT INTO spawn_intents(id, agent_id, role_index, ordinal, status, created_at, updated_at, spec_json) VALUES (?,?,0,0,'PENDING',?,?,?)", newId("spawn"), root.id, nowIso(), nowIso(), JSON.stringify({ responsibility: "Resume the same root conversation. If human interaction is required, use team_root_sleep; do not loop or guess." }));
 emit(db, { run_id: id, actor_id: p.actor_id, type: "root.revival_requested", entity_id: root.id, payload: { conversation_id: policy.saved.id } });
 scope.after(() => ctx.kick());
 return { run_id: id, agent_id: root.id, state: "PENDING", conversation_id: policy.saved.id };
}
export function sleepRoot(ctx: Ctx, p: Principal, id: string, body: unknown) {
 const b = obj(body); onlyKeys(b, ["reason"]);
 if (typeof b.reason !== "string" || !b.reason.trim()) fail("INVALID", "interaction-needed reason required");
 const root = getAgent(ctx.db, getRun(ctx.db, id).root_agent_id);
 if (p.kind !== "agent" || p.actor_id !== root.id) fail("FORBIDDEN", "only the revived root may sleep itself");
 const s = get(ctx.db, "SELECT spawn_intent_id FROM sessions WHERE id = ?", p.session_id);
 const cfg = runConfig(ctx.db, id);
 if (!s?.spawn_intent_id || !cfg.root_revival) fail("FORBIDDEN", "not a revived root execution");
 cfg.root_revival.sleeping = b.reason;
 run(ctx.db, "UPDATE runs SET config_json = ? WHERE id = ?", JSON.stringify(cfg), id);
 run(ctx.db, "UPDATE spawn_intents SET status = 'CANCELLED', updated_at = ? WHERE agent_id = ?", nowIso(), root.id);
 const command = handoff(cfg.root_revival.saved);
 const lead = linkOfChild(ctx.db, root.id);
 if (lead) postMessage(ctx.db, { run_id: lead.parent_run_id, from: root.id, to: lead.parent_agent_id, type: "system.notice", payload: { kind: "root_interaction_needed", text: `Root needs human interaction: ${b.reason}\nResume manually: ${command}` } });
 emit(ctx.db, { run_id: id, actor_id: root.id, type: "root.interaction_needed", entity_id: root.id, payload: { reason: b.reason, handoff: command } });
 return { sleeping: true, saved: cfg.root_revival.saved, reason: b.reason };
}
