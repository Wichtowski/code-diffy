import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ModelError, type AgentRequest, type AgentTool } from "../provider.ts";
import type { CliDriver } from "./driver.ts";
import { createCliProvider } from "./provider.ts";
import { Semaphore } from "./semaphore.ts";

const AGENT = fileURLToPath(new URL("./test-agent.mjs", import.meta.url));
const sessions: string[] = [];

function driver(script: object): CliDriver {
  return {
    name: "codex",
    label: "Test CLI",
    minVersion: "0.0.0",
    available: async () => ({ name: "codex", installed: true, loggedIn: true, version: "1.0.0" }),
    async invocation(i) {
      sessions.push(i.sessionDir);
      const cwd = join(i.sessionDir, "run");
      await mkdir(cwd, { recursive: true });
      return { cmd: process.execPath, args: [AGENT, i.mcpUrl], env: { AGENT_SCRIPT: JSON.stringify(script), DIFFY_MCP_TOKEN: i.mcpToken }, cwd };
    },
    parseUsage(stdout) {
      const u = JSON.parse(stdout.trim().split("\n")[0]!).usage;
      return { inputTokens: u.input_tokens, cachedInputTokens: 0, outputTokens: u.output_tokens };
    },
  };
}

const echo: AgentTool = { name: "echo", description: "Echo.", input: z.object({ text: z.string() }), run: async ({ text }) => text };
const req: AgentRequest<{ answer: string }> = {
  role: "workerSmall",
  model: { provider: "codex", model: "gpt-6-luna" },
  system: [{ text: "You review code." }],
  user: "Go.",
  tools: [echo],
  submit: { name: "submit", description: "Submit.", schema: z.object({ answer: z.string() }) },
  maxTurns: 10,
};
const opts = (o: Partial<{ timeoutMs: number; graceMs: number }> = {}) => ({ sessions: new Semaphore(1), timeoutMs: 20_000, graceMs: 5_000, ...o });

test("a submitted answer comes back with subscription usage, and the session dir is removed", async () => {
  const p = createCliProvider(driver({ calls: [{ name: "echo", args: { text: "a" } }, { name: "submit", args: { answer: "x" } }] }), opts());
  const r = await p.runAgent(req);
  assert.equal(r.stopReason, "submitted");
  assert.deepEqual(r.output, { answer: "x" });
  assert.equal(r.usage.length, 1);
  assert.deepEqual(
    { provider: r.usage[0]!.provider, model: r.usage[0]!.model, billing: r.usage[0]!.billing, costUsd: r.usage[0]!.costUsd, inputTokens: r.usage[0]!.inputTokens },
    { provider: "codex", model: "gpt-6-luna", billing: "subscription", costUsd: 0, inputTokens: 5 },
  );
  assert.equal(existsSync(sessions.at(-1)!), false);
});

test("an agent that submits and keeps running is killed after the grace period", async () => {
  const t = Date.now();
  const r = await createCliProvider(driver({ calls: [{ name: "submit", args: { answer: "x" } }], sleepMs: 60_000 }), opts({ graceMs: 200 })).runAgent(req);
  assert.equal(r.stopReason, "submitted");
  assert.ok(Date.now() - t < 5_000, `took ${Date.now() - t} ms`);
});

test("an agent that never submits or exits is killed at the timeout", async () => {
  const t = Date.now();
  const r = await createCliProvider(driver({ calls: [], sleepMs: 60_000 }), opts({ timeoutMs: 1_500 })).runAgent(req);
  assert.equal(r.stopReason, "max_turns");
  assert.ok(Date.now() - t < 6_000, `took ${Date.now() - t} ms`);
  assert.equal(existsSync(sessions.at(-1)!), false);
});

test("a CLI that exits with an error reports its exit code and stderr", async () => {
  const r = await createCliProvider(driver({ calls: [], exitCode: 3, stderr: "not logged in" }), opts()).runAgent(req);
  assert.equal(r.stopReason, "error");
  assert.match(r.error ?? "", /exited 3/);
  assert.match(r.error ?? "", /not logged in/);
});

test("a CLI that exits cleanly without submitting is an error", async () => {
  const r = await createCliProvider(driver({ calls: [] }), opts()).runAgent(req);
  assert.equal(r.stopReason, "error");
  assert.match(r.error ?? "", /stopped without submitting/);
});

test("sessions of one CLI never overlap", async () => {
  const mark = join(mkdtempSync(join(tmpdir(), "diffy-sem-")), "marks");
  const p = createCliProvider(driver({ calls: [{ name: "submit", args: { answer: "x" } }], sleepMs: 300, mark }), { sessions: new Semaphore(1), timeoutMs: 20_000, graceMs: 5_000 });
  await Promise.all([p.runAgent(req), p.runAgent(req)]);
  const lines = readFileSync(mark, "utf8").trim().split("\n").map((l) => l.split(" ")[0]);
  assert.deepEqual(lines, ["start", "end", "start", "end"]);
});

