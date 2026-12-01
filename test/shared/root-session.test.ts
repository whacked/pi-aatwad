import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, realpathSync, symlinkSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { assertRootAvailable, claimRoot, enableRootGuard, guardSavedRoot, rootHandoff, validateRoot, writerState } from "../../src/shared/root-session.ts";

test("saved root validates exact v3 header, claims persist across reload, aliases share arbitration", () => {
 const cwd = realpathSync(mkdtempSync(join(tmpdir(), "root-"))), path = join(cwd, "it's root.jsonl"), saved = { path, id: "exact", cwd };
 try {
  writeFileSync(path, JSON.stringify({ type: "session", version: 3, ...saved }) + "\n");
  assert.deepEqual(validateRoot(saved), saved);
  assert.throws(() => validateRoot({ ...saved, id: "other" }), /header/);
  enableRootGuard(saved); claimRoot(saved);
  assert.throws(() => assertRootAvailable(saved), /live or unknown/);
  const alias = join(cwd, "alias.jsonl"); symlinkSync(path, alias);
  assert.equal(guardSavedRoot(alias, saved.id), true);
  // A different process sees the live writer, including through a symlink.
  const module = new URL("../../src/shared/root-session.ts", import.meta.url).href;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `import {guardSavedRoot} from ${JSON.stringify(module)}; guardSavedRoot(${JSON.stringify(alias)}, 'exact');`], { stdio: "pipe" }), /Command failed/);
  unlinkSync(`${path}.pi-team-writer.json`);
  assert.throws(() => claimRoot(saved), /unknown owner/);
  writeFileSync(`${path}.pi-team-writer.json`, JSON.stringify({ pid: 2147483647, started: "2000-01-01T00:00:00.000Z" }));
  assertRootAvailable(saved);
  unlinkSync(`${path}.pi-team-root.json`);
  assert.throws(() => assertRootAvailable(saved));
  assert.throws(() => guardSavedRoot(path, saved.id, saved), /required saved root/);
  writeFileSync(`${path}.pi-team-root.json`, JSON.stringify(saved));
  mkdirSync(`${path}.pi-team-writer-gate`);
  assert.throws(() => assertRootAvailable(saved), /interrupted/);
 } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test("fresh unsaved conversations bypass discovery, required revival never does", () => {
 const cwd = realpathSync(mkdtempSync(join(tmpdir(), "root-fresh-"))), path = join(cwd, "not-created.jsonl");
 try {
  assert.equal(guardSavedRoot(undefined, "fresh"), false);
  assert.equal(guardSavedRoot(path, "fresh"), false);
  assert.throws(() => guardSavedRoot(path, "fresh", { path, id: "fresh", cwd }));
 } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("unknown pid identity fails closed; handoff shell-quotes cwd and exact file", () => {
 assert.equal(writerState({ pid: process.pid, started: "" }), "unknown");
 assert.equal(writerState({ pid: process.pid, started: "invalid" }), "unknown");
 assert.equal(writerState({ pid: process.pid, started: 123 as unknown as string }), "unknown");
 assert.equal(writerState({ pid: -1, started: "x" }), "unknown");
 const command = rootHandoff({ path: "/x/it's.jsonl", id: "a", cwd: "/x/a b" }, "/e'x.ts");
 assert.equal(command, `cd -- '/x/a b' && 'pi' --session '/x/it'"'"'s.jsonl' -e '/e'"'"'x.ts'`);
});
