import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";

// Loaded in its own Node process: the scripts aren't part of the TypeScript build.
const PLAN = new URL("../scripts/mutation-plan.mjs", import.meta.url).href;
function plan(fn: "changedFiles" | "testSetupChanges", base: string, dir: string): string[] {
  const code = `import { ${fn} } from ${JSON.stringify(PLAN)}; console.log(JSON.stringify(${fn}(${JSON.stringify(base)}, ${JSON.stringify(dir)})));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}
const changedFiles = (base: string, dir: string) => plan("changedFiles", base, dir);
const testSetupChanges = (base: string, dir: string) => plan("testSetupChanges", base, dir);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A scratch repository with a source file and a test on main, and a branch "pr" made from it. */
function repo(): { dir: string; git: (...args: string[]) => void; write: (path: string, text: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "mutation-plan-"));
  dirs.push(dir);
  const git = (...args: string[]) => {
    execFileSync("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
  };
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git("init", "-q", "-b", "main");
  write("src/a.ts", "export const a = 1;\n");
  write("src/b.ts", "export const b = 1;\n");
  write("test/a.test.ts", "// a\n");
  write("test/b.test.ts", "// b\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "pr");
  return { dir, git, write };
}

test("a pull request that only deletes a test runs the full mutation run", () => {
  const { dir, git } = repo();
  git("rm", "-q", "test/b.test.ts");
  git("commit", "-q", "-m", "drop a test");
  assert.deepEqual(testSetupChanges("main", dir), ["test/b.test.ts"]);
});

test("a changed or renamed test counts as a test change; a changed, renamed or deleted source file does not", () => {
  const { dir, git, write } = repo();
  write("test/a.test.ts", "// a, changed\n");
  write("src/b.ts", "export const b = 2;\n");
  git("mv", "src/a.ts", "src/c.ts");
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  assert.deepEqual(testSetupChanges("main", dir), ["test/a.test.ts"]);
  assert.deepEqual(changedFiles("main", dir).sort(), ["src/b.ts", "src/c.ts", "test/a.test.ts"]);
  git("rm", "-q", "src/b.ts");
  git("commit", "-q", "-m", "drop source");
  assert.deepEqual(testSetupChanges("main", dir), ["test/a.test.ts"]);
  assert.deepEqual(changedFiles("main", dir).sort(), ["src/c.ts", "test/a.test.ts"]);
});

test("a base git can't find fails loudly", () => {
  const { dir } = repo();
  assert.throws(() => changedFiles("nope", dir), (err: { stderr: string }) => /git diff nope\.\.\.HEAD failed with status 128/.test(err.stderr));
});

test("a change to the mutation scripts counts as a test change, so the gate can't be loosened on its own", () => {
  const { dir, git, write } = repo();
  write("scripts/mutate-changed.mjs", "// changed\n");
  git("add", "-A");
  git("commit", "-q", "-m", "loosen");
  assert.deepEqual(testSetupChanges("main", dir), ["scripts/mutate-changed.mjs"]);
});
