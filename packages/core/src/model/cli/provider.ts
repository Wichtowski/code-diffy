import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "../../usage.ts";
import { ModelError, type AgentRequest, type AgentResult, type CliName, type ModelProvider, type Providers, type StructuredRequest } from "../provider.ts";
import { startBridge } from "./bridge.ts";
import type { CliDriver } from "./driver.ts";
import { DRIVERS } from "./drivers/index.ts";
import { Semaphore } from "./semaphore.ts";

const STDERR_TAIL = 20;
const STRUCTURED_INSTRUCTION =
  "Deliver your answer only by calling the `submit` tool once, with the answer as its arguments. Do not write the answer as text: text is discarded.";
const ERROR_MAX = 1000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
/** After a kill, how long to wait for the exit before giving up on the process and its pipes. */
const REAP_MS = 2_000;

/** Variables a CLI may see: what it needs to run, find its login and reach the network. Never API keys or tokens. */
const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TERM|TMPDIR|TZ|LC_\w+|XDG_\w+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|CODEX_HOME|CLAUDE_CONFIG_DIR|COPILOT_HOME)$/;

export function cliEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && ENV_ALLOW.test(k)) env[k] = v;
  return { ...env, ...extra };
}

/** What the CLI said about its failure (the last stderr lines by default), with the bridge's URL path and token removed and the length capped. */
function errorTail(lines: string[], secrets: string[]): string {
  let s = lines.join("\n");
  for (const secret of secrets) s = s.split(secret).join("<redacted>");
  return s.length > ERROR_MAX ? `…${s.slice(-ERROR_MAX)}` : s;
}

/** Codex: "You've hit your usage limit"; Claude Code: "You've hit your session | weekly | Opus | Sonnet limit". */
const USAGE_LIMIT = /usage limit|hit your (\w+ )?limit|\bquota\b/i;

type Ending = "exited" | "submitted" | "over_budget" | "timeout";

/**
 * A ModelProvider that runs each agent session through a local CLI: the request's tools and submit
 * are served over an MCP bridge, the CLI runs in an empty temp dir with its own tools off, and the
 * submitted output is the result. Calls are billed to the user's subscription (costUsd 0).
 */