test("structured returns the submitted object, and throws ModelError when nothing is submitted", async () => {
  const schema = z.object({ answer: z.string() });
  const ok = await createCliProvider(driver({ calls: [{ name: "submit", args: { answer: "y" } }] }), opts()).structured({ role: "brief", model: req.model, system: [], user: "u", schema });
  assert.deepEqual(ok.output, { answer: "y" });
  await assert.rejects(createCliProvider(driver({ calls: [] }), opts()).structured({ role: "brief", model: req.model, system: [], user: "u", schema }), ModelError);
});

test("the CLI gets a minimal environment: no API keys, tokens or Diffy settings", async () => {
  const envFile = join(mkdtempSync(join(tmpdir(), "diffy-env-")), "env.json");
  Object.assign(process.env, { OPENAI_API_KEY: "sk-test", GITHUB_TOKEN: "ghp-test", DIFFY_SECRET: "x" });
  try {
    await createCliProvider(driver({ calls: [{ name: "submit", args: { answer: "x" } }], envFile }), opts()).runAgent(req);
  } finally {
    for (const k of ["OPENAI_API_KEY", "GITHUB_TOKEN", "DIFFY_SECRET"]) delete process.env[k];
  }
  const seen = JSON.parse(readFileSync(envFile, "utf8"));
  assert.equal(seen.OPENAI_API_KEY, null);
  assert.equal(seen.GITHUB_TOKEN, null);
  assert.equal(seen.DIFFY_SECRET, null);
  assert.equal(seen.PATH, process.env.PATH);
});

test("an error carries a capped stderr tail with the bridge URL and token removed", async () => {
  let leaked = "";
  const d = driver({ calls: [], exitCode: 2 });
  const inner = d.invocation.bind(d);
  d.invocation = async (i) => {
    leaked = i.mcpUrl;
    const inv = await inner(i);
    inv.env.AGENT_SCRIPT = JSON.stringify({ calls: [], exitCode: 2, stderr: `failed at ${i.mcpUrl} token ${i.mcpToken} ${"x".repeat(5000)}` });
    return inv;
  };
  const r = await createCliProvider(d, opts()).runAgent(req);
  assert.equal(r.stopReason, "error");
  assert.ok(!r.error!.includes(leaked), "bridge URL leaked");
  assert.ok(!r.error!.includes(new URL(leaked).pathname.slice(1)), "bridge path leaked");
  assert.ok(r.error!.length <= 1200, `error is ${r.error!.length} chars`);
});

test("a session ends even when a grandchild keeps the CLI's output pipes open", async () => {
  const orphanPidFile = join(mkdtempSync(join(tmpdir(), "diffy-orphan-")), "pid");
  const t = Date.now();
  try {
    const r = await createCliProvider(driver({ calls: [], orphanPidFile }), opts()).runAgent(req);
    assert.equal(r.stopReason, "error");
    assert.ok(Date.now() - t < 8_000, `took ${Date.now() - t} ms`);
  } finally {
    try {
      process.kill(Number(readFileSync(orphanPidFile, "utf8")), "SIGKILL");
    } catch {}
  }
});

test("structured tells the CLI model to answer through the submit tool, never as text", async () => {
  let system = "";
  const d = driver({ calls: [{ name: "submit", args: { answer: "y" } }] });
  const inner = d.invocation.bind(d);
  d.invocation = async (i) => {
    system = i.systemPrompt;
    return inner(i);
  };
  await createCliProvider(d, opts()).structured({ role: "orchestrator", model: req.model, system: [{ text: "You plan reviews." }], user: "u", schema: z.object({ answer: z.string() }) });
  assert.match(system, /^You plan reviews\./);
  assert.match(system, /call(ing)? the `submit` tool/i);
  assert.match(system, /not .*as text/i);
});

test("a CLI that exits without reading a large prompt on stdin is an error, not a crash", async () => {
  const d: CliDriver = {
    ...driver({}),
    async invocation(i) {
      const cwd = join(i.sessionDir, "run");
      await mkdir(cwd, { recursive: true });
      return { cmd: process.execPath, args: ["-e", "process.exit(4)"], env: {}, cwd, stdin: "x".repeat(4 * 1024 * 1024) };
    },
    parseUsage: () => null,
  };
  const r = await createCliProvider(d, opts()).runAgent(req);
  assert.equal(r.stopReason, "error");
  assert.match(r.error ?? "", /exited 4/);
});

test("a usage limit is remembered: later sessions fail at once without starting the CLI", async () => {
  for (const message of ["You\u2019ve hit your usage limit. Try again at 2:38 PM.", "You've hit your session limit \u00b7 resets 3:45pm", "You've hit your Opus limit \u00b7 resets 3:45pm"]) {
    const p = createCliProvider(driver({ stderr: message, exitCode: 1 }), opts());
    assert.equal(p.outOfQuota!(), null);
    await p.runAgent(req);
    assert.equal(p.outOfQuota!(), message);
    const started = sessions.length;
    const again = await p.runAgent(req);
    assert.equal(sessions.length, started);
    assert.equal(again.error, `Test CLI: ${message}`);
  }
  const other = createCliProvider(driver({ stderr: "context limit exceeded", exitCode: 1 }), opts());
  await other.runAgent(req);
  assert.equal(other.outOfQuota!(), null);
});
