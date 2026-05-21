#!/usr/bin/env node
/**
 * scripts/check-claude-primitives.ts
 *
 * Tool-name primitive CI gate per PLAN.md step 28.
 *
 * Scans skill/agent/prompt/extension content for Claude Code primitive
 * tool names appearing in:
 *   - YAML frontmatter `tools:` / `model:` / `tier:` / `subagent_type:` fields
 *   - JSON files and fenced ```json``` blocks
 *   - code-formatted markdown tokens (single-backtick or fenced)
 *   - extension TypeScript string literals
 *
 * Validates that any code-formatted tool token resolves to:
 *   - a Pi built-in tool (read/bash/edit/write/grep/find/ls), or
 *   - an extension-registered tool (subagent/state), or
 *   - is NOT in the closed Claude-primitive list below.
 *
 * Brand strings (Claude, Anthropic, CLAUDE.md, etc.) are handled separately
 * by scripts/check-anthropic-refs.sh — keep the two concerns split.
 *
 * Exit codes:
 *   0  - no violations
 *   1  - violations found
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..");
const ALLOWLIST_PATH = path.join(REPO_ROOT, ".allow-primitives.json");

interface AllowRule {
  path_glob: string;
  match_regex: string;
  reason: string;
}

function loadAllowlist(): AllowRule[] {
  if (!fs.existsSync(ALLOWLIST_PATH)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, "utf-8"));
    return (parsed.rules ?? []) as AllowRule[];
  } catch {
    return [];
  }
}

function globMatches(filePath: string, pattern: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "@@DOUBLESTAR@@")
        .replace(/\*/g, "[^/]*")
        .replace(/@@DOUBLESTAR@@/g, ".*") +
      "$",
  );
  return re.test(filePath);
}

function isAllowlisted(rules: AllowRule[], file: string, token: string, context: string): boolean {
  const haystack = `${token}\n${context}`;
  for (const rule of rules) {
    if (!globMatches(file, rule.path_glob)) continue;
    if (rule.match_regex === "." || rule.match_regex === "") return true;
    try {
      const re = new RegExp(rule.match_regex);
      if (re.test(haystack)) return true;
    } catch {
      // bad regex — skip
    }
  }
  return false;
}

const CLAUDE_PRIMITIVES = new Set([
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Grep",
  "Glob",
  "MultiEdit",
  "NotebookEdit",
  "TodoWrite",
  "Task",
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskOutput",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "WebFetch",
  "WebSearch",
  "Skill",
  "SendMessage",
  "EnterWorktree",
  "ExitWorktree",
  "Monitor",
  "CronCreate",
  "CronList",
  "CronDelete",
  "PushNotification",
  "LSP",
  "ReadMcpResourceTool",
  "ListMcpResourcesTool",
  "RemoteTrigger",
  "ScheduleWakeup",
  "ToolSearch",
]);

const PI_TOOLS = new Set([
  // pi-coding-agent built-ins
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  // extension-registered tools in this package
  "subagent",
  "state",
]);

// Surfaces to scan (recursive).
const SURFACE_DIRS = ["skills", "agents", "prompts", "extensions"];
const SURFACE_FILES = ["README.md", "AGENTS.md", "RELEASE-NOTES.md"];

interface Violation {
  file: string;
  line: number;
  source: "frontmatter-tools" | "frontmatter-other" | "json-block" | "json-file" | "code-token" | "ts-string-literal";
  token: string;
  context: string;
}

