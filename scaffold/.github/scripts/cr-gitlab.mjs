#!/usr/bin/env node

import { access, chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const DEFAULT_IGNORED_PATHS = [".cr"];
const DEFAULT_WORKTREE_ROOT = path.join(".cr", "worktree");
const TOKEN_STORAGE_ROOT = path.join(".cr", "tokens");
const LEGACY_GITLAB_TOKEN_FILE_NAME = ".gitlab_token";
const DEFAULT_DEVOPS_BASE_URL = "";
const DEVOPS_CONFIG_CANDIDATES = [path.join(".cr", "devops.yaml"), path.join("openspec", ".cr-devops.yaml"), ".cr-devops.yaml"];
const TOKEN_KIND_CONFIG = {
  devops: {
    defaultEnvNames: ["DEVOPS_ACCESS_TOKEN"],
    fileName: "devops.token",
    label: "DevOps",
    legacyFileNames: [],
  },
  github: {
    defaultEnvNames: ["CR_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"],
    fileName: "github.token",
    label: "GitHub",
    legacyFileNames: [],
  },
  gitlab: {
    defaultEnvNames: ["CR_GITLAB_TOKEN", "GITLAB_TOKEN"],
    fileName: "gitlab.token",
    label: "GitLab",
    legacyFileNames: [LEGACY_GITLAB_TOKEN_FILE_NAME],
  },
};
const STRUCTURED_REPORT_BLOCK_PATTERN = /```cr-report\s*\n([\s\S]*?)\n```/m;
const MANAGED_COMMENT_PATTERN = /<!--\s*cr-gitlab:(?<payload>[\s\S]*?)\s*-->/i;
const POWERED_BY_CR_PATTERN = /^\s*>\s*powered by cr\b.*$/gim;
const SEVERITY_ORDER = ["high", "medium", "low"];
const SEVERITY_ALIASES = new Map([
  ["high", "high"],
  ["h", "high"],
  ["严重", "high"],
  ["高", "high"],
  ["medium", "medium"],
  ["med", "medium"],
  ["mid", "medium"],
  ["中", "medium"],
  ["moderate", "medium"],
  ["low", "low"],
  ["l", "low"],
  ["低", "low"],
]);

function printUsage() {
  console.log(`Usage:
  node .github/scripts/cr-gitlab.mjs ensure-token [repo-path] [--kind <gitlab|devops>] [--token-env <env-name>] [--json]
  node .github/scripts/cr-gitlab.mjs prepare <gitlab-mr-url-or-id> [repo-path] [--branch <local-branch>] [--remote <git-remote>] [--token-env <env-name>] [--story <story-id-or-url>] [--story-project-id <project-id>] [--story-user-id <user-id>] [--story-base-url <base-url>] [--story-token-env <env-name>] [--story-config <file>] [--json]
  node .github/scripts/cr-gitlab.mjs review-state <gitlab-mr-url-or-id> [--token-env <env-name>] [--json]
  node .github/scripts/cr-gitlab.mjs cleanup [repo-path] [--worktree <worktree-path>] [--all] [--json]
  node .github/scripts/cr-gitlab.mjs submit <gitlab-mr-url-or-id> --report <report-path> [--token-env <env-name>] [--dry-run] [--cleanup] [--no-cleanup] [--json]`);
}

function parseCliArguments(argv) {
  const positionals = [];
  const options = new Map();

  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];

    if (!current.startsWith("--")) {
      positionals.push(current);
      continue;
    }

    const key = current.slice(2);
    const next = argv[index + 1];

    if (!next || next.startsWith("--")) {
      options.set(key, true);
      continue;
    }

    options.set(key, next);
    index += 1;
  }

  return { positionals, options };
}

function parseMergeRequestUrl(rawUrl) {
  let parsedUrl;

  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid GitLab MR URL: ${rawUrl}`);
  }

  const match = parsedUrl.pathname.match(/^(?<projectPath>.+?)(?:\/-)?\/merge_requests\/(?<iid>\d+)(?:\/.*)?$/);

  if (!match?.groups) {
    throw new Error(`Unsupported GitLab MR URL: ${rawUrl}`);
  }

  const projectPath = match.groups.projectPath.replace(/^\//, "");
  const iid = Number(match.groups.iid);

  if (!projectPath || Number.isNaN(iid)) {
    throw new Error(`Failed to parse GitLab MR URL: ${rawUrl}`);
  }

  return {
    apiBaseUrl: `${parsedUrl.origin}/api/v4`,
    iid,
    projectPath,
    projectPathEncoded: encodeURIComponent(projectPath),
    webUrl: rawUrl,
  };
}

function parseMergeRequestId(rawInput) {
  const normalized = String(rawInput || "").trim();
  const match = normalized.match(/^!?(?<iid>\d+)$/);

  if (!match?.groups) {
    return undefined;
  }

  const iid = Number(match.groups.iid);
  return Number.isInteger(iid) && iid > 0 ? iid : undefined;
}

function getTokenKindConfig(kind = "gitlab") {
  const normalizedKind = typeof kind === "string" ? kind.trim().toLowerCase() : "gitlab";
  const config = TOKEN_KIND_CONFIG[normalizedKind];

  if (!config) {
    throw new Error(`Unsupported token kind: ${kind}. Supported values: ${Object.keys(TOKEN_KIND_CONFIG).join(", ")}`);
  }

  return {
    ...config,
    kind: normalizedKind,
  };
}

function normalizeBaseUrl(value, fallback = DEFAULT_DEVOPS_BASE_URL) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return (normalized || fallback).replace(/\/$/, "");
}

function buildStoryUrlPattern(baseUrl) {
  const escapedBaseUrl = normalizeBaseUrl(baseUrl).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `${escapedBaseUrl}/devops/console/vteam/([^/\\s]+)/twDemand/demand/IssueDetail\\?[^\\s)]*?id=([a-f0-9]{32})`,
    "i",
  );
}

function extractStoryIssueId(input) {
  if (!input) {
    return "";
  }

  if (/^[a-f0-9]{32}$/i.test(input)) {
    return input;
  }

  try {
    const parsed = new URL(input);
    return parsed.searchParams.get("id") || "";
  } catch {
    return "";
  }
}

function extractStoryProjectId(input, baseUrl) {
  if (!input) {
    return "";
  }

  const match = String(input).match(buildStoryUrlPattern(baseUrl));

  if (match?.[1]) {
    return match[1];
  }

  try {
    const parsed = new URL(input);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const vteamIndex = segments.indexOf("vteam");
    return vteamIndex >= 0 ? segments[vteamIndex + 1] || "" : "";
  } catch {
    return "";
  }
}

function buildStoryWebUrl(baseUrl, projectId, issueId) {
  return `${normalizeBaseUrl(baseUrl)}/devops/console/vteam/${projectId}/twDemand/demand/IssueDetail?vmode=table&id=${issueId}`;
}

function buildStoryApiUrl(baseUrl, projectId, issueId, userId) {
  const requestUrl = new URL(
    `${normalizeBaseUrl(baseUrl)}/api/open/CTeam/api/service_open/issue/2.1.0/${projectId}/${issueId}/one`,
  );
  requestUrl.searchParams.set("userId", userId);
  return requestUrl;
}

function parseSimpleYaml(content) {
  const config = {};

  for (const rawLine of String(content || "").split("\n")) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const separatorIndex = line.indexOf(":");

    if (separatorIndex === -1) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim().replace(/^['"]|['"]$/g, "");

    if (key) {
      config[key] = value;
    }
  }

  return config;
}

async function readDevopsLocalConfig(repoPath, requestedConfig) {
  const candidates = requestedConfig ? [requestedConfig] : DEVOPS_CONFIG_CANDIDATES;
  for (const relativePath of candidates) {
    const configPath = path.resolve(repoPath, relativePath);

    if (!(await pathExists(configPath))) {
      if (requestedConfig) throw new Error(`DevOps config file does not exist: ${configPath}`);
      continue;
    }

    return {
      config: parseSimpleYaml(await readFile(configPath, "utf8")),
      configPath,
    };
  }

  return {
    config: {},
    configPath: undefined,
  };
}

function getManagedTokenFilePath(repoPath, tokenKind) {
  const config = getTokenKindConfig(tokenKind);
  return path.join(repoPath, TOKEN_STORAGE_ROOT, config.fileName);
}

function normalizeStoryPayload(payload, context) {
  const data = payload?.data || {};
  const id = data.id || context.issueId;
  const projectId = data.projectId || context.projectId;

  return {
    description: data.desc || "",
    id,
    number: data.number || "",
    priority: data.priorityCn || data.priority || "",
    projectId,
    raw: data,
    state: data.stateCn || data.state || "",
    title: data.title || "",
    type: data.typeClassify || "",
    webUrl: context.storyUrl || (id && projectId ? buildStoryWebUrl(context.baseUrl, projectId, id) : ""),
  };
}

function buildStoryContextMarkdown(story) {
  return [
    `# DevOps Story ${story.number || story.id}`,
    "",
    `- Title: ${story.title || "(empty)"}`,
    `- State: ${story.state || "(empty)"}`,
    `- Priority: ${story.priority || "(empty)"}`,
    `- Type: ${story.type || "(empty)"}`,
    `- Project ID: ${story.projectId || "(empty)"}`,
    `- Story ID: ${story.id || "(empty)"}`,
    `- URL: ${story.webUrl || "(empty)"}`,
    "",
    "## Description",
    "",
    story.description || "(empty)",
    "",
  ].join("\n");
}

