#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_IGNORED_PATHS = [".cr"];
const SPEC_DIRECTORY_CANDIDATES = [
  (repoPath, specName) => path.join(repoPath, "changes", specName),
  (repoPath, specName) => path.join(repoPath, "openspec", "changes", specName),
];

function printUsage() {
  console.log(`Usage:\n  node .github/scripts/cr-spec.mjs prepare <spec-name> [repo-path] [--json]`);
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

  return { options, positionals };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDirectory(targetPath) {
  await mkdir(targetPath, { recursive: true });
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
  await writeFile(gitIgnorePath, `${existing}${separator}${appended}`, "utf8");
  return gitIgnorePath;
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

function normalizeSpecName(rawSpecName) {
  const trimmed = String(rawSpecName || "").trim().replace(/\\/g, "/");
  const withoutPrefixes = trimmed
    .replace(/^\.\//, "")
    .replace(/^openspec\/changes\//, "")
    .replace(/^changes\//, "")
    .replace(/\/$/, "");
  const normalized = path.posix.normalize(withoutPrefixes);

  if (!normalized || normalized === ".") {
    throw new Error("Spec name is required.");
  }

  if (normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error(`Invalid spec name: ${rawSpecName}`);
  }

  return normalized;
}

async function resolveSpecDirectory(repoPath, specName) {
  const normalizedSpecName = normalizeSpecName(specName);
  const lookupPaths = SPEC_DIRECTORY_CANDIDATES.map((resolvePath) => path.resolve(resolvePath(repoPath, normalizedSpecName)));

  for (const candidatePath of lookupPaths) {
    if (await pathExists(candidatePath)) {
      return {
        lookupPaths,
        specName: normalizedSpecName,
        specPath: candidatePath,
      };
    }
  }

  throw new Error(`Spec change directory not found for ${normalizedSpecName}. Checked: ${lookupPaths.join(", ")}`);
}

async function collectFiles(rootPath, currentPath = rootPath) {
  const entries = await readdir(currentPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const absolutePath = path.join(currentPath, entry.name);

    if (entry.isDirectory()) {
      files.push(...await collectFiles(rootPath, absolutePath));
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    files.push(path.relative(rootPath, absolutePath));
  }

  return files;
}

async function buildSpecSnapshot(specPath) {
  const relativeFiles = await collectFiles(specPath);
  const fileEntries = [];

  for (const relativeFile of relativeFiles) {
    const absoluteFile = path.join(specPath, relativeFile);
    const content = await readFile(absoluteFile);
    const digest = createHash("sha256").update(content).digest("hex").slice(0, 12);
    fileEntries.push({ digest, path: relativeFile });
  }

  const digest = createHash("sha256")
    .update(JSON.stringify(fileEntries))
    .digest("hex")
    .slice(0, 12);

  return {
    digest,
    fileCount: fileEntries.length,
    files: fileEntries,
  };
}

function extractStatusPath(statusLine) {
  const payload = statusLine.slice(3).trim();
  const renameSegments = payload.split(" -> ");
  return renameSegments[renameSegments.length - 1] || payload;
}

async function buildWorkspaceSnapshot(repoPath) {
  let head = "";
  let status = "";
  let diff = "";

  try {
    head = await git(["rev-parse", "HEAD"], repoPath);
  } catch {
    head = "";
  }

  try {
    status = await git(["status", "--short", "--untracked-files=all"], repoPath);
  } catch {
    status = "";
  }

  try {
    diff = head
      ? await git(["diff", "--no-ext-diff", "HEAD", "--"], repoPath)
      : await git(["diff", "--no-ext-diff", "--"], repoPath);
  } catch {
    diff = "";
  }

  const statusLines = status ? status.split("\n").filter(Boolean) : [];
  const changedFiles = statusLines.map(extractStatusPath);
  const untrackedFiles = statusLines
    .filter((line) => line.startsWith("?? "))
    .map(extractStatusPath);
  const untrackedFileDigests = [];

  for (const relativePath of untrackedFiles) {
    const absolutePath = path.join(repoPath, relativePath);

    if (!(await pathExists(absolutePath))) {
      continue;
    }

    try {
      const content = await readFile(absolutePath);
      untrackedFileDigests.push({
        digest: createHash("sha256").update(content).digest("hex").slice(0, 12),
        path: relativePath,
      });
    } catch {
      untrackedFileDigests.push({
        digest: "unreadable",
        path: relativePath,
      });
    }
  }

  return {
    changedFiles,
    diff,
    head,
    status,
    untrackedFileDigests,
  };
}

function buildReviewHash(specName, specSnapshot, workspaceSnapshot) {
  return createHash("sha256")
    .update(JSON.stringify({
      diff: workspaceSnapshot.diff,
      head: workspaceSnapshot.head,
      specDigest: specSnapshot.digest,
      specName,
      status: workspaceSnapshot.status,
      untrackedFileDigests: workspaceSnapshot.untrackedFileDigests,
    }))
    .digest("hex")
    .slice(0, 10);
}

async function prepareSpecReview(rawSpecName, repoPath) {
  const repositoryRoot = await resolveGitTopLevel(repoPath);
  const { lookupPaths, specName, specPath } = await resolveSpecDirectory(repositoryRoot, rawSpecName);
  const specSnapshot = await buildSpecSnapshot(specPath);
  const workspaceSnapshot = await buildWorkspaceSnapshot(repositoryRoot);
  const reviewHash = buildReviewHash(specName, specSnapshot, workspaceSnapshot);
  const artifactDirectory = path.join(repositoryRoot, ".cr", "spec", ...specName.split("/"));
  const metadataPath = path.join(artifactDirectory, `review-${reviewHash}.json`);
  const reportPath = path.join(artifactDirectory, `review-${reviewHash}.md`);

  await ensureDirectory(artifactDirectory);
  await ensureGitIgnoreEntry(repositoryRoot);

  const metadata = {
    generatedAt: new Date().toISOString(),
    git: {
      changedFiles: workspaceSnapshot.changedFiles,
      head: workspaceSnapshot.head || undefined,
      status: workspaceSnapshot.status,
      untrackedFileDigests: workspaceSnapshot.untrackedFileDigests,
    },
    mode: "spec",
    spec: {
      digest: specSnapshot.digest,
      fileCount: specSnapshot.fileCount,
      files: specSnapshot.files,
      lookupPaths,
      name: specName,
      reportHash: reviewHash,
      reportPath,
      specPath,
    },
    workspace: {
      artifactDirectory,
      metadataPath,
      repositoryPath: repositoryRoot,
      reviewInputs: [
        "Current working tree code changes",
        "Resolved spec change directory",
      ],
    },
  };

  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

  return {
    artifactDirectory,
    metadataPath,
    mode: "spec",
    reportHash: reviewHash,
    reportPath,
    repositoryPath: repositoryRoot,
    specName,
    specPath,
  };
}

async function main() {
  const { options, positionals } = parseCliArguments(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "-h" || command === "--help") {
    printUsage();
    process.exit(0);
  }

  if (command !== "prepare") {
    throw new Error(`Unsupported command: ${command}`);
  }

  const specName = positionals[1];
  const repoPath = positionals[2] || ".";
  const result = await prepareSpecReview(specName, path.resolve(process.cwd(), repoPath));

  if (options.get("json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Prepared Cr spec review for ${result.specName}`);
  console.log(`Spec path: ${result.specPath}`);
  console.log(`Report path: ${result.reportPath}`);
  console.log(`Metadata path: ${result.metadataPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
