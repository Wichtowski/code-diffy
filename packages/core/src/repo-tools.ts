import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { git, type Workspace } from "./workspace.ts";

export class ToolError extends Error {}

export type RepoTools = {
  readFile(path: string, start?: number, end?: number): Promise<string>;
  listDir(path: string): Promise<string[]>;
  grep(pattern: string, pathGlob?: string): Promise<string>;
  gitLog(path: string, limit?: number): Promise<string>;
  gitBlame(path: string, start: number, end: number): Promise<string>;
  gitShow(sha: string): Promise<string>;
  importsOf(path: string): string[];
};

const MAX_GREP_LINES = 200;
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const CANDIDATE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js"];

export function createRepoTools(ws: Workspace, limits: { maxBytes: number } = { maxBytes: 60_000 }): RepoTools {
  const root = ws.root;

  const truncate = (s: string): string => {
    const bytes = Buffer.byteLength(s);
    if (bytes <= limits.maxBytes) return s;
    const suffix = `\n…[truncated ${bytes - limits.maxBytes} bytes]`;
    const keep = Buffer.from(s).subarray(0, limits.maxBytes - Buffer.byteLength(suffix) - 4).toString("utf8");
    return keep + suffix;
  };

  /** Resolve a repo-relative path and make sure it (and any symlink target) stays inside the repo. */
  const confine = (p: string): string => {
    const abs = resolve(root, p);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      // Non-existent: check the lexical path, then report missing.
      if (abs !== root && !abs.startsWith(root + sep)) throw new ToolError("path outside repository");
      throw new ToolError(`no such file or directory: ${p}`);
    }
    if (real !== root && !real.startsWith(root + sep)) throw new ToolError("path outside repository");
    // Git internals (config, hooks, objects) are off limits: the remote URL may carry credentials.
    if (relative(root, real).split(sep).includes(".git")) throw new ToolError("path outside repository");
    return real;
  };

  const rel = (abs: string) => relative(root, abs).split(sep).join("/");

  return {
    async readFile(path, start, end) {
      const abs = confine(path);
      if (statSync(abs).isDirectory()) throw new ToolError(`${path} is a directory`);
      const lines = (await readFile(abs, "utf8")).split("\n");
      if (lines.at(-1) === "") lines.pop();
      const from = Math.max(1, start ?? 1);
      const to = Math.min(lines.length, end ?? lines.length);
      const out: string[] = [];
      for (let i = from; i <= to; i++) out.push(`${i}\t${lines[i - 1]}`);
      return truncate(out.join("\n"));
    },

    async listDir(path) {
      const abs = confine(path);
      const entries = await readdir(abs, { withFileTypes: true });
      return entries
        .filter((e) => e.name !== ".git")
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
    },

    async grep(pattern, pathGlob) {
      const args = ["grep", "-n", "-I", "-E", "-e", pattern];
      if (pathGlob) args.push("--", pathGlob);
      const r = await git(root, args, { allowFail: true });
      if (r.code === 1) return "";
      if (r.code !== 0) throw new ToolError("grep failed (check the pattern)");
      const lines = r.stdout.trimEnd().split("\n");
      const head = lines.slice(0, MAX_GREP_LINES).join("\n");
      return truncate(lines.length > MAX_GREP_LINES ? `${head}\n…[${lines.length - MAX_GREP_LINES} more matches]` : head);
    },

    async gitLog(path, limit = 20) {
      const abs = confine(path);
      const r = await git(root, ["log", `-n${Math.min(limit, 100)}`, "--date=short", "--format=%h %ad %an %s", "--", rel(abs)]);
      return truncate(r.stdout.trimEnd());
    },

    async gitBlame(path, start, end) {
      const abs = confine(path);
      const r = await git(root, ["blame", "--date=short", `-L${start},${end}`, "--", rel(abs)], { allowFail: true });
      if (r.code !== 0) throw new ToolError("blame failed (check the line range)");
      return truncate(r.stdout.trimEnd());
    },

    async gitShow(sha) {
      if (!/^[0-9a-f]{4,40}$/i.test(sha)) throw new ToolError("expected a commit sha");
      const r = await git(root, ["show", "--stat", "--patch", "--no-color", sha], { allowFail: true });
      if (r.code !== 0) throw new ToolError(`unknown commit ${sha}`);
      return truncate(r.stdout);
    },

    importsOf(path) {
      let abs: string;
      try {
        abs = confine(path);
      } catch {
        return [];
      }
      if (!statSync(abs).isFile()) return [];
      const text = readFileSync(abs, "utf8");
      const found = new Set<string>();
      for (const m of text.matchAll(IMPORT_RE)) {
        const spec = m[1] ?? m[2] ?? m[3];
        if (!spec || !spec.startsWith(".")) continue;
        const base = join(dirname(abs), spec);
        const variants = spec.endsWith(".js") ? [base.slice(0, -3), base] : [base];
        outer: for (const v of variants) {
          for (const suf of CANDIDATE_SUFFIXES) {
            const cand = v + suf;
            if (existsSync(cand) && statSync(cand).isFile()) {
              const r = rel(cand);
              if (!r.startsWith("..")) found.add(posix.normalize(r));
              break outer;
            }
          }
        }
      }
      return [...found];
    },
  };
}

