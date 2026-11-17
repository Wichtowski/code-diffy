import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
    return { stdout, code: 0 };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    if (opts.allowFail) return { stdout: err.stdout ?? "", code: typeof err.code === "number" ? err.code : 1 };
    throw new Error(`git ${args[0]} failed: ${(err.stderr ?? "").trim().split("\n")[0]}`);
  }
}

export class Workspace {
  readonly root: string;

  private constructor(root: string) {
    this.root = realpathSync(root);
  }

  static open(root: string): Workspace {
    return new Workspace(root);
  }

  /** Clone `url` (which may carry a token; never logged) and check out `headSha` detached. */
  static async clone(o: { url: string; dir: string; headSha: string }): Promise<Workspace> {
    try {
      await run("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", o.url, o.dir], { maxBuffer: 16 * 1024 * 1024 });
    } catch {
      throw new Error("git clone failed (url redacted)");
    }
    await git(o.dir, ["fetch", "-q", "origin", o.headSha]);
    await git(o.dir, ["checkout", "-q", "--detach", o.headSha]);
    return new Workspace(o.dir);
  }

  async diff(from: string, to: string): Promise<string> {
    return (await git(this.root, ["diff", "--no-color", "--no-ext-diff", "-M", from, to])).stdout;
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await git(this.root, ["merge-base", a, b])).stdout.trim();
  }

  async readTextAtRef(ref: string, path: string): Promise<string | null> {
    const r = await git(this.root, ["show", `${ref}:${path}`], { allowFail: true });
    return r.code === 0 ? r.stdout : null;
  }

  async lsFiles(ref: string): Promise<string[]> {
    const r = await git(this.root, ["ls-tree", "-r", "--name-only", ref]);
    return r.stdout.split("\n").filter(Boolean);
  }

  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}