async function fetchStoryContext(repoPath, storyInput, options) {
  const issueId = extractStoryIssueId(storyInput);

  if (!issueId) {
    throw new Error("Invalid DevOps story input: missing story id.");
  }

  const requestedConfig = typeof options.get("story-config") === "string" ? options.get("story-config") : undefined;
  const { config: localConfig, configPath } = await readDevopsLocalConfig(repoPath, requestedConfig);
  let storyOrigin = "";
  try {
    storyOrigin = new URL(storyInput).origin;
  } catch {
    // An ID requires an explicitly configured base URL.
  }
  const baseUrl = normalizeBaseUrl(
    typeof options.get("story-base-url") === "string"
      ? options.get("story-base-url")
      : process.env.DEVOPS_BASE_URL || localConfig.baseUrl || storyOrigin,
  );
  if (!baseUrl) {
    throw new Error("Missing DevOps base URL. Set --story-base-url or DEVOPS_BASE_URL, or provide a full story URL.");
  }
  const projectId = (
    typeof options.get("story-project-id") === "string"
      ? options.get("story-project-id")
      : extractStoryProjectId(storyInput, baseUrl) || process.env.DEVOPS_PROJECT_ID || localConfig.projectId || ""
  ).trim();
  const userId = (
    typeof options.get("story-user-id") === "string"
      ? options.get("story-user-id")
      : process.env.DEVOPS_USER_ID || localConfig.userId || ""
  ).trim();
  const tokenEnvName = typeof options.get("story-token-env") === "string"
    ? String(options.get("story-token-env")).trim()
    : "";
  const configToken = String(localConfig.devopsAccessToken || localConfig.accessToken || "").trim();
  let token = "";
  let tokenSource = "unknown";

  if (tokenEnvName) {
    token = String(process.env[tokenEnvName] || "").trim();

    if (!token) {
      throw new Error(`Missing DevOps access token in environment variable ${tokenEnvName}.`);
    }

    tokenSource = `environment:${tokenEnvName}`;
  } else {
    const discoveredToken = await getToken(undefined, repoPath, false, "devops");

    if (discoveredToken.token) {
      token = discoveredToken.token;
      tokenSource = discoveredToken.tokenSource === "environment"
        ? `environment:${discoveredToken.tokenEnvName}`
        : discoveredToken.tokenFilePath
          ? `file:${discoveredToken.tokenFilePath}`
          : "file";
    } else if (configToken) {
      token = configToken;
      tokenSource = configPath ? `config:${configPath}` : "config";
    } else {
      const promptedToken = await getToken(undefined, repoPath, true, "devops");
      token = promptedToken.token || "";
      tokenSource = promptedToken.tokenFilePath
        ? `file:${promptedToken.tokenFilePath}`
        : promptedToken.tokenEnvName
          ? `environment:${promptedToken.tokenEnvName}`
          : "unknown";
    }
  }

  if (!token) {
    if (tokenEnvName) {
      throw new Error(`Missing DevOps access token in environment variable ${tokenEnvName}.`);
    }

    throw new Error(`Missing DevOps access token. Set --story-token-env, DEVOPS_ACCESS_TOKEN, or ${getManagedTokenFilePath(repoPath, "devops")}.`);
  }

  if (!projectId) {
    throw new Error("Missing DevOps project id. Set --story-project-id, DEVOPS_PROJECT_ID, or .cr/devops.yaml.");
  }

  if (!userId) {
    throw new Error("Missing DevOps user id. Set --story-user-id, DEVOPS_USER_ID, or .cr/devops.yaml.");
  }

  const requestUrl = buildStoryApiUrl(baseUrl, projectId, issueId, userId);
  const response = await fetch(requestUrl, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-DEVOPS-ACCESS-TOKEN": token,
    },
    method: "GET",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`DevOps story request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }

  const payload = await response.json();
  const storyUrl = buildStoryWebUrl(baseUrl, projectId, issueId);
  const story = normalizeStoryPayload(payload, { baseUrl, issueId, projectId, storyUrl });

  return {
    configPath,
    issueId,
    markdown: buildStoryContextMarkdown(story),
    projectId,
    source: tokenSource,
    story,
    storyUrl,
    userId,
  };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureGitIgnoreEntry(repoPath) {
  const gitIgnorePath = path.join(repoPath, ".gitignore");
  let existing = "";

  try {
    existing = await readFile(gitIgnorePath, "utf8");
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  const missingEntries = DEFAULT_IGNORED_PATHS.filter((entry) => !lines.includes(entry));

  if (missingEntries.length === 0) {
    return gitIgnorePath;
  }

  const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  const appended = `${missingEntries.join("\n")}\n`;
  const updated = `${existing}${separator}${appended}`;
  await writeFile(gitIgnorePath, updated, "utf8");
  return gitIgnorePath;
}

function findManagedWorktreeOwnerRoot(repoPath) {
  const resolvedPath = path.resolve(repoPath);
  const marker = `${path.sep}.cr${path.sep}worktree${path.sep}`;
  const markerIndex = resolvedPath.indexOf(marker);

  if (markerIndex === -1) {
    return undefined;
  }

  return resolvedPath.slice(0, markerIndex) || path.sep;
}

async function readNamedTokenFromFile(repoPath, tokenKind = "gitlab") {
  const config = getTokenKindConfig(tokenKind);
  const candidateRoots = [path.resolve(repoPath)];
  const ownerRoot = findManagedWorktreeOwnerRoot(repoPath);

  if (ownerRoot && !candidateRoots.includes(ownerRoot)) {
    candidateRoots.push(ownerRoot);
  }

  for (const candidateRoot of candidateRoots) {
    const primaryTokenFilePath = getManagedTokenFilePath(candidateRoot, tokenKind);
    const candidatePaths = [
      primaryTokenFilePath,
      ...config.legacyFileNames.map((fileName) => path.join(candidateRoot, fileName)),
    ];

    for (const tokenFilePath of candidatePaths) {
      if (!(await pathExists(tokenFilePath))) {
        continue;
      }

      const token = (await readFile(tokenFilePath, "utf8")).trim();

      if (!token) {
        continue;
      }

      await chmod(tokenFilePath, 0o600);
      await ensureGitIgnoreEntry(candidateRoot);

      if (tokenFilePath !== primaryTokenFilePath) {
        const migratedTokenFilePath = await storeNamedTokenInFile(candidateRoot, token, tokenKind);
        return {
          token,
          tokenFilePath: migratedTokenFilePath,
        };
      }

      return {
        token,
        tokenFilePath,
      };
    }
  }

  return undefined;
}

function sanitizeTokenResult(result) {
  return {
    tokenKind: result?.tokenKind,
    tokenAvailable: Boolean(result?.token),
    tokenEnvName: result?.tokenEnvName,
    tokenFilePath: result?.tokenFilePath,
    tokenSource: result?.tokenSource,
  };
}

async function promptForToken(repoPath, tokenKind = "gitlab") {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return undefined;
  }

  const config = getTokenKindConfig(tokenKind);
  const stdin = process.stdin;
  const stdout = process.stdout;
  const tokenFilePath = getManagedTokenFilePath(repoPath, tokenKind);
  const previousRawMode = Boolean(stdin.isRaw);
  let token = "";

  stdout.write(`未检测到 ${config.label} token。请输入 token，脚本会保存到 ${tokenFilePath}：`);
  readline.emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stdin.removeListener("keypress", onKeypress);
      stdin.setRawMode(previousRawMode);
      stdout.write("\n");
    };

    const onKeypress = (input, key) => {
      if (key?.ctrl && key.name === "c") {
        cleanup();
        reject(new Error("Token input cancelled."));
        return;
      }

      if (key?.name === "return") {
        const normalizedToken = token.trim();
        cleanup();

        if (!normalizedToken) {
          reject(new Error(`${config.label} token cannot be empty.`));
          return;
        }

        resolve(normalizedToken);
        return;
      }

      if (key?.name === "backspace") {
        token = token.slice(0, -1);
        return;
      }

      if (typeof input === "string" && input && !key?.meta && !key?.ctrl) {
        token += input;
      }
    };

    stdin.on("keypress", onKeypress);
  });
}

async function storeNamedTokenInFile(repoPath, token, tokenKind = "gitlab") {
  const config = getTokenKindConfig(tokenKind);
  const normalizedToken = String(token).trim();

  if (!normalizedToken) {
    throw new Error(`${config.label} token cannot be empty.`);
  }

  const tokenFilePath = getManagedTokenFilePath(repoPath, tokenKind);
  await ensureDirectory(path.dirname(tokenFilePath));
  await writeFile(tokenFilePath, `${normalizedToken}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tokenFilePath, 0o600);
  await ensureGitIgnoreEntry(repoPath);
  return tokenFilePath;
}

async function getToken(envName, repoPath, promptIfMissing = false, tokenKind = "gitlab") {
  const config = getTokenKindConfig(tokenKind);

  if (envName) {
    const explicitToken = process.env[envName];

    if (!explicitToken) {
      throw new Error(`Environment variable ${envName} is not set.`);
    }

    return { token: explicitToken, tokenEnvName: envName, tokenKind: config.kind, tokenSource: "environment" };
  }

  for (const name of config.defaultEnvNames) {
    if (process.env[name]) {
      return { token: process.env[name], tokenEnvName: name, tokenKind: config.kind, tokenSource: "environment" };
    }
  }

  const tokenFromFile = await readNamedTokenFromFile(repoPath, tokenKind);

  if (tokenFromFile) {
    return {
      token: tokenFromFile.token,
      tokenEnvName: undefined,
      tokenFilePath: tokenFromFile.tokenFilePath,
      tokenKind: config.kind,
      tokenSource: "file",
    };
  }

  if (!promptIfMissing) {
    return { token: undefined, tokenEnvName: undefined, tokenFilePath: undefined, tokenKind: config.kind, tokenSource: undefined };
  }

  const promptedToken = await promptForToken(repoPath, tokenKind);

  if (!promptedToken) {
    return { token: undefined, tokenEnvName: undefined, tokenFilePath: undefined, tokenKind: config.kind, tokenSource: undefined };
  }

  const tokenFilePath = await storeNamedTokenInFile(repoPath, promptedToken, tokenKind);

  return {
    token: promptedToken,
    tokenEnvName: undefined,
    tokenFilePath,
    tokenKind: config.kind,
    tokenSource: "file",
  };
}

async function git(args, repoPath) {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd: repoPath });
    return stdout.trim();
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    throw new Error(`git ${args.join(" ")} failed.${stderr ? `\n${stderr.trim()}` : ""}`);
  }
}

async function resolveGitTopLevel(repoPath) {
  try {
    return await git(["rev-parse", "--show-toplevel"], repoPath);
  } catch {
    return path.resolve(repoPath);
  }
}

