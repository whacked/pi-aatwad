// Revival-only external discovery/allocation. Never changes ordinary team_watch placement.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { findExecutable } from "../shared/environment.ts";
import { rexExecutable } from "./rex.ts";
import { terminalView, savedOptions } from "./view.ts";
import type { LaunchSpec } from "../executor/types.ts";
import type { TerminalOptions } from "../shared/protocol.ts";

export interface ExternalRevival { backend: "rex" | "tmux"; socket?: string }
export interface RevivalCommands {
 find(name: "rex" | "tmux"): string | undefined;
 run(binary: string, args: string[]): Promise<string>;
}
const exec = promisify(execFile);
export function revivalCommands(): RevivalCommands {
 return {
  find: (name) => name === "rex" ? rexExecutable() : findExecutable(name),
  run: async (binary, args) => {
   const env = { ...process.env };
   for (const key of ["REX_SERVER", "REX_SESSION", "REX_BLOCK", "REX_CLIENT", "TMUX", "TMUX_PANE"]) delete env[key];
   return (await exec(binary, args, { env, timeout: 5000, maxBuffer: 1024 * 1024 })).stdout.trim();
  },
 };
}
/** Read-only capability probe. Rex must already answer on a local Unix socket; tmux may start
 * its dedicated revival server at allocation time. Neither probe selects a user pane. */
export async function discoverExternalRevival(backend: "rex" | "tmux", commands = revivalCommands()): Promise<ExternalRevival | undefined> {
 const bin = commands.find(backend);
 if (!bin) return undefined;
 try {
  if (backend === "tmux") {
   if (!/^tmux\s+\d/.test(await commands.run(bin, ["-V"]))) return undefined;
   return { backend };
  }
  const info = JSON.parse(await commands.run(bin, ["--autostart=false", "whoami", "--json"]));
  if (typeof info.endpoint !== "string" || !info.endpoint.startsWith("unix:///")) return undefined;
  const socket = fileURLToPath(info.endpoint.replace(/^unix:/, "file:"));
  if (!isAbsolute(socket)) return undefined;
  return { backend, socket };
 } catch { return undefined; }
}

/** Create ONLY a new dedicated session, never an arbitrary existing user's session. Rex new
 * does not select the session in an app; tmux -d does not attach/switch any client.
 * A short-lived allocation timeout is not retried here (creation may have succeeded).
 * The temporary anchor is the owned view's leader while the root gets a gated member pane. */
export async function allocateExternalRevival(target: ExternalRevival, stateDir: string, runId: string, cwd: string, commands = revivalCommands(), makeView: typeof terminalView = terminalView): Promise<TerminalOptions> {
 const bin = commands.find(target.backend);
 if (!bin) throw new Error(`${target.backend} is no longer available for root revival`);
 const label = `pi-revival-${runId.replace(/[^a-zA-Z0-9_-]/g, "-").slice(-32)}-${randomUUID()}`;
 let socket: string, leader: string;
 if (target.backend === "rex") {
  if (!target.socket || !isAbsolute(target.socket)) throw new Error("external Rex revival requires a local socket");
  const made = JSON.parse(await commands.run(bin, ["-S", target.socket, "--autostart=false", "new", label, "-c", cwd, "--window", "Root revival", "--json", "--shell=none", "--", "/bin/sh", "-c", "sleep 300"]));
  leader = made.initial_windows?.[0]?.block_ids?.[0];
  if (typeof leader !== "string" || !/^block:[0-9a-f-]+$/i.test(leader)) throw new Error("Rex creation outcome unknown: missing new block ID; inspect dedicated revival sessions");
  socket = target.socket;
 } else {
  // A separate named server; never the user's current/default tmux server.
  const output = await commands.run(bin, ["-L", "pi-team-revival", "new-session", "-d", "-s", label, "-c", cwd, "-P", "-F", "#{socket_path}\t#{pane_id}", "/bin/sh -c 'sleep 300'"]);
  [socket, leader] = output.split("\t");
  if (!socket || !isAbsolute(socket) || !/^%\d+$/.test(leader ?? "")) throw new Error("tmux creation outcome unknown: missing new pane ID; inspect pi-team-revival server");
 }
 const view = await makeView({ stateDir, runId, backend: target.backend, socket });
 await view.open(leader);
 return savedOptions(view, await view.serverAddress());
}

/** Remove only the fresh owned anchor, never the revived root or any unrelated pane.
 * Successful roots keep their own pane/session; finite anchors bound uncertain allocation leaks. */
export async function releaseExternalAnchor(terminal: TerminalOptions, stateDir: string, runId: string, commands = revivalCommands(), makeView: typeof terminalView = terminalView): Promise<void> {
 if (terminal.backend !== "rex" && terminal.backend !== undefined && terminal.backend !== "tmux") throw new Error("not an external revival anchor");
 const backend = terminal.backend ?? "tmux", leader = terminal.location?.leader;
 if (!leader || !terminal.socket) throw new Error("external revival anchor identity missing");
 const view = await makeView({ ...terminal, stateDir, runId });
 const tag = await view.readTag(leader);
 if (tag.owner !== view.owner || tag.agent !== "leader") throw new Error("external revival anchor ownership changed; refusing cleanup");
 const bin = commands.find(backend);
 if (!bin) throw new Error(`${backend} unavailable for anchor cleanup`);
 await commands.run(bin, backend === "rex"
  ? ["-S", terminal.socket, "--autostart=false", "block", "close", leader]
  : ["-S", terminal.socket, "kill-pane", "-t", leader]);
}

/** Allocation never starts Pi. On allocation uncertainty fall back once, not reallocate.
 * The callback revalidates the transcript and runs the ordinary gated executor. */
export async function launchExternalRevival<T>(spec: LaunchSpec, launch: () => Promise<T>, report: (message: string) => void,
 allocate = allocateExternalRevival, release = releaseExternalAnchor): Promise<T> {
 const target = spec.root_external!;
 delete spec.root_external;
 let terminal: TerminalOptions | undefined;
 try {
  terminal = await allocate(target, spec.state_dir, spec.run_id, spec.cwd);
  spec.terminal = terminal;
  delete spec.terminal_run_id;
 } catch (e) { report(`External revival presentation unavailable; using noninteractive Pi: ${String(e)}`); }
 try { return await launch(); }
 finally {
  if (terminal) try { await release(terminal, spec.state_dir, spec.run_id); }
  catch (e) { report(`External revival anchor cleanup incomplete (anchor expires after 300 seconds): ${String(e)}`); }
 }
}
