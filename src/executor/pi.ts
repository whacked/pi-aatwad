import { terminalView } from "../terminal/view.ts";
import { backendFacts } from "../terminal/backends.ts";
import type { TerminalOptions } from "../shared/protocol.ts";
import { findExecutable } from "../shared/environment.ts";
import { launchTerminal } from "./terminal.ts";
// PiExecutor: interactive Pi in tmux panes or Rex blocks for terminal-enabled runs; detached one-shot Pi otherwise.
//
// Verified against Pi 1.4.0 (see test/executor/pi-smoke.test.ts, which runs real `pi`
// against a local fake OpenAI-compatible server, no paid credentials):
//
//   pi --mode json -p --session <pi_session_path> --provider <P> --model <M> \
//      -e <packageRoot>/src/extension/index.ts -- "<prompt>"
//
// * `--mode json -p`: one-shot, JSONL events on stdout (into the worker log), exits when
//   the agent settles. stdin is ignored. The worker does NOT stay alive waiting for new
//   messages after its prompt is done; the controller relaunches with resume=true.
// * `--session <path>`: creates the session file (and parent dir) if missing; when it
//   exists, Pi reopens it and the prior transcript is sent to the model (same session id).
//   So fresh launch and resume use the identical flag; only the prompt differs.
//   (--continue is NOT used: it picks "most recent session for the cwd", which is ambiguous.)
// * `-e <extension>`: Pi dedupes extension paths by canonical path (resource-loader
//   mergePaths), and packageRoot() resolves to the copy the controller is running from,
//   i.e. the installed package itself -> the installed package and -e load it once.
//   -e also guarantees the extension loads when the package is only project-installed
//   (untrusted project-local config is ignored without --approve).
// * No --approve: workers do not auto-trust project-local .pi config of the workspace.
// * `--` ends option parsing so a prompt starting with "-" is not read as a flag.
// * Credentials come only from env (allowlist in env.ts) / ~/.pi/agent/auth.json, never argv.

import { join } from "node:path";
import { MEMBER_RESUME_PREFIX } from "../shared/protocol.ts";
import { packageRoot } from "../shared/paths.ts";
import { buildWorkerEnv } from "./env.ts";
import { launchDetached, newLaunchToken, logLaunchFailure } from "./launch.ts";
import { probeIdentity, stopIdentity } from "./proc.ts";
import type { Executor, LaunchSpec, ProbeResult, ProcessIdentity, TerminalMember } from "./types.ts";

export const DEFAULT_RESUME_PROMPT =
	`${MEMBER_RESUME_PREFIX} Your previous conversation is above. ` +
	"Check your organization context and inbox, then continue your assigned task.";

export interface PiExecutorOptions {
	/** pi binary (default: env PI_TEAM_PI_BIN or "pi" from PATH). */
	piBin?: string;
	/** Extension entry passed with -e (default: <packageRoot>/src/extension/index.ts). */
	extensionPath?: string;
}

export function defaultExtensionPath(): string {
	return join(packageRoot(), "src", "extension", "index.ts");
}

/** argv (without the binary) for a worker launch. Pure; exported for tests. */
export function buildPiArgs(spec: LaunchSpec, extensionPath: string = defaultExtensionPath(), interactive = false): string[] {
	const prompt = spec.resume ? (spec.resume_prompt ?? DEFAULT_RESUME_PROMPT) : spec.bootstrap_prompt;
	return [
		...(interactive ? [] : ["--mode", "json", "-p"]),
		"--session", spec.pi_session_path,
		// "default" = controller had no explicit leader model: let pi pick its configured default.
		...(spec.provider && spec.provider !== "default" ? ["--provider", spec.provider] : []),
		...(spec.model && spec.model !== "default" ? ["--model", spec.model] : []),
		"-e", extensionPath,
		"--",
		prompt,
	];
}

import { launchExternalRevival } from "../terminal/revival.ts";
import { assertRootAvailable } from "../shared/root-session.ts";

export class PiExecutor implements Executor {
	piBin: string;
	extensionPath: string;

	constructor(opts: PiExecutorOptions = {}) {
		this.piBin = opts.piBin ?? process.env.PI_TEAM_PI_BIN ?? "pi";
		this.extensionPath = opts.extensionPath ?? defaultExtensionPath();
	}

