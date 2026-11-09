import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scaffold/.github/scripts/cr-gitlab.mjs");
const storyId = "1".repeat(32);
const report = (data) => `\`\`\`cr-report\n${JSON.stringify(data)}\n\`\`\`\n`;

test("GitLab prepares isolated worktree, fetches configured story, posts and resolves without deleting history", { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cr-gitlab-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo"); const bare = path.join(dir, "remote.git"); const wrappers = path.join(dir, "bin");
  await mkdir(repo); await mkdir(wrappers);
  const run = (command, args, cwd = repo, env = {}) => exec(command, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  const git = async (...args) => (await run("git", args)).stdout.trim();
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "Test"); await git("config", "user.email", "test@example.invalid");
  await writeFile(path.join(repo, "changed.txt"), "old\n"); await git("add", "."); await git("commit", "-qm", "base");
  const base = await git("rev-parse", "HEAD");
  await git("switch", "-qc", "feature"); await writeFile(path.join(repo, "changed.txt"), "new\n");
  await git("add", "."); await git("commit", "-qm", "feature"); const head = await git("rev-parse", "HEAD");
  await run("git", ["init", "-q", "--bare", bare], dir);
  await git("push", "-q", bare, `${head}:refs/merge-requests/7/head`, `${base}:refs/heads/main`);
  await git("switch", "-q", "main");
  await writeFile(path.join(wrappers, "git"), `#!/bin/sh\nif [ "$1" = fetch ] && [ "$2" = origin ]; then\n  shift 2\n  exec /usr/bin/git fetch "$CR_TEST_BARE" "$@"\nfi\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  const notes = []; const discussions = []; const actions = []; let sequence = 0; let origin;
  const author = { id: 1, username: "reviewer", name: "Reviewer" };
  const server = createServer(async (req, res) => {
    try {
      const address = new URL(req.url, "http://localhost");
      const prefix = "/api/v4/projects/test%2Frepo/merge_requests/7";
      const respond = (value) => { res.writeHead(200, { "content-type": "application/json", "x-next-page": "" }); res.end(JSON.stringify(value)); };
      let raw = ""; for await (const chunk of req) raw += chunk;
      if (address.pathname.startsWith("/api/open/")) {
        assert.equal(req.headers["x-devops-access-token"], "story-token");
        assert.equal(address.searchParams.get("userId"), "user");
        return respond({ data: { id: storyId, projectId: "proj", title: "Story title", desc: "Story context" } });
      }
      assert.equal(req.headers["private-token"], "test-token");
      if (req.method === "GET" && address.pathname === "/api/v4/user") return respond(author);
      if (req.method === "GET" && address.pathname === prefix) return respond({ title: "Test MR", source_branch: "feature", target_branch: "main", sha: head, diff_refs: { base_sha: base, start_sha: base, head_sha: head }, web_url: `${origin}/test/repo/-/merge_requests/7` });
      if (req.method === "GET" && address.pathname === `${prefix}/versions`) return respond([{ base_commit_sha: base, start_commit_sha: base, head_commit_sha: head }]);
      if (req.method === "GET" && address.pathname === `${prefix}/changes`) return respond({ changes: [{ old_path: "changed.txt", new_path: "changed.txt", diff: "@@ -1 +1 @@\n-old\n+new" }] });
      if (req.method === "GET" && address.pathname === `${prefix}/notes`) return respond(notes);
      if (req.method === "GET" && address.pathname === `${prefix}/discussions`) return respond(discussions);
      if (req.method === "POST" && address.pathname === `${prefix}/notes`) {
        const payload = JSON.parse(raw); const note = { id: ++sequence, body: payload.body, author, created_at: new Date().toISOString(), system: false };
        notes.push(note); actions.push("summary"); return respond(note);
      }
      if (req.method === "POST" && address.pathname === `${prefix}/discussions`) {
        const multipart = req.headers["content-type"].startsWith("multipart/");
        const body = multipart ? raw.match(/name="body"\r\n\r\n([\s\S]*?)\r\n--/)?.[1] : JSON.parse(raw).body;
        if (multipart) assert.match(raw, /name="position\[new_line\]"\r\n\r\n1/);
        const item = { id: `discussion-${++sequence}`, notes: [{ id: ++sequence, body, author, created_at: new Date().toISOString(), system: false, resolvable: true, resolved: false }] };
        discussions.push(item); actions.push(multipart ? "inline" : "overview"); return respond(item);
      }
      const replyMatch = address.pathname.match(/\/discussions\/(discussion-\d+)\/notes$/);
      if (req.method === "POST" && replyMatch) {
        const thread = discussions.find((item) => item.id === replyMatch[1]); const payload = JSON.parse(raw);
        const note = { id: ++sequence, body: payload.body, author, created_at: new Date().toISOString(), system: false };
        thread.notes.push(note); actions.push("reply"); return respond(note);
      }
      const resolveMatch = address.pathname.match(/\/discussions\/(discussion-\d+)$/);
      if (req.method === "PUT" && resolveMatch) {
        const thread = discussions.find((item) => item.id === resolveMatch[1]); thread.notes[0].resolved = address.searchParams.get("resolved") === "true";
        actions.push("resolve"); return respond(thread);
      }
      throw new Error(`unexpected route ${req.method} ${req.url}`);
    } catch (error) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ message: error.message })); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  origin = `http://127.0.0.1:${server.address().port}`;
  await git("remote", "add", "origin", `${origin}/test/repo.git`);
  const mrUrl = `${origin}/test/repo/-/merge_requests/7`;
  const env = { CR_GITLAB_TOKEN: "test-token", DEVOPS_ACCESS_TOKEN: "story-token", DEVOPS_BASE_URL: "", DEVOPS_PROJECT_ID: "", DEVOPS_USER_ID: "", CR_TEST_BARE: bare, PATH: `${wrappers}:${process.env.PATH}` };
  const cli = async (...args) => JSON.parse((await run(process.execPath, [script, ...args, "--json"], repo, env)).stdout);
  await mkdir(path.join(repo, ".cr"));
  const config = `baseUrl: ${origin}\nprojectId: proj\nuserId: user\n`;
  await writeFile(path.join(repo, ".cr/devops.yaml"), config);
  const prep = await cli("prepare", mrUrl, ".", "--story", storyId);
  assert.equal(prep.storyContextStatus, "resolved");
  assert.match(await readFile(prep.storyContextPath, "utf8"), /Story title/);
  // An explicit config overrides the auto-discovered file; no company-specific filename is required.
  await writeFile(path.join(repo, ".cr/custom-devops.yaml"), config);
  await writeFile(path.join(repo, ".cr/devops.yaml"), "baseUrl: http://127.0.0.1:1\n");
  const explicit = await cli("prepare", mrUrl, ".", "--story", storyId, "--story-config", ".cr/custom-devops.yaml");
  assert.equal(explicit.storyContextStatus, "resolved");
  assert.equal((await cli("cleanup", ".", "--worktree", explicit.worktreePath)).removedCount, 1);
  assert.equal(await readFile(path.join(prep.worktreePath, "changed.txt"), "utf8"), "new\n");
  assert.equal(await git("branch", "--show-current"), "main");
  const finding = { title: "Test finding", severity: "high", location: { path: "changed.txt", newLine: 1 } };
  await writeFile(prep.reportPath, report({ summary: "Reviewed", findings: [finding] }));
  const preview = await cli("submit", mrUrl, "--report", prep.reportPath, "--dry-run");
  assert.equal(preview.mode, "threaded"); assert.equal(preview.cleanup.enabled, false); assert.deepEqual(actions, []);
  const result = await cli("submit", mrUrl, "--report", prep.reportPath);
  assert.equal(result.cleanup.enabled, false);
  assert.equal(result.discussionCount, 1); assert.equal(result.discussions[0].type, "diff-discussion");
  const cleanupPreview = await cli("submit", mrUrl, "--report", prep.reportPath, "--cleanup", "--dry-run");
  assert.equal(cleanupPreview.cleanup.enabled, true);
  assert.equal(cleanupPreview.cleanup.deletedDiscussionCount, 1);
  assert.equal(cleanupPreview.cleanup.deletedNoteCount, 1);
  await assert.rejects(cli("submit", mrUrl, "--report", prep.reportPath, "--cleanup", "--no-cleanup"), /cannot be combined/);
  let state = await cli("review-state", mrUrl);
  assert.equal(state.alreadyReviewedCurrentHead, true); assert.equal(state.managedDiscussions.length, 1);
  const discussionId = result.discussions[0].discussionId;
  await writeFile(prep.reportPath, report({ summary: "Fixed", resolutions: [{ discussionId, reason: "Verified fix" }] }));
  const resolved = await cli("submit", mrUrl, "--report", prep.reportPath, "--no-cleanup");
  assert.equal(resolved.resolvedDiscussionCount, 1);
  assert.equal(discussions[0].notes[0].resolved, true); assert.ok(actions.includes("reply"));
  assert.equal(notes.length, 2); assert.equal(discussions.length, 1);
  const cleanup = await cli("cleanup", ".", "--worktree", prep.worktreePath);
  assert.equal(cleanup.removedCount, 1);
});
