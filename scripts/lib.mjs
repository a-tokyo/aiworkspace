/**
 * @managed by aiworkspace — see scripts/README.md before editing.
 *
 * Shared utilities for workspace scripts.
 */

import {
  existsSync, lstatSync, statSync, readdirSync, readlinkSync, symlinkSync,
  unlinkSync, mkdirSync, copyFileSync, cpSync, rmSync,
  readFileSync, writeFileSync, realpathSync, renameSync,
} from "node:fs";
import { join, resolve, relative, dirname, isAbsolute, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { platform, homedir } from "node:os";
import { randomBytes } from "node:crypto";

// ── Paths ───────────────────────────────────────────────────────────────

export const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKSPACE = resolve(REPO_DIR, "..");
export const ROOT_CONFIG = join(REPO_DIR, "root-config");
export const CANONICAL_SKILLS = join(ROOT_CONFIG, ".agents", "skills");

export const SYMLINK_TYPE = platform() === "win32" ? "junction" : undefined;

/** Double-quoted path safe to paste into sh/bash/zsh (spaces, $, backticks). */
export function shellQuotedPath(filePath) {
  return `"${filePath
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`")}"`;
}

function escapeShellPathSuffix(segment) {
  return segment
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
}

function isWindowsAbsolutePath(filePath) {
  return /^[A-Za-z]:[\\/]/.test(filePath);
}

function normalizeWindowsPath(filePath) {
  return filePath.replace(/\//g, "\\").replace(/\\+$/, "");
}

/** Relative path from home to file when both are Windows absolutes; null otherwise. */
function windowsPathRelativeFromHome(filePath, home) {
  if (!isWindowsAbsolutePath(filePath) || !isWindowsAbsolutePath(home)) return null;
  const base = normalizeWindowsPath(home);
  const target = normalizeWindowsPath(filePath);
  const prefix = `${base}\\`;
  if (!target.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  const rel = target.slice(prefix.length);
  if (!rel || rel.split("\\").includes("..")) return null;
  return rel;
}

/** True when filePath resolves under home (excludes paths that escape via ..). */
export function isUnderHome(filePath, home = homedir()) {
  const winRel = windowsPathRelativeFromHome(filePath, home);
  if (winRel !== null) return true;
  const resolved = resolve(filePath);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolved);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Shell path under $HOME for profile blocks, e.g. "$HOME/dev/acme/workspace/scripts".
 * Falls back to shellQuotedPath when not under home.
 */
export function homePrefixedShellPath(filePath, home = homedir()) {
  const winRel = windowsPathRelativeFromHome(filePath, home);
  if (winRel !== null) {
    return `"$HOME/${escapeShellPathSuffix(winRel.split("\\").join("/"))}"`;
  }
  const resolved = resolve(filePath);
  const resolvedHome = resolve(home);
  if (!isUnderHome(resolved, resolvedHome)) return shellQuotedPath(resolved);
  const rel = relative(resolvedHome, resolved).split(sep).join("/");
  return `"$HOME/${escapeShellPathSuffix(rel)}"`;
}

function pwshHomePrefixedPath(filePath, userProfile = process.env.USERPROFILE ?? homedir()) {
  const winRel = windowsPathRelativeFromHome(filePath, userProfile);
  if (winRel !== null) {
    return `"$env:USERPROFILE\\${winRel.replace(/'/g, "''")}"`;
  }
  const resolved = resolve(filePath);
  const resolvedHome = resolve(userProfile);
  if (!isUnderHome(resolved, resolvedHome)) return pwshQuotedPath(resolved);
  const rel = relative(resolvedHome, resolved).split(sep).join("\\");
  return `"$env:USERPROFILE\\${rel.replace(/'/g, "''")}"`;
}

/** Windows: `junction` for directories, `file` for files; undefined on Unix. */
export function symlinkTypeFor(target, linkPath) {
  if (platform() !== "win32") return undefined;
  try {
    const absTarget = resolve(dirname(resolve(linkPath)), target);
    return lstatSync(absTarget).isDirectory() ? "junction" : "file";
  } catch {
    return SYMLINK_TYPE;
  }
}

// Files in root-config/ that should NOT be mirrored to the parent root.
export const MIRROR_SKIP = new Set(["README.md", "skills-lock.json"]);

// Agent tool directories that get per-skill symlinks at the workspace root.
// Each entry is relative to WORKSPACE. The setup script creates
// <dir>/<skill-name> → canonical skill path.
export const SKILL_LINK_DIRS = [
  join(".claude", "skills"),
  "skills",
];

// Per-project subdirectories that get skill symlinks.
// relPrefix is relative from the subdir to the project's .agents/skills/.
export const PROJECT_SKILL_SUBDIRS = [
  { subdir: join(".claude", "skills"), relPrefix: join("..", "..", ".agents", "skills") },
];

// ── FS helpers ──────────────────────────────────────────────────────────

export function isSymlink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

export function isRealDir(p) {
  try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; }
}

export function isFile(p) {
  try { const s = lstatSync(p); return s.isFile() && !s.isSymbolicLink(); } catch { return false; }
}

/**
 * True when `dir` is an aiworkspace repo — some *other* workspace's, when asked
 * about a directory found while walking our own parent root.
 *
 * `init` always creates both root-config/ and root-config/.agents/, so the pair
 * is a reliable fingerprint. Requiring .agents/ as well keeps a project that
 * happens to keep an unrelated `root-config/` directory from being mistaken for
 * a workspace and silently dropped from skill linking.
 */
export function isAiworkspaceRepo(dir) {
  return isRealDir(join(dir, "root-config")) && isRealDir(join(dir, "root-config", ".agents"));
}

export function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true });
}

export function removeIfEmpty(dir) {
  try {
    if (readdirSync(dir).filter(n => n !== ".DS_Store").length === 0) {
      rmSync(dir, { recursive: true });
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * Create a symlink. If a correct symlink already exists, no-op (or no-op with
 * `replace: true`, which returns false to mean "unchanged").
 * Falls back to copy on Windows without Developer Mode when `copyFallback` is true.
 * Returns true when the link was created or already correct (replace: false);
 * false when skipped, unchanged (replace: true), or failed.
 */
export function safeSymlink(target, linkPath, { quiet = false, replace = false, copyFallback = true } = {}) {
  const log = quiet ? () => {} : console.log;
  const rel = relative(WORKSPACE, linkPath);
  let fileBackup = null;

  if (isSymlink(linkPath)) {
    const existing = readlinkSync(linkPath);
    const linkDir = dirname(resolve(linkPath));
    if (existing === target || resolve(linkDir, existing) === resolve(linkDir, target)) {
      if (replace) return false;
      log(`  ✓ ${rel} (exists)`);
      return true;
    }
    rmSync(linkPath, { force: true });
  } else if (existsSync(linkPath)) {
    if (replace && isFile(linkPath)) {
      console.warn(`  ⚠ ${rel} is a regular file — replacing with symlink`);
      fileBackup = readFileSync(linkPath);
      rmSync(linkPath, { force: true });
    } else if (replace && isRealDir(linkPath)) {
      console.warn(`  ⚠ ${rel} is a directory — skipping`);
      return false;
    } else {
      console.warn(`  ⚠ ${rel} exists as real file/dir — skipping`);
      return false;
    }
  }

  ensureDir(dirname(resolve(linkPath)));

  const restoreFileBackup = () => {
    if (fileBackup === null) return false;
    try {
      writeFileSync(linkPath, fileBackup);
      console.warn(`  ⚠ Restored ${rel} after symlink failure`);
      return true;
    } catch {
      console.error(`  ✗ Could not restore ${rel} after symlink failure`);
      return false;
    }
  };

  try {
    symlinkSync(target, linkPath, symlinkTypeFor(target, linkPath));
    log(`  ✓ ${rel} → ${target}`);
    return true;
  } catch {
    if (copyFallback) {
      const absTarget = resolve(dirname(resolve(linkPath)), target);
      try {
        if (lstatSync(absTarget).isDirectory()) {
          cpSync(absTarget, linkPath, { recursive: true });
        } else {
          copyFileSync(absTarget, linkPath);
        }
        console.warn(`  ⚠ Symlink failed for ${rel} — copied instead`);
        return true;
      } catch { /* fall through to restore */ }
    }
    restoreFileBackup();
    if (!copyFallback) {
      console.warn(`  ⚠ Could not create symlink at ${rel}`);
    } else {
      console.error(`  ✗ Could not symlink or copy ${rel}`);
    }
    return false;
  }
}

// ── Git ─────────────────────────────────────────────────────────────────

/**
 * Returns the set of immediate child names under `dir` that are tracked or
 * untracked-but-not-ignored by git. Returns null if git is unavailable.
 */
export function gitTrackedChildren(dir) {
  try {
    const relDir = relative(REPO_DIR, dir).split("\\").join("/");
    const prefix = relDir ? `${relDir}/` : "";
    const stdout = execFileSync(
      "git", ["ls-files", "--cached", "--others", "--exclude-standard", prefix],
      { cwd: REPO_DIR, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
    );
    const names = new Set();
    for (const line of stdout.split("\n")) {
      if (!line) continue;
      const rel = line.slice(prefix.length);
      const slash = rel.indexOf("/");
      names.add(slash === -1 ? rel : rel.slice(0, slash));
    }
    return names;
  } catch {
    return null;
  }
}

// ── URL normalization ────────────────────────────────────────────────────

/**
 * Normalize a GitHub or skills.sh URL to { source, skill? }.
 *
 * Supported inputs:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo/blob/main/skills/name/SKILL.md
 *   https://skills.sh/owner/repo/skill-name
 *   owner/repo  (no-op passthrough)
 *
 * Returns null if the URL doesn't match any known pattern.
 */
export function normalizeGitHubUrl(url) {
  // skills.sh URL → owner/repo + optional skill name
  const skillsSh = url.match(/skills\.sh\/([^/]+)\/([^/]+)(?:\/([^/?#]+))?/);
  if (skillsSh) {
    const source = `${skillsSh[1]}/${skillsSh[2]}`;
    return { source, skill: skillsSh[3] || null };
  }

  // Any github.com URL → owner/repo
  const gh = url.match(/github\.com\/([^/]+)\/([^/]+)/);
  if (gh) {
    return { source: `${gh[1]}/${gh[2].replace(/\.git$/, "")}`, skill: null };
  }

  return null;
}

// ── Skills ──────────────────────────────────────────────────────────────

export function getSkillNames(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir).filter(n => {
    if (n.startsWith(".")) return false;
    const full = join(skillsDir, n);
    return isRealDir(full) || isSymlink(full);
  });
}

export function resolveSkillsBin() {
  const base = resolve(REPO_DIR, "node_modules", ".bin", "skills");
  return process.platform === "win32" ? `${base}.cmd` : base;
}

/**
 * Env overrides that make git/ssh/credential-manager fail fast instead of
 * prompting on /dev/tty. Interactive prompts read the controlling terminal
 * directly, which `stdio: "ignore"` does NOT redirect — so without these a
 * clone can block a `npm install` indefinitely waiting for input.
 */
export function nonInteractiveGitEnv(base = process.env) {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND || "ssh -oBatchMode=yes",
    GCM_INTERACTIVE: "never",
  };
}

/**
 * Remove symlinks the skills CLI creates inside a directory for each tool
 * (.cursor/skills/, .claude/skills/, and bare skills/ for OpenClaw).
 * We manage these ourselves via setup-skills.
 */
export function cleanCliArtifacts(dir) {
  for (const sub of [join(".cursor", "skills"), join(".claude", "skills"), "skills"]) {
    const skillsDir = join(dir, sub);
    if (!existsSync(skillsDir)) continue;
    for (const name of readdirSync(skillsDir)) {
      const p = join(skillsDir, name);
      try { if (lstatSync(p).isSymbolicLink()) unlinkSync(p); } catch { /* ignore */ }
    }
    try {
      if (readdirSync(skillsDir).filter(n => n !== ".DS_Store").length === 0) rmSync(skillsDir, { recursive: true });
      const parent = dirname(skillsDir);
      if (parent !== dir && existsSync(parent) && readdirSync(parent).filter(n => n !== ".DS_Store").length === 0) rmSync(parent, { recursive: true });
    } catch { /* ignore */ }
  }
}

/**
 * Remove a skill entry from skills-lock.json in the given directory.
 * The skills CLI doesn't clean up lock entries on remove.
 */
export function cleanLockEntry(dir, skillName) {
  if (!skillName) return;
  const lockPath = join(dir, "skills-lock.json");
  if (!existsSync(lockPath)) return;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    if (lock.skills && lock.skills[skillName]) {
      delete lock.skills[skillName];
      writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
    }
  } catch { /* ignore malformed lock files */ }
}

/**
 * Validate that a skills-lock.json matches the actual skills on disk.
 * Returns { ok, extra, missing, isSymlink } where:
 *   extra     = entries in lock but no directory on disk
 *   missing   = directories on disk with no lock entry (locally-created skills are OK)
 *   isSymlink = true if the lock file is a symlink (dangerous — causes cross-contamination)
 */
export function validateLockFile(dir) {
  const lockPath = join(dir, "skills-lock.json");
  const skillsDir = join(dir, ".agents", "skills");
  const result = { ok: true, extra: [], missing: [], isSymlink: false, lockPath };

  if (existsSync(lockPath) && isSymlink(lockPath)) {
    result.isSymlink = true;
    result.ok = false;
  }

  let lockSkills = {};
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      lockSkills = lock.skills || {};
    } catch { /* malformed */ }
  }

  const diskSkills = getSkillNames(skillsDir);
  const lockNames = new Set(Object.keys(lockSkills));
  const diskNames = new Set(diskSkills);

  for (const name of lockNames) {
    if (!diskNames.has(name)) result.extra.push(name);
  }
  for (const name of diskNames) {
    if (!lockNames.has(name)) result.missing.push(name);
  }

  if (result.extra.length > 0) result.ok = false;
  return result;
}

// ── Project resolution ──────────────────────────────────────────────────

/**
 * Validate and resolve a --project argument. Returns the absolute path
 * to the project directory. Supports subdirectory paths (e.g. "website/backend").
 * Exits on invalid input.
 */
export function resolveProject(name) {
  if (!name) return null;
  const segments = name.replaceAll("\\", "/").split("/").filter(Boolean);
  if (segments.length === 0) {
    console.error("Error: --project must not be empty.");
    process.exit(1);
  }
  if (segments.some(s => s === "." || s === "..")) {
    console.error("Error: --project must not contain '.' or '..' path segments.");
    process.exit(1);
  }
  const dir = resolve(WORKSPACE, ...segments);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`Project not found: ${name}`);
    process.exit(1);
  }
  let real;
  let realWs;
  try {
    real = realpathSync(dir);
    realWs = realpathSync(WORKSPACE);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Error: could not resolve real path for --project ${name} (${dir}): ${detail}`);
    process.exit(1);
  }
  const rel = relative(realWs, real);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    console.error("Error: --project must refer to a directory within the workspace.");
    process.exit(1);
  }
  return real;
}