function normalizeRemoteUrl(remoteUrl) {
  const trimmed = remoteUrl.trim().replace(/\.git$/, "");

  if (trimmed.startsWith("git@")) {
    const sshMatch = trimmed.match(/^git@(?<host>[^:]+):(?<projectPath>.+)$/);

    if (!sshMatch?.groups) {
      return undefined;
    }

    return {
      host: sshMatch.groups.host,
      origin: `https://${sshMatch.groups.host}`,
      projectPath: sshMatch.groups.projectPath,
    };
  }

  try {
    const parsed = new URL(trimmed);
    return {
      host: parsed.host,
      origin: `${parsed.protocol}//${parsed.host}`,
      projectPath: parsed.pathname.replace(/^\//, ""),
    };
  } catch {
    return undefined;
  }
}

async function listGitRemoteDescriptors(repoPath) {
  const output = await git(["remote", "-v"], repoPath);
  const lines = output.split("\n").map((line) => line.trim()).filter(Boolean);
  const remoteCandidates = new Map();

  for (const line of lines) {
    const parts = line.split(/\s+/);

    if (parts.length < 2) {
      continue;
    }

    const [name, remoteUrl] = parts;

    if (!remoteCandidates.has(name)) {
      remoteCandidates.set(name, remoteUrl);
    }
  }

  return [...remoteCandidates.entries()].map(([name, remoteUrl]) => ({
    name,
    normalized: normalizeRemoteUrl(remoteUrl),
    remoteUrl,
  }));
}

async function resolveGitRemoteDescriptor(repoPath, { expectedHost, expectedProjectPath, explicitRemote } = {}) {
  const descriptors = await listGitRemoteDescriptors(repoPath);

  if (descriptors.length === 0) {
    throw new Error("No git remote found in the repository.");
  }

  if (explicitRemote) {
    const matched = descriptors.find((descriptor) => descriptor.name === explicitRemote);

    if (!matched) {
      throw new Error(`Git remote not found: ${explicitRemote}`);
    }

    if (!matched.normalized) {
      throw new Error(`Unsupported git remote URL: ${matched.remoteUrl}`);
    }

    return matched;
  }

  if (expectedHost && expectedProjectPath) {
    const exactMatch = descriptors.find((descriptor) => {
      const actualHost = descriptor.normalized?.host;
      const actualPath = descriptor.normalized?.projectPath;
      if (expectedHost.toLowerCase() === "github.com") {
        return actualHost?.toLowerCase() === "github.com"
          && actualPath?.toLowerCase() === expectedProjectPath.toLowerCase();
      }
      return actualHost === expectedHost && actualPath === expectedProjectPath;
    });

    if (exactMatch) {
      return exactMatch;
    }
  }

  if (expectedHost) {
    const hostMatch = descriptors.find((descriptor) => descriptor.normalized?.host === expectedHost);

    if (hostMatch) {
      return hostMatch;
    }
  }

  const originRemote = descriptors.find((descriptor) => descriptor.name === "origin" && descriptor.normalized);

  if (originRemote) {
    return originRemote;
  }

  const firstSupported = descriptors.find((descriptor) => descriptor.normalized);

  if (firstSupported) {
    return firstSupported;
  }

  throw new Error("No supported git remote found in the repository.");
}

async function resolveGitRemote(repoPath, mrInfo, explicitRemote) {
  const descriptor = await resolveGitRemoteDescriptor(repoPath, {
    expectedHost: new URL(mrInfo.apiBaseUrl).host,
    expectedProjectPath: mrInfo.projectPath,
    explicitRemote,
  });
  return descriptor.name;
}

async function resolveMergeRequestInput(rawInput, repoPath, explicitRemote) {
  const iid = parseMergeRequestId(rawInput);

  if (iid) {
    const descriptor = await resolveGitRemoteDescriptor(repoPath, { explicitRemote });

    return {
      apiBaseUrl: `${descriptor.normalized.origin}/api/v4`,
      iid,
      projectPath: descriptor.normalized.projectPath,
      projectPathEncoded: encodeURIComponent(descriptor.normalized.projectPath),
      remote: descriptor.name,
      webUrl: `${descriptor.normalized.origin}/${descriptor.normalized.projectPath}/-/merge_requests/${iid}`,
    };
  }

  const mrInfo = parseMergeRequestUrl(rawInput);
  const descriptor = await resolveGitRemoteDescriptor(repoPath, {
    expectedHost: new URL(mrInfo.apiBaseUrl).host,
    expectedProjectPath: mrInfo.projectPath,
    explicitRemote,
  });

  return {
    ...mrInfo,
    remote: descriptor.name,
  };
}

function sanitizeBranchSegment(value) {
  return value
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "mr";
}

function buildWorktreeStem(mrInfo, mergeRequest) {
  const branchSuffix = sanitizeBranchSegment(mergeRequest.source_branch || `mr-${mrInfo.iid}`);
  return `mr-${mrInfo.iid}-${branchSuffix}`;
}

function buildLocalBranchName(mrInfo, mergeRequest, explicitBranch, worktreeName) {
  if (explicitBranch) {
    return explicitBranch;
  }

  const branchSuffix = sanitizeBranchSegment(worktreeName || buildWorktreeStem(mrInfo, mergeRequest));
  return `cr/${branchSuffix}`;
}

async function allocateManagedWorktree(repoPath, mrInfo, mergeRequest) {
  const worktreeRoot = path.join(repoPath, DEFAULT_WORKTREE_ROOT);
  const stem = buildWorktreeStem(mrInfo, mergeRequest);

  await ensureDirectory(worktreeRoot);

  for (let index = 0; index < 1000; index += 1) {
    const suffix = index === 0 ? "" : `-${index + 1}`;
    const worktreeName = `${stem}${suffix}`;
    const worktreePath = path.join(worktreeRoot, worktreeName);

    if (!(await pathExists(worktreePath))) {
      return {
        worktreeName,
        worktreePath,
        worktreeRoot,
      };
    }
  }

  throw new Error(`Failed to allocate an available worktree slot under ${worktreeRoot}.`);
}

async function addManagedWorktree(repoPath, worktreePath, localBranch) {
  await git(["worktree", "add", "-B", localBranch, worktreePath, "FETCH_HEAD"], repoPath);
}

function isManagedWorktreePath(repoPath, worktreePath) {
  const managedRoot = path.join(path.resolve(repoPath), DEFAULT_WORKTREE_ROOT);
  const relativePath = path.relative(managedRoot, path.resolve(worktreePath));
  return relativePath !== "" && !relativePath.startsWith("..") && !path.isAbsolute(relativePath);
}

async function removeManagedWorktree(repoPath, worktreePath) {
  if (!isManagedWorktreePath(repoPath, worktreePath)) {
    throw new Error(`Refusing to remove unmanaged worktree path: ${worktreePath}`);
  }

  try {
    await git(["worktree", "remove", "--force", worktreePath], repoPath);
  } catch (error) {
    if (await pathExists(worktreePath)) {
      await rm(worktreePath, { force: true, recursive: true });
    } else {
      throw error;
    }
  }

  await git(["worktree", "prune"], repoPath);
}

async function cleanupManagedWorktrees(repoPath, options) {
  const worktreeRoot = path.join(repoPath, DEFAULT_WORKTREE_ROOT);
  const explicitWorktree = options.get("worktree");
  const removeAll = Boolean(options.get("all"));

  if (typeof explicitWorktree !== "string" && !removeAll) {
    throw new Error("cleanup requires --worktree <worktree-path> or --all.");
  }

  const worktreePaths = [];

  if (typeof explicitWorktree === "string") {
    worktreePaths.push(path.isAbsolute(explicitWorktree) ? explicitWorktree : path.resolve(process.cwd(), explicitWorktree));
  }

  if (removeAll && await pathExists(worktreeRoot)) {
    const entries = await readdir(worktreeRoot, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const candidatePath = path.join(worktreeRoot, entry.name);

      if (!worktreePaths.includes(candidatePath)) {
        worktreePaths.push(candidatePath);
      }
    }
  }

  const removedPaths = [];

  for (const worktreePath of worktreePaths) {
    if (!(await pathExists(worktreePath))) {
      continue;
    }

    await removeManagedWorktree(repoPath, worktreePath);
    removedPaths.push(worktreePath);
  }

  return {
    removedCount: removedPaths.length,
    removedPaths,
    worktreeRoot,
  };
}

async function fetchJson(url, token) {
  const response = await fetch(url, {
    headers: token ? { "PRIVATE-TOKEN": token } : undefined,
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }

  return response.json();
}

async function fetchAllPages(url, token) {
  const items = [];
  let nextPage = 1;

  while (nextPage) {
    const requestUrl = new URL(url);
    requestUrl.searchParams.set("page", String(nextPage));
    requestUrl.searchParams.set("per_page", "100");

    const response = await fetch(requestUrl, {
      headers: token ? { "PRIVATE-TOKEN": token } : undefined,
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
    }

    const pageItems = await response.json();

    if (!Array.isArray(pageItems)) {
      throw new Error(`Expected paginated GitLab API response to be an array: ${url}`);
    }

    items.push(...pageItems);

    const nextPageHeader = response.headers.get("x-next-page");
    const parsedNextPage = nextPageHeader ? Number(nextPageHeader) : 0;
    nextPage = Number.isInteger(parsedNextPage) && parsedNextPage > 0 ? parsedNextPage : 0;
  }

  return items;
}

async function postJson(url, token, payload) {
  const response = await fetch(url, {
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json",
      "PRIVATE-TOKEN": token,
    },
    method: "POST",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }

  return response.json();
}

async function postForm(url, token, formData) {
  const response = await fetch(url, {
    body: formData,
    headers: {
      "PRIVATE-TOKEN": token,
    },
    method: "POST",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }

  return response.json();
}

async function deleteRequest(url, token) {
  const response = await fetch(url, {
    headers: {
      "PRIVATE-TOKEN": token,
    },
    method: "DELETE",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }
}

async function putRequest(url, token) {
  const response = await fetch(url, {
    headers: {
      "PRIVATE-TOKEN": token,
    },
    method: "PUT",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitLab API request failed (${response.status} ${response.statusText}). ${body}`.trim());
  }

  if (response.status === 204) {
    return undefined;
  }

  return response.json();
}

async function ensureDirectory(targetPath) {
  await mkdir(targetPath, { recursive: true });
}

function stripStructuredReportBlock(markdown) {
  return markdown.replace(STRUCTURED_REPORT_BLOCK_PATTERN, "").trim();
}

function normalizeManagedCommentMetadata(metadata) {
  if (typeof metadata === "string") {
    return { kind: metadata.trim() || "comment" };
  }

  if (!metadata || typeof metadata !== "object") {
    return { kind: "comment" };
  }

  const normalized = {
    kind: typeof metadata.kind === "string" && metadata.kind.trim()
      ? metadata.kind.trim()
      : "comment",
  };

  for (const key of ["discussionId", "findingFingerprint", "findingTitle", "headSha", "submittedAt"]) {
    if (typeof metadata[key] === "string" && metadata[key].trim()) {
      normalized[key] = metadata[key].trim();
    }
  }

  return normalized;
}

function buildManagedCommentMarker(metadata) {
  return `<!-- cr-gitlab:${JSON.stringify(normalizeManagedCommentMetadata(metadata))} -->`;
}

function buildManagedCommentFooter(metadata) {
  const normalized = normalizeManagedCommentMetadata(metadata);

  if (typeof normalized.headSha === "string" && normalized.headSha) {
    return `> powered by Cr · head: ${normalized.headSha.slice(0, 12)}`;
  }

  return "> powered by Cr";
}

function stripManagedCommentDecorations(body) {
  return String(body || "")
    .replace(MANAGED_COMMENT_PATTERN, "")
    .replace(POWERED_BY_CR_PATTERN, "")
    .trim();
}

function extractManagedCommentMetadata(body) {
  const normalizedBody = String(body || "").trim();
  const markerMatch = normalizedBody.match(MANAGED_COMMENT_PATTERN);

  if (markerMatch?.groups?.payload) {
    const payload = markerMatch.groups.payload.trim();

    if (!payload) {
      return undefined;
    }

    if (payload.startsWith("{")) {
      try {
        return normalizeManagedCommentMetadata(JSON.parse(payload));
      } catch {
        return undefined;
      }
    }

    return normalizeManagedCommentMetadata({ kind: payload });
  }

  if (isLegacySummaryBody(normalizedBody)) {
    return normalizeManagedCommentMetadata({ kind: "summary" });
  }

  if (isLegacyFindingBody(normalizedBody)) {
    return normalizeManagedCommentMetadata({ kind: "finding" });
  }

  return undefined;
}

function buildManagedCommentBody(body, metadata) {
  const normalizedBody = stripManagedCommentDecorations(body);
  const marker = buildManagedCommentMarker(metadata);
  const footer = buildManagedCommentFooter(metadata);
  const parts = [];

  if (normalizedBody) {
    parts.push(normalizedBody);
  }

  parts.push(footer, marker);
  return parts.join("\n\n").trim();
}

function isLegacySummaryBody(body) {
  const normalizedBody = String(body || "").trim();
  return normalizedBody.includes("本次 Cr 评审共识别")
    && normalizedBody.includes("详细问题已按条目分别回帖。");
}

function isLegacyFindingBody(body) {
  const normalizedBody = String(body || "").trim();
  return normalizedBody.startsWith("## ")
    && normalizedBody.includes("- 严重级别：")
    && normalizedBody.includes("- 维度：");
}

function isManagedCommentBody(body) {
  return Boolean(extractManagedCommentMetadata(body));
}

function parseStructuredReport(markdown) {
  const match = markdown.match(STRUCTURED_REPORT_BLOCK_PATTERN);
  const markdownBody = stripStructuredReportBlock(markdown);

  if (!match) {
    return {
      markdownBody,
      structuredReport: undefined,
    };
  }

  try {
    return {
      markdownBody,
      structuredReport: JSON.parse(match[1].trim()),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid cr-report block: ${message}`);
  }
}

function normalizeSeverity(value) {
  if (!value) {
    return "medium";
  }

  const normalized = String(value).trim().toLowerCase();
  return SEVERITY_ALIASES.get(normalized) || "medium";
}

function normalizeResolutionItems(value) {
  const items = Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];

  return items
    .map((item) => {
      if (typeof item === "string" && item.trim()) {
        return { discussionId: item.trim() };
      }

      if (!item || typeof item !== "object") {
        return undefined;
      }

      const discussionId = typeof item.discussionId === "string" && item.discussionId.trim()
        ? item.discussionId.trim()
        : typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : "";

      if (!discussionId) {
        return undefined;
      }

      const reason = typeof item.reason === "string" && item.reason.trim()
        ? item.reason.trim()
        : "";
      const reply = typeof item.reply === "string" && item.reply.trim()
        ? item.reply.trim()
        : reason;

      return {
        discussionId,
        reason: reason || undefined,
        reply: reply || undefined,
      };
    })
    .filter(Boolean);
}

function getSeverityLabel(value) {
  switch (normalizeSeverity(value)) {
    case "high":
      return "高";
    case "low":
      return "低";
    default:
      return "中";
  }
}

function ensureStringList(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => String(item).trim())
    .filter(Boolean);
}

function ensureMarkdownItemList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item).trim())
      .filter(Boolean);
  }

  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }

  return [];
}

