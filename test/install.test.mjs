import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin/cr.mjs");
const node = process.execPath;
const temp = async (t) => { const dir = await mkdtemp(path.join(os.tmpdir(), "cr-install-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

async function run(command, args, cwd, env = {}) {
  return exec(command, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
}

test("all requested agents install shared rules and never overwrite existing project files", async (t) => {
  const dir = await temp(t);
  await writeFile(path.join(dir, "AGENTS.md"), "# Existing project rules\nImportant rule.\n");
  await mkdir(path.join(dir, ".github", "scripts"), { recursive: true });
  await writeFile(path.join(dir, ".github", "scripts", "cr-spec.mjs"), "user content\n");
  const args = [bin, "init", dir, "--tools", "claude,codex,opencode,pi,copilot"];
  const output = await run(node, args, dir);
  assert.match(output.stdout, /Pi: \/skill:cr/);
  for (const file of [".agents/skills/cr/SKILL.md", ".claude/skills/cr/SKILL.md", ".opencode/commands/cr.md", ".github/prompts/cr.prompt.md", ".github/scripts/cr-github.mjs", ".github/scripts/cr-gitlab.mjs", ".cr/review/github-pr-workflow.md"]) {
    assert.ok((await readFile(path.join(dir, file), "utf8")).length > 0, file);
  }
  const rules = await readFile(path.join(dir, "AGENTS.md"), "utf8");
  assert.match(rules, /Important rule/);
  assert.match(rules, /\/skill:cr/);
  assert.equal(await readFile(path.join(dir, ".github/scripts/cr-spec.mjs"), "utf8"), "user content\n");
  assert.match(await readFile(path.join(dir, ".gitignore"), "utf8"), /^\.cr$/m);
  await run(node, args, dir);
  assert.equal((await readFile(path.join(dir, "AGENTS.md"), "utf8")).match(/<!-- cr:managed:start -->/g).length, 1);
  await assert.rejects(run(node, [bin, "init", dir, "--tools", "unsupported"], dir), /Unsupported tools/);
});

test("spec preparation creates a stable local report path without platform credentials", async (t) => {
  const dir = await temp(t);
  await run(node, [bin, "init", dir, "--tools", "pi"], dir);
  await mkdir(path.join(dir, "openspec/changes/sample"), { recursive: true });
  await writeFile(path.join(dir, "openspec/changes/sample/proposal.md"), "# Example spec\n");
  const args = [path.join(dir, ".github/scripts/cr-spec.mjs"), "prepare", "sample", dir, "--json"];
  const first = JSON.parse((await run(node, args, dir)).stdout);
  const second = JSON.parse((await run(node, args, dir)).stdout);
  assert.equal(first.reportPath, second.reportPath);
  assert.match(first.reportPath, /\.cr\/spec\/sample\/review-/);
});

test("npm exec installs all agents directly from a local Git repository without a registry", { timeout: 60000 }, async (t) => {
  const dir = await temp(t);
  const source = path.join(dir, "package");
  const target = path.join(dir, "target");
  await mkdir(source); await mkdir(target);
  for (const entry of ["bin", "scaffold", "package.json", "README.md"]) await cp(path.join(root, entry), path.join(source, entry), { recursive: true });
  await run("git", ["init", "-q", "--initial-branch=main"], source);
  await run("git", ["add", "."], source);
  await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test package"], source);
  await run("git", ["tag", "v0.1.0"], source);
  const npm = await run("npm", ["exec", "--yes", `--package=git+file://${source}#v0.1.0`, "--", "cr", "init", ".", "--tools", "claude,codex,opencode,pi"], target, {
    npm_config_offline: "true", npm_config_cache: path.join(dir, "npm-cache"), npm_config_audit: "false", npm_config_fund: "false",
  });
  assert.match(npm.stdout, /Initialized tools: claude, codex, opencode, pi/);
  for (const file of [".agents/skills/cr/SKILL.md", ".claude/skills/cr/SKILL.md", ".opencode/commands/cr.md", ".github/scripts/cr-github.mjs"]) {
    assert.ok((await readFile(path.join(target, file), "utf8")).length > 0, file);
  }
});
