import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

type CaseFile = { message: string; author?: string };
const EVAL_AUTHOR = "Diffy Eval <eval@diffy.local>";

/**
 * A fresh git repo at `dest`: `main` holds `<root>/base`, and each case in `<root>/cases/<id>` is a
 * branch `eval/<id>` from main with the case's `files/` copied over, committed once with the case's
 * message (and author, if given). Returns the branch names.
 */
export async function buildEvalRepo(o: { root: string; dest: string; ids?: string[] }): Promise<string[]> {
  rmSync(o.dest, { recursive: true, force: true });
  mkdirSync(o.dest, { recursive: true });
  const git = (args: string[], author = EVAL_AUTHOR) => {
    const [name, email] = author.match(/^(.*?)\s*<(.*)>$/)!.slice(1) as [string, string];
    const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "Diffy Eval", GIT_COMMITTER_EMAIL: "eval@diffy.local" };
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: o.dest, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
  };
  git(["init", "-q", "-b", "main"]);
  cpSync(join(o.root, "base"), o.dest, { recursive: true });
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base: orders service"]);

  const ids = readdirSync(join(o.root, "cases"))
    .filter((id) => existsSync(join(o.root, "cases", id, "case.yaml")))
    .filter((id) => !o.ids || o.ids.includes(id))
    .sort();
  for (const id of ids) {
    const c = parseYaml(readFileSync(join(o.root, "cases", id, "case.yaml"), "utf8")) as CaseFile;
    git(["checkout", "-q", "-b", `eval/${id}`, "main"]);
    cpSync(join(o.root, "cases", id, "files"), o.dest, { recursive: true });
    git(["add", "-A"]);
    git(["commit", "-q", "-m", c.message.trim()], c.author ?? EVAL_AUTHOR);
  }
  git(["checkout", "-q", "main"]);
  return ids.map((id) => `eval/${id}`);
}