function formatInlineCode(value) {
  const text = String(value).trim();

  if (!text) {
    return "";
  }

  const fence = text.includes("`") ? "``" : "`";
  return `${fence}${text}${fence}`;
}

function formatNestedMarkdownListItem(item, indent) {
  const lines = String(item)
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return [];
  }

  return [
    `${indent}- ${lines[0]}`,
    ...lines.slice(1).map((line) => `${indent}  ${line}`),
  ];
}

function buildMarkdownSection(label, value) {
  const items = ensureMarkdownItemList(value);

  if (items.length === 0) {
    return undefined;
  }

  return [
    `- ${label}：`,
    ...items.flatMap((item) => formatNestedMarkdownListItem(item, "  ")),
  ].join("\n");
}

function normalizeReferenceItems(value) {
  const items = Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];

  return items
    .map((item) => {
      if (typeof item === "string" && item.trim()) {
        return item.trim();
      }

      if (!item || typeof item !== "object") {
        return undefined;
      }

      const label = typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : typeof item.title === "string" && item.title.trim()
          ? item.title.trim()
          : typeof item.text === "string" && item.text.trim()
            ? item.text.trim()
            : typeof item.name === "string" && item.name.trim()
              ? item.name.trim()
              : "";
      const url = typeof item.url === "string" && item.url.trim()
        ? item.url.trim()
        : typeof item.href === "string" && item.href.trim()
          ? item.href.trim()
          : typeof item.link === "string" && item.link.trim()
            ? item.link.trim()
            : "";
      const note = typeof item.note === "string" && item.note.trim()
        ? item.note.trim()
        : typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : "";

      if (!label && !url && !note) {
        return undefined;
      }

      if (url && label) {
        return note ? `[${label}](${url})：${note}` : `[${label}](${url})`;
      }

      if (url) {
        return note ? `${url}：${note}` : url;
      }

      if (label && note) {
        return `${label}：${note}`;
      }

      return label || note;
    })
    .filter(Boolean);
}

function buildReferenceSection(value) {
  const items = normalizeReferenceItems(value);

  if (items.length === 0) {
    return undefined;
  }

  return [
    "- 参考：",
    ...items.flatMap((item) => formatNestedMarkdownListItem(item, "  ")),
  ].join("\n");
}

function formatLocationLabel(location) {
  if (!location || typeof location !== "object") {
    return undefined;
  }

  const path = typeof location.path === "string" && location.path.trim()
    ? location.path.trim()
    : typeof location.newPath === "string" && location.newPath.trim()
      ? location.newPath.trim()
      : typeof location.oldPath === "string" && location.oldPath.trim()
        ? location.oldPath.trim()
        : "";

  if (!path) {
    return undefined;
  }

  if (Number.isInteger(location.newLine)) {
    return `${path}:${location.newLine}`;
  }

  if (Number.isInteger(location.oldLine)) {
    return `${path}:${location.oldLine}`;
  }

  if (Number.isInteger(location.line)) {
    return `${path}:${location.line}`;
  }

  return path;
}

