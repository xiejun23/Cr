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
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scaffold/.github/scripts/cr-github.mjs");
const url = "https://github.com/test/repo/pull/7";
const page = (items, cursor) => {
  const start = cursor ? Number(cursor) : 0;
  const nodes = items.slice(start, start + 100);
  return { nodes, pageInfo: { hasNextPage: start + 100 < items.length, endCursor: String(start + nodes.length) } };
};

function fakeGitHub() {
  const data = { base: "", head: "", issues: [], threads: [], posts: [], sequence: 0, inlineFailure: false };
  const time = () => new Date(1700000000000 + ++data.sequence * 1000).toISOString();
  const comment = (body, login = "reviewer") => ({ fullDatabaseId: ++data.sequence, body, createdAt: time(), updatedAt: time(), author: { login } });
  const server = createServer(async (req, res) => {
    try {
      const address = new URL(req.url, "http://localhost");
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.headers.authorization !== "Bearer test-token") throw new Error("unexpected authorization");
      const match = (method, pattern) => req.method === method && pattern.test(address.pathname);
      const respond = (value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (match("GET", /^\/user$/)) return respond({ login: "reviewer" });
      if (match("GET", /^\/repos\/test\/repo\/pulls\/7$/)) return respond({ title: "Example", body: "Context", head: { sha: data.head, ref: "feature" }, base: { sha: data.base, ref: "main" } });
      if (match("GET", /^\/repos\/test\/repo\/pulls\/7\/files$/)) return respond([{ filename: "changed.txt", patch: "@@ -1,2 +1,2 @@\n-old\n+new\n kept" }].slice((Number(address.searchParams.get("page")) - 1) * 100, Number(address.searchParams.get("page")) * 100));
      if (match("GET", /^\/repos\/test\/repo\/issues\/7\/comments$/)) return respond(data.issues.slice((Number(address.searchParams.get("page")) - 1) * 100, Number(address.searchParams.get("page")) * 100));
      if (match("POST", /^\/graphql$/)) {
        if (/\b(?:databaseId|fullDatabaseId)\b/.test(body.query)) throw new Error("numeric database IDs must not be used for thread replies");
        if (body.query.includes("addPullRequestReviewThreadReply")) {
          const thread = data.threads.find((item) => item.id === body.variables.id);
          if (!thread) throw new Error("thread missing");
          thread.comments.push(comment(body.variables.body));
          data.posts.push({ type: "reply", id: thread.id });
          return respond({ data: { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${thread.comments.at(-1).fullDatabaseId}` } } } });
        }
        if (body.query.includes("resolveReviewThread")) {
          const thread = data.threads.find((item) => item.id === body.variables.id);
          if (!thread) throw new Error("thread missing");
          thread.isResolved = true; data.posts.push({ type: "resolve", id: thread.id });
          return respond({ data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } } });
        }
        if (body.query.includes("reviewThreads")) {
          const connections = page(data.threads, body.variables.after);
          connections.nodes = connections.nodes.map((thread) => ({ ...thread, comments: page(thread.comments, null) }));
          return respond({ data: { repository: { pullRequest: { reviewThreads: connections } } } });
        }
        const thread = data.threads.find((item) => item.id === body.variables.id);
        return respond({ data: { node: { comments: page(thread.comments, body.variables.after) } } });
      }
      if (match("POST", /^\/repos\/test\/repo\/pulls\/7\/comments$/)) {
        data.posts.push({ type: "inline-attempt", body });
        if (data.inlineFailure) return respond({ message: "invalid location" }, 422);
        const anchor = comment(body.body);
        data.threads.push({ id: `PRRT_${anchor.fullDatabaseId}`, isResolved: false, path: body.path, line: body.line, comments: [anchor] });
        return respond({ id: anchor.fullDatabaseId, html_url: `https://example.invalid/comment/${anchor.fullDatabaseId}` });
      }
      if (match("POST", /^\/repos\/test\/repo\/issues\/7\/comments$/)) {
        const issue = { id: ++data.sequence, body: body.body, created_at: time(), user: { login: "reviewer" }, html_url: "https://example.invalid/issue" };
        data.issues.push(issue); data.posts.push({ type: "issue", issue }); return respond(issue);
      }
      if (match("PATCH", /^\/repos\/test\/repo\/issues\/comments\/\d+$/)) {
        const issue = data.issues.find((item) => item.id === Number(address.pathname.split("/").at(-1)));
        issue.body = body.body; data.posts.push({ type: "patch", issue }); return respond(issue);
      }
      throw new Error(`unexpected route ${req.method} ${req.url}`);
    } catch (error) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ message: error.message })); }
  });
  return { server, data, comment, time };
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cr-github-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  const bare = path.join(dir, "remote.git");
  const wrappers = path.join(dir, "bin");
  await mkdir(repo); await mkdir(wrappers);
  const run = (command, args, cwd = repo, env = {}) => exec(command, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 });
  const git = async (...args) => (await run("git", args)).stdout.trim();
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "Test"); await git("config", "user.email", "test@example.invalid");
  await writeFile(path.join(repo, "changed.txt"), "old\nkept\n");
  await git("add", "."); await git("commit", "-qm", "base");
  const base = await git("rev-parse", "HEAD");
  await git("switch", "-qc", "feature");
  await writeFile(path.join(repo, "changed.txt"), "new\nkept\n");
  await git("add", "."); await git("commit", "-qm", "feature");
  const head = await git("rev-parse", "HEAD");
  await run("git", ["init", "-q", "--bare", bare], dir);
  await git("push", "-q", bare, `${head}:refs/pull/7/head`, `${base}:refs/heads/main`);
  await git("switch", "-q", "main");
  await git("remote", "add", "origin", "https://github.com/test/repo.git");
  await writeFile(path.join(wrappers, "git"), `#!/bin/sh\nif [ "$1" = fetch ] && [ "$2" = --no-tags ] && { [ "$3" = origin ] || [ "$3" = upstream ]; }; then\n  shift 3\n  exec /usr/bin/git fetch --no-tags "$CR_TEST_BARE" "$@"\nfi\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  const mock = fakeGitHub();
  mock.data.base = base; mock.data.head = head;
  await new Promise((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const env = { CR_GITHUB_API_URL: `http://127.0.0.1:${mock.server.address().port}`, CR_GITHUB_TOKEN: "test-token", CR_TEST_BARE: bare, PATH: `${wrappers}:${process.env.PATH}` };
  const cli = async (...args) => JSON.parse((await run(process.execPath, [script, ...args, "--json"], repo, env)).stdout);
  return { dir, repo, bare, base, head, mock, git, run, cli, env };
}

