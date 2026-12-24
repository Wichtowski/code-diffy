import { spawn } from "node:child_process";
import type { CliName } from "../provider.ts";

export type Invocation = { cmd: string; args: string[]; env: Record<string, string>; cwd: string; stdin?: string };
export type Availability = { name: CliName; installed: boolean; loggedIn: boolean; version: string | null; reason?: string };
export type Exec = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
export type CliUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };

export type InvocationInput = {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  mcpUrl: string;
  /** Bearer token for the MCP bridge: pass it in a file or env var, never in argv. */
  mcpToken: string;
  /** Names of the MCP tools the session serves (the request's tools plus submit). */
  toolNames: string[];
  /** Empty temp dir owned by the provider; the driver may write config files into it. */
  sessionDir: string;
};

export interface CliDriver {
  name: CliName;
  label: string;
  minVersion: string;
  available(exec?: Exec): Promise<Availability>;
  invocation(i: InvocationInput): Promise<Invocation>;
  parseUsage(stdout: string): CliUsage | null;
  /** Why the session failed, for CLIs that say so on stdout (a usage limit, an unknown model) and not on stderr. */
  parseError?(stdout: string): string | null;
}

/** Run a command and capture its output; a missing binary is exit code 127. */
export const defaultExec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr || e.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

export function versionAtLeast(found: string, min: string): boolean {
  const a = found.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** Shared availability check: `<cmd> --version` at or above the minimum, then the CLI's own login check. */
export async function checkAvailable(
  d: { name: CliName; label: string; minVersion: string; cmd: string; maxTested?: string },
  exec: Exec,
  loggedIn: (exec: Exec) => Promise<boolean>,
): Promise<Availability> {
  const v = await exec(d.cmd, ["--version"]);
  if (v.code !== 0) return { name: d.name, installed: false, loggedIn: false, version: null, reason: `${d.cmd} is not installed` };
  const version = /(\d+\.\d+\.\d+)/.exec(v.stdout)?.[1] ?? null;
  if (!version || !versionAtLeast(version, d.minVersion)) {
    return { name: d.name, installed: true, loggedIn: false, version, reason: `${d.label} ${version ?? "(unknown version)"} is older than the tested minimum ${d.minVersion}` };
  }
  if (d.maxTested && !version.startsWith(`${d.maxTested}.`) && versionAtLeast(version, d.maxTested)) {
    return { name: d.name, installed: true, loggedIn: false, version, reason: `${d.label} ${version} is newer than the tested ${d.maxTested}.x; its built-in tools are unverified, so it is not used until Diffy is updated` };
  }
  if (!(await loggedIn(exec))) return { name: d.name, installed: true, loggedIn: false, version, reason: `${d.label} is not logged in` };
  return { name: d.name, installed: true, loggedIn: true, version };
}

/** Write a file only the current user can read (session dirs are 0700 already; this is belt and braces). */
export async function writePrivate(path: string, content: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content, { mode: 0o600 });
}

/** A TOML basic string, for `codex -c key=<value>`. */
export function tomlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}
