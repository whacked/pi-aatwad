// Server-only. The operator credential is used solely to list runs and mint a scoped capability.
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { controllerStateDir } from "./controller-client.ts";
import { parseRuns, parseView, type BrowserQuery, type BrowserResult, type BrowserRun } from "./team-browser-data.ts";

class HttpFailure extends Error { readonly status: number; constructor(status: number) { super("Controller unavailable"); this.status = status; } }
async function localRequest(path: string, bearer: string, method: "GET" | "POST", dir: string, signal?: AbortSignal): Promise<unknown> {
 return new Promise((resolve, reject) => {
  const req = request({ socketPath: join(dir, "c.sock"), path, method, agent: false, signal,
   headers: { authorization: `Bearer ${bearer}`, "x-team-protocol": "1", ...(method === "POST" ? { "idempotency-key": randomUUID(), "content-type": "application/json" } : {}) } }, (res) => {
   if (res.statusCode !== 200) { res.resume(); reject(new HttpFailure(res.statusCode ?? 0)); return; }
   const chunks: Buffer[] = []; let bytes = 0;
   res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) req.destroy(new Error("Response too large")); else chunks.push(chunk); });
   res.on("error", reject);
   res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("Invalid response")); } });
  });
  const timer = setTimeout(() => req.destroy(new Error("Timeout")), 3000);
  req.on("close", () => clearTimeout(timer)); req.on("error", reject);
  req.end(method === "POST" ? "{}" : undefined);
 });
}
async function operator(dir: string): Promise<string> {
 const token = (await readFile(join(dir, "operator.token"), "utf8")).trim();
 if (!token) throw Error("Missing credential");
 return token;
}
export function createTeamBrowser(dir = controllerStateDir()) {
 let selected: { runId: string; rootId: string; token: string; expires: number } | null = null;
 let generation = 0;
 const clear = (): BrowserResult => { generation++; selected = null; return { state: "select" }; };
 return {
  clear,
  async runs(signal?: AbortSignal): Promise<BrowserRun[]> {
   try { return parseRuns(await localRequest("/runs", await operator(dir), "GET", dir, signal)); }
   catch { return []; }
  },
  async select(runId: string, signal?: AbortSignal): Promise<BrowserResult> {
   clear(); const ticket = generation;
   try {
    const credential = await operator(dir);
    const run = parseRuns(await localRequest("/runs", credential, "GET", dir, signal)).find((r) => r.run_id === runId);
    if (!run) return { state: "unavailable" };
    const value = await localRequest(`/runs/${encodeURIComponent(runId)}/read-capability`, credential, "POST", dir, signal);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid capability");
    const cap = value as Record<string, unknown>;
    if (cap.run_id !== runId || typeof cap.token !== "string" || !cap.token || typeof cap.expires_at !== "string") throw Error("Invalid capability");
    const expires = Date.parse(cap.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now()) return { state: "expired" };
    if (generation !== ticket) return { state: "select" };
    selected = { runId, rootId: run.root_agent_id, token: cap.token, expires };
    return { state: "ready", view: await this.view({ kind: "browse" }, signal).then((v) => v.state === "ready" ? v.view : Promise.reject(new Error("Unavailable"))) };
   } catch { if (generation === ticket) clear(); return { state: "unavailable" }; }
  },
  async view(query: BrowserQuery, signal?: AbortSignal): Promise<BrowserResult> {
   const cap = selected; const ticket = generation;
   if (!cap) return { state: "select" };
   if (Date.now() >= cap.expires) { clear(); return { state: "expired" }; }
   const params = new URLSearchParams({ kind: query.kind, limit: String(query.limit ?? 10) });
   for (const k of ["member", "after_member", "before_seq", "q", "detail"] as const) if (query[k] !== undefined) params.set(k, String(query[k]));
   try {
    const view = parseView(await localRequest(`/runs/${encodeURIComponent(cap.runId)}/panel-view?${params}`, cap.token, "GET", dir, signal));
    if (generation !== ticket) return { state: "select" };
    if (view.agent_id !== cap.rootId || (!query.member && view.run_id !== cap.runId) || (query.member && view.member_id !== query.member) || (query.detail && view.detail?.task_id !== query.detail)) throw Error("Invalid scope");
    return { state: "ready", view };
   } catch (error) {
    if (generation !== ticket) return { state: "select" };
    if (error instanceof HttpFailure && (error.status === 401 || error.status === 403)) { clear(); return { state: error.status === 401 ? "expired" : "revoked" }; }
    return { state: "unavailable" };
   }
  },
 };
}
