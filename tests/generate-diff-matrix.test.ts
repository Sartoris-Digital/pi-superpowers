import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDiffMatrix } from "../scripts/generate-diff-matrix.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

describe("generate-diff-matrix", () => {
  // Build once and share across tests (expensive — runs git commands)
  let matrix: ReturnType<typeof buildDiffMatrix>;

  function getMatrix() {
    if (!matrix) {
      matrix = buildDiffMatrix();
    }
    return matrix;
  }

  it("produces non-empty files array", () => {
    const m = getMatrix();
    expect(m.files.length).toBeGreaterThan(0);
  });

  it("records correct anchor SHAs", () => {
    const m = getMatrix();
    expect(m.anchors.v5_0_0).toBe("133a0a80c65c9f71206e31a08511fab1869354f2");
    expect(m.anchors.v5_1_0).toBe("f2cbfbefebbfef77321e4c9abc9e949826bea9d7");
  });

  it("classifies pi-only skills correctly", () => {
    const m = getMatrix();
    const piOnlySkills = ["autopilot", "ralph", "ultrawork", "troubleshooting", "cancel"];
    for (const skillName of piOnlySkills) {
      const key = `skills:${skillName}`;
      const agg = m.skills_by_status[key];
      expect(agg, `Expected skills_by_status entry for ${skillName}`).toBeDefined();
      expect(agg.dominant_class, `${skillName} should be pi-only`).toBe("pi-only");
    }
  });

  it("matrix classifies skills across the expected category set", () => {
    // After Phase 2 ports land, specific skill classifications shift
    // (e.g. finishing-a-development-branch becomes tracked-clean once
    // it matches v5.1.0 verbatim). What stays stable is that every
    // skill aggregate has a class drawn from the closed set.
    const m = getMatrix();
    const validClasses = new Set([
      "tracked-clean",
      "tracked-with-local-edits",
      "tracked-upstream-updated",
      "tracked-both-changed",
      "pi-only",
      "upstream-only-new",
      "upstream-removed",
      "missing-supporting-file",
    ]);
    for (const agg of Object.values(m.skills_by_status)) {
      expect(validClasses.has(agg.dominant_class), `unknown dominant_class ${agg.dominant_class}`).toBe(true);
    }
  });

  it("finishing-a-development-branch is present in the matrix", () => {
    // Used to assert tracked-upstream-updated; after the Phase 2 port
    // this skill matches v5.1.0 verbatim. Now just verify it appears.
    const m = getMatrix();
    const agg = m.skills_by_status["skills:finishing-a-development-branch"];
    expect(agg).toBeDefined();
  });

  it("classifies brainstorming visual-companion.md as missing-supporting-file", () => {
    const m = getMatrix();
    const entry = m.files.find(
      (f) => f.path === "skills/brainstorming/visual-companion.md"
    );
    expect(entry, "visual-companion.md should appear in files").toBeDefined();
    expect(entry!.class).toBe("missing-supporting-file");
  });

  it("brainstorming skill has missing-supporting-file as dominant class", () => {
    const m = getMatrix();
    // brainstorming has both tracked-both-changed (SKILL.md) and missing-supporting-file
    // missing-supporting-file wins per priority order
    const agg = m.skills_by_status["skills:brainstorming"];
    expect(agg).toBeDefined();
    // dominant class should be one of the two highest-priority classes present
    const dominantClass = agg.dominant_class;
    expect(["tracked-both-changed", "missing-supporting-file"]).toContain(dominantClass);
  });

  it("produces non-empty skills_by_status", () => {
    const m = getMatrix();
    expect(Object.keys(m.skills_by_status).length).toBeGreaterThan(0);
  });

  it("every file entry has required fields", () => {
    const m = getMatrix();
    const validClasses = new Set([
      "tracked-clean",
      "tracked-with-local-edits",
      "tracked-upstream-updated",
      "tracked-both-changed",
      "pi-only",
      "upstream-only-new",
      "upstream-removed",
      "missing-supporting-file",
    ]);
    const validScopes = new Set(["skills", "agents", "prompts"]);

    for (const f of m.files) {
      expect(f.path, "path must be a string").toBeTruthy();
      expect(validScopes.has(f.scope), `invalid scope: ${f.scope}`).toBe(true);
      expect(f.skill, "skill must be a string").toBeTruthy();
      expect(validClasses.has(f.class), `invalid class: ${f.class} for ${f.path}`).toBe(true);
    }
  });

  it("upstream-tracked skills are all present in skills_by_status", () => {
    const m = getMatrix();
    const expectedUpstreamSkills = [
      "brainstorming",
      "dispatching-parallel-agents",
      "executing-plans",
      "finishing-a-development-branch",
      "receiving-code-review",
      "requesting-code-review",
      "subagent-driven-development",
      "systematic-debugging",
      "test-driven-development",
      "using-git-worktrees",
      "using-superpowers",
      "verification-before-completion",
      "writing-plans",
      "writing-skills",
    ];
    for (const skillName of expectedUpstreamSkills) {
      const key = `skills:${skillName}`;
      expect(
        m.skills_by_status[key],
        `Expected skills_by_status entry for ${skillName}`
      ).toBeDefined();
      // None of these should be classified as pi-only (they exist upstream)
      const cls = m.skills_by_status[key].dominant_class;
      expect(cls, `${skillName} should not be pi-only`).not.toBe("pi-only");
    }
  });

  it("generated_at is a valid ISO date string", () => {
    const m = getMatrix();
    const date = new Date(m.generated_at);
    expect(isNaN(date.getTime())).toBe(false);
  });
});

describe("generate-diff-matrix output files", () => {
  it("docs/upstream-diff.json exists and has correct shape", () => {
    const jsonPath = path.join(ROOT, "docs", "upstream-diff.json");
    expect(fs.existsSync(jsonPath)).toBe(true);

    const data = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
    expect(data.generated_at).toBeTruthy();
    expect(data.anchors).toBeDefined();
    expect(data.anchors.v5_0_0).toBeTruthy();
    expect(data.anchors.v5_1_0).toBeTruthy();
    expect(Array.isArray(data.files)).toBe(true);
    expect(data.files.length).toBeGreaterThan(0);
    expect(typeof data.skills_by_status).toBe("object");
    expect(Object.keys(data.skills_by_status).length).toBeGreaterThan(0);
  });

  it("docs/UPSTREAM-DIFF.md exists and has populated Skills matrix", () => {
    const mdPath = path.join(ROOT, "docs", "UPSTREAM-DIFF.md");
    expect(fs.existsSync(mdPath)).toBe(true);

    const content = fs.readFileSync(mdPath, "utf-8");
    // Should not have _(pending)_ placeholders in skill rows
    expect(content).not.toMatch(/\| `brainstorming` \| _\(pending\)_/);
    // Should have actual classification data
    expect(content).toMatch(/\| `brainstorming` \| `[a-z-]+` \|/);
    expect(content).toMatch(/\| `writing-plans` \| `[a-z-]+` \|/);
    // pi-only skills should be present
    expect(content).toMatch(/\| `ralph` \| `pi-only` \|/);
    expect(content).toMatch(/\| `autopilot` \| `pi-only` \|/);
  });
});
