import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadRepoSkills, loadSkillDir } from "./skills.ts";
import { Workspace } from "./workspace.ts";

test("skills load the same from disk and from a git ref: nested skills keep their files, big and binary files are left out", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "diffy-skills-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const md = (name: string) => `---\nname: ${name}\ndescription: Review ${name}.\n---\nBody of ${name}.\n`;
  put("skills/outer/SKILL.md", md("outer"));
  put("skills/outer/ref/notes.md", "outer notes");
  put("skills/outer/big.txt", "x".repeat(50_001));
  put("skills/outer/logo.png", "png");
  put("skills/outer/inner/SKILL.md", md("inner"));
  put("skills/outer/inner/tips.md", "inner tips");
  put("skills/broken/SKILL.md", "no frontmatter");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "skills");

  const shape = (s: { name: string; files: Record<string, string>; source: string }[]) =>
    s.map((x) => [x.name, x.source, x.files]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(shape(await loadSkillDir(join(repo, "skills"))), [
    ["inner", "outer/inner", { "tips.md": "inner tips" }],
    ["outer", "outer", { "ref/notes.md": "outer notes" }],
  ]);
  assert.deepEqual(shape(await loadRepoSkills(Workspace.open(repo), "HEAD")), [
    ["inner", "repo:skills/outer/inner", { "tips.md": "inner tips" }],
    ["outer", "repo:skills/outer", { "ref/notes.md": "outer notes" }],
  ]);
});
