import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "../../usage.ts";
import { ModelError, type AgentRequest, type AgentResult, type CliName, type ModelProvider, type Providers, type StructuredRequest } from "../provider.ts";
import { startBridge } from "./bridge.ts";
import type { CliDriver } from "./driver.ts";
import { DRIVERS } from "./drivers/index.ts";
import { Semaphore } from "./semaphore.ts";

const STDERR_TAIL = 20;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

type Ending = "exited" | "submitted" | "over_budget" | "timeout";

/**
 * A ModelProvider that runs each agent session through a local CLI: the request's tools and submit
 * are served over an MCP bridge, the CLI runs in an empty temp dir with its own tools off, and the
 * submitted output is the result. Calls are billed to the user's subscription (costUsd 0).
 */
export function createCliProvider(driver: CliDriver, opts: { sessions: Semaphore; timeoutMs: number; graceMs?: number }): ModelProvider {
  const graceMs = opts.graceMs ?? 10_000;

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
        toolNames: [...req.tools.map((t) => t.name), req.submit.name],
        sessionDir: dir,
      });
      // Own process group, so a kill also reaches anything the CLI started.
      const child = spawn(inv.cmd, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d: Buffer) => {
        stderr.push(...d.toString().split("\n").filter(Boolean));
        stderr.splice(0, Math.max(0, stderr.length - STDERR_TAIL));
      });
      child.stdin.end(inv.stdin ?? "");
      const exited = new Promise<{ code: number | null; error?: string }>((resolve) => {
        child.on("error", (e) => resolve({ code: null, error: e.message }));
        child.on("close", (code) => resolve({ code }));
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
      const exit = await exited;

      const { output } = bridge.state();
      if (output !== null) return { output, stopReason: "submitted", usage: usage() };
      if (ending === "timeout" || ending === "over_budget") return { output: null, stopReason: "max_turns", error: `${driver.label} ${ending === "timeout" ? "timed out" : "went over its turn budget"}`, usage: usage() };
      const tail = stderr.join("\n");
      if (exit.error) return { output: null, stopReason: "error", error: `${driver.label} could not start: ${exit.error}`, usage: usage() };
      if (exit.code !== 0) return { output: null, stopReason: "error", error: `${driver.label} exited ${exit.code}: ${tail}`, usage: usage() };
      return { output: null, stopReason: "error", error: `${driver.label} stopped without submitting${tail ? `: ${tail}` : ""}`, usage: usage() };
    } catch (e) {
      return { output: null, stopReason: "error", error: (e as Error).message, usage: usage() };
    } finally {
      await bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    name: driver.name,
    runAgent: (req) => opts.sessions.run(() => session(req)),
    async structured<T>(req: StructuredRequest<T>) {
      const r = await this.runAgent({ role: req.role, model: req.model, system: req.system, user: req.user, tools: [], submit: { name: "submit", description: "Submit the answer.", schema: req.schema }, maxTurns: 3 });
      if (r.output === null) throw new ModelError(`${req.role}: ${r.error ?? r.stopReason}`, { usage: r.usage[0] });
      return { output: r.output, usage: r.usage[0]! };
    },
  };
}

/** One provider per CLI, each with its own session limit (`DIFFY_CLI_SESSIONS`, default 1). */
export function createCliProviders(env: NodeJS.ProcessEnv, clis: CliName[]): Providers {
  const sessions = Math.max(1, Number(env.DIFFY_CLI_SESSIONS) || 1);
  const timeoutMs = Number(env.DIFFY_CLI_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  return Object.fromEntries(clis.map((c) => [c, createCliProvider(DRIVERS[c], { sessions: new Semaphore(sessions), timeoutMs })]));
}
