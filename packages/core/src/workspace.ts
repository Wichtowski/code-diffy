import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Strip `user:password@` from a URL so tokens never reach disk, logs or errors. */
export function redactUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1");
}

const redactText = (s: string) => s.replace(/(:\/\/)[^/@\s]+@/g, "$1");

/** Before every subcommand: a checked-out branch or PR may carry hook scripts (with core.hooksPath pointing at them), and a repo's config may name an fsmonitor command. Diffy runs neither. */
const NO_REPO_COMMANDS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export async function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await run("git", [...NO_REPO_COMMANDS, ...args], { cwd, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
    return { stdout, code: 0 };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    if (opts.allowFail) return { stdout: err.stdout ?? "", code: typeof err.code === "number" ? err.code : 1 };
    throw new Error(`git ${args[0]} failed: ${redactText((err.stderr ?? "").trim().split("\n")[0] ?? "")}`);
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

  /**
   * Clone `url` (which may carry a token) and check out `headSha` detached.
   * Full clone (no partial-clone filter) so later blame/show never fetch lazily; the token is
   * removed from `.git/config` before any tool can run.
   */
  static async clone(o: { url: string; dir: string; headSha: string }): Promise<Workspace> {
    if (!/^[0-9a-f]{7,40}$/i.test(o.headSha)) throw new Error("headSha must be a commit sha");
    try {
      await run("git", ["clone", "-q", "--no-checkout", o.url, o.dir], { maxBuffer: 16 * 1024 * 1024 });
      await run("git", ["-C", o.dir, "fetch", "-q", "origin", o.headSha], { maxBuffer: 16 * 1024 * 1024 });
    } catch {
      throw new Error(`git clone/fetch failed for ${redactUrl(o.url)}`);
    } finally {
      // Never leave the token on disk, even when the fetch failed.
      await run("git", ["-C", o.dir, "remote", "set-url", "origin", redactUrl(o.url)]).catch(() => undefined);
    }
    await git(o.dir, ["checkout", "-q", "--detach", o.headSha]);
    return new Workspace(o.dir);
  }

  async diff(from: string, to: string): Promise<string> {
    return (await git(this.root, ["diff", "--no-color", "--no-ext-diff", "-M", from, to])).stdout;
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await git(this.root, ["merge-base", a, b])).stdout.trim();
  }

  /** True when `ancestor` is reachable and an ancestor of `of` (false after force-push/rebase). */
  async isAncestor(ancestor: string, of: string): Promise<boolean> {
    return (await git(this.root, ["merge-base", "--is-ancestor", ancestor, of], { allowFail: true })).code === 0;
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
