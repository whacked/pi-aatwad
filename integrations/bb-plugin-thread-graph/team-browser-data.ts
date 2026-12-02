import type { StandardSchemaV1 } from "@get-bb/plugin-sdk";

export type BrowserKind = "browse" | "brief" | "history";
export interface BrowserRun { run_id: string; name: string; root_agent_id: string; status: string; reports_to_run_id: string | null }
export interface BrowserView {
 kind: BrowserKind; agent_id: string; member_id: string; run_id: string; role: string; status: string;
 as_of_seq: number; truncated: boolean;
 members: { agent_id: string; run_id: string; role: string; status: string; observed_state: string; source: "agent" }[];
 events: { seq: number; at: string; kind: string; source: "event" | "message"; detail?: string; actor?: string; task_id?: string }[];
 summaries: { summary_id: string; to_seq: number; at: string; source: "model-summary"; model: string; text: string }[];
 next_member: string | null; next_event: number | null; next_summary: number | null;
 needs_you?: { unread: number; proposals: number; messages: { from: string; type: string; preview: string }[] };
 tasks?: { task_id: string; owner_id: string; title: string; status: string }[];
 detail?: { task_id: string; title: string; briefing: string };
}
export type BrowserResult = { state: "ready"; view: BrowserView } | { state: "select" | "expired" | "revoked" | "unavailable" };
export interface BrowserQuery { kind: BrowserKind; member?: string; after_member?: string; before_seq?: number; limit?: number; q?: string; detail?: string }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length <= 2048;
const id = (v: unknown): v is string => str(v) && v.length > 0 && v.length <= 128;
const num = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);
const nullable = (v: unknown, check: (v: unknown) => boolean) => v === null || check(v);
function array<T>(v: unknown, parse: (v: unknown) => T): T[] {
 if (!Array.isArray(v) || v.length > 25) throw Error("Invalid browser response");
 return v.map(parse);
}
function required(v: unknown, check: (v: unknown) => boolean): void { if (!check(v)) throw Error("Invalid browser response"); }
export function parseRuns(v: unknown): BrowserRun[] {
 if (!object(v)) throw Error("Invalid runs");
 if (!Array.isArray(v.runs) || v.runs.length > 5000) throw Error("Invalid runs");
 return v.runs.map((r: unknown) => {
  if (!object(r)) throw Error("Invalid run");
  required(r.run_id, id); required(r.root_agent_id, id); required(r.status, str);
  required(r.name, (x) => x === undefined || str(x)); required(r.reports_to_run_id, (x) => x === undefined || nullable(x, id));
  return { run_id: r.run_id as string, root_agent_id: r.root_agent_id as string, name: (r.name as string | undefined) ?? r.run_id as string, status: r.status as string, reports_to_run_id: (r.reports_to_run_id as string | null | undefined) ?? null };
 });
}
export function parseView(v: unknown): BrowserView {
 if (!object(v)) throw Error("Invalid browser response");
 required(v.kind, (x) => x === "browse" || x === "brief" || x === "history");
 for (const key of ["agent_id", "member_id", "run_id"]) required(v[key], id);
 for (const key of ["role", "status"]) required(v[key], str);
 required(v.as_of_seq, num); required(v.truncated, (x) => typeof x === "boolean");
 for (const key of ["next_member", "next_event", "next_summary"]) required(v[key], (x) => nullable(x, key === "next_member" ? id : num));
 const members = array(v.members, (x) => {
  if (!object(x)) throw Error("Invalid member");
  for (const k of ["agent_id", "run_id"]) required(x[k], id);
  for (const k of ["role", "status", "observed_state"]) required(x[k], str);
  required(x.source, (s) => s === "agent");
  return { agent_id: x.agent_id as string, run_id: x.run_id as string, role: x.role as string, status: x.status as string, observed_state: x.observed_state as string, source: "agent" as const };
 });
 const events = array(v.events, (x) => {
  if (!object(x)) throw Error("Invalid event");
  required(x.seq, num); for (const k of ["at", "kind"]) required(x[k], str);
  required(x.source, (s) => s === "event" || s === "message");
  required(x.detail, (s) => optional(s, str)); required(x.actor, (s) => optional(s, str)); required(x.task_id, (s) => optional(s, id));
  return { seq: x.seq as number, at: x.at as string, kind: x.kind as string, source: x.source as "event" | "message", ...(x.detail !== undefined ? { detail: x.detail as string } : {}), ...(x.actor !== undefined ? { actor: x.actor as string } : {}), ...(x.task_id !== undefined ? { task_id: x.task_id as string } : {}) };
 });
 const summaries = array(v.summaries, (x) => {
  if (!object(x)) throw Error("Invalid summary");
  required(x.summary_id, id); required(x.to_seq, num);
  for (const k of ["at", "model", "text"]) required(x[k], str);
  required(x.source, (s) => s === "model-summary");
  return { summary_id: x.summary_id as string, to_seq: x.to_seq as number, at: x.at as string, model: x.model as string, text: x.text as string, source: "model-summary" as const };
 });
 let detail: BrowserView["detail"];
 if (v.detail !== undefined) {
  if (!object(v.detail)) throw Error("Invalid detail");
  required(v.detail.task_id, id); required(v.detail.title, str); required(v.detail.briefing, (x) => typeof x === "string" && x.length <= 65536);
  detail = { task_id: v.detail.task_id as string, title: v.detail.title as string, briefing: v.detail.briefing as string };
 }
 let needsYou: BrowserView["needs_you"];
 if (v.needs_you !== undefined) {
  if (!object(v.needs_you)) throw Error("Invalid needs_you");
  required(v.needs_you.unread, num); required(v.needs_you.proposals, num);
  const messages = array(v.needs_you.messages, (x) => {
   if (!object(x)) throw Error("Invalid unread message");
   required(x.from, id); required(x.type, str); required(x.preview, str);
   return { from: x.from as string, type: x.type as string, preview: x.preview as string };
  });
  needsYou = { unread: v.needs_you.unread as number, proposals: v.needs_you.proposals as number, messages };
 }
 const tasks = v.tasks === undefined ? undefined : array(v.tasks, (x) => {
  if (!object(x)) throw Error("Invalid task");
  required(x.task_id, id); required(x.owner_id, id); required(x.title, str); required(x.status, str);
  return { task_id: x.task_id as string, owner_id: x.owner_id as string, title: x.title as string, status: x.status as string };
 });
 return { kind: v.kind as BrowserKind, agent_id: v.agent_id as string, member_id: v.member_id as string, run_id: v.run_id as string,
  role: v.role as string, status: v.status as string, as_of_seq: v.as_of_seq as number, truncated: v.truncated as boolean,
  members, events, summaries, next_member: v.next_member as string | null, next_event: v.next_event as number | null,
  next_summary: v.next_summary as number | null,
  ...(needsYou ? { needs_you: needsYou } : {}), ...(tasks ? { tasks } : {}),
  ...(detail ? { detail } : {}) };
}
export function parseQuery(v: unknown): BrowserQuery {
 if (!object(v) || !["browse", "brief", "history"].includes(v.kind as string)) throw Error("Invalid query");
 for (const k of ["member", "after_member", "detail"]) required(v[k], (x) => optional(x, id));
 required(v.q, (x) => optional(x, (s) => typeof s === "string" && s.length <= 120));
 required(v.before_seq, (x) => optional(x, num));
 required(v.limit, (x) => optional(x, (n) => num(n) && (n as number) >= 1 && (n as number) <= 10));
 return { kind: v.kind as BrowserKind, ...Object.fromEntries(["member", "after_member", "detail", "q", "before_seq", "limit"].filter((k) => v[k] !== undefined).map((k) => [k, v[k]])) };
}
function schema<T>(parse: (v: unknown) => T): StandardSchemaV1<T, T> {
 return { "~standard": { version: 1, vendor: "thread-graph", validate(v) { try { return { value: parse(v) }; } catch { return { issues: [{ message: "Invalid browser data" }] }; } } } };
}
const none = schema<null>((v) => { if (v !== null) throw Error(); return null; });
const runId = schema<string>((v) => { if (!id(v)) throw Error(); return v; });
const runs = schema<BrowserRun[]>(arrayRuns);
function arrayRuns(v: unknown) { return parseRuns({ runs: v }); }
const result = schema<BrowserResult>((v) => { if (!object(v)) throw Error(); if (v.state === "ready") return { state: "ready", view: parseView(v.view) }; if (["select", "expired", "revoked", "unavailable"].includes(v.state as string)) return { state: v.state as "select" | "expired" | "revoked" | "unavailable" }; throw Error(); });
export const browserRpc = { runs: { input: none, output: runs }, select: { input: runId, output: result }, view: { input: schema(parseQuery), output: result }, clear: { input: none, output: result } };
