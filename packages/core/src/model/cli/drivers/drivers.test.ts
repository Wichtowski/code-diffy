import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { versionAtLeast, type Exec } from "../driver.ts";
import { DRIVERS, enabledClis } from "./index.ts";

const input = () => ({
  model: "m-1",
  systemPrompt: 'Be "strict".\nSecond line \\ end',
  userPrompt: "Review this.",
  mcpUrl: "http://127.0.0.1:4000/abc",
  toolNames: ["read_file", "submit"],
  sessionDir: mkdtempSync(join(tmpdir(), "diffy-driver-test-")),
});

test("versionAtLeast compares dotted versions numerically", () => {
  assert.equal(versionAtLeast("2.1.346", "2.1.346"), true);
  assert.equal(versionAtLeast("3000.17.16", "3000.16.1"), true);
  assert.equal(versionAtLeast("0.177.3", "0.177.4"), false);
  assert.equal(versionAtLeast("1.0.125", "1.0.125"), true);
});

test("claude-code runs with no built-in tools, only the diffy MCP tools, and no user settings", async () => {
  const i = input();
  const inv = await DRIVERS["claude-code"].invocation(i);
  assert.equal(inv.cmd, "claude");
  const a = inv.args;
  assert.equal(a[a.indexOf("--tools") + 1], "");
  assert.equal(a[a.indexOf("--setting-sources") + 1], "");
  assert.ok(a.includes("--strict-mcp-config"));
  assert.equal(a[a.indexOf("--allowedTools") + 1], "mcp__diffy__read_file,mcp__diffy__submit");
  assert.equal(a[a.indexOf("--append-system-prompt") + 1], i.systemPrompt);
  const mcp = JSON.parse(readFileSync(a[a.indexOf("--mcp-config") + 1]!, "utf8"));
  assert.equal(mcp.mcpServers.diffy.url, i.mcpUrl);
  assert.ok(inv.cwd.startsWith(i.sessionDir));
});

test("codex disables its shell and other built-ins but keeps the tool host, and quotes the system prompt as TOML", async () => {
  const i = input();
  const inv = await DRIVERS.codex.invocation(i);
  const a = inv.args.join(" ");
  for (const f of ["shell_tool", "unified_exec", "apps", "plugins", "browser_use", "computer_use"]) assert.ok(a.includes(`--disable ${f}`), f);
  assert.ok(!a.includes("code_mode_host"));
  assert.ok(a.includes("-s read-only"));
  assert.ok(a.includes("--ignore-user-config"));
  assert.ok(inv.args.includes('approval_policy="never"'));
  assert.ok(inv.args.includes('mcp_servers.diffy.default_tools_approval_mode="approve"'));
  const dev = inv.args.find((x) => x.startsWith("developer_instructions="))!;
  assert.equal(dev, 'developer_instructions="Be \\"strict\\".\\nSecond line \\\\ end"');
  assert.equal(inv.args.at(-1), i.userPrompt);
  assert.equal(inv.stdin, "");
});

test("devin gets its own HOME with every built-in disabled and only the diffy MCP server", async () => {
  const i = input();
  const inv = await DRIVERS.devin.invocation(i);
  assert.ok(inv.env.HOME!.startsWith(i.sessionDir));
  assert.equal(inv.env.XDG_CONFIG_HOME, join(inv.env.HOME!, ".config"));
  const cfg = JSON.parse(readFileSync(join(inv.env.XDG_CONFIG_HOME!, "devin/config.json"), "utf8"));
  for (const t of ["read", "exec", "write", "webfetch", "web_search", "edit"]) assert.ok(cfg.disabled_tools.includes(t), t);
  assert.deepEqual(cfg.permissions.allow, ["mcp__diffy__*"]);
  const mcp = JSON.parse(readFileSync(join(inv.env.XDG_CONFIG_HOME!, "devin/mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers), ["diffy"]);
  assert.equal(mcp.mcpServers.diffy.url, i.mcpUrl);
  assert.ok(inv.args.includes("in-process"));
  assert.equal(inv.args[inv.args.indexOf("--model") + 1], "m-1");
});

test("copilot turns off its built-in MCP servers and exposes only diffy tools", async () => {
  const inv = await DRIVERS.copilot.invocation(input());
  assert.ok(inv.args.includes("--disable-builtin-mcps"));
  assert.ok(inv.args.includes("diffy-submit"));
  assert.ok(inv.args.includes("diffy-read_file"));
});

test("usage is read from claude's JSON result and codex's turn events", () => {
  const claude = '{"type": "result", "usage": {"input_tokens": 8, "cache_creation_input_tokens": 5563, "cache_read_input_tokens": 14673, "output_tokens": 1087}, "result": "ok"}';
  assert.deepEqual(DRIVERS["claude-code"].parseUsage(claude), { inputTokens: 20244, cachedInputTokens: 14673, outputTokens: 1087 });
  const codex = '{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":53238,"cached_input_tokens":50872,"cache_write_input_tokens":0,"output_tokens":275,"reasoning_output_tokens":0}}\n';
  assert.deepEqual(DRIVERS.codex.parseUsage(codex), { inputTokens: 53238, cachedInputTokens: 50872, outputTokens: 275 });
  assert.equal(DRIVERS.devin.parseUsage("anything"), null);
  assert.equal(DRIVERS["claude-code"].parseUsage("not json"), null);
});

test("a CLI below its tested minimum version is reported unavailable", async () => {
  const exec: Exec = async (_cmd, args) => (args[0] === "--version" ? { code: 0, stdout: "0.1.0 (Claude Code)", stderr: "" } : { code: 0, stdout: '{"loggedIn": true}', stderr: "" });
  const a = await DRIVERS["claude-code"].available(exec);
  assert.equal(a.installed, true);
  assert.equal(a.loggedIn, false);
  assert.match(a.reason ?? "", /2\.1\.346/);
});

test("a logged-in CLI at the minimum version is available; a missing one is not installed", async () => {
  const ok: Exec = async (_cmd, args) => (args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.177.4", stderr: "" } : { code: 0, stdout: "Logged in using ChatGPT", stderr: "" });
  const a = await DRIVERS.codex.available(ok);
  assert.deepEqual([a.installed, a.loggedIn, a.version], [true, true, "0.177.4"]);
  const missing: Exec = async () => ({ code: 127, stdout: "", stderr: "not found" });
  assert.equal((await DRIVERS.codex.available(missing)).installed, false);
});

test("copilot is off unless DIFFY_COPILOT=1", () => {
  assert.deepEqual(enabledClis({}), ["claude-code", "codex", "devin"]);
  assert.deepEqual(enabledClis({ DIFFY_COPILOT: "1" }), ["claude-code", "codex", "copilot", "devin"]);
});