/**
 * Extract --project <name> from args array (mutates args). Returns the name or null.
 */
export function extractProjectArg(args) {
  const idx = args.indexOf("--project");
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value || value.startsWith("-")) {
    console.error("Error: --project requires a project directory name.");
    process.exit(1);
  }
  args.splice(idx, 2);
  return value;
}

/**
 * Extract --no-setup from args array (mutates args). Returns boolean.
 */
export function extractNoSetupArg(args) {
  const idx = args.indexOf("--no-setup");
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

/**
 * Run setup-skills.mjs. Exits on failure.
 */
export function runSetup({ ensure = false, repoDir = REPO_DIR } = {}) {
  const script = join(repoDir, "scripts", "skills", "setup-skills.mjs");
  const args = ensure ? ["--ensure"] : [];
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repoDir, stdio: "inherit" });
  if (result.error) { console.error(`Setup failed: ${result.error.message}`); process.exit(1); }
  if (result.signal) { console.error(`Setup killed by ${result.signal}`); process.exit(1); }
  if (result.status) process.exit(result.status);
}

/**
 * Run the skills CLI with given subcommand and args. Exits on failure.
 */
export function runSkillsCli(subcommand, args, { cwd = REPO_DIR } = {}) {
  const result = spawnSync(resolveSkillsBin(), [subcommand, ...args], {
    cwd,
    stdio: "inherit",
    ...(process.platform === "win32" ? { shell: true } : {}),
  });
  if (result.error) { console.error(`Failed to run skills CLI: ${result.error.message}`); process.exit(1); }
  if (result.signal) { console.error(`Skills CLI killed by ${result.signal}`); process.exit(1); }
  if (result.status) process.exit(result.status);
}

