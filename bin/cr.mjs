#!/usr/bin/env node

import { cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const scaffoldRoot = path.resolve(__dirname, "../scaffold");
const DEFAULT_IGNORED_PATHS = [".cr"];
const DEFAULT_TOOLS = ["copilot", "opencode"];
const SUPPORTED_TOOLS = ["claude", "codex", "copilot", "opencode", "pi"];
const COMMON_ENTRIES = [{ source: "cr", target: ".cr" }];
const MANAGED_BLOCK_START = "<!-- cr:managed:start -->";
const MANAGED_BLOCK_END = "<!-- cr:managed:end -->";
const MERGEABLE_ENTRY_TARGETS = new Set(["AGENTS.md", ".github/copilot-instructions.md"]);
const TOOL_ENTRY_MAP = {
  claude: [".claude", ".github/scripts"],
  codex: [".agents", ".github/scripts", "AGENTS.md"],
  copilot: [".github/copilot-instructions.md", ".github/prompts", ".github/scripts"],
  opencode: [".opencode/commands", ".github/scripts", "AGENTS.md"],
  pi: [".agents", ".github/scripts", "AGENTS.md"],
};

async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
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

function parseToolsOption(rawTools) {
  if (typeof rawTools !== "string" || !rawTools.trim()) {
    return [...DEFAULT_TOOLS];
  }

  const selectedTools = rawTools
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const uniqueTools = [...new Set(selectedTools)];
  const invalidTools = uniqueTools.filter((tool) => !SUPPORTED_TOOLS.includes(tool));

  if (invalidTools.length > 0) {
    throw new Error(`Unsupported tools: ${invalidTools.join(", ")}. Supported tools: ${SUPPORTED_TOOLS.join(", ")}`);
  }

  return uniqueTools;
}

function buildSelectedEntries(tools) {
  const selectedEntries = new Map();

  for (const entry of COMMON_ENTRIES) {
    const normalizedEntry = typeof entry === "string"
      ? { source: entry, target: entry }
      : entry;
    selectedEntries.set(normalizedEntry.target, normalizedEntry);
  }

  for (const tool of tools) {
    for (const entry of TOOL_ENTRY_MAP[tool] || []) {
      const normalizedEntry = typeof entry === "string"
        ? { source: entry, target: entry }
        : entry;
      selectedEntries.set(normalizedEntry.target, normalizedEntry);
    }
  }

  return [...selectedEntries.values()];
}

function getAvailableEntryPoints(tools) {
  const lines = [];

  if (tools.includes("copilot")) {
    lines.push("- Copilot: /cr <GitLab MR or GitHub PR URL> [--story <story-id-or-url>] or /cr --spec <spec-name>");
  }

  if (tools.includes("claude")) {
    lines.push("- Claude Code: /cr <GitLab MR or GitHub PR URL> [--story <story-id-or-url>] or /cr --spec <spec-name>");
  }

  if (tools.includes("opencode")) {
    lines.push("- OpenCode: /cr <GitLab MR or GitHub PR URL> [--story <story-id-or-url>] or /cr --spec <spec-name>");
  }

  if (tools.includes("codex")) {
    lines.push("- Codex: use $cr <GitLab MR or GitHub PR URL> or $cr --spec <spec-name> from the skill picker.");
  }

  if (tools.includes("pi")) {
    lines.push("- Pi: /skill:cr <GitLab MR or GitHub PR URL> or /skill:cr --spec <spec-name>");
  }

  return lines;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectEndOfLine(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function buildManagedEntryPointLines(targetRelativePath, tools) {
  const lines = [];

  if (targetRelativePath === ".github/copilot-instructions.md") {
    lines.push("- Copilot: /cr <GitLab MR 或 GitHub PR URL> 或 /cr --spec <spec-name>");
    return lines;
  }

  if (tools.includes("opencode")) {
    lines.push("- OpenCode: /cr <GitLab MR 或 GitHub PR URL> 或 /cr --spec <spec-name>");
  }

  if (tools.includes("codex")) {
    lines.push("- Codex: $cr <GitLab MR 或 GitHub PR URL> 或 $cr --spec <spec-name>");
  }

  if (tools.includes("pi")) {
    lines.push("- Pi: /skill:cr <GitLab MR 或 GitHub PR URL> 或 /skill:cr --spec <spec-name>");
  }

  return lines;
}

function buildManagedEntryBlock(targetRelativePath, tools, eol) {
  const lines = [
    MANAGED_BLOCK_START,
    "## Cr Review Augmentation",
    "",
    "保留以上仓库原有规则不变。仅当任务涉及代码评审、Merge Request 评审、spec 评审、代码审计或实现质量评估时，额外补充以下 Cr 规则：",
    "",
    "1. 先读取 .cr/review/overview.md。",
    "2. 再读取 .cr/review/index.md，并按当前改动选择相关技术栈、框架和 checklist。",
    "3. 如果仓库已有更细的项目规则、业务文档或设计文档，优先保留并继续结合这些规则，不得用 Cr 规则替换原约束。",
    "4. 输出时先给问题，再给结论；每个问题都应包含维度、证据、影响和建议。",
  ];

  const entryPointLines = buildManagedEntryPointLines(targetRelativePath, tools);

  if (entryPointLines.length > 0) {
    lines.push("", "可用入口：", ...entryPointLines);
  }

  lines.push(MANAGED_BLOCK_END);
  return `${lines.join(eol)}${eol}`;
}

async function mergeManagedEntry(targetPath, targetRelativePath, tools) {
  const existing = await readFile(targetPath, "utf8");
  const eol = detectEndOfLine(existing);
  const managedBlock = buildManagedEntryBlock(targetRelativePath, tools, eol);
  const managedPattern = new RegExp(
    `${escapeRegExp(MANAGED_BLOCK_START)}[\\s\\S]*?${escapeRegExp(MANAGED_BLOCK_END)}(?:\\r?\\n)?`,
    "m",
  );

  let updated;

  if (managedPattern.test(existing)) {
    updated = existing.replace(managedPattern, managedBlock);
  } else {
    const separator = existing.length === 0
      ? ""
      : existing.endsWith("\n") || existing.endsWith("\r\n")
        ? eol
        : `${eol}${eol}`;
    updated = `${existing}${separator}${managedBlock}`;
  }

  if (updated === existing) {
    return false;
  }

  await writeFile(targetPath, updated, "utf8");
  return true;
}

async function copyEntry(sourcePath, targetPath, force) {
  const created = [];
  const skipped = [];
  const sourceStat = await stat(sourcePath);

  if (sourceStat.isDirectory()) {
    const entries = await readdir(sourcePath, { withFileTypes: true });
    await mkdir(targetPath, { recursive: true });

    for (const entry of entries) {
      const nestedSourcePath = path.join(sourcePath, entry.name);
      const nestedTargetPath = path.join(targetPath, entry.name);
      const nested = await copyEntry(nestedSourcePath, nestedTargetPath, force);
      created.push(...nested.created);
      skipped.push(...nested.skipped);
    }

    return { created, skipped };
  }

  if ((await pathExists(targetPath)) && !force) {
    skipped.push(targetPath);
    return { created, skipped };
  }

  await mkdir(path.dirname(targetPath), { recursive: true });
  await cp(sourcePath, targetPath, { force: true });
  created.push(targetPath);
  return { created, skipped };
}

async function copySelectedEntries(sourceRoot, targetRoot, selectedEntries, force, tools) {
  const created = [];
  const skipped = [];

  for (const entry of selectedEntries) {
    const sourcePath = path.join(sourceRoot, entry.source);
    const targetPath = path.join(targetRoot, entry.target);

    if (!force && MERGEABLE_ENTRY_TARGETS.has(entry.target) && await pathExists(targetPath)) {
      const merged = await mergeManagedEntry(targetPath, entry.target, tools);

      if (merged) {
        created.push(targetPath);
      } else {
        skipped.push(targetPath);
      }

      continue;
    }

    const nested = await copyEntry(sourcePath, targetPath, force);
    created.push(...nested.created);
    skipped.push(...nested.skipped);
  }

  return { created, skipped };
}

async function ensureDefaultGitIgnore(targetRoot) {
  const gitIgnorePath = path.join(targetRoot, ".gitignore");
  let existing = "";

  try {
    existing = await readFile(gitIgnorePath, "utf8");
  } catch {
    existing = "";
  }

  const existingLines = existing.split(/\r?\n/).map((line) => line.trim());
  const missingEntries = DEFAULT_IGNORED_PATHS.filter((entry) => !existingLines.includes(entry));

  if (missingEntries.length === 0) {
    return false;
  }

  const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  const updated = `${existing}${separator}${missingEntries.join("\n")}\n`;
  await writeFile(gitIgnorePath, updated, "utf8");
  return true;
}

function printUsage() {
  console.log("Usage: cr init [target-path] [--tools <tool1,tool2>] [--force]");
  console.log("       cr install [target-path] [--tools <tool1,tool2>] [--force]");
  console.log("");
  console.log("Recommended install:");
  console.log("  npm exec --yes --package=git+https://github.com/OWNER/REPO.git#v1.0.0 -- cr init . --tools claude,codex,opencode,pi");
}

function printPostInstallHints(tools) {
  console.log("");
  console.log(`Initialized tools: ${tools.join(", ")}`);
  console.log("Available entry points:");

  for (const line of getAvailableEntryPoints(tools)) {
    console.log(line);
  }

  console.log("- Regular code review should be requested in natural language and follows the scaffold rules.");
}

async function main() {
  const { options, positionals } = parseCliArguments(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "-h" || command === "--help") {
    printUsage();
    process.exit(0);
  }

  if (command !== "install" && command !== "init") {
    console.error(`Unsupported command: ${command}`);
    printUsage();
    process.exit(1);
  }

  const force = Boolean(options.get("force"));
  const tools = parseToolsOption(typeof options.get("tools") === "string" ? options.get("tools") : undefined);
  const targetArg = positionals[1] || ".";
  const targetRoot = path.resolve(process.cwd(), targetArg);
  const selectedEntries = buildSelectedEntries(tools);

  await mkdir(targetRoot, { recursive: true });
  const result = await copySelectedEntries(scaffoldRoot, targetRoot, selectedEntries, force, tools);
  const gitIgnoreUpdated = await ensureDefaultGitIgnore(targetRoot);

  if (gitIgnoreUpdated) {
    result.created.push(path.join(targetRoot, ".gitignore"));
  }

  console.log(`Installed AI code review scaffold into ${targetRoot}`);
  console.log(`Created or updated: ${result.created.length}`);
  console.log(`Skipped existing: ${result.skipped.length}`);
  printPostInstallHints(tools);

  if (result.skipped.length > 0) {
    console.log("Use --force to overwrite existing files.");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
