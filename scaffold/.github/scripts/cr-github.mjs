#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  buildDiffPositionIndex, buildFindingBody, buildSummaryBody, cleanupManagedWorktrees,
  computeFindingFingerprint, getToken, git, normalizeResolutionItems, parseCliArguments,
  parseStructuredReport, printResult, resolveGitRemoteDescriptor, resolveGitTopLevel,
  resolveLocationToDiffPosition, sanitizeTokenResult,
} from "./cr-gitlab.mjs";

const apiBase = (process.env.CR_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const markerPattern = /<!--\s*cr-github:(\{[^\n]*\})\s*-->/i;

function parsePullRequestUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Expected a GitHub pull request URL.");
  }
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || !match || Number(match[3]) < 1) {
    throw new Error("Expected https://github.com/OWNER/REPO/pull/NUMBER.");
  }
  const [, owner, repo, number] = match;
  return { owner, repo, number: Number(number), webUrl: `https://github.com/${owner}/${repo}/pull/${number}` };
}

function apiPath(pr, suffix = "") {
  return `/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}${suffix}`;
}

async function request(route, token, { method = "GET", body } = {}) {
  const response = await fetch(`${apiBase}${route}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const error = new Error(`GitHub API ${method} ${route.split("?")[0]} failed (${response.status}): ${(await response.text()).slice(0, 2000)}`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? undefined : response.json();
}

async function allPages(route, token) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const result = await request(`${route}${route.includes("?") ? "&" : "?"}per_page=100&page=${page}`, token);
    if (!Array.isArray(result)) throw new Error(`Expected a list from GitHub: ${route}`);
    items.push(...result);
    if (result.length < 100) return items;
  }
}

async function graph(query, variables, token) {
  const result = await request("/graphql", token, { method: "POST", body: { query, variables } });
  if (result.errors?.length) throw new Error(`GitHub GraphQL: ${result.errors.map((item) => item.message).join("; ")}`);
  return result.data;
}

const commentFields = `body createdAt updatedAt author { login }`;

async function getThreads(pr, token) {
  const threads = [];
  let after = null;
  do {
    const data = await graph(`query($owner: String!, $repo: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
        reviewThreads(first: 100, after: $after) {
          nodes { id isResolved path line comments(first: 100) { nodes { ${commentFields} } pageInfo { hasNextPage endCursor } } }
          pageInfo { hasNextPage endCursor }
        }
      } }
    }`, { owner: pr.owner, repo: pr.repo, number: pr.number, after }, token);
    const connection = data?.repository?.pullRequest?.reviewThreads;
    if (!connection) throw new Error("GitHub did not return PR review threads.");
    for (const thread of connection.nodes) {
      let commentPage = thread.comments;
      const comments = [...commentPage.nodes];
      while (commentPage.pageInfo.hasNextPage) {
        const more = await graph(`query($id: ID!, $after: String!) {
          node(id: $id) { ... on PullRequestReviewThread {
            comments(first: 100, after: $after) { nodes { ${commentFields} } pageInfo { hasNextPage endCursor } }
          } }
        }`, { id: thread.id, after: commentPage.pageInfo.endCursor }, token);
        commentPage = more?.node?.comments;
        if (!commentPage) throw new Error(`GitHub did not return comments for thread ${thread.id}.`);
        comments.push(...commentPage.nodes);
      }
      threads.push({ ...thread, comments });
    }
    after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
  } while (after);
  return threads;
}

function metadata(body) {
  const match = String(body || "").match(markerPattern);
  if (!match) return undefined;
  try { return JSON.parse(match[1]); } catch { return undefined; }
}

function managedBody(body, info) {
  return `${String(body).trim()}\n\n> powered by Cr · head: ${info.headSha.slice(0, 12)}\n\n<!-- cr-github:${JSON.stringify(info)} -->`;
}

function stripManagedBody(body) {
  return String(body || "").replace(markerPattern, "").replace(/^\s*>\s*powered by Cr\b.*$/gim, "").trim();
}

async function tokenFor(repoPath, options, prompt = false) {
  const result = await getToken(typeof options.get("token-env") === "string" ? options.get("token-env") : undefined, repoPath, prompt, "github");
  if (!result.token) throw new Error("Set CR_GITHUB_TOKEN, GITHUB_TOKEN or GH_TOKEN, or run ensure-token in a terminal.");
  return result;
}

async function reviewState(pr, token) {
  const [pull, user, issues, threads] = await Promise.all([
    request(apiPath(pr, `/pulls/${pr.number}`), token),
    request("/user", token),
    allPages(apiPath(pr, `/issues/${pr.number}/comments`), token),
    getThreads(pr, token),
  ]);
  if (!pull.head?.sha || !pull.base?.sha || !user.login) throw new Error("GitHub did not return the PR head, base, or authenticated user.");
  const isMine = (login) => String(login || "").toLowerCase() === String(user.login).toLowerCase();
  const notes = issues.filter((note) => isMine(note.user?.login) && metadata(note.body))
    .map((note) => ({ ...note, metadata: metadata(note.body) }));
  const managedThreads = threads.flatMap((thread) => {
    const anchor = thread.comments.find((comment) => isMine(comment.author?.login) && metadata(comment.body)?.kind === "finding");
    return anchor ? [{
      discussionId: thread.id, findingFingerprint: metadata(anchor.body).findingFingerprint,
      headSha: metadata(anchor.body).headSha, isResolved: thread.isResolved,
      path: thread.path, line: thread.line,
      comments: thread.comments,
    }] : [];
  });
  const summaries = notes.filter((note) => ["summary", "single-note"].includes(note.metadata.kind))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const latest = summaries[0];
  const latestTime = latest ? Date.parse(latest.created_at) : 0;
  const externalIssueReplies = issues.filter((note) => !isMine(note.user?.login) && Date.parse(note.created_at) > latestTime)
    .map((note) => ({ body: note.body, author: note.user?.login, createdAt: note.created_at, url: note.html_url }));
  const externalThreadReply = managedThreads.some((thread) => thread.comments.some((note) => !isMine(note.author?.login) && Date.parse(note.createdAt) > latestTime));
  return {
    webUrl: pr.webUrl,
    headSha: pull.head.sha,
    baseSha: pull.base.sha,
    reviewed: Boolean(latest),
    alreadyReviewedCurrentHead: Boolean(latest && latest.metadata.headSha === pull.head.sha && latest.metadata.baseSha === pull.base.sha),
    hasNewCommitsSinceLatestReview: Boolean(latest && latest.metadata.headSha !== pull.head.sha),
    hasBaseChangesSinceLatestReview: Boolean(latest && latest.metadata.baseSha !== pull.base.sha),
    hasExternalRepliesSinceLatestReview: Boolean(latest && (externalIssueReplies.length || externalThreadReply)),
    externalIssueReplies,
    latestReviewAt: latest?.created_at,
    managedDiscussions: managedThreads,
    managedNotes: notes.map((note) => ({ id: note.id, discussionId: `issue:${note.id}`, body: note.body, createdAt: note.created_at, ...note.metadata })),
  };
}

async function prepare(pr, repoPath, options, token) {
  const root = await resolveGitTopLevel(repoPath);
  const pull = await request(apiPath(pr, `/pulls/${pr.number}`), token);
  if (!pull.head?.sha || !pull.base?.sha || !pull.base?.ref) throw new Error("GitHub PR is missing head or base commit information.");
  const remote = await resolveGitRemoteDescriptor(root, {
    expectedHost: "github.com", expectedProjectPath: `${pr.owner}/${pr.repo}`,
    explicitRemote: typeof options.get("remote") === "string" ? options.get("remote") : undefined,
  });
  if (remote.normalized?.host?.toLowerCase() !== "github.com" || remote.normalized?.projectPath?.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()) {
    throw new Error(`No Git remote matches ${pr.owner}/${pr.repo}; add the PR base repository as a remote.`);
  }
  await git(["fetch", "--no-tags", remote.name, `refs/pull/${pr.number}/head`], root);
  if ((await git(["rev-parse", "FETCH_HEAD"], root)) !== pull.head.sha) throw new Error("PR head changed while preparing; retry.");
  await git(["fetch", "--no-tags", remote.name, `refs/heads/${pull.base.ref}`], root);
  if ((await git(["rev-parse", "FETCH_HEAD"], root)) !== pull.base.sha) throw new Error("PR base changed while preparing; retry.");
  const diffBaseSha = await git(["merge-base", pull.base.sha, pull.head.sha], root);
  const worktreeRoot = path.join(root, ".cr", "worktree");
  await mkdir(worktreeRoot, { recursive: true });
  let worktreePath;
  for (let index = 0; index < 1000; index += 1) {
    const candidate = path.join(worktreeRoot, `pr-${pr.number}${index ? `-${index + 1}` : ""}`);
    try { await mkdir(candidate); worktreePath = candidate; break; } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  if (!worktreePath) throw new Error(`No worktree slot available under ${worktreeRoot}.`);
  try {
    await git(["worktree", "add", "--detach", worktreePath, pull.head.sha], root);
  } catch (error) {
    const { rmdir } = await import("node:fs/promises");
    await rmdir(worktreePath).catch(() => {});
    throw error;
  }
  const metadataPath = path.join(worktreePath, ".cr", "github", `pr-${pr.number}.json`);
  const reportPath = path.join(worktreePath, ".cr", "reports", `pr-${pr.number}.md`);
  await mkdir(path.dirname(metadataPath), { recursive: true });
  await mkdir(path.dirname(reportPath), { recursive: true });
  const result = {
    webUrl: pr.webUrl, title: pull.title, description: pull.body, number: pr.number,
    headSha: pull.head.sha, baseSha: pull.base.sha, diffBaseSha,
    sourceBranch: pull.head.ref, targetBranch: pull.base.ref,
    primaryRepositoryPath: root, worktreePath, metadataPath, reportPath,
    remote: remote.name,
  };
  await writeFile(metadataPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}

async function submit(pr, options, token) {
  const report = options.get("report");
  const expectedHead = options.get("head");
  const expectedBase = options.get("base");
  if (typeof report !== "string" || !report) throw new Error("submit requires --report <path>.");
  if (typeof expectedHead !== "string" || !/^[a-f0-9]{40}$/i.test(expectedHead)) throw new Error("submit requires --head <40-character reviewed commit SHA> from prepare.");
  if (typeof expectedBase !== "string" || !/^[a-f0-9]{40}$/i.test(expectedBase)) throw new Error("submit requires --base <40-character reviewed base SHA> from prepare.");
  const raw = await readFile(path.resolve(report), "utf8");
  if (!raw.trim()) throw new Error("Review report is empty.");
  const state = await reviewState(pr, token);
  if (state.headSha !== expectedHead.toLowerCase()) throw new Error("PR head changed after review; prepare and review the current head before submitting.");
  if (state.baseSha !== expectedBase.toLowerCase()) throw new Error("PR base changed after review; prepare and review the current base before submitting.");
  if (state.alreadyReviewedCurrentHead && !state.hasExternalRepliesSinceLatestReview && !options.get("force")) {
    return { mode: "already-reviewed", headSha: state.headSha, webUrl: pr.webUrl };
  }
  const parsed = parseStructuredReport(raw);
  const structured = parsed.structuredReport;
  const findings = Array.isArray(structured?.findings) ? structured.findings : [];
  const resolutions = normalizeResolutionItems(structured?.resolutions);
  const files = findings.length ? await allPages(apiPath(pr, `/pulls/${pr.number}/files`), token) : [];
  const index = buildDiffPositionIndex(files.map((file) => ({
    old_path: file.previous_filename || file.filename, new_path: file.filename, diff: file.patch || "",
  })));
  const activeFingerprints = new Set([
    ...state.managedDiscussions.filter((thread) => !thread.isResolved).map((thread) => thread.findingFingerprint),
    ...state.managedNotes.filter((note) => note.kind === "finding" && !note.resolved).map((note) => note.findingFingerprint),
  ].filter(Boolean));
  const plan = findings.map((finding, i) => {
    const fingerprint = computeFindingFingerprint(finding, i);
    const resolved = resolveLocationToDiffPosition(finding?.location, index);
    const location = resolved.discussionLocation;
    return { finding, fingerprint, resolved, duplicate: activeFingerprints.has(fingerprint), location };
  });
  for (const resolution of resolutions) {
    const known = state.managedDiscussions.some((thread) => thread.discussionId === resolution.discussionId)
      || state.managedNotes.some((note) => note.kind === "finding" && note.discussionId === resolution.discussionId);
    if (!known) throw new Error(`Resolution is not a Cr-managed finding: ${resolution.discussionId}`);
  }
  if (options.get("dry-run")) return {
    mode: "dry-run", headSha: state.headSha, webUrl: pr.webUrl,
    findings: plan.map(({ fingerprint, duplicate, location, resolved }) => ({ fingerprint, duplicate, location, locationResolution: resolved.locationResolution })),
    resolutions,
  };
  const result = { mode: structured ? "threaded" : "single-note", headSha: state.headSha, webUrl: pr.webUrl, findings: [], resolutions: [] };
  for (const [i, item] of plan.entries()) {
    if (item.duplicate || activeFingerprints.has(item.fingerprint)) continue;
    const resolvedFinding = { ...item.finding, ...item.resolved };
    const body = managedBody(buildFindingBody(resolvedFinding, i), {
      kind: "finding", findingFingerprint: item.fingerprint, headSha: state.headSha, baseSha: state.baseSha,
    });
    let created;
    let type = "inline";
    if (item.location) {
      const line = item.location.newLine ?? item.location.oldLine;
      const side = item.location.newLine !== undefined ? "RIGHT" : "LEFT";
      try {
        created = await request(apiPath(pr, `/pulls/${pr.number}/comments`), token, {
          method: "POST", body: { body, commit_id: state.headSha, path: item.location.newPath, line, side },
        });
      } catch (error) {
        if (error.status !== 422) throw error;
      }
    }
    if (!created) {
      type = "overview";
      created = await request(apiPath(pr, `/issues/${pr.number}/comments`), token, { method: "POST", body: { body } });
    }
    activeFingerprints.add(item.fingerprint);
    result.findings.push({ id: created.id, url: created.html_url, fingerprint: item.fingerprint, type });
  }
  for (const resolution of resolutions) {
    const thread = state.managedDiscussions.find((item) => item.discussionId === resolution.discussionId);
    if (thread) {
      if (!thread.isResolved) {
        if (resolution.reply) {
          const alreadyReplied = thread.comments.some((note) => metadata(note.body)?.kind === "resolution" && metadata(note.body)?.headSha === state.headSha && stripManagedBody(note.body) === resolution.reply);
          if (!alreadyReplied) await graph(`mutation($id: ID!, $body: String!) {
            addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } }
          }`, {
            id: thread.discussionId,
            body: managedBody(resolution.reply, { kind: "resolution", headSha: state.headSha, baseSha: state.baseSha }),
          }, token);
        }
        await graph(`mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id isResolved } } }`, { id: thread.discussionId }, token);
      }
    } else {
      const note = state.managedNotes.find((item) => item.discussionId === resolution.discussionId);
      if (!note.resolved) {
        const original = stripManagedBody(note.body);
        const body = managedBody(`${original}\n\n**状态：已解决**${resolution.reply ? `\n\n${resolution.reply}` : ""}`, {
          kind: "finding", findingFingerprint: note.findingFingerprint, headSha: note.headSha, baseSha: note.baseSha, resolved: true,
        });
        await request(apiPath(pr, `/issues/comments/${note.id}`), token, { method: "PATCH", body: { body } });
      }
    }
    result.resolutions.push(resolution.discussionId);
  }
  const fresh = await request(apiPath(pr, `/pulls/${pr.number}`), token);
  if (fresh.head.sha !== state.headSha || fresh.base.sha !== state.baseSha) throw new Error("PR head or base changed during submission; some comments may already have been posted. Review the current PR and retry.");
  const summary = structured ? buildSummaryBody(structured, parsed.markdownBody) : raw.trim();
  if (summary) {
    const note = await request(apiPath(pr, `/issues/${pr.number}/comments`), token, {
      method: "POST", body: { body: managedBody(summary, { kind: structured ? "summary" : "single-note", headSha: state.headSha, baseSha: state.baseSha }) },
    });
    result.summaryId = note.id;
    result.summaryUrl = note.html_url;
  }
  return result;
}

async function main() {
  const { positionals, options } = parseCliArguments(process.argv.slice(2));
  const command = positionals[0];
  if (!command || command === "--help" || command === "-h") {
    console.log(`Usage:
  node .github/scripts/cr-github.mjs ensure-token [repo-path] [--token-env NAME] [--json]
  node .github/scripts/cr-github.mjs prepare <github-pr-url> [repo-path] [--remote NAME] [--json]
  node .github/scripts/cr-github.mjs review-state <github-pr-url> [--json]
  node .github/scripts/cr-github.mjs submit <github-pr-url> --report PATH --head SHA --base SHA [--dry-run] [--json]
  node .github/scripts/cr-github.mjs cleanup [repo-path] --worktree PATH|--all [--json]`);
    return;
  }
  const repoPath = await resolveGitTopLevel(path.resolve(positionals[command === "prepare" ? 2 : command === "ensure-token" || command === "cleanup" ? 1 : 2] || "."));
  if (command === "cleanup") {
    printResult(await cleanupManagedWorktrees(repoPath, options), Boolean(options.get("json")));
    return;
  }
  if (command === "ensure-token") {
    const result = await getToken(typeof options.get("token-env") === "string" ? options.get("token-env") : undefined, repoPath, true, "github");
    if (!result.token) throw new Error("No GitHub token found; configure an environment variable or run ensure-token in an interactive terminal.");
    printResult(sanitizeTokenResult(result), Boolean(options.get("json")));
    return;
  }
  if (!["prepare", "review-state", "submit"].includes(command)) throw new Error(`Unsupported command: ${command}`);
  const pr = parsePullRequestUrl(positionals[1]);
  const { token } = await tokenFor(repoPath, options, true);
  const result = command === "prepare" ? await prepare(pr, repoPath, options, token)
    : command === "review-state" ? await reviewState(pr, token)
      : await submit(pr, options, token);
  printResult(result, Boolean(options.get("json")));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