function walkFiles(dir: string, extensions: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      results.push(...walkFiles(full, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function relativePath(p: string): string {
  return path.relative(REPO_ROOT, p);
}

/** Extract YAML frontmatter from a markdown file. Returns the YAML body and the line offset. */
function extractFrontmatter(content: string): { yaml: string; lineOffset: number } | null {
  const lines = content.split("\n");
  if (lines[0] !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  return { yaml: lines.slice(1, end).join("\n"), lineOffset: 1 };
}

/** Parse simple YAML field: `key: value` or `key: [a, b]` style. Returns string array. */
function parseToolsField(yamlBody: string): { line: number; tokens: string[] } | null {
  const lines = yamlBody.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^tools:\s*(.+?)\s*$/);
    if (m) {
      const raw = m[1];
      // Strip array brackets if present.
      const stripped = raw.replace(/^\[/, "").replace(/\]$/, "");
      const tokens = stripped.split(",").map((t) => t.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
      return { line: i + 2, tokens }; // +2 because YAML starts at line 2 after `---` on line 1
    }
  }
  return null;
}

/** Extract fenced ```json``` blocks. Returns array of { startLine, content }. */
function extractJsonBlocks(content: string): Array<{ startLine: number; content: string }> {
  const lines = content.split("\n");
  const blocks: Array<{ startLine: number; content: string }> = [];
  let inBlock = false;
  let blockStart = 0;
  let buf: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!inBlock && /^```json\b/.test(lines[i])) {
      inBlock = true;
      blockStart = i + 2;
      buf = [];
      continue;
    }
    if (inBlock && lines[i].startsWith("```")) {
      blocks.push({ startLine: blockStart, content: buf.join("\n") });
      inBlock = false;
      continue;
    }
    if (inBlock) buf.push(lines[i]);
  }
  return blocks;
}

/** Find code-formatted tokens (single-backtick) on each line and return them with line numbers. */
function findCodeTokens(content: string): Array<{ line: number; token: string; context: string }> {
  const lines = content.split("\n");
  const results: Array<{ line: number; token: string; context: string }> = [];
  const tokenRe = /`([^`\n]+?)`/g;
  for (let i = 0; i < lines.length; i++) {
    let m: RegExpExecArray | null;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(lines[i])) !== null) {
      const tok = m[1];
      // Skip tokens with whitespace or punctuation that obviously aren't tool names.
      if (/\s/.test(tok) || tok.length > 32) continue;
      results.push({ line: i + 1, token: tok, context: lines[i].trim().slice(0, 120) });
    }
  }
  return results;
}

/** Find string literals in TypeScript source that look like tool primitive references. */
function findTsStringLiterals(content: string): Array<{ line: number; token: string; context: string }> {
  const lines = content.split("\n");
  const results: Array<{ line: number; token: string; context: string }> = [];
  // Match "Foo", 'Foo', or `Foo` only when Foo could be an identifier (alphanumeric+underscore).
  const re = /["'`]([A-Z][a-zA-Z0-9]+)["'`]/g;
  for (let i = 0; i < lines.length; i++) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(lines[i])) !== null) {
      const tok = m[1];
      if (CLAUDE_PRIMITIVES.has(tok)) {
        results.push({ line: i + 1, token: tok, context: lines[i].trim().slice(0, 120) });
      }
    }
  }
  return results;
}

