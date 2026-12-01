// Server-only: the mutation-capable operator credential must never reach app.tsx.
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAgents, parseRetiredThreadIds, type TeamSnapshot } from "./graph-data.ts";

export function controllerStateDir(): string {
	if (process.env.PI_TEAM_STATE_DIR) return process.env.PI_TEAM_STATE_DIR;
	if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "pi-recursive-team");
	if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "pi-recursive-team");
	return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-recursive-team");
}

/** One fixed GET over a local socket, no browser-supplied paths, URLs, or credentials.
 * Does not start a controller or create credentials. Errors are deliberately not forwarded. */
export async function readSnapshot(dir = controllerStateDir(), signal?: AbortSignal): Promise<TeamSnapshot> {
	try {
		const token = (await readFile(join(dir, "operator.token"), "utf8")).trim();
		if (!token) throw new Error("Missing token");
		const body = await new Promise<unknown>((resolve, reject) => {
			const req = request({
				socketPath: join(dir, "c.sock"), path: "/thread-graph", method: "GET", agent: false, signal,
				headers: { authorization: `Bearer ${token}`, "x-team-protocol": "1" },
			}, (res) => {
				if (res.statusCode !== 200) { res.resume(); reject(new Error("Unavailable")); return; }
				let body = "", bytes = 0;
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					bytes += Buffer.byteLength(chunk);
					if (bytes > 2 * 1024 * 1024) req.destroy(new Error("Graph too large"));
					else body += chunk;
				});
				res.on("error", reject);
				res.on("end", () => { try { resolve(JSON.parse(body)); } catch { reject(new Error("Invalid graph")); } });
			});
			const timer = setTimeout(() => req.destroy(new Error("Timeout")), 3000);
			req.on("close", () => clearTimeout(timer));
			req.on("error", reject);
			req.end();
		});
		return { available: true, agents: parseAgents(body), retiredThreadIds: parseRetiredThreadIds(body) };
	} catch { return { available: false, agents: [], retiredThreadIds: [] }; }
}