const report = (data) => `\`\`\`cr-report\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`;
const finding = { severity: "high", dimension: "代码质量", title: "Example issue", evidence: "proof", impact: "breaks", recommendation: "fix", location: { path: "changed.txt", newLine: 1 } };

test("GitHub prepare, post, history, pagination, dedupe and resolution work against a mock API", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  // Force both REST and GraphQL result lists onto later pages.
  for (let i = 0; i < 100; i++) {
    f.mock.data.issues.push({ id: -i - 1, body: "unrelated", created_at: f.mock.time(), user: { login: "someone" } });
    f.mock.data.threads.push({ id: `OTHER_${i}`, isResolved: false, path: "elsewhere", line: 1, comments: [f.mock.comment("other", "someone")] });
  }
  const prepared = await f.cli("prepare", url, ".");
  assert.equal(prepared.headSha, f.head);
  assert.equal(prepared.diffBaseSha, f.base);
  assert.equal(await readFile(path.join(prepared.worktreePath, "changed.txt"), "utf8"), "new\nkept\n");
  assert.equal(await f.git("branch", "--show-current"), "main");
  const reportPath = prepared.reportPath;
  await writeFile(reportPath, report({ summary: { title: "Cr Review Summary", body: "Reviewed" }, findings: [finding, { ...finding, title: "Outside diff", location: { path: "outside.txt", newLine: 1 } }] }));
  const preview = await f.cli("submit", url, "--report", reportPath, "--head", f.head, "--base", f.base, "--dry-run");
  assert.equal(preview.mode, "dry-run"); assert.equal(f.mock.data.posts.length, 0);
  const posted = await f.cli("submit", url, "--report", reportPath, "--head", f.head, "--base", f.base);
  assert.deepEqual(posted.findings.map((item) => item.type), ["inline", "overview"]);
  const inline = f.mock.data.posts.find((item) => item.type === "inline-attempt").body;
  assert.equal(inline.path, "changed.txt"); assert.equal(inline.line, 1); assert.equal(inline.side, "RIGHT"); assert.equal(inline.commit_id, f.head);
  let state = await f.cli("review-state", url);
  assert.equal(state.alreadyReviewedCurrentHead, true);
  assert.equal(state.managedDiscussions.length, 1);
  // An unchanged PR head is not enough if the target branch moved.
  f.mock.data.base = "b".repeat(40);
  const baseOnlyState = await f.cli("review-state", url);
  assert.equal(baseOnlyState.hasNewCommitsSinceLatestReview, false);
  assert.equal(baseOnlyState.hasBaseChangesSinceLatestReview, true);
  assert.equal(baseOnlyState.alreadyReviewedCurrentHead, false);
  await assert.rejects(f.cli("submit", url, "--report", reportPath, "--head", f.head, "--base", f.base), /PR base changed after review/);
  f.mock.data.base = f.base;
  const thread = f.mock.data.threads.at(-1);
  // More than one page of comments, followed by an external reply.
  for (let i = 0; i < 100; i++) thread.comments.push(f.mock.comment("ack"));
  thread.comments.push(f.mock.comment("Please recheck", "human"));
  f.mock.data.issues.push({ id: 99999, body: "Please recheck fallback finding", created_at: f.mock.time(), user: { login: "human" } });
  state = await f.cli("review-state", url);
  assert.equal(state.managedDiscussions[0].comments.length, 102);
  assert.equal(state.hasExternalRepliesSinceLatestReview, true);
  assert.equal(state.externalIssueReplies[0].body, "Please recheck fallback finding");
  const fallback = state.managedNotes.find((item) => item.kind === "finding");
  const nextHead = "a".repeat(40); f.mock.data.head = nextHead;
  await assert.rejects(f.cli("submit", url, "--report", reportPath, "--head", f.head, "--base", f.base), /PR head changed after review/);
  const newBase = "b".repeat(40);
  f.mock.data.base = newBase;
  const baseState = await f.cli("review-state", url);
  assert.equal(baseState.hasBaseChangesSinceLatestReview, true);
  await assert.rejects(f.cli("submit", url, "--report", reportPath, "--head", nextHead, "--base", f.base), /PR base changed after review/);
  f.mock.data.base = f.base;
  await writeFile(reportPath, report({ summary: "Fixed", findings: [finding], resolutions: [
    { discussionId: thread.id, reason: "Fixed by latest change" },
    { discussionId: fallback.discussionId, reason: "Fixed too" },
  ] }));
  const second = await f.cli("submit", url, "--report", reportPath, "--head", nextHead, "--base", f.base);
  assert.equal(second.findings.length, 0);
  assert.deepEqual(second.resolutions, [thread.id, fallback.discussionId]);
  assert.equal(thread.isResolved, true);
  assert.equal(f.mock.data.posts.filter((item) => item.type === "reply").length, 1);
  assert.match(f.mock.data.issues.find((item) => item.id === fallback.id).body, /已解决/);
  const after = await f.cli("review-state", url);
  assert.equal(after.alreadyReviewedCurrentHead, true);
  const count = f.mock.data.posts.length;
  assert.equal((await f.cli("submit", url, "--report", reportPath, "--head", nextHead, "--base", f.base)).mode, "already-reviewed");
  assert.equal(f.mock.data.posts.length, count);
  const cleanup = await f.cli("cleanup", ".", "--worktree", prepared.worktreePath);
  assert.equal(cleanup.removedCount, 1);
});