function checkFile(file: string): Violation[] {
  const rel = relativePath(file);
  const content = fs.readFileSync(file, "utf-8");
  const violations: Violation[] = [];

  // 1. YAML frontmatter `tools:` field — must be Pi tools only.
  if (file.endsWith(".md")) {
    const fm = extractFrontmatter(content);
    if (fm) {
      const tools = parseToolsField(fm.yaml);
      if (tools) {
        for (const t of tools.tokens) {
          if (CLAUDE_PRIMITIVES.has(t)) {
            violations.push({
              file: rel,
              line: tools.line,
              source: "frontmatter-tools",
              token: t,
              context: `tools: ${tools.tokens.join(", ")}`,
            });
          } else if (!PI_TOOLS.has(t) && t.length > 0) {
            // Unknown tool — fail closed for safety.
            violations.push({
              file: rel,
              line: tools.line,
              source: "frontmatter-tools",
              token: t,
              context: `unknown tool "${t}" — must be one of [${Array.from(PI_TOOLS).join(", ")}]`,
            });
          }
        }
      }
    }
  }

  // 2. JSON files: scan top-level "agent" / "tool" / "tools" / "subagent_type" values.
  if (file.endsWith(".json")) {
    try {
      const parsed = JSON.parse(content);
      const scan = (obj: unknown, p: string): void => {
        if (typeof obj !== "object" || obj === null) return;
        for (const [k, v] of Object.entries(obj)) {
          if ((k === "tool" || k === "subagent_type") && typeof v === "string" && CLAUDE_PRIMITIVES.has(v)) {
            violations.push({
              file: rel,
              line: 1,
              source: "json-file",
              token: v,
              context: `${p}.${k} = "${v}"`,
            });
          }
          if (k === "tools" && Array.isArray(v)) {
            for (const item of v) {
              if (typeof item === "string" && CLAUDE_PRIMITIVES.has(item)) {
                violations.push({
                  file: rel,
                  line: 1,
                  source: "json-file",
                  token: item,
                  context: `${p}.tools includes "${item}"`,
                });
              }
            }
          }
          if (typeof v === "object") scan(v, `${p}.${k}`);
        }
      };
      scan(parsed, "");
    } catch {
      // Not valid JSON — skip silently.
    }
  }

  // 3. Fenced ```json``` blocks inside markdown.
  if (file.endsWith(".md")) {
    const blocks = extractJsonBlocks(content);
    for (const blk of blocks) {
      try {
        const parsed = JSON.parse(blk.content);
        const scan = (obj: unknown): void => {
          if (typeof obj !== "object" || obj === null) return;
          for (const [k, v] of Object.entries(obj)) {
            if ((k === "tool" || k === "subagent_type") && typeof v === "string" && CLAUDE_PRIMITIVES.has(v)) {
              violations.push({
                file: rel,
                line: blk.startLine,
                source: "json-block",
                token: v,
                context: `fenced json: ${k} = "${v}"`,
              });
            }
            if (k === "tools" && Array.isArray(v)) {
              for (const item of v) {
                if (typeof item === "string" && CLAUDE_PRIMITIVES.has(item)) {
                  violations.push({
                    file: rel,
                    line: blk.startLine,
                    source: "json-block",
                    token: item,
                    context: `fenced json: tools includes "${item}"`,
                  });
                }
              }
            }
            if (typeof v === "object") scan(v);
          }
        };
        scan(parsed);
      } catch {
        // Not valid JSON — skip.
      }
    }

    // 4. Code-formatted tokens — only flag if the token is a known Claude primitive.
    const tokens = findCodeTokens(content);
    for (const { line, token, context } of tokens) {
      if (CLAUDE_PRIMITIVES.has(token)) {
        violations.push({
          file: rel,
          line,
          source: "code-token",
          token,
          context,
        });
      }
    }
  }

  // 5. TypeScript files — string literals matching primitives.
  if (file.endsWith(".ts")) {
    const tokens = findTsStringLiterals(content);
    for (const { line, token, context } of tokens) {
      violations.push({
        file: rel,
        line,
        source: "ts-string-literal",
        token,
        context,
      });
    }
  }

  return violations;
}

function main(): void {
  const allFiles: string[] = [];
  for (const dir of SURFACE_DIRS) {
    allFiles.push(...walkFiles(path.join(REPO_ROOT, dir), [".md", ".json", ".ts"]));
  }
  for (const f of SURFACE_FILES) {
    const full = path.join(REPO_ROOT, f);
    if (fs.existsSync(full)) allFiles.push(full);
  }

  const allowRules = loadAllowlist();

  const allRaw: Violation[] = [];
  for (const f of allFiles) {
    allRaw.push(...checkFile(f));
  }

  const violations: Violation[] = [];
  let allowed = 0;
  for (const v of allRaw) {
    if (isAllowlisted(allowRules, v.file, v.token, v.context)) {
      allowed++;
      continue;
    }
    violations.push(v);
  }

  if (violations.length === 0) {
    console.log(`OK: scanned ${allFiles.length} files, no Claude primitive violations (${allowed} allowlisted).`);
    process.exit(0);
  }

  console.error(`FAIL: ${violations.length} Claude primitive violations across ${new Set(violations.map((v) => v.file)).size} files (${allowed} allowlisted):\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  [${v.source}]  ${v.token}`);
    console.error(`    ${v.context}`);
  }
  console.error(`\nTranslate per docs/PI-TRANSLATION.md OR add a justified entry to .allow-primitives.json. Then re-run.`);
  process.exit(1);
}

main();