export function createCliProvider(driver: CliDriver, opts: { sessions: Semaphore; timeoutMs: number; graceMs?: number; logDir?: string }): ModelProvider {
  const graceMs = opts.graceMs ?? 10_000;
  /** Set by the first session that hits the usage limit; later ones fail at once instead of starting the CLI again. */
  let limit: string | null = null;

  async function session<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const bridge = await startBridge(req);
    const dir = await mkdtemp(join(tmpdir(), "diffy-cli-"));
    let stdout = "";
    const stderr: string[] = [];
    const usage = (): Usage[] => [
      {
        provider: driver.name,
        model: req.model.model,
        role: req.role,
        ...(driver.parseUsage(stdout) ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }),
        costUsd: 0,
        billing: "subscription",
      },
    ];
    try {
      const inv = await driver.invocation({
        model: req.model.model,
        systemPrompt: req.system.map((b) => b.text).join("\n\n"),
        userPrompt: req.user,
        mcpUrl: bridge.url,
        mcpToken: bridge.token,
        toolNames: [...req.tools.map((t) => t.name), req.submit.name],
        sessionDir: dir,
      });
      // Own process group, so a kill also reaches anything the CLI started.
      const child = spawn(inv.cmd, inv.args, { cwd: inv.cwd, env: cliEnv(process.env, inv.env), stdio: ["pipe", "pipe", "pipe"], detached: true });
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      child.stdout.on("data", (d) => (stdout += d));
      const stdoutEnded = new Promise((r) => child.stdout.on("end", r));
      child.stderr.on("data", (d: Buffer) => {
        stderr.push(...d.toString().split("\n").filter(Boolean));
        stderr.splice(0, Math.max(0, stderr.length - STDERR_TAIL));
      });
      // A CLI that dies before reading its prompt makes the write fail (EPIPE); its exit code tells the story.
      child.stdin.on("error", () => undefined);
      child.stdin.end(inv.stdin ?? "");
      // "exit", not "close": a grandchild that keeps the pipes open must not hold the session.
      const exited = new Promise<{ code: number | null; error?: string }>((resolve) => {
        child.on("error", (e) => resolve({ code: null, error: e.message }));
        child.on("exit", (code) => resolve({ code }));
      });

      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<Ending>((r) => (timer = setTimeout(() => r("timeout"), opts.timeoutMs)));
      const ending = await Promise.race<Ending>([exited.then(() => "exited"), bridge.submitted.then(() => "submitted"), bridge.overBudget.then(() => "over_budget"), timeout]);
      if (ending === "submitted") {
        const grace = new Promise<void>((r) => setTimeout(r, graceMs).unref());
        await Promise.race([exited, grace]);
      }
      clearTimeout(timer);
      kill();
      const reaped = new Promise<{ code: number | null; error?: string }>((r) => setTimeout(() => r({ code: null, error: "did not exit after kill" }), REAP_MS).unref());
      const exit = await Promise.race([exited, reaped]);
      // Let output already written arrive (usage is on stdout), but don't wait on pipes a grandchild holds.
      await Promise.race([stdoutEnded, new Promise((r) => setTimeout(r, 500).unref())]);
      child.stdout.destroy();
      child.stderr.destroy();

      const { output } = bridge.state();
      if (output !== null) return { output, stopReason: "submitted", usage: usage() };
      if (ending === "timeout" || ending === "over_budget") return { output: null, stopReason: "max_turns", error: `${driver.label} ${ending === "timeout" ? "timed out" : "went over its turn budget"}`, usage: usage() };
      const said = driver.parseError?.(stdout);
      const tail = errorTail(said ? [said] : stderr, [new URL(bridge.url).pathname.slice(1), bridge.token]);
      if (exit.error) return { output: null, stopReason: "error", error: `${driver.label} could not start: ${exit.error}`, usage: usage() };
      if (exit.code !== 0 && USAGE_LIMIT.test(tail)) limit = tail;
      if (exit.code !== 0) return { output: null, stopReason: "error", error: `${driver.label} exited ${exit.code}${tail ? `: ${tail}` : ""}`, usage: usage() };
      return { output: null, stopReason: "error", error: `${driver.label} stopped without submitting${tail ? `: ${tail}` : ""}`, usage: usage() };
    } catch (e) {
      return { output: null, stopReason: "error", error: (e as Error).message, usage: usage() };
    } finally {
      if (opts.logDir) {
        // Opt-in diagnostics (DIFFY_CLI_LOG_DIR): the CLI's full output for this session.
        await mkdir(opts.logDir, { recursive: true });
        await writeFile(join(opts.logDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${req.role}-${driver.name}.log`), `${stdout}\n--- stderr (tail)\n${stderr.join("\n")}\n`, { mode: 0o600 });
      }
      await bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    name: driver.name,
    runAgent: (req) =>
      opts.sessions.run(async () => (limit === null ? session(req) : { output: null, stopReason: "error", error: `${driver.label}: ${limit}`, usage: [] })),
    outOfQuota: () => limit,
    async structured<T>(req: StructuredRequest<T>) {
      // API providers enforce the schema natively; a CLI model must be told the answer goes through the tool.
      const system = [...req.system, { text: STRUCTURED_INSTRUCTION }];
      const r = await this.runAgent({ role: req.role, model: req.model, system, user: req.user, tools: [], submit: { name: "submit", description: "Submit the answer.", schema: req.schema }, maxTurns: 3 });
      if (r.output === null) throw new ModelError(`${req.role}: ${r.error ?? r.stopReason}`, { usage: r.usage[0] });
      return { output: r.output, usage: r.usage[0]! };
    },
  };
}

/** One provider per CLI, each with its own session limit (`DIFFY_CLI_SESSIONS`, default 1). */
export function createCliProviders(env: NodeJS.ProcessEnv, clis: CliName[]): Providers {
  const sessions = Math.max(1, Number(env.DIFFY_CLI_SESSIONS) || 1);
  const timeoutMs = Number(env.DIFFY_CLI_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const logDir = env.DIFFY_CLI_LOG_DIR || undefined;
  return Object.fromEntries(clis.map((c) => [c, createCliProvider(DRIVERS[c], { sessions: new Semaphore(sessions), timeoutMs, logDir })]));
}
