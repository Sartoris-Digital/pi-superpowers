import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.join(__dirname, "..", "skills");

function listSkillDirs(): string[] {
  return fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

const SKILL_DIRS = listSkillDirs();

describe("skills", () => {
  it("discovers at least one skill directory", () => {
    expect(SKILL_DIRS.length).toBeGreaterThan(0);
  });

  for (const skill of SKILL_DIRS) {
    describe(skill, () => {
      const skillPath = path.join(SKILLS_DIR, skill, "SKILL.md");

      it("has a SKILL.md file", () => {
        expect(fs.existsSync(skillPath)).toBe(true);
      });

      it("has valid frontmatter with name and description", () => {
        const content = fs.readFileSync(skillPath, "utf-8");
        const match = content.match(/^---\n([\s\S]*?)\n---/);
        expect(match).not.toBeNull();

        const frontmatter = match![1];
        expect(frontmatter).toMatch(/^name:\s*.+/m);
        expect(frontmatter).toMatch(/^description:\s*.+/m);
      });

      it("contains no Chinese characters", () => {
        const content = fs.readFileSync(skillPath, "utf-8");
        expect(content).not.toMatch(/[一-鿿]/);
      });
    });
  }
});
