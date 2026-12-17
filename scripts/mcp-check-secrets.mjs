#!/usr/bin/env node

/**
 * @managed by aiworkspace — see scripts/README.md before editing.
 *
 * Warn when MCP config references secret env vars missing from parent-root `.env.local`.
 * Exits silently when the canonical MCP config is absent. HTTP Bearer `${VAR}` header
 * portability hints are emitted regardless of whether `.env.local` exists. When wrapped
 * stdio servers need secrets but `.env.local` is missing, emits a non-fatal hint to
 * create it from `.env.example`. Missing-secret value warnings require `.env.local`.
 */

import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import { platform } from "node:os";
import {
  ROOT_CONFIG, readMcpJson, WORKSPACE, REPO_DIR,
  secretVarsForMcpServer, httpBearerVarsForMcpServer, isMcpLoadEnvWrapped,
  shellQuotedPath,
} from "./lib.mjs";
import { loadEnvLocal } from "./mcp-load-env.mjs";

/** Parent-root-relative path to setup.md (e.g. `<workspace-repo>/setup.md`). */
const setupDocRef = `${basename(REPO_DIR)}/setup.md`;

/**
 * Whole-value Bearer + placeholders pattern — matches "Bearer ${VAR}", "Bearer ${env:VAR}",
 * or several placeholders back to back, nothing else. `hasLiteralCredentials` (upgrade-mcp.mjs)
 * only rejects a header with *zero* `${`, so "Bearer sk-live-XXX ${DECOY}" slips through
 * uncaught; echoing that verbatim would print the literal secret to the console. Only
 * headers that are Bearer + placeholders through and through are safe to echo as-is —
 * anything else falls back to the placeholder names only, never the surrounding text.
 */
const BEARER_ONLY_PLACEHOLDERS = /^Bearer\s+(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}\s*)+$/i;

function safeBearerDisplay(auth, vars) {
  if (BEARER_ONLY_PLACEHOLDERS.test(auth)) return auth;
  return `Bearer ${vars.map((v) => `\${${v}}`).join(", ")} (redacted — header has non-placeholder text)`;
}

function warnBearerEnvLoading() {
  console.warn(
    "\nCursor (${env:VAR} twin) and Claude Code (bare ${VAR} in canonical) both resolve HTTP headers from the real process environment at startup — neither reads .env.local directly for headers. VS Code twins use envFile automatically. Antigravity workspace plugins pass ${VAR} in HTTP headers literally (use OAuth HTTP servers, stdio, or personal ~/.gemini/config/mcp_config.json).",
  );
  console.warn("Prefer OAuth HTTP servers when available.");
  if (platform() === "win32") {
    console.warn(
      "On Windows: run `npm run mcp:install-shell -- --persist` for GUI apps,",
    );
    console.warn(
      "  or set User environment variables from .env.local — see PowerShell example in",
    );
    console.warn(`  ${setupDocRef} §4.1.\n`);
    return;
  }
  console.warn(
    "Otherwise, run from your workspace repo:",
  );
  console.warn(
    `  cd ${shellQuotedPath(REPO_DIR)} && npm run mcp:install-shell`,
  );
  console.warn(`  See ${setupDocRef} §4.1 for manual fallback.\n`);
}

const path = join(ROOT_CONFIG, ".agents", "mcp.json");
if (!existsSync(path)) process.exit(0);

const parsed = readMcpJson(path);
if (!parsed) process.exit(0);

// stdio servers whose secrets load from .env.local via the env loader.
const required = new Set();
// HTTP servers that carry a Bearer ${VAR} header — not portable across editors.
const httpBearer = [];
for (const [name, config] of Object.entries(parsed.mcpServers)) {
  if (isMcpLoadEnvWrapped(config)) {
    for (const v of secretVarsForMcpServer(name, config)) required.add(v);
  }
  const bearerVars = httpBearerVarsForMcpServer(config);
  if (bearerVars.size > 0) httpBearer.push({ name, auth: config.headers.Authorization, vars: [...bearerVars] });
}

if (httpBearer.length > 0) {
  console.warn("\n⚠ MCP HTTP servers using a Bearer token header:");
  for (const { name, auth, vars } of httpBearer) {
    console.warn(`  - ${name} (Authorization: ${safeBearerDisplay(auth, vars)})`);
  }
  warnBearerEnvLoading();
}

if (required.size === 0) process.exit(0);

const envLocalPath = join(WORKSPACE, ".env.local");
if (!existsSync(envLocalPath)) {
  console.warn("\n⚠ MCP config references secret env vars but .env.local is missing at parent workspace root.");
  console.warn(`  Required: ${[...required].sort().join(", ")}`);
  console.warn("  Create it: cp .env.example .env.local  (from parent root, not workspace/)");
  console.warn(`  Then fill tokens and restart the editor (${setupDocRef} §4.1).\n`);
  process.exit(0);
}

const fileEnv = loadEnvLocal(envLocalPath);
// A var counts as present only when it resolves to a non-empty value — an empty
// placeholder like `MY_API_KEY=` (e.g. straight after copying .env.example) is
// still "missing", matching how mcp-load-env resolves secrets.
const hasValue = (v) => {
  const fromFile = fileEnv[v];
  if (typeof fromFile === "string" && fromFile !== "") return true;
  const fromShell = process.env[v];
  return typeof fromShell === "string" && fromShell !== "";
};
const missing = [...required].filter((v) => !hasValue(v));
if (missing.length === 0) process.exit(0);

console.warn("\n⚠ MCP secret env vars missing from .env.local:");
for (const v of missing.sort()) console.warn(`  - ${v}`);
console.warn(`\nFill tokens in .env.local at parent workspace root, then restart the editor (${setupDocRef} §4.1).\n`);