	async launch(spec: LaunchSpec): Promise<ProcessIdentity> {
		if (spec.saved_root) {
			assertRootAvailable(spec.saved_root);
			if (spec.pi_session_path !== spec.saved_root.path || spec.cwd !== spec.saved_root.cwd || !spec.resume || spec.terminal?.backend === "bb") throw new Error("root revival requires the exact native saved session");
		}
		// Hosts that run Pi themselves (bb) get the prompt; their own Pi loads the installed extension.
		const host = spec.terminal ? backendFacts(spec.terminal.backend) : undefined;
		if (host?.launch) return host.launch(spec, spec.resume ? (spec.resume_prompt ?? DEFAULT_RESUME_PROMPT) : spec.bootstrap_prompt);
		const piBin = findExecutable(this.piBin);
		if (!piBin) {
			const error = `Pi executable '${this.piBin}' is unavailable to the controller. Install Pi on PATH or set PI_TEAM_PI_BIN to its absolute executable path before starting the controller. GUI/SSH environments may have a different PATH; restart the controller after changing it.`;
			logLaunchFailure(spec, error);
			throw new Error(error);
		}
		if (spec.root_external) {
			if (!spec.saved_root) throw new Error("dedicated external presentation is root-revival only");
			// Re-enter the ordinary executor after allocation: validates the exact transcript
			// again, then uses the same startup gate and enrollment as current-host launches.
			return launchExternalRevival(spec, () => this.launch(spec), (message) => logLaunchFailure(spec, message));
		}
		if (spec.terminal) return launchTerminal(spec, piBin, buildPiArgs(spec, this.extensionPath, true));
		const launchToken = newLaunchToken();
		return launchDetached({
			spec,
			executor: "pi",
			command: piBin,
			args: buildPiArgs(spec, this.extensionPath),
			env: buildWorkerEnv(spec, launchToken),
			launchToken,
		});
	}

	async terminalProblem(stateDir: string, runId: string, terminal: TerminalOptions): Promise<string | undefined> {
		// Hosts without an on-screen place start on demand; only platform support can rule them out.
		const facts = backendFacts(terminal.backend);
		if (facts.fixedLocation) return facts.unsupported();
		// Saved by older versions that opened a detached tmux session; panes now live only beside the leader.
		if (!terminal.location) return "detached tmux team sessions are no longer supported; open member panes from a leader Pi running inside tmux";
		const view = await terminalView({ stateDir, runId, ...terminal });
		try {
			if (!await view.exists()) return "the saved leader pane is no longer available";
			await view.assertOwned();
			return undefined;
		} catch (e) { return (e as Error).message; }
	}

	async syncTerminal(stateDir: string, runId: string, terminal: TerminalOptions, members: TerminalMember[]): Promise<void> {
		const view = await terminalView({ stateDir, runId, ...terminal });
		if (!await view.exists()) return;
		const panes = new Map((await view.panes()).map((p) => [p.agent, p]));
		// Deadline/budget pauses can stop a harness while retaining its member and
		// transcript. Remove only a dead pane after the process exits; never keep an unexplained dead Pi
		// or interfere with RUNNING workers awaiting controller-managed restart.
		for (const member of members.filter((m) => panes.has(m.agent_id) && (
			["CANCELLED", "COMPLETED", "FAILED", "RETIRED"].includes(m.status) ||
			(m.status === "PAUSED" && m.desired_state === "PAUSED" && panes.get(m.agent_id)!.dead)
		))) {
			if (!member.process || await this.probe(member.process) === "dead") await view.removeMember(member.agent_id);
		}
		await view.sync(members.filter((m) => !["CANCELLED", "COMPLETED", "FAILED", "RETIRED"].includes(m.status)), true);
	}

	probe(id: Pick<ProcessIdentity, "pid" | "process_started_at">): Promise<ProbeResult> {
		return probeIdentity(id);
	}

	stop(id: Pick<ProcessIdentity, "pid" | "process_started_at">, graceMs?: number): Promise<void> {
		return stopIdentity(id, graceMs);
	}
}
