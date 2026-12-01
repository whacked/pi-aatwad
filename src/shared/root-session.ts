// Exact-session validation and cooperative single-writer arbitration for opted-in roots.
// The short mutation gate is deliberately NOT stolen after a crash: uncertain ownership fails closed.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { processStartTimeSync, psInfoSync } from "../executor/proc.ts";

export interface SavedRoot { path: string; id: string; cwd: string }
export interface Writer { pid: number; started: string }
export const markerPath = (path: string) => `${path}.pi-team-root.json`;
const ownerPath = (path: string) => `${path}.pi-team-writer.json`;
export function validateRoot(saved: SavedRoot): SavedRoot {
	if (!isAbsolute(saved.path) || !isAbsolute(saved.cwd)) throw new Error("root transcript and cwd must be absolute");
	const path = realpathSync(saved.path);
	const header = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]);
	if (header.type !== "session" || header.id !== saved.id || header.cwd !== saved.cwd || header.version !== 3) throw new Error("saved root transcript header does not match (requires Pi session version 3, exact id and cwd)");
	if (realpathSync(saved.cwd) !== saved.cwd) throw new Error("saved cwd must be canonical");
	return { ...saved, path };
}
/** Unlike ordinary worker probes, a missing start-time or failed ps is UNKNOWN, never death. */
export function writerState(owner: Writer): "alive" | "dead" | "unknown" {
	if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 1 || !validStart(owner.started)) return "unknown";
	try { process.kill(owner.pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown"; }
	const info = psInfoSync(owner.pid);
	if (!info || !validStart(info.started_at)) return "unknown";
	return info.stat.startsWith("Z") || info.started_at !== owner.started ? "dead" : "alive";
}
function validStart(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
export function readWriter(path: string): Writer | undefined {
	if (!existsSync(ownerPath(path))) return undefined;
	return JSON.parse(readFileSync(ownerPath(path), "utf8"));
}
export function assertRootAvailable(saved: SavedRoot): void {
	validateRoot(saved);
	const marker = JSON.parse(readFileSync(markerPath(saved.path), "utf8")) as SavedRoot;
	if (marker.path !== saved.path || marker.id !== saved.id || marker.cwd !== saved.cwd) throw new Error("required root marker is missing or mismatched");
	if (existsSync(`${saved.path}.pi-team-writer-gate`)) throw new Error("root writer arbitration interrupted; operator inspection required");
	const owner = readWriter(saved.path);
	if (!owner || writerState(owner) !== "dead") throw new Error("root transcript owner is live or unknown; exit its Pi process before revival");
}
export function claimRoot(saved: SavedRoot): void {
	const exact = validateRoot(saved), gate = `${exact.path}.pi-team-writer-gate`;
	mkdirSync(gate, { mode: 0o700 });
	try {
		const started = processStartTimeSync(process.pid);
		if (!started) throw new Error("cannot verify this Pi process identity");
		const owner = readWriter(exact.path);
		if (!owner && existsSync(markerPath(exact.path))) throw new Error("guarded transcript has unknown owner; operator inspection required");
		if (owner && !(owner.pid === process.pid && owner.started === started) && writerState(owner) !== "dead") throw new Error("saved Pi conversation already has a live or unknown writer; refusing duplicate resume");
		writeFileSync(ownerPath(exact.path), JSON.stringify({ pid: process.pid, started }), { mode: 0o600 });
	} finally { rmdirSync(gate); }
}
export function enableRootGuard(saved: SavedRoot): SavedRoot {
	const exact = validateRoot(saved);
	claimRoot(exact);
	writeFileSync(markerPath(exact.path), JSON.stringify(exact), { mode: 0o600 });
	return exact;
}
/** Called before team runtime adoption/persistence. Keep the claim until actual process death, including reload. */
export function guardSavedRoot(path: string | undefined, id: string, required?: SavedRoot): boolean {
	if (required) {
		validateRoot(required);
		if (!path || realpathSync(path) !== required.path || id !== required.id || !existsSync(markerPath(required.path))) throw new Error("required saved root session or marker is missing/mismatched");
	}
	if (!path || !existsSync(path)) return false;
	path = realpathSync(path);
	if (!existsSync(markerPath(path))) return false;
	const saved = JSON.parse(readFileSync(markerPath(path), "utf8")) as SavedRoot;
	if (saved.id !== id || realpathSync(path) !== saved.path) throw new Error("revival marker does not match this Pi session");
	claimRoot(saved);
	return true;
}
export const shellQuote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
export function rootHandoff(saved: SavedRoot, extension: string, binary = "pi"): string {
	return `cd -- ${shellQuote(saved.cwd)} && ${shellQuote(binary)} --session ${shellQuote(saved.path)} -e ${shellQuote(extension)}`;
}
