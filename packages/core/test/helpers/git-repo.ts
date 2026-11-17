import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const AUTHOR = "Test Author";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: AUTHOR, GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: AUTHOR, GIT_COMMITTER_EMAIL: "t@example.com" },
  }).trim();
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [p, content] of Object.entries(files)) {
    const full = join(root, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/** Create a git repo with one commit of `files`; returns its path and the commit sha. */
export function makeRepo(files: Record<string, string>, opts: { symlinks?: Record<string, string> } = {}): { root: string; sha: string } {
  const root = mkdtempSync(join(tmpdir(), "diffy-test-"));
  git(root, "init", "-q", "-b", "main");
  writeFiles(root, files);
  for (const [link, target] of Object.entries(opts.symlinks ?? {})) symlinkSync(target, join(root, link));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "initial");
  return { root, sha: git(root, "rev-parse", "HEAD") };
}

export function commitAll(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}
