import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TeamRuntime } from "./runtime.ts";
import type { TerminalOptions } from "../shared/protocol.ts";
import { detectHost, type HostProbe, type HostDetection } from "../terminal/hosts.ts";
import { discoverExternalRevival, type ExternalRevival } from "../terminal/revival.ts";
import { savedOptions, terminalView } from "../terminal/view.ts";
import { rootHandoff, type SavedRoot } from "../shared/root-session.ts";

export function handoff(saved: SavedRoot): string {
 return rootHandoff(saved, fileURLToPath(new URL("./index.ts", import.meta.url)), process.env.PI_TEAM_PI_BIN ?? "pi");
}
export async function detectRevivalHost(interactive: boolean, env: NodeJS.ProcessEnv = process.env, probe?: HostProbe): Promise<HostDetection | undefined> {
 const host = await detectHost({ ...env, BB_THREAD_ID: undefined, BB_CLI: undefined, PI_TEAM_HOST_VERIFY: undefined }, probe);
 return !host.backend || !host.leader || (host.host === "native" && !interactive) ? undefined : host;
}
export function matchesRevivalHost(host: HostDetection, current: TerminalOptions, managed: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
 const socket = host.backend === "rex" ? env.REX_SERVER : host.backend === "tmux" ? env.TMUX?.split(",")[0] : undefined;
 return (current.backend ?? "tmux") === host.backend && current.location?.leader === host.leader && (host.backend === "native" ? !managed : current.socket === socket);
}
export async function externalRevivalFor(host: HostDetection | undefined, discover = discoverExternalRevival): Promise<ExternalRevival | undefined> {
 if (host?.host === "rex") return undefined;
 const rex = await discover("rex");
 if (rex) return rex;
 if (host?.host === "tmux") return undefined;
 return discover("tmux");
}
/** A revival uses the supervisor's host, not the absent root's stale terminal. bb cannot open an exact saved session. */
export async function revivalPresentation(rt: TeamRuntime, ctx: ExtensionContext): Promise<{ terminal?: TerminalOptions; terminal_run_id?: string; external?: ExternalRevival }> {
 const host = await detectRevivalHost(ctx.mode === "tui" && !!process.stdout.isTTY);
 const external = await externalRevivalFor(host);
 if (external) return { external };
 if (!host?.backend || !host.leader) return {};
 const id = rt.identity!.run_id, token = await rt.commandToken();
 const current = await rt.client.get<TerminalOptions & { enabled?: boolean }>(`/runs/${encodeURIComponent(id)}/terminal`, { token });
 try {
  if (current.enabled && matchesRevivalHost(host, current, rt.managed)) {
   if (rt.managed) return { terminal: { backend: host.backend, socket: current.socket, location: current.location }, terminal_run_id: id };
   const view = await terminalView({ stateDir: rt.paths.dir, runId: id, ...current });
   await view.assertOwned();
   return { terminal: { backend: host.backend, socket: current.socket, location: current.location }, terminal_run_id: id };
  }
  if (rt.managed) return {};
  const view = await terminalView({ stateDir: rt.paths.dir, runId: id, backend: host.backend });
  const tag = await view.readTag(host.leader);
  if (tag.owner && (tag.owner !== view.owner || tag.agent !== "leader")) return {};
  await view.open(host.leader);
  return { terminal: savedOptions(view, await view.serverAddress()), terminal_run_id: id };
 } catch { return {}; } // Headless is safe; never invent an interactive host.
}
