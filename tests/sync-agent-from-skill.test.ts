import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SKILL = path.join(REPO_ROOT, "skills/requesting-code-review/code-reviewer.md");
const AGENT = path.join(REPO_ROOT, "agents/code-reviewer.md");

function stripFrontmatter(content: string): string {
  const m = content.match(/^---\n[\s\S]*?\n---\n+([\s\S]*)$/);
  if (m) return m[1];
  return content;
}

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

describe("sync-agent-from-skill drift guard (PLAN step 13)", () => {
  it("both canonical files exist", () => {
    expect(fs.existsSync(SKILL), `skill file missing: ${SKILL}`).toBe(true);
    expect(fs.existsSync(AGENT), `agent file missing: ${AGENT}`).toBe(true);
  });

  it("agent body matches skill body (run scripts/sync-agent-from-skill.sh if this fails)", () => {
    const skillBody = stripFrontmatter(fs.readFileSync(SKILL, "utf-8")).trim();
    const agentBody = stripFrontmatter(fs.readFileSync(AGENT, "utf-8")).trim();
    const skillHash = sha256(skillBody);
    const agentHash = sha256(agentBody);
    expect(agentHash, "agent body diverged from skill body — run scripts/sync-agent-from-skill.sh").toBe(skillHash);
  });

  it("agent file has frontmatter (name, description, tier/model)", () => {
    const content = fs.readFileSync(AGENT, "utf-8");
    expect(content.startsWith("---\n")).toBe(true);
    expect(content).toMatch(/^name:\s*code-reviewer/m);
    expect(content).toMatch(/^description:\s*.+/m);
  });
});