test("GitHub selects the matching base remote even when fork origin comes first and casing differs", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.git("remote", "set-url", "origin", "https://github.com/fork/repo.git");
  await f.git("remote", "add", "upstream", "https://github.com/TEST/REPO.git");
  const prepared = await f.cli("prepare", url, ".");
  assert.equal(prepared.remote, "upstream");
  assert.equal(prepared.headSha, f.head);
  assert.equal((await f.cli("cleanup", ".", "--worktree", prepared.worktreePath)).removedCount, 1);
});

test("GitHub falls back on invalid inline position and rejects unknown resolutions", { timeout: 30000 }, async (t) => {
  const f = await fixture(t); f.mock.data.inlineFailure = true;
  const file = path.join(f.repo, "report.md");
  await writeFile(file, report({ summary: "Done", findings: [finding] }));
  const posted = await f.cli("submit", url, "--report", file, "--head", f.head, "--base", f.base);
  assert.equal(posted.findings[0].type, "overview");
  const oldCount = f.mock.data.posts.length;
  await writeFile(file, report({ summary: "Retry", resolutions: [{ discussionId: "PRRT_not_ours" }] }));
  await assert.rejects(f.cli("submit", url, "--report", file, "--head", f.head, "--base", f.base, "--force"), /not a Cr-managed finding/);
  assert.equal(f.mock.data.posts.length, oldCount);
});

test("GitHub rejects missing tokens and invalid PR URLs without network requests", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const clean = { ...f.env, CR_GITHUB_TOKEN: "", GITHUB_TOKEN: "", GH_TOKEN: "" };
  await assert.rejects(f.run(process.execPath, [script, "ensure-token", ".", "--json"], f.repo, clean), /No GitHub token found/);
  await assert.rejects(f.cli("review-state", "https://github.com.evil.test/test/repo/pull/7"), /Expected https:\/\/github.com/);
  assert.equal(f.mock.data.posts.length, 0);
});
