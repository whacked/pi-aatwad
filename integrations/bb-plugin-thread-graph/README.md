# bb-plugin-thread-graph (proof of concept)

A sidebar graph of bb threads and their parent/child links, drawn above bb's own thread list.
It is the first step towards showing pi-recursive-team members as bb threads: a member spawned
under its leader's thread appears to the leader's right.


## What it does

- Registers a **list** sidebar navigation (`experimental_sidebarNavigation`, placement
  `list`). It renders bb's own Top list rows (New thread, Plugins, Skills, …) first, then the
  graph. bb's thread list below is unchanged.
- Lays threads out **left to right** with [dagre](https://github.com/dagrejs/dagre): a
  thread's children (`parentThreadId`) sit in the next column.
- Threads with **no parent and no children** float in a strip below the trees, newest first,
  with a dashed outline. A thread whose parent is not shown (archived, hidden or in another
  project) is marked ↰.
- Each node shows bb's status glyph and title; the open thread is highlighted and scrolled into
  view. Click opens the thread, ⌘/Ctrl-click opens it in a split.
- Scroll or pinch to zoom around the pointer; drag, shift-scroll or scroll sideways to pan; **fit** shows the whole graph,
  **project/all** switches between the current project and every project, the title collapses
  the panel and the bottom edge resizes it. These choices are remembered per browser.

## Requirements

bb **0.47 or later** (plugin SDK 0.6.157+). bb 0.46.x removed the sidebar navigation slot, so
the plugin installs there but stays "incompatible" and is not loaded.

## Install

`bb` below is bb's command-line tool, not the bb app binary (`/Applications/bb.app/Contents/MacOS/bb`)
and not babashka, which is also called `bb`. Inside a bb terminal `$BB_CLI` names it; on macOS it is
`/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb`.
An alias helps: `alias bbcli="$BB_CLI"` (or that path).

```sh
cd integrations/bb-plugin-thread-graph
npm install
bb plugin install .
```

bb's navigation setting defaults to "automatic", which picks the first plugin navigation, so
the graph appears straight away. Otherwise choose **Top list + thread graph** in
Settings → Appearance → Navigation (or `bb settings ui set sidebar.navigationProvider
thread-graph/thread-graph`). Because it draws bb's **Top list** rows, a user of the left **Rail**
layout sees the Top list instead while it is selected. Remove with `bb plugin uninstall
thread-graph`.

After editing: `bb plugin build && bb plugin reload thread-graph` (or `bb plugin dev`).

## Develop

- `layout.ts` — pure layout (dagre + floating strip), tested by `npm test`.
- `ThreadGraph.tsx` — the sidebar component (HTML nodes over an SVG edge layer, so nodes can
  use bb's own status glyph).
- `app.tsx` — slot registration. `server.ts` — read-only snapshot RPC; `controller-client.ts` reads the local controller from the backend only.
- `graph-data.ts` — validated browser-safe DTO and thread/agent merge logic.
- `npm run typecheck` checks against the pinned SDK.

## Controller-known agents

When the local pi-recursive-team controller supports `GET /thread-graph`, the graph also
shows nonterminal threadless descendants of visible bb threads, including teams joined
from standalone Pi. These dashed ◇ nodes are not buttons: their tooltip explains that no
bb thread is reported and they must be opened in their own terminal/harness. Agents
already associated with a bb thread are never duplicated.

The plugin uses bb's schema-validated `bb.rpc.register` / `useRpc` mechanism, refreshing
every five seconds while mounted. Its **server backend only** reads `operator.token`
and sends a single fixed GET over `c.sock`. The controller projects only agent ID, role,
status, parent ID, and optional bb thread ID. No operator token, session credentials,
raw host metadata, arbitrary controller proxy, or filesystem paths reach the browser.
The existing operator credential is mutation-capable; this adapter does not create a new
read-only credential or relax controller authorization. bb RPC uses the SDK's local auth.

The state directory follows `PI_TEAM_STATE_DIR` in the **bb server environment**, otherwise
the controller's platform default (macOS: `~/Library/Application Support/pi-recursive-team`).
The plugin does not start the controller. An absent/older controller, auth failure,
invalid response, or timeout clears supplemental nodes and shows **bb only**; normal
bb thread navigation remains usable. Restart an older running controller to enable the
new endpoint, then rebuild/reload the plugin.

Project filtering is still based on bb project IDs, not controller working directories.
Only descendants anchored to visible threads are added; hidden, archived, or out-of-view
thread associations are boundaries. Unrelated standalone teams and threadless ancestors
above bb threads are intentionally not shown, even in all-projects mode. Host reports
can be missing or stale; this is not a live check that a bb thread exists. Paused agents
remain visible; terminal agents and removed teams are excluded. bb threads mapped to terminal
controller identities are omitted from this graph before project selection, unless also mapped
to a nonterminal identity. Enable **Show former agents’ chats** to include these saved threads
with a `Former:` label and ◷ marker. This choice is remembered; hidden/archived threads remain
hidden. Opening one navigates to bb history, **not** to the current replacement agent.
This does not archive/delete threads or change bb’s thread list.
Recalled native agents keep their own identity and nonclickable node; shared titles or
transcripts never transfer an old bb mapping.

## Read-only team browser

Open **Team browser · read-only** above the graph (or the Team browser navigation panel). The picker lists local controller teams; no team details are fetched until a team is explicitly selected. Browse member records and timelines, brief snapshots, and model-written summaries (which are labelled separately from recorded events). History supports bounded search and older-page cursors. A saved-chat button appears only when a member's ID maps to a visible, nonarchived bb thread in the existing graph snapshot; opening it does not revive a process. Task briefings can be expanded only from a selected member's timeline when the controller provides an explicit task ID. A directly linked child team's root appears as a status-only record: its reports, work and summaries are not traversed.

The plugin server reads `operator.token` only to fetch the picker and mint a selected-run read capability. It keeps one selected run and its capability in memory, clears both on switching or disposal, and uses **only** the capability for detail GETs over the fixed local socket. The browser receives projected data, never a token. An expired or revoked capability requires re-selection; unavailable or older controllers cannot silently fall back to operator-authenticated detail reads. This panel assumes controller support for `POST /runs/:id/read-capability` and capability-authenticated `GET /runs/:id/panel-view` (plus optional `detail=<task_id>`). Capabilities expire after one hour and are invalidated if the selected team's incoming reporting link changes. **Local single-user assumption:** bb's plugin RPC caller has no authenticated human identity; anyone able to use this local bb plugin UI can select a local team, so this is not a multi-user isolation boundary.

## Threads, agents, and processes are different

- A bb chat button opens a saved thread. It is not proof of a running Pi process.
- A dashed ◇ node represents a controller agent with no bb thread mapping; it does not mean
  that a conversation was lost. Its controller status is not an OS process-health check.
- bb's inspected open/pane handlers perform navigation separately from explicit stop. bb can
  also reap idle provider sessions. Submitting work can restore a provider runtime using its
  saved provider session ID. Opening history alone is not a reliable revival action.
- Pi provider resume normally reuses its saved transcript, but cwd relocation can fork it,
  and a missing transcript is not necessarily rejected by the provider. Team enrollment and
  execution ownership still require their own validation.
- A former member's chat does not confer that member's old team authority. Do not submit work
  there as a substitute for resuming a replacement agent, especially if transcripts are shared.

The graph deliberately does not start processes, transfer thread mappings, or reconcile
identities by matching names. Exact-session takeover belongs in controller lifecycle handling.

## Known limits

- Uses experimental bb APIs (`experimental_sidebarNavigation`, `experimental_useSidebarThreads`,
  and the deprecated `experimental_Original` for bb's Top list rows); a bb update may break it.
- Only nonhidden, nonarchived threads are drawn. Large thread counts are drawn in full (no windowing yet).
- bb parent links remain authoritative except when a visible bb thread reports to a displayed threadless agent; that controller edge bridges the gap. A pi-recursive-team team linked (join/report-to) under a
  lead in another bb thread sets that thread as its bb parent itself (pi-aatwad 0.1.64+), so it
  appears as the lead's child here. The lead's project view includes such children from other
  projects; in the child's own project it is marked ↰.
