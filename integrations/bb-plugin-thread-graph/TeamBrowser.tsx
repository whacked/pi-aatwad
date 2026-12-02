import { useEffect, useState } from "react";
import { experimental_useSidebarThreads, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { graphRpc, type TeamSnapshot } from "./graph-data.js";
import { browserRpc, type BrowserQuery, type BrowserResult, type BrowserRun, type BrowserView } from "./team-browser-data.js";

/** Read-only panel. Selection and credentials exist solely in the plugin server's memory. */
export function TeamBrowser() {
 const rpc = useRpc<typeof browserRpc>();
 const graph = useRpc<typeof graphRpc>();
 const navigate = useBbNavigate();
 const { threads } = experimental_useSidebarThreads();
 const [runs, setRuns] = useState<BrowserRun[]>([]);
 const [selected, setSelected] = useState("");
 const [result, setResult] = useState<BrowserResult>({ state: "select" });
 const [query, setQuery] = useState<BrowserQuery>({ kind: "browse" });
 const [search, setSearch] = useState("");
 const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null);
 const [busy, setBusy] = useState(false);
 const [error, setError] = useState("");
 useEffect(() => { let alive = true; void rpc.call("runs", null).then((list) => { if (alive) setRuns(list); }).catch(() => { if (alive) setError("Team picker unavailable."); }); return () => { alive = false; }; }, [rpc]);
 useEffect(() => { let alive = true; void graph.call("snapshot", null).then((value) => { if (alive) setSnapshot(value); }).catch(() => {}); return () => { alive = false; }; }, [graph]);
 const load = async (next: BrowserQuery) => {
  setBusy(true); setError("");
  try { const response = await rpc.call("view", next); setResult(response); if (response.state === "ready") setQuery(next); else if (response.state !== "unavailable") setSelected(""); }
  catch { setError("Team view unavailable. Try again."); }
  finally { setBusy(false); }
 };
 const choose = async (id: string) => {
  setSelected(""); setResult({ state: "select" }); setQuery({ kind: "browse" }); setSearch("");
  if (!id) { try { await rpc.call("clear", null); } catch { /* no detail is shown */ } return; }
  setBusy(true); setError("");
  try { const response = await rpc.call("select", id); setResult(response); if (response.state === "ready") setSelected(id); }
  catch { setError("Team selection unavailable."); }
  finally { setBusy(false); }
 };
 const view: BrowserView | null = result.state === "ready" ? result.view : null;
 const run = runs.find((item) => item.run_id === selected);
 const associatedThread = view && snapshot?.available ? snapshot.agents.find((agent) => agent.id === view.member_id)?.threadId : null;
 const verified = associatedThread && threads.find((thread) => thread.id === associatedThread && !thread.isHidden && !thread.isArchived);
 return <main className="p-4 space-y-3 overflow-y-auto h-full" aria-label="Read-only team browser">
  <h1 className="text-lg font-semibold">Team browser</h1>
  <p className="text-xs">Saved team records are read-only. Status is controller-recorded, not a live-process check.</p>
  <label className="block">Local team
   <select className="block w-full border rounded p-1" value={selected} disabled={busy} onChange={(e) => void choose(e.target.value)}>
    <option value="">Select a team to see details</option>
    {runs.map((r) => <option key={r.run_id} value={r.run_id}>{r.name} · {r.status}{r.reports_to_run_id ? " · linked" : ""}</option>)}
   </select>
  </label>
  {busy && <p role="status">Loading…</p>}
  {error && <p role="alert">{error}</p>}
  {result.state === "select" && <p>Select a local team to enable browsing.</p>}
  {result.state === "expired" && <p role="alert">Read access expired. Select the team again.</p>}
  {result.state === "revoked" && <p role="alert">Read access revoked. Select the team again.</p>}
  {result.state === "unavailable" && <p role="alert">Controller unavailable or view invalid. Retry or select the team again.</p>}
  {view && <section className="space-y-3">
   <h2 className="font-semibold">{run?.name ?? "Team"} · {view.role}</h2>
   <p>Controller status: {view.status} · as of event #{view.as_of_seq}</p>
   <div className="flex gap-2 flex-wrap">
    {(["browse", "brief", "history"] as const).map((kind) => <button key={kind} type="button" disabled={busy} aria-pressed={query.kind === kind} onClick={() => void load({ kind, member: query.member })}>{kind}</button>)}
    {query.member && <button type="button" onClick={() => void load({ kind: "browse" })}>Root team</button>}
    {verified && <button type="button" onClick={() => navigate.toThread(verified.id)} title="Open saved bb chat; this does not revive a process">Open saved chat</button>}
   </div>
   {view.needs_you && <section><h3>Needs you · recorded</h3><p>Unread: {view.needs_you.unread} · proposals: {view.needs_you.proposals}</p>
    <ul>{view.needs_you.messages.map((m, i) => <li key={`${m.from}-${i}`}>[{m.type}] {m.from}: {m.preview}</li>)}</ul>
   </section>}
   {view.tasks && <section><h3>Open direct-report tasks</h3><ul>{view.tasks.map((task) => <li key={task.task_id}>[{task.status}] {task.title} · {task.owner_id}</li>)}</ul></section>}
   {query.kind === "history" && !query.member && <form onSubmit={(e) => { e.preventDefault(); void load({ kind: "history", q: search.slice(0, 120) }); }}>
    <label>Search model summaries <input value={search} maxLength={120} onChange={(e) => setSearch(e.target.value)} /></label> <button type="submit">Search</button>
   </form>}
   <section><h3>Members · agent records</h3>
    <ul>{view.members.map((member) => <li key={member.agent_id}><button type="button" disabled={busy} onClick={() => void load({ kind: "history", member: member.agent_id })}>{member.role} · {member.status} ({member.observed_state})</button></li>)}</ul>
    {view.next_member && <button type="button" disabled={busy} onClick={() => void load({ ...query, after_member: view.next_member! })}>More members</button>}
   </section>
   <section><h3>Timeline · recorded events/messages</h3>
    <ul>{view.events.map((event) => <li key={event.seq}><small>{event.at} · {event.source} · {event.kind}</small> {event.detail}
     {query.member && event.kind === "task.completed" && event.task_id && <button type="button" disabled={busy} onClick={() => void load({ ...query, kind: "history", detail: event.task_id })}>Task briefing</button>}
    </li>)}</ul>
    {view.detail && <article><h4>{view.detail.title} · task briefing</h4><p className="whitespace-pre-wrap">{view.detail.briefing}</p></article>}
    {view.next_event !== null && <button type="button" disabled={busy} onClick={() => void load({ ...query, before_seq: view.next_event! })}>Older events</button>}
   </section>
   <section><h3>Model-written summaries · not verified events</h3><ul>{view.summaries.map((s) => <li key={s.summary_id}><small>{s.at} · {s.source} · {s.model}</small> {s.text}</li>)}</ul>
    {view.next_summary !== null && <button type="button" disabled={busy} onClick={() => void load({ ...query, before_seq: view.next_summary! })}>Older summaries</button>}
   </section>
   {view.truncated && <p>Bounded history window; older records may be omitted.</p>}
  </section>}
 </main>;
}