function computeFindingFingerprint(finding, index) {
  if (typeof finding?.id === "string" && finding.id.trim()) {
    return finding.id.trim();
  }

  const location = normalizeLocation(finding?.location) || normalizeLocation(finding?.discussionLocation);
  const payload = {
    dimension: typeof finding?.dimension === "string" ? finding.dimension.trim() : "",
    evidence: ensureMarkdownItemList(finding?.evidence).slice(0, 2),
    location: formatLocationLabel(location),
    severity: normalizeSeverity(finding?.severity),
    title: typeof finding?.title === "string" && finding.title.trim()
      ? finding.title.trim()
      : `问题 ${index + 1}`,
  };

  return createHash("sha1").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function extractFindingTitleFromBody(body) {
  const normalizedBody = stripManagedCommentDecorations(body);
  const match = normalizedBody.match(/^##\s+(.+)$/m);
  return match?.[1]?.trim() || undefined;
}

function parseTimestamp(value) {
  const timestamp = Date.parse(String(value || ""));
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function summarizeNoteAuthor(note) {
  return {
    id: note?.author?.id,
    name: note?.author?.name,
    username: note?.author?.username,
    webUrl: note?.author?.web_url,
  };
}

function summarizeManagedDiscussionNote(note) {
  const metadata = extractManagedCommentMetadata(note?.body);

  return {
    author: summarizeNoteAuthor(note),
    body: stripManagedCommentDecorations(note?.body),
    commitId: note?.commit_id,
    createdAt: note?.created_at,
    id: note?.id,
    kind: metadata?.kind,
    metadata,
    position: note?.position,
    rawBody: String(note?.body || ""),
    resolved: Boolean(note?.resolved),
    resolvable: Boolean(note?.resolvable),
    system: Boolean(note?.system),
    updatedAt: note?.updated_at,
  };
}

function summarizeManagedDiscussion(discussion, currentUserId) {
  const notes = Array.isArray(discussion?.notes)
    ? discussion.notes.map((note) => summarizeManagedDiscussionNote(note))
    : [];
  const anchorNote = notes.find((note) => note.author?.id === currentUserId && note.metadata);
  const latestUpdatedAt = notes.reduce((latest, note) => {
    return parseTimestamp(note.updatedAt) > parseTimestamp(latest) ? note.updatedAt : latest;
  }, anchorNote?.updatedAt || notes[0]?.updatedAt);

  return {
    body: anchorNote?.body || notes[0]?.body || "",
    createdAt: anchorNote?.createdAt || notes[0]?.createdAt,
    discussionId: discussion?.id,
    findingFingerprint: anchorNote?.metadata?.findingFingerprint,
    headSha: anchorNote?.metadata?.headSha || anchorNote?.commitId || anchorNote?.position?.head_sha,
    kind: anchorNote?.metadata?.kind,
    notes,
    position: anchorNote?.position || notes.find((note) => note.position)?.position,
    rawBody: anchorNote?.rawBody || notes[0]?.rawBody || "",
    resolved: notes.some((note) => note.resolved),
    resolvable: notes.some((note) => note.resolvable),
    title: anchorNote?.metadata?.findingTitle || extractFindingTitleFromBody(anchorNote?.rawBody || notes[0]?.rawBody),
    updatedAt: latestUpdatedAt,
  };
}

function summarizeManagedTopLevelNote(note) {
  const metadata = extractManagedCommentMetadata(note?.body);

  return {
    author: summarizeNoteAuthor(note),
    body: stripManagedCommentDecorations(note?.body),
    createdAt: note?.created_at,
    headSha: metadata?.headSha || note?.commit_id,
    id: note?.id,
    kind: metadata?.kind,
    metadata,
    rawBody: String(note?.body || ""),
    updatedAt: note?.updated_at,
    webUrl: note?.url || note?.web_url,
  };
}

function getLatestManagedReviewSummary(managedNotes, managedDiscussions) {
  const items = [
    ...managedNotes.map((note) => ({ createdAt: note.createdAt, headSha: note.headSha })),
    ...managedDiscussions.map((discussion) => ({ createdAt: discussion.createdAt, headSha: discussion.headSha })),
  ].filter((item) => item.createdAt);

  if (items.length === 0) {
    return {
      latestManagedHeadSha: undefined,
      latestManagedReviewAt: undefined,
    };
  }

  items.sort((left, right) => parseTimestamp(right.createdAt) - parseTimestamp(left.createdAt));

  return {
    latestManagedHeadSha: items[0].headSha,
    latestManagedReviewAt: items[0].createdAt,
  };
}

function buildLocationSectionLines(finding) {
  const originalLocationLabel = formatLocationLabel(finding.location);
  const discussionLocationLabel = formatLocationLabel(finding.discussionLocation);

  if (!originalLocationLabel && !discussionLocationLabel) {
    return [];
  }

  if (!discussionLocationLabel || discussionLocationLabel === originalLocationLabel) {
    return [`- 位置：${formatInlineCode(discussionLocationLabel || originalLocationLabel)}`];
  }

  const lines = [];

  if (originalLocationLabel) {
    lines.push(`- 原始位置：${formatInlineCode(originalLocationLabel)}`);
  }

  lines.push(`- 挂线位置：${formatInlineCode(discussionLocationLabel)}`);

  if (typeof finding.locationResolutionNote === "string" && finding.locationResolutionNote.trim()) {
    lines.push(`- 挂线说明：${finding.locationResolutionNote.trim()}`);
  }

  return lines;
}

function buildFindingBody(finding, index) {
  if (typeof finding.body === "string" && finding.body.trim()) {
    return finding.body.trim();
  }

  const title = typeof finding.title === "string" && finding.title.trim()
    ? finding.title.trim()
    : `问题 ${index + 1}`;
  const parts = [
    `## ${title}`,
    `- 严重级别：${formatInlineCode(getSeverityLabel(finding.severity))}`,
    `- 维度：${formatInlineCode(finding.dimension || "未标注")}`,
  ];

  parts.push(...buildLocationSectionLines(finding));

  parts.push(buildMarkdownSection("证据", finding.evidence));
  parts.push(buildMarkdownSection("影响", finding.impact));
  parts.push(buildMarkdownSection("建议", finding.recommendation));
  parts.push(buildReferenceSection(finding.references));

  return parts.filter(Boolean).join("\n");
}

function buildSummaryBody(structuredReport, fallbackMarkdown) {
  const findings = Array.isArray(structuredReport?.findings) ? structuredReport.findings : [];
  const openQuestions = ensureStringList(structuredReport?.openQuestions);
  const resolutions = normalizeResolutionItems(structuredReport?.resolutions);
  const residualRisks = ensureStringList(structuredReport?.residualRisks);
  const counts = {
    high: 0,
    low: 0,
    medium: 0,
  };

  for (const finding of findings) {
    counts[normalizeSeverity(finding?.severity)] += 1;
  }

  const parts = [];
  const summary = structuredReport?.summary;
  const summaryTitle = summary && typeof summary === "object"
    && typeof summary.title === "string" && summary.title.trim()
    ? summary.title.trim()
    : "Cr Review Summary";
  let hasSummaryBody = false;

  if (typeof summary === "string" && summary.trim()) {
    hasSummaryBody = true;
    parts.push(`- 结论：${summary.trim()}`);
  }

  if (summary && typeof summary === "object") {
    if (typeof summary.body === "string" && summary.body.trim()) {
      hasSummaryBody = true;
      parts.push(`- 结论：${summary.body.trim()}`);
    }
  }

  if (findings.length > 0) {
    parts.push(`- 问题统计：共 ${formatInlineCode(findings.length)} 个，高 ${formatInlineCode(counts.high)} / 中 ${formatInlineCode(counts.medium)} / 低 ${formatInlineCode(counts.low)}`);
    parts.push("- 详情：问题已按条目分别回帖。");
  }

  if (resolutions.length > 0) {
    parts.push(`- 已复核关闭：${formatInlineCode(resolutions.length)} 个讨论线程。`);
  }

  if (openQuestions.length > 0) {
    parts.push(["## 开放问题", ...openQuestions.map((item) => `- ${item}`)].join("\n"));
  }

  if (residualRisks.length > 0) {
    parts.push(["## 剩余风险", ...residualRisks.map((item) => `- ${item}`)].join("\n"));
  }

  const hasStructuredContent = hasSummaryBody
    || findings.length > 0
    || resolutions.length > 0
    || openQuestions.length > 0
    || residualRisks.length > 0;

  if (!hasStructuredContent && fallbackMarkdown.trim()) {
    return fallbackMarkdown.trim();
  }

  if (hasStructuredContent) {
    parts.unshift(`# ${summaryTitle}`);
  }

  return parts.filter(Boolean).join("\n\n").trim();
}

function normalizeLocation(location) {
  if (!location || typeof location !== "object") {
    return undefined;
  }

  const normalized = { ...location };
  const explicitPath = typeof normalized.path === "string" ? normalized.path.trim() : "";
  const newPath = typeof normalized.newPath === "string" ? normalized.newPath.trim() : "";
  const oldPath = typeof normalized.oldPath === "string" ? normalized.oldPath.trim() : "";
  const resolvedNewPath = newPath || explicitPath || oldPath;
  const resolvedOldPath = oldPath || explicitPath || newPath;

  let newLine = Number.isInteger(normalized.newLine) ? normalized.newLine : undefined;
  let oldLine = Number.isInteger(normalized.oldLine) ? normalized.oldLine : undefined;

  if ((newLine === undefined && oldLine === undefined) && Number.isInteger(normalized.line)) {
    const lineType = String(normalized.lineType || "new").trim().toLowerCase();

    if (lineType === "old") {
      oldLine = normalized.line;
    } else if (lineType === "both") {
      oldLine = normalized.line;
      newLine = normalized.line;
    } else {
      newLine = normalized.line;
    }
  }

  if (!resolvedNewPath || !resolvedOldPath) {
    return undefined;
  }

  if (newLine === undefined && oldLine === undefined) {
    return undefined;
  }

  return {
    newLine,
    newPath: resolvedNewPath,
    oldLine,
    oldPath: resolvedOldPath,
  };
}

async function fetchLatestMergeRequestVersion(mrInfo, token) {
  const versions = await fetchJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/versions`,
    token,
  );

  if (!Array.isArray(versions) || versions.length === 0) {
    return undefined;
  }

  return versions[0];
}

async function fetchMergeRequest(mrInfo, token) {
  return fetchJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}`,
    token,
  );
}

async function fetchCurrentUser(mrInfo, token) {
  return fetchJson(`${mrInfo.apiBaseUrl}/user`, token);
}

async function fetchMergeRequestNotes(mrInfo, token) {
  return fetchAllPages(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/notes`,
    token,
  );
}

async function fetchMergeRequestDiscussions(mrInfo, token) {
  return fetchAllPages(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions`,
    token,
  );
}

async function fetchReviewState(rawUrl, options) {
  const repoPath = await resolveGitTopLevel(process.cwd());
  const mrInfo = await resolveMergeRequestInput(rawUrl, repoPath, undefined);
  const { token, tokenEnvName, tokenFilePath, tokenSource } = await getToken(
    typeof options.get("token-env") === "string" ? options.get("token-env") : undefined,
    repoPath,
    true,
    "gitlab",
  );
  const [currentUser, mergeRequest, version, notes, discussions] = await Promise.all([
    fetchCurrentUser(mrInfo, token),
    fetchMergeRequest(mrInfo, token),
    fetchLatestMergeRequestVersion(mrInfo, token),
    fetchMergeRequestNotes(mrInfo, token),
    fetchMergeRequestDiscussions(mrInfo, token),
  ]);
  const managedNotes = notes
    .filter((note) => !note?.system && note?.author?.id === currentUser.id && isManagedCommentBody(note?.body))
    .map((note) => summarizeManagedTopLevelNote(note));
  const managedDiscussions = discussions
    .filter((discussion) => {
      const discussionNotes = Array.isArray(discussion?.notes) ? discussion.notes : [];
      return discussionNotes.some((note) => !note?.system && note?.author?.id === currentUser.id && isManagedCommentBody(note?.body));
    })
    .map((discussion) => summarizeManagedDiscussion(discussion, currentUser.id));
  const { latestManagedHeadSha, latestManagedReviewAt } = getLatestManagedReviewSummary(managedNotes, managedDiscussions);
  const latestManagedReviewTimestamp = parseTimestamp(latestManagedReviewAt);
  const hasExternalRepliesSinceLatestReview = latestManagedReviewTimestamp > 0
    && managedDiscussions.some((discussion) => {
      return discussion.notes.some((note) => {
        return !note.system
          && note.author?.id !== currentUser.id
          && parseTimestamp(note.createdAt) > latestManagedReviewTimestamp;
      });
    });
  const currentHeadSha = version?.head_commit_sha
    || mergeRequest?.diff_refs?.head_sha
    || mergeRequest?.sha;

  return {
    alreadyReviewedCurrentHead: Boolean(currentHeadSha && latestManagedHeadSha && currentHeadSha === latestManagedHeadSha),
    currentHeadSha,
    currentUser: summarizeNoteAuthor({ author: currentUser }),
    hasExternalRepliesSinceLatestReview,
    hasNewCommitsSinceLatestReview: Boolean(currentHeadSha && latestManagedHeadSha && currentHeadSha !== latestManagedHeadSha),
    latestManagedHeadSha,
    latestManagedReviewAt,
    managedDiscussionCount: managedDiscussions.length,
    managedDiscussions,
    managedNoteCount: managedNotes.length,
    managedNotes,
    reviewed: managedNotes.length > 0 || managedDiscussions.length > 0,
    tokenEnvName,
    tokenFilePath,
    tokenSource,
    webUrl: mergeRequest?.web_url || mrInfo.webUrl,
  };
}

async function fetchMergeRequestChanges(mrInfo, token) {
  const payload = await fetchJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/changes`,
    token,
  );

  return Array.isArray(payload?.changes) ? payload.changes : [];
}

function parseUnifiedDiff(diffText) {
  const newToOldContext = new Map();
  const oldToNewContext = new Map();
  const addedLines = new Set();
  const removedLines = new Set();
  const lines = String(diffText || "").split("\n");
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunkMatch = line.match(/^@@ -(?<oldStart>\d+)(?:,\d+)? \+(?<newStart>\d+)(?:,\d+)? @@/);

    if (hunkMatch?.groups) {
      oldLine = Number(hunkMatch.groups.oldStart);
      newLine = Number(hunkMatch.groups.newStart);
      inHunk = true;
      continue;
    }

    if (!inHunk || line === "\\ No newline at end of file") {
      continue;
    }

    if (line.startsWith("+")) {
      addedLines.add(newLine);
      newLine += 1;
      continue;
    }

    if (line.startsWith("-")) {
      removedLines.add(oldLine);
      oldLine += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      newToOldContext.set(newLine, oldLine);
      oldToNewContext.set(oldLine, newLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    addedLines,
    newToOldContext,
    oldToNewContext,
    removedLines,
  };
}

function getAnchorKindPriority(kind) {
  if (kind === "context") {
    return 0;
  }

  return 1;
}

function buildDiffAnchors(parsedDiff) {
  const anchors = [];

  for (const newLine of parsedDiff.addedLines) {
    anchors.push({ kind: "added", newLine });
  }

  for (const oldLine of parsedDiff.removedLines) {
    anchors.push({ kind: "removed", oldLine });
  }

  for (const [newLine, oldLine] of parsedDiff.newToOldContext.entries()) {
    anchors.push({ kind: "context", newLine, oldLine });
  }

  const compareAnchorByLine = (lineKey) => {
    return (left, right) => {
      return left[lineKey] - right[lineKey]
        || getAnchorKindPriority(left.kind) - getAnchorKindPriority(right.kind)
        || (left.newLine || 0) - (right.newLine || 0)
        || (left.oldLine || 0) - (right.oldLine || 0);
    };
  };

  return {
    newAnchors: anchors
      .filter((anchor) => Number.isInteger(anchor.newLine))
      .sort(compareAnchorByLine("newLine")),
    oldAnchors: anchors
      .filter((anchor) => Number.isInteger(anchor.oldLine))
      .sort(compareAnchorByLine("oldLine")),
  };
}

function getChangePath(change, key) {
  return typeof change?.[key] === "string" && change[key].trim()
    ? change[key].trim()
    : "";
}

function buildCanonicalDiffLocation(entry, fallbackLocation, lineValues) {
  const newPath = getChangePath(entry?.change, "new_path") || fallbackLocation?.newPath;
  const oldPath = getChangePath(entry?.change, "old_path") || fallbackLocation?.oldPath;

  if (!newPath || !oldPath) {
    return undefined;
  }

  return {
    newLine: Number.isInteger(lineValues?.newLine) ? lineValues.newLine : undefined,
    newPath,
    oldLine: Number.isInteger(lineValues?.oldLine) ? lineValues.oldLine : undefined,
    oldPath,
  };
}

function isValidDiffPosition(entry, location) {
  if (!entry || !location) {
    return false;
  }

  if (Number.isInteger(location.newLine) && Number.isInteger(location.oldLine)) {
    return entry.newToOldContext.get(location.newLine) === location.oldLine
      || entry.oldToNewContext.get(location.oldLine) === location.newLine;
  }

  if (Number.isInteger(location.newLine)) {
    return entry.addedLines.has(location.newLine);
  }

  if (Number.isInteger(location.oldLine)) {
    return entry.removedLines.has(location.oldLine);
  }

  return false;
}

function findNearestAnchorByLine(targetLine, anchors, lineKey) {
  if (!Number.isInteger(targetLine) || !Array.isArray(anchors) || anchors.length === 0) {
    return undefined;
  }

  let bestMatch;

  for (const anchor of anchors) {
    const anchorLine = anchor[lineKey];

    if (!Number.isInteger(anchorLine)) {
      continue;
    }

    const candidate = {
      ...anchor,
      distance: Math.abs(anchorLine - targetLine),
    };

    if (!bestMatch
      || candidate.distance < bestMatch.distance
      || (candidate.distance === bestMatch.distance
        && getAnchorKindPriority(candidate.kind) < getAnchorKindPriority(bestMatch.kind))) {
      bestMatch = candidate;
    }
  }

  return bestMatch;
}

function serializeLocationCandidate(location) {
  return [
    location?.newPath || "",
    location?.oldPath || "",
    Number.isInteger(location?.newLine) ? location.newLine : "",
    Number.isInteger(location?.oldLine) ? location.oldLine : "",
  ].join("|");
}

function appendLocationCandidate(candidates, candidateKeys, location, resolution) {
  const normalized = normalizeLocation(location);

  if (!normalized) {
    return;
  }

  const key = serializeLocationCandidate(normalized);

  if (candidateKeys.has(key)) {
    return;
  }

  candidateKeys.add(key);
  candidates.push({
    location: normalized,
    resolution,
  });
}

function resolveLocationToDiffPosition(location, diffIndex) {
  const normalized = normalizeLocation(location);

  if (!normalized) {
    return {
      discussionLocation: undefined,
      locationCandidates: [],
      locationResolution: "missing",
      locationResolutionNote: undefined,
      location: undefined,
    };
  }

  const entry = diffIndex.get(`new:${normalized.newPath}`)
    || diffIndex.get(`old:${normalized.oldPath}`);

  if (!entry) {
    return {
      discussionLocation: undefined,
      location: normalized,
      locationCandidates: [],
      locationResolution: "path-not-in-diff",
      locationResolutionNote: undefined,
    };
  }

  const candidates = [];
  const candidateKeys = new Set();
  let mappedNewLine = normalized.newLine;
  let mappedOldLine = normalized.oldLine;

  if (mappedNewLine !== undefined) {
    const contextOldLine = entry.newToOldContext.get(mappedNewLine);

    if (contextOldLine !== undefined) {
      mappedOldLine = contextOldLine;
    }
  }

  if (mappedOldLine !== undefined) {
    const contextNewLine = entry.oldToNewContext.get(mappedOldLine);

    if (contextNewLine !== undefined) {
      mappedNewLine = contextNewLine;
    }
  }

  const exactLocation = buildCanonicalDiffLocation(entry, normalized, {
    newLine: mappedNewLine,
    oldLine: mappedOldLine,
  });

  if (exactLocation && isValidDiffPosition(entry, exactLocation)) {
    appendLocationCandidate(
      candidates,
      candidateKeys,
      exactLocation,
      Number.isInteger(normalized.newLine) && Number.isInteger(normalized.oldLine)
        ? "exact"
        : Number.isInteger(exactLocation.newLine) && Number.isInteger(exactLocation.oldLine)
          ? "context-mapped"
          : "exact",
    );
  }

  const nearestNewAnchor = findNearestAnchorByLine(normalized.newLine, entry.newAnchors, "newLine");
  const nearestOldAnchor = findNearestAnchorByLine(normalized.oldLine, entry.oldAnchors, "oldLine");

  if (nearestNewAnchor) {
    appendLocationCandidate(
      candidates,
      candidateKeys,
      buildCanonicalDiffLocation(entry, normalized, nearestNewAnchor),
      "nearest-new-line",
    );
  }

  if (nearestOldAnchor) {
    appendLocationCandidate(
      candidates,
      candidateKeys,
      buildCanonicalDiffLocation(entry, normalized, nearestOldAnchor),
      "nearest-old-line",
    );
  }

  const discussionLocation = candidates[0]?.location;
  const locationResolution = candidates[0]?.resolution || "line-not-in-diff";
  let locationResolutionNote;

  if (locationResolution === "nearest-new-line" || locationResolution === "nearest-old-line") {
    locationResolutionNote = "原始位置不在当前 MR diff hunk 中，已挂到同文件最近的 diff 行，便于保留 inline discussion。";
  }

  return {
    discussionLocation,
    location: normalized,
    locationCandidates: candidates,
    locationResolution,
    locationResolutionNote,
  };
}

function buildDiffPositionIndex(changes) {
  const index = new Map();

  for (const change of changes) {
    const parsedDiff = parseUnifiedDiff(change?.diff);
    const entry = {
      change,
      ...parsedDiff,
      ...buildDiffAnchors(parsedDiff),
    };

    if (typeof change?.new_path === "string" && change.new_path.trim()) {
      index.set(`new:${change.new_path.trim()}`, entry);
    }

    if (typeof change?.old_path === "string" && change.old_path.trim()) {
      index.set(`old:${change.old_path.trim()}`, entry);
    }
  }

  return index;
}

function canDeleteDiscussion(discussion, currentUserId) {
  const notes = Array.isArray(discussion?.notes) ? discussion.notes : [];

  if (notes.length === 0) {
    return false;
  }

  return notes.every((note) => !note?.system && note?.author?.id === currentUserId);
}

async function collectManagedCommentTargets(mrInfo, token, currentUserId) {
  const [notes, discussions] = await Promise.all([
    fetchMergeRequestNotes(mrInfo, token),
    fetchMergeRequestDiscussions(mrInfo, token),
  ]);

  const managedNotes = notes
    .filter((note) => !note?.system && note?.author?.id === currentUserId && isManagedCommentBody(note?.body))
    .map((note) => ({ id: note.id }));

  const managedDiscussions = discussions
    .filter((discussion) => canDeleteDiscussion(discussion, currentUserId))
    .filter((discussion) => {
      const notesInDiscussion = Array.isArray(discussion?.notes) ? discussion.notes : [];
      return notesInDiscussion.some((note) => isManagedCommentBody(note?.body));
    })
    .map((discussion) => ({ id: discussion.id }));

  return {
    managedDiscussions,
    managedNotes,
  };
}

async function cleanupManagedComments(mrInfo, token) {
  const currentUser = await fetchCurrentUser(mrInfo, token);
  const targets = await collectManagedCommentTargets(mrInfo, token, currentUser.id);

  for (const discussion of targets.managedDiscussions) {
    await deleteRequest(
      `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions/${discussion.id}`,
      token,
    );
  }

  for (const note of targets.managedNotes) {
    await deleteRequest(
      `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/notes/${note.id}`,
      token,
    );
  }

  return {
    deletedDiscussionCount: targets.managedDiscussions.length,
    deletedNoteCount: targets.managedNotes.length,
  };
}

async function addDiscussionNote(mrInfo, token, discussionId, body) {
  return postJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions/${discussionId}/notes`,
    token,
    { body },
  );
}

async function setDiscussionResolved(mrInfo, token, discussionId, resolved) {
  const url = new URL(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions/${discussionId}`,
  );

  url.searchParams.set("resolved", resolved ? "true" : "false");
  return putRequest(url.toString(), token);
}

async function createOverviewDiscussion(mrInfo, token, body) {
  return postJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions`,
    token,
    { body },
  );
}

async function createDiffDiscussion(mrInfo, token, version, body, location) {
  const formData = new FormData();
  formData.set("body", body);
  formData.set("position[position_type]", "text");
  formData.set("position[base_sha]", version.base_commit_sha);
  formData.set("position[head_sha]", version.head_commit_sha);
  formData.set("position[start_sha]", version.start_commit_sha);
  formData.set("position[new_path]", location.newPath);
  formData.set("position[old_path]", location.oldPath);

  if (location.newLine !== undefined) {
    formData.set("position[new_line]", String(location.newLine));
  }

  if (location.oldLine !== undefined) {
    formData.set("position[old_line]", String(location.oldLine));
  }

  return postForm(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/discussions`,
    token,
    formData,
  );
}

function buildThreadedSubmitPlan(structuredReport, hasDiffVersion) {
  const findings = Array.isArray(structuredReport?.findings) ? structuredReport.findings : [];

  return findings.map((finding, index) => {
    const discussionLocation = normalizeLocation(finding?.discussionLocation);
    const location = discussionLocation || normalizeLocation(finding?.location);
    let type = "overview-discussion";

    if (discussionLocation) {
      type = hasDiffVersion ? "diff-discussion" : "diff-discussion-pending-version";
    }

    return {
      index: index + 1,
      discussionLocation,
      severity: normalizeSeverity(finding?.severity),
      title: typeof finding?.title === "string" && finding.title.trim() ? finding.title.trim() : `问题 ${index + 1}`,
      type,
      location,
      locationResolution: finding?.locationResolution,
    };
  });
}

function isInlineDiscussionLocationError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("line_code")
    || message.includes("valid line code")
    || message.includes("position")
    || message.includes("base_sha")
    || message.includes("start_sha")
    || message.includes("head_sha");
}

async function prepareMergeRequest(rawUrl, repoPath, options) {
  const repositoryRoot = await resolveGitTopLevel(repoPath);
  const explicitRemote = typeof options.get("remote") === "string" ? options.get("remote") : undefined;
  const mrInfo = await resolveMergeRequestInput(rawUrl, repositoryRoot, explicitRemote);
  const { token, tokenEnvName, tokenFilePath, tokenSource } = await getToken(
    typeof options.get("token-env") === "string" ? options.get("token-env") : undefined,
    repositoryRoot,
    true,
    "gitlab",
  );
  const mergeRequest = await fetchJson(
    `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}`,
    token,
  );

  const remote = mrInfo.remote || await resolveGitRemote(repositoryRoot, mrInfo, explicitRemote);
  const { worktreeName, worktreePath, worktreeRoot } = await allocateManagedWorktree(repositoryRoot, mrInfo, mergeRequest);
  const localBranch = buildLocalBranchName(
    mrInfo,
    mergeRequest,
    typeof options.get("branch") === "string" ? options.get("branch") : undefined,
    worktreeName,
  );
  const metadataDirectory = path.join(worktreePath, ".cr", "gitlab");
  const reportDirectory = path.join(worktreePath, ".cr", "reports");
  const contextDirectory = path.join(worktreePath, ".cr", "context");
  const metadataPath = path.join(metadataDirectory, `mr-${mrInfo.iid}.json`);
  const reportPath = path.join(reportDirectory, `mr-${mrInfo.iid}.md`);
  const storyInput = typeof options.get("story") === "string" ? String(options.get("story")).trim() : "";

  await ensureGitIgnoreEntry(repositoryRoot);

  await git(["fetch", remote, `refs/merge-requests/${mrInfo.iid}/head`], repositoryRoot);
  await addManagedWorktree(repositoryRoot, worktreePath, localBranch);
  await ensureGitIgnoreEntry(worktreePath);
  await ensureDirectory(metadataDirectory);
  await ensureDirectory(reportDirectory);
  await ensureDirectory(contextDirectory);

  let storyContext;

  if (storyInput) {
    try {
      const resolvedStoryContext = await fetchStoryContext(repositoryRoot, storyInput, options);
      const storyContextPath = path.join(contextDirectory, `story-${resolvedStoryContext.story.id || resolvedStoryContext.issueId}.md`);

      await writeFile(storyContextPath, resolvedStoryContext.markdown, "utf8");

      storyContext = {
        configPath: resolvedStoryContext.configPath,
        fetchedAt: new Date().toISOString(),
        input: storyInput,
        issueId: resolvedStoryContext.issueId,
        projectId: resolvedStoryContext.projectId,
        source: resolvedStoryContext.source,
        status: "resolved",
        story: resolvedStoryContext.story,
        storyContextPath,
        userId: resolvedStoryContext.userId,
      };
    } catch (error) {
      storyContext = {
        error: error instanceof Error ? error.message : String(error),
        fetchedAt: new Date().toISOString(),
        input: storyInput,
        issueId: extractStoryIssueId(storyInput) || undefined,
        projectId: extractStoryProjectId(storyInput, DEFAULT_DEVOPS_BASE_URL) || undefined,
        status: "error",
      };
    }
  }

  const metadata = {
    fetchedAt: new Date().toISOString(),
    gitlab: {
      apiBaseUrl: mrInfo.apiBaseUrl,
      iid: mrInfo.iid,
      projectPath: mrInfo.projectPath,
      tokenFilePath,
      tokenEnvName,
      tokenSource,
      webUrl: mrInfo.webUrl,
    },
    mergeRequest,
    storyContext,
    workspace: {
      localBranch,
      remote,
      reportPath,
      repositoryPath: worktreePath,
      primaryRepositoryPath: repositoryRoot,
      worktreeName,
      worktreePath,
      worktreeRoot,
    },
  };

  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

  return {
    localBranch,
    metadataPath,
    primaryRepositoryPath: repositoryRoot,
    remote,
    reportPath,
    repositoryPath: worktreePath,
    sourceBranch: mergeRequest.source_branch,
    storyContextPath: storyContext?.storyContextPath,
    storyContextStatus: storyContext?.status,
    targetBranch: mergeRequest.target_branch,
    title: mergeRequest.title,
    webUrl: mergeRequest.web_url || mrInfo.webUrl,
    worktreePath,
  };
}

async function submitReview(rawUrl, options) {
  const reportPath = options.get("report");

  if (typeof reportPath !== "string" || !reportPath) {
    throw new Error("The --report option is required for submit.");
  }

  const repoPath = await resolveGitTopLevel(process.cwd());
  const mrInfo = await resolveMergeRequestInput(rawUrl, repoPath, undefined);
  const dryRun = Boolean(options.get("dry-run"));
  const { token, tokenEnvName, tokenFilePath, tokenSource } = await getToken(
    typeof options.get("token-env") === "string" ? options.get("token-env") : undefined,
    repoPath,
    !dryRun,
    "gitlab",
  );

  if (!token && !dryRun) {
    throw new Error(`Set CR_GITLAB_TOKEN or GITLAB_TOKEN, or create ${getManagedTokenFilePath(repoPath, "gitlab")}, before submitting a review.`);
  }

  const rawBody = await readFile(path.resolve(process.cwd(), reportPath), "utf8");

  if (!rawBody.trim()) {
    throw new Error(`Review report is empty: ${reportPath}`);
  }

  const parsedReport = parseStructuredReport(rawBody);
  const structuredFindings = Array.isArray(parsedReport.structuredReport?.findings)
    ? parsedReport.structuredReport.findings
    : [];
  const resolutions = normalizeResolutionItems(parsedReport.structuredReport?.resolutions);
  const cleanupExplicitlyEnabled = Boolean(options.get("cleanup"));
  const cleanupExplicitlyDisabled = Boolean(options.get("no-cleanup"));
  if (cleanupExplicitlyEnabled && cleanupExplicitlyDisabled) throw new Error("--cleanup and --no-cleanup cannot be combined.");
  const cleanupEnabled = cleanupExplicitlyEnabled;
  const cleanup = {
    deletedDiscussionCount: 0,
    deletedNoteCount: 0,
    enabled: cleanupEnabled,
    skippedReason: undefined,
  };

  if (cleanupEnabled && token) {
    if (dryRun) {
      const currentUser = await fetchCurrentUser(mrInfo, token);
      const targets = await collectManagedCommentTargets(mrInfo, token, currentUser.id);
      cleanup.deletedDiscussionCount = targets.managedDiscussions.length;
      cleanup.deletedNoteCount = targets.managedNotes.length;
    } else {
      const cleanupResult = await cleanupManagedComments(mrInfo, token);
      cleanup.deletedDiscussionCount = cleanupResult.deletedDiscussionCount;
      cleanup.deletedNoteCount = cleanupResult.deletedNoteCount;
    }
  } else if (cleanupEnabled && !token) {
    cleanup.skippedReason = "token-unavailable";
  }

  const version = token ? await fetchLatestMergeRequestVersion(mrInfo, token) : undefined;
  const currentHeadSha = version?.head_commit_sha;

  if (!parsedReport.structuredReport) {
    if (dryRun) {
      return {
        cleanup,
        mode: "single-note",
        noteBodyPreview: rawBody.trim().slice(0, 500),
        tokenFilePath,
        tokenEnvName,
        tokenSource,
        webUrl: mrInfo.webUrl,
      };
    }

    const note = await postJson(
      `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/notes`,
      token,
      {
        body: buildManagedCommentBody(rawBody, {
          headSha: currentHeadSha,
          kind: "single-note",
          submittedAt: new Date().toISOString(),
        }),
      },
    );

    return {
      cleanup,
      mode: "single-note",
      noteId: note.id,
      noteUrl: note.url || note.web_url || mrInfo.webUrl,
      tokenFilePath,
      tokenEnvName,
      tokenSource,
      webUrl: mrInfo.webUrl,
    };
  }

  const changes = token ? await fetchMergeRequestChanges(mrInfo, token) : [];
  const diffIndex = buildDiffPositionIndex(changes);
  const resolvedFindings = structuredFindings.map((finding) => {
    const resolvedLocation = resolveLocationToDiffPosition(finding?.location, diffIndex);

    return {
      ...finding,
      discussionLocation: resolvedLocation.discussionLocation,
      location: resolvedLocation.location,
      locationCandidates: resolvedLocation.locationCandidates,
      locationResolution: resolvedLocation.locationResolution,
      locationResolutionNote: resolvedLocation.locationResolutionNote,
    };
  });
  const summaryBody = buildSummaryBody(parsedReport.structuredReport, parsedReport.markdownBody);
  const plan = buildThreadedSubmitPlan(
    {
      ...parsedReport.structuredReport,
      findings: resolvedFindings,
    },
    Boolean(version),
  );

  if (dryRun) {
    return {
      cleanup,
      mode: "threaded",
      plan,
      resolutionPlan: resolutions,
      summaryBodyPreview: summaryBody.slice(0, 500),
      tokenFilePath,
      tokenEnvName,
      tokenSource,
      webUrl: mrInfo.webUrl,
    };
  }

  const result = {
    cleanup,
    discussions: [],
    mode: "threaded",
    resolvedDiscussions: [],
    summaryNoteId: undefined,
    summaryNoteUrl: undefined,
    tokenFilePath,
    tokenEnvName,
    tokenSource,
    webUrl: mrInfo.webUrl,
  };

  if (summaryBody) {
    const summaryNote = await postJson(
      `${mrInfo.apiBaseUrl}/projects/${mrInfo.projectPathEncoded}/merge_requests/${mrInfo.iid}/notes`,
      token,
      {
        body: buildManagedCommentBody(summaryBody, {
          headSha: currentHeadSha,
          kind: "summary",
          submittedAt: new Date().toISOString(),
        }),
      },
    );

    result.summaryNoteId = summaryNote.id;
    result.summaryNoteUrl = summaryNote.url || summaryNote.web_url || mrInfo.webUrl;
  }

  const sortedFindings = [...resolvedFindings].sort((left, right) => {
    return SEVERITY_ORDER.indexOf(normalizeSeverity(left?.severity)) - SEVERITY_ORDER.indexOf(normalizeSeverity(right?.severity));
  });

  for (const [index, finding] of sortedFindings.entries()) {
    const findingFingerprint = computeFindingFingerprint(finding, index);
    const body = buildManagedCommentBody(buildFindingBody(finding, index), {
      findingFingerprint,
      findingTitle: typeof finding?.title === "string" && finding.title.trim()
        ? finding.title.trim()
        : `问题 ${index + 1}`,
      headSha: currentHeadSha,
      kind: "finding",
      submittedAt: new Date().toISOString(),
    });
    const locationCandidates = Array.isArray(finding?.locationCandidates)
      ? finding.locationCandidates
      : [];
    let discussion;
    let type = locationCandidates.length > 0 && version ? "diff-discussion" : "overview-discussion";
    let fallbackReason;
    let usedLocation;
    let usedLocationResolution;

    if (locationCandidates.length > 0 && version) {
      let lastLocationError;

      for (const candidate of locationCandidates) {
        const location = normalizeLocation(candidate?.location);

        if (!location) {
          continue;
        }

        try {
          discussion = await createDiffDiscussion(mrInfo, token, version, body, location);
          usedLocation = location;
          usedLocationResolution = candidate?.resolution;
          break;
        } catch (error) {
          if (!isInlineDiscussionLocationError(error)) {
            throw error;
          }

          lastLocationError = error instanceof Error ? error.message : String(error);
        }
      }

      if (!discussion) {
        discussion = await createOverviewDiscussion(mrInfo, token, body);
        type = "overview-discussion";
        fallbackReason = lastLocationError;
      }
    } else {
      discussion = await createOverviewDiscussion(mrInfo, token, body);
    }

    result.discussions.push({
      discussionId: discussion.id,
      fallbackReason,
      locationResolution: usedLocationResolution || finding?.locationResolution,
      severity: normalizeSeverity(finding?.severity),
      title: typeof finding?.title === "string" && finding.title.trim() ? finding.title.trim() : `问题 ${index + 1}`,
      type,
      usedLocation: usedLocation ? formatLocationLabel(usedLocation) : undefined,
    });
  }

  for (const resolution of resolutions) {
    let replyNoteId;

    if (resolution.reply) {
      const reply = await addDiscussionNote(
        mrInfo,
        token,
        resolution.discussionId,
        buildManagedCommentBody(resolution.reply, {
          discussionId: resolution.discussionId,
          headSha: currentHeadSha,
          kind: "resolution-note",
          submittedAt: new Date().toISOString(),
        }),
      );

      replyNoteId = reply?.id;
    }

    await setDiscussionResolved(mrInfo, token, resolution.discussionId, true);
    result.resolvedDiscussions.push({
      discussionId: resolution.discussionId,
      replyNoteId,
    });
  }

  result.discussionCount = result.discussions.length;
  result.resolvedDiscussionCount = result.resolvedDiscussions.length;

  return result;
}

function printResult(result, jsonMode) {
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  for (const [key, value] of Object.entries(result)) {
    const printableValue = typeof value === "object" && value !== null
      ? JSON.stringify(value)
      : value;
    console.log(`${key}: ${printableValue}`);
  }
}

async function main() {
  const { positionals, options } = parseCliArguments(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "-h" || command === "--help") {
    printUsage();
    process.exit(0);
  }

  if (command === "prepare") {
    const rawUrl = positionals[1];
    const repoPath = path.resolve(process.cwd(), positionals[2] || ".");

    if (!rawUrl) {
      throw new Error("prepare requires a GitLab MR URL or MR ID.");
    }

    const result = await prepareMergeRequest(rawUrl, repoPath, options);
    printResult(result, Boolean(options.get("json")));
    return;
  }

  if (command === "ensure-token") {
    const repoPath = await resolveGitTopLevel(path.resolve(process.cwd(), positionals[1] || "."));
    const tokenKind = typeof options.get("kind") === "string" ? options.get("kind") : "gitlab";
    const result = await getToken(
      typeof options.get("token-env") === "string" ? options.get("token-env") : undefined,
      repoPath,
      true,
      tokenKind,
    );
    printResult(sanitizeTokenResult(result), Boolean(options.get("json")));
    return;
  }

  if (command === "cleanup") {
    const repoPath = await resolveGitTopLevel(path.resolve(process.cwd(), positionals[1] || "."));
    const result = await cleanupManagedWorktrees(repoPath, options);
    printResult(result, Boolean(options.get("json")));
    return;
  }

  if (command === "review-state") {
    const rawUrl = positionals[1];

    if (!rawUrl) {
      throw new Error("review-state requires a GitLab MR URL or MR ID.");
    }

    const result = await fetchReviewState(rawUrl, options);
    printResult(result, Boolean(options.get("json")));
    return;
  }

  if (command === "submit") {
    const rawUrl = positionals[1];

    if (!rawUrl) {
      throw new Error("submit requires a GitLab MR URL or MR ID.");
    }

    const result = await submitReview(rawUrl, options);
    printResult(result, Boolean(options.get("json")));
    return;
  }

  throw new Error(`Unsupported command: ${command}`);
}

export {
  buildDiffPositionIndex, buildFindingBody, buildSummaryBody, cleanupManagedWorktrees,
  computeFindingFingerprint, getToken, git, normalizeResolutionItems, parseCliArguments,
  parseStructuredReport, printResult, resolveGitRemoteDescriptor, resolveGitTopLevel,
  resolveLocationToDiffPosition, sanitizeTokenResult,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}