// ── MCP config helpers ───────────────────────────────────────────────────

/**
 * Parse an MCP JSON file. Normalizes VS Code "servers" to mcpServers shape.
 * Returns null on missing/invalid file.
 */
export function readMcpJson(path) {
  try {
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    const isValidObj = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (isValidObj(data.mcpServers)) return { mcpServers: data.mcpServers, schema: "mcpServers" };
    if (isValidObj(data.servers)) return { mcpServers: data.servers, schema: "servers" };
    return null;
  } catch {
    return null;
  }
}

/** True when targetPath equals dirPath or is nested inside it (normalizes trailing sep; case-insensitive on Windows). */
export function isPathInsideDir(targetPath, dirPath) {
  const target = resolve(targetPath);
  const dir = resolve(dirPath);
  const dirNorm = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const d = dirNorm.toLowerCase();
    return t === d || t.startsWith(`${d}${sep}`);
  }
  return target === dirNorm || target.startsWith(`${dirNorm}${sep}`);
}

/**
 * True when path is a readable MCP source for import (not a symlink into root-config).
 */
export function isImportableMcpFile(path, rootConfig = ROOT_CONFIG) {
  if (!existsSync(path)) return false;
  try {
    const st = lstatSync(path);
    if (st.isDirectory()) return false;
    if (st.isSymbolicLink()) {
      let resolved;
      try { resolved = realpathSync(path); } catch { resolved = resolve(dirname(path), readlinkSync(path)); }
      let rc = rootConfig;
      try { rc = realpathSync(rootConfig); } catch { /* ignore */ }
      if (isPathInsideDir(resolved, rc)) return false;
    }
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

// MCP template paths relative to root-config/
export const MCP_TEMPLATE_REL_PATHS = [
  join(".agents", "mcp.json"),
  join(".codex", "config.toml"),
  join(".vscode", "mcp.json"),
];

export const ANTIGRAVITY_PLUGIN_NAME = "agy";
export const ANTIGRAVITY_PLUGIN_REL_DIR = join(".agents", "plugins", ANTIGRAVITY_PLUGIN_NAME);
export const ANTIGRAVITY_MANIFEST_REL_PATH = join(
  ANTIGRAVITY_PLUGIN_REL_DIR, ".antigravity-plugin", "plugin.json",
);
export const ANTIGRAVITY_MCP_REL_PATH = join(ANTIGRAVITY_PLUGIN_REL_DIR, "mcp_config.json");

export function defaultAntigravityManifest() {
  return `${JSON.stringify({ name: ANTIGRAVITY_PLUGIN_NAME, version: "1.0.0" }, null, 2)}\n`;
}

/** Write Antigravity plugin.json when missing; returns true if created, false if already present. */
export function ensureAntigravityManifest(rootConfig = ROOT_CONFIG) {
  const manifest = join(rootConfig, ANTIGRAVITY_MANIFEST_REL_PATH);
  if (existsSync(manifest)) return false;
  ensureDir(dirname(manifest));
  writeFileSync(manifest, defaultAntigravityManifest());
  return true;
}

/** True when `filePath` is a Windows git-checkout plain-text symlink stub for `target`. */
export function isCheckoutSymlinkStub(filePath, target) {
  try {
    const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
    return text === target || text === target.replaceAll("/", "\\");
  } catch {
    return false;
  }
}

/**
 * Ensure `linkPath` symlinks to canonical `target`, preserving valid external
 * MCP symlinks and non-stub regular files (including malformed JSON, with a
 * warning) so `upgradeMcp` can import them or the user can repair them.
 */
function ensureCanonicalMcpLink(target, linkPath, rootConfig, { quiet = false } = {}) {
  if (isImportableMcpFile(linkPath, rootConfig) && !(isFile(linkPath) && isCheckoutSymlinkStub(linkPath, target))) {
    if (!readMcpJson(linkPath)) {
      console.warn(`  ⚠ ${relative(rootConfig, linkPath)} is not valid MCP JSON — preserving`);
    }
    return;
  }
  safeSymlink(target, linkPath, { replace: true, quiet });
}

/**
 * Self-heal root-config symlinks stripped by `npm publish` (CLAUDE.md, .mcp.json,
 * and Antigravity's plugin mcp_config.json) and scaffold the Antigravity manifest
 * for upgraded consumers whose root-config/ predates it.
 *
 * Preserves external MCP symlinks and regular files other than known git-checkout
 * symlink stubs so hand-written or repairable configs survive until `upgradeMcp`
 * rescues them or the user fixes them.
 *
 * shortcut: Antigravity shares canonical mcp.json via symlink; upgrade to a
 * generated twin if Antigravity Desktop App needs explicit cwd on wrapped stdio.
 */
export function ensureRootConfigLinks(rootConfig = ROOT_CONFIG, { quiet = false } = {}) {
  if (existsSync(join(rootConfig, "AGENTS.md"))) {
    safeSymlink("AGENTS.md", join(rootConfig, "CLAUDE.md"), { quiet });
  }
  if (existsSync(join(rootConfig, ".agents", "mcp.json"))) {
    ensureCanonicalMcpLink(".agents/mcp.json", join(rootConfig, ".mcp.json"), rootConfig, { quiet });
    ensureAntigravityManifest(rootConfig);
    ensureCanonicalMcpLink("../../mcp.json", join(rootConfig, ANTIGRAVITY_MCP_REL_PATH), rootConfig, { quiet });
  }
}

// ── MCP placeholder / secret helpers ────────────────────────────────────

/**
 * Transport of an MCP server, inferred when `type` is absent.
 *
 * Claude Code and Cursor both accept a bare `{ command, args }` (no `type`), so
 * keying behaviour off `config.type` alone silently skips those servers — they
 * escape secret-wrapping and drop out of the Codex twin. Infer from shape.
 */
export function serverKind(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  if (typeof config.type === "string" && config.type) return config.type;
  if (config.command) return "stdio";
  if (config.url) return "http";
  return null;
}

export const MCP_PLACEHOLDER_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function hasMcpPlaceholder(value) {
  if (typeof value !== "string") return false;
  return /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/.test(value);
}

const SINGLE_MCP_PLACEHOLDER_RE = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Env entries like API_KEY: "${MY_API_KEY}" need remapping when wrapping (child key ≠ source var). */
export function extractEnvKeyMaps(env) {
  if (!env || typeof env !== "object") return [];
  const maps = [];
  for (const [childKey, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const m = value.match(SINGLE_MCP_PLACEHOLDER_RE);
    if (m && m[1] !== childKey) maps.push({ childKey, sourceVar: m[1] });
  }
  return maps;
}

export function collectMcpPlaceholders(value, vars = new Set()) {
  if (typeof value === "string") {
    for (const m of value.matchAll(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g)) vars.add(m[1]);
    return vars;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectMcpPlaceholders(v, vars);
    return vars;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectMcpPlaceholders(v, vars);
  }
  return vars;
}

/** Relative path to mcp-load-env.mjs from parent workspace root (e.g. workspace/scripts/...). */
export function mcpLoadEnvRel(repoDir = REPO_DIR) {
  return join(basename(repoDir), "scripts", "mcp-load-env.mjs").replaceAll("\\", "/");
}

export function isMcpLoadEnvWrapped(config) {
  if (serverKind(config) !== "stdio") return false;
  const args = config.args ?? [];
  return config.command === "node"
    && args.some((a) => typeof a === "string" && a.includes("mcp-load-env.mjs"));
}

export function parseOnlyVarsFromWrappedArgs(args = []) {
  const idx = args.indexOf("--only");
  if (idx !== -1 && args[idx + 1]) {
    return args[idx + 1].split(",").map((s) => s.trim()).filter(Boolean);
  }
  return null;
}

export function secretVarsForMcpServer(_name, config) {
  const vars = new Set();
  if (isMcpLoadEnvWrapped(config)) {
    const fromOnly = parseOnlyVarsFromWrappedArgs(config.args ?? []);
    if (fromOnly?.length) {
      for (const v of fromOnly) vars.add(v);
      return vars;
    }
  }
  collectMcpPlaceholders(config, vars);
  return vars;
}

/**
 * Vars referenced by an HTTP `Authorization: Bearer ...` header using `${env:VAR}` /
 * `${VAR}` placeholders. Cursor reads `${env:VAR}` from the process environment at
 * startup (not envFile — stdio only). VS Code twins get envFile on sync. Callers
 * surface setup hints (shell profile one-liner) rather than a plain missing-secret
 * warning. Returns an empty set for non-Bearer or non-HTTP servers.
 */
export function httpBearerVarsForMcpServer(config) {
  const vars = new Set();
  if (serverKind(config) !== "http") return vars;
  const auth = config.headers?.Authorization;
  if (typeof auth !== "string" || !/^Bearer\s/i.test(auth)) return vars;
  for (const m of auth.matchAll(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g)) vars.add(m[1]);
  return vars;
}

/** All Bearer header env vars across MCP servers (sorted array). */
export function collectHttpBearerVars(mcpServers) {
  const vars = new Set();
  if (!mcpServers || typeof mcpServers !== "object") return [];
  for (const config of Object.values(mcpServers)) {
    for (const v of httpBearerVarsForMcpServer(config)) vars.add(v);
  }
  return [...vars].sort();
}

/** Bearer keys from canonical mcp.json (empty when missing or invalid). */
export function readBearerKeysFromMcp() {
  const path = join(ROOT_CONFIG, ".agents", "mcp.json");
  if (!existsSync(path)) return [];
  const parsed = readMcpJson(path);
  if (!parsed) return [];
  return collectHttpBearerVars(parsed.mcpServers);
}

/** Bearer keys cached in scripts/.mcp-env.paths at install time. */
export function readBearerKeysFromPathsFile(pathsFile) {
  if (!existsSync(pathsFile)) return [];
  const content = readFileSync(pathsFile, "utf8");
  const match = content.match(/^BEARER_KEYS=(.+)$/m);
  if (!match) return [];
  return match[1].split(",").map((s) => s.trim()).filter(Boolean);
}

function pwshQuotedPath(filePath) {
  return `'${filePath.replace(/'/g, "''")}'`;
}

/** PowerShell 7+ profile path on Windows. */
export function defaultPwsh7Profile(home, userProfile = process.env.USERPROFILE) {
  const docs = userProfile ?? home;
  return join(docs, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
}

/** Windows PowerShell 5.1 profile path. */
export function defaultWindowsPowerShell51Profile(home, userProfile = process.env.USERPROFILE) {
  const docs = userProfile ?? home;
  return join(docs, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");
}

/**
 * Pick the PowerShell profile path most likely to load on this machine.
 * On Windows without pwsh, fall back to Windows PowerShell 5.1.
 */
export function resolvePwshProfilePath(
  home,
  {
    platformName = platform(),
    isCliAvailableFn = isCliAvailable,
    existsSyncFn = existsSync,
    override = process.env.AIWORKSPACE_PWSH_PROFILE,
    userProfile = process.env.USERPROFILE,
  } = {},
) {
  if (override) return override;
  if (platformName === "win32") {
    const pwsh7 = defaultPwsh7Profile(home, userProfile);
    if (existsSyncFn(pwsh7) || isCliAvailableFn("pwsh")) return pwsh7;
    if (isCliAvailableFn("powershell")) return defaultWindowsPowerShell51Profile(home, userProfile);
    return pwsh7;
  }
  return join(home, ".config", "powershell", "Microsoft.PowerShell_profile.ps1");
}

const MCP_ENV_MARKER_NAME = "aiworkspace-mcp-env";

// Legacy (pre-fix) literal markers — a single global block, no per-clone id.
// Kept so we can still recognize and migrate blocks written before this fix.
export const MCP_ENV_MARKER_START = `# >>> ${MCP_ENV_MARKER_NAME} >>>`;
export const MCP_ENV_MARKER_END = `# <<< ${MCP_ENV_MARKER_NAME} <<<`;

/** Namespaced marker for a clone id; falls back to the legacy literal when id is null. */
export function mcpEnvMarkerStart(id) {
  return id ? `# >>> ${MCP_ENV_MARKER_NAME}:${id} >>>` : MCP_ENV_MARKER_START;
}
export function mcpEnvMarkerEnd(id) {
  return id ? `# <<< ${MCP_ENV_MARKER_NAME}:${id} <<<` : MCP_ENV_MARKER_END;
}

// Must match the id charset findMcpEnvMarkerSpans() recognizes in a marker line —
// an id outside this set would get embedded in a block that can never be found again.
const VALID_INSTANCE_ID_RE = /^[A-Za-z0-9]+$/;

/**
 * Stable per-clone id so multiple aiworkspace clones on one machine each get
 * their own shell-profile block instead of clobbering one another's. Stored in
 * local/ rather than scripts/ because `npm run upgrade` swaps scripts/ wholesale.
 */
export function mcpEnvInstanceId({ repoDir = REPO_DIR, create = true } = {}) {
  const idFile = join(repoDir, "local", ".mcp-env.id");
  if (existsSync(idFile)) {
    const existing = readFileSync(idFile, "utf8").trim();
    if (existing && VALID_INSTANCE_ID_RE.test(existing)) return existing;
  }
  if (!create) return null;
  const id = randomBytes(4).toString("hex");
  ensureDir(join(repoDir, "local"));
  writeFileSync(idFile, `${id}\n`);
  return id;
}

function envScriptScriptsDir(envScriptPath) {
  if (isWindowsAbsolutePath(envScriptPath)) {
    const norm = normalizeWindowsPath(envScriptPath);
    const idx = norm.lastIndexOf("\\");
    return idx === -1 ? norm : norm.slice(0, idx);
  }
  return resolve(dirname(envScriptPath));
}

export function buildMcpEnvMarkerBlock({ shell, envScriptPath, home = homedir(), id = null }) {
  const scriptsDir = envScriptScriptsDir(envScriptPath);
  const startMarker = mcpEnvMarkerStart(id);
  const endMarker = mcpEnvMarkerEnd(id);
  if (shell === "pwsh") {
    if (isUnderHome(scriptsDir, home)) {
      const dirQ = pwshHomePrefixedPath(scriptsDir, home);
      return [
        startMarker,
        "# MCP Bearer tokens for Cursor. Managed by: npm run mcp:install-shell",
        `$d = ${dirQ}`,
        `if (Test-Path -LiteralPath "$d\\workspace-env.ps1") { . "$d\\workspace-env.ps1" }`,
        endMarker,
      ].join("\n");
    }
    const scriptQ = pwshQuotedPath(envScriptPath);
    return [
      startMarker,
      "# MCP Bearer tokens for Cursor. Managed by: npm run mcp:install-shell",
      `if (Test-Path -LiteralPath ${scriptQ}) { . ${scriptQ} }`,
      endMarker,
    ].join("\n");
  }
  if (isUnderHome(scriptsDir, home)) {
    const dirQ = homePrefixedShellPath(scriptsDir, home);
    return [
      startMarker,
      "# MCP Bearer tokens for Cursor. Managed by: npm run mcp:install-shell",
      `__aiworkspace_mcp_env() { _d=${dirQ}; [ -f "$_d/workspace-env.sh" ] && . "$_d/workspace-env.sh" "$_d"; }`,
      "__aiworkspace_mcp_env",
      "unset -f __aiworkspace_mcp_env >/dev/null 2>&1 || true",
      endMarker,
    ].join("\n");
  }
  const scriptQ = shellQuotedPath(
    isWindowsAbsolutePath(envScriptPath) ? normalizeWindowsPath(envScriptPath) : resolve(envScriptPath),
  );
  const dirQ = shellQuotedPath(scriptsDir);
  return [
    startMarker,
    "# MCP Bearer tokens for Cursor. Managed by: npm run mcp:install-shell",
    `__aiworkspace_mcp_env() { [ -f ${scriptQ} ] && . ${scriptQ} ${dirQ}; }`,
    "__aiworkspace_mcp_env",
    "unset -f __aiworkspace_mcp_env >/dev/null 2>&1 || true",
    endMarker,
  ].join("\n");
}

/** All managed marker spans in document order: { start, end, id } (id null = legacy/pre-fix block). */
export function findMcpEnvMarkerSpans(content) {
  const startRe = new RegExp(`# >>> ${MCP_ENV_MARKER_NAME}(?::([A-Za-z0-9]+))? >>>`, "g");
  const spans = [];
  let match;
  while ((match = startRe.exec(content))) {
    const id = match[1] ?? null;
    const endMarker = mcpEnvMarkerEnd(id);
    const end = content.indexOf(endMarker, match.index);
    if (end === -1) continue;
    spans.push({ start: match.index, end, id });
    startRe.lastIndex = end + endMarker.length;
  }
  return spans;
}

function profileEol(content) {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function toLf(content) {
  return content.replace(/\r\n/g, "\n");
}

function fromLf(content, eol) {
  return eol === "\r\n" ? content.replace(/\n/g, "\r\n") : content;
}

/** Body lines between the start/end marker lines — identical regardless of id/legacy naming. */
function markerBody(blockText) {
  const lines = toLf(blockText).split("\n");
  return lines.slice(1, -1).join("\n");
}

/**
 * The span that belongs to this clone: an exact id match, else a body match —
 * i.e. unmistakably this same clone's own install, safe to migrate/update in
 * place. Legacy (id-less) body matches are preferred first (the common
 * single-workspace migration case); falling back to a body match under *any*
 * other id covers a clone whose local/.mcp-env.id was lost or regenerated
 * (e.g. deleted manually), so it re-adopts its own still-namespaced block
 * instead of leaving it orphaned and appending a duplicate. A block belonging
 * to some other clone (different body) won't match either way and is left
 * untouched.
 */
function findOwnMcpEnvSpan(spans, normalizedContent, id, block) {
  if (id) {
    const exact = spans.find((s) => s.id === id);
    if (exact) return exact;
  }
  const targetBody = markerBody(block);
  const bodyMatches = (s) =>
    markerBody(normalizedContent.slice(s.start, s.end + mcpEnvMarkerEnd(s.id).length)) === targetBody;
  return spans.find((s) => s.id === null && bodyMatches(s)) ?? spans.find(bodyMatches);
}

export function upsertMcpEnvMarkerBlock(content, { id = null, block }) {
  const eol = profileEol(content);
  const normalized = toLf(content);
  const normalizedBlock = toLf(block);
  const spans = findMcpEnvMarkerSpans(normalized);
  const span = findOwnMcpEnvSpan(spans, normalized, id, normalizedBlock);
  let result;
  if (span) {
    const endLen = mcpEnvMarkerEnd(span.id).length;
    const before = normalized.slice(0, span.start).replace(/\n?$/, "\n");
    const after = normalized.slice(span.end + endLen).replace(/^\n?/, "\n");
    result = `${before}${normalizedBlock}\n${after}`.replace(/\n$/, "") + "\n";
  } else {
    const trimmed = normalized.replace(/\n?$/, "");
    result = (trimmed ? `${trimmed}\n\n` : "") + `${normalizedBlock}\n`;
  }
  return fromLf(result, eol);
}

/** True when `command` resolves on PATH (or `where` on Windows). */
export function isCliAvailable(command, spawnFn = spawnSync) {
  const probe = platform() === "win32"
    ? spawnFn("where", [command], { encoding: "utf8" })
    : spawnFn("which", [command], { encoding: "utf8" });
  return probe.status === 0 && Boolean(probe.stdout?.trim());
}

export function extractMcpEnvMarkerBlock(content, id = null) {
  const spans = findMcpEnvMarkerSpans(content);
  const span = spans.find((s) => s.id === id);
  if (!span) return "(no managed block)";
  return content.slice(span.start, span.end + mcpEnvMarkerEnd(span.id).length);
}

export function removeMcpEnvMarkerBlock(content, { id = null, block = "" } = {}) {
  const eol = profileEol(content);
  const normalized = toLf(content);
  const spans = findMcpEnvMarkerSpans(normalized);
  const span = findOwnMcpEnvSpan(spans, normalized, id, toLf(block));
  if (!span) return content;
  const endLen = mcpEnvMarkerEnd(span.id).length;
  const before = normalized.slice(0, span.start).replace(/\n$/, "");
  const after = normalized.slice(span.end + endLen).replace(/^\n/, "");
  let result;
  if (before && after) result = `${before}\n${after}\n`;
  else if (before) result = `${before}\n`;
  else if (after) result = `${after}\n`;
  else result = "";
  return fromLf(result, eol);
}

// ── package.json script merge ────────────────────────────────────────────

/**
 * Scripts that live only in the aiworkspace package itself and must never be
 * copied into a consumer workspace (they reference package-internal tooling).
 */
export const NON_CONSUMER_SCRIPTS = new Set(["test", "lint"]);

/**
 * Merge template scripts into a consumer's scripts, adding only missing entries.
 * Never overwrites a script the consumer already defines, and skips
 * package-internal scripts. Returns { scripts, added } where `added` lists the
 * newly inserted script names (empty when nothing changed).
 */
export function mergePackageScripts(
  consumerScripts = {},
  templateScripts = {},
  { skip = NON_CONSUMER_SCRIPTS } = {},
) {
  const scripts = { ...consumerScripts };
  const added = [];
  for (const [name, cmd] of Object.entries(templateScripts ?? {})) {
    if (skip.has(name)) continue;
    if (name in scripts) continue;
    scripts[name] = cmd;
    added.push(name);
  }
  return { scripts, added };
}

// ── Mirrored settings migration ─────────────────────────────────────────

/** Mirrored JSON settings files that seed from local or backup on migrate. */
export const MIRROR_SETTINGS_FILENAMES = new Set(["settings.json"]);

export function parseJsonObject(content) {
  try {
    const value = JSON.parse(content);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* invalid json */ }
  return null;
}

export function isEmptyJsonObjectContent(content) {
  const value = parseJsonObject(content);
  return value !== null && Object.keys(value).length === 0;
}

export function hasNonEmptyJsonObjectContent(content) {
  const value = parseJsonObject(content);
  return value !== null && Object.keys(value).length > 0;
}

export function formatJsonSettings(contentOrObject) {
  const value = typeof contentOrObject === "string"
    ? parseJsonObject(contentOrObject)
    : contentOrObject;
  if (value === null) return null;
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** True when both sides parse as JSON objects with the same normalized content. */
export function jsonSettingsSemanticallyEqual(contentA, contentB) {
  const formattedA = formatJsonSettings(contentA);
  const formattedB = formatJsonSettings(contentB);
  if (formattedA === null || formattedB === null) return false;
  return formattedA === formattedB;
}

export function nextAvailableBackupPath(filePath) {
  let candidate = `${filePath}.bak`;
  let index = 1;
  while (existsSync(candidate)) {
    candidate = `${filePath}.bak.${index}`;
    index += 1;
  }
  return candidate;
}

/**
 * Prepare to replace a local settings copy with a symlink to canonical.
 * Seeds empty canonical from local on first migrate; otherwise backs up conflicts.
 *
 * @returns {{ action: "seeded"|"backed-up"|"removed-identical"|"skipped", backupPath?: string }}
 */
export function prepareMirroredSettingsMigration(canonicalPath, localPath, fileName) {
  if (!MIRROR_SETTINGS_FILENAMES.has(fileName)) {
    return { action: "skipped" };
  }
  if (!isFile(localPath)) {
    return { action: "skipped" };
  }

  const canonical = readFileSync(canonicalPath, "utf8");
  const local = readFileSync(localPath, "utf8");

  if (canonical === local || jsonSettingsSemanticallyEqual(canonical, local)) {
    unlinkSync(localPath);
    return { action: "removed-identical" };
  }

  if (isEmptyJsonObjectContent(canonical) && hasNonEmptyJsonObjectContent(local)) {
    const formatted = formatJsonSettings(local);
    if (formatted) {
      writeFileSync(canonicalPath, formatted);
      unlinkSync(localPath);
      return { action: "seeded" };
    }
  }

  const backupPath = nextAvailableBackupPath(localPath);
  renameSync(localPath, backupPath);
  return { action: "backed-up", backupPath };
}

// ── git staging ──────────────────────────────────────────────────────────

/**
 * Stage changed paths in git. Returns true when staging succeeded.
 */
export function stageGitPaths(paths, { repoDir = REPO_DIR, label = "changes" } = {}) {
  if (!existsSync(join(repoDir, ".git")) || paths.length === 0) return false;
  try {
    execFileSync("git", ["add", ...paths], { cwd: repoDir, stdio: "ignore" });
    return true;
  } catch {
    console.warn(`⚠ Could not stage ${label} (git add failed).`);
    return false;
  }
}

