import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tomlString, versionAtLeast, type Exec } from "../driver.ts";
import { DRIVERS, enabledClis } from "./index.ts";

const input = () => ({
  model: "m-1",
  systemPrompt: 'Be "strict".\nSecond line \\ end',
  userPrompt: "Review this.",
  mcpUrl: "http://127.0.0.1:4000/abc",
  mcpToken: "tok-secret",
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
  assert.equal(readFileSync(a[a.indexOf("--append-system-prompt-file") + 1]!, "utf8"), i.systemPrompt);
  assert.equal(inv.stdin, i.userPrompt);
  const mcp = JSON.parse(readFileSync(a[a.indexOf("--mcp-config") + 1]!, "utf8"));
  assert.equal(mcp.mcpServers.diffy.url, i.mcpUrl);
  assert.equal(mcp.mcpServers.diffy.headers.Authorization, "Bearer tok-secret");
  assert.ok(inv.cwd.startsWith(i.sessionDir));
});

test("tomlString escapes quotes, backslashes and newlines", () => {
  assert.equal(tomlString('Be "strict".\nSecond line \\ end'), '"Be \\"strict\\".\\nSecond line \\\\ end"');
});

test("codex disables its shell and other built-ins but keeps the tool host", async () => {
  const i = input();
  const inv = await DRIVERS.codex.invocation(i);
  const a = inv.args.join(" ");
  for (const f of ["shell_tool", "unified_exec", "apps", "plugins", "browser_use", "computer_use"]) assert.ok(a.includes(`--disable ${f}`), f);
  assert.ok(!a.includes("code_mode_host"));
  assert.ok(a.includes("-s read-only"));
  assert.ok(a.includes("--ignore-user-config"));
  assert.ok(inv.args.includes('approval_policy="never"'));
  assert.ok(inv.args.includes('mcp_servers.diffy.default_tools_approval_mode="approve"'));
  assert.ok(inv.args.includes('mcp_servers.diffy.bearer_token_env_var="DIFFY_MCP_TOKEN"'));
  assert.equal(inv.env.DIFFY_MCP_TOKEN, "tok-secret");
  assert.equal(inv.args.at(-1), "-");
  assert.ok(inv.stdin!.includes(i.systemPrompt) && inv.stdin!.includes(i.userPrompt));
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
  assert.equal(mcp.mcpServers.diffy.headers.Authorization, "Bearer tok-secret");
  assert.equal(readFileSync(inv.args[inv.args.indexOf("--prompt-file") + 1]!, "utf8"), `${i.systemPrompt}\n\n${i.userPrompt}`);
  assert.ok(inv.args.includes("in-process"));
  assert.equal(inv.args[inv.args.indexOf("--model") + 1], "m-1");
});

test("no driver puts a prompt or the MCP token on the command line", async () => {
  for (const d of Object.values(DRIVERS)) {
    const i = input();
    const argv = (await d.invocation(i)).args.join("\n");
    assert.ok(!argv.includes(i.userPrompt), `${d.name}: user prompt in argv`);
    assert.ok(!argv.includes("Second line"), `${d.name}: system prompt in argv`);
    assert.ok(!argv.includes(i.mcpToken), `${d.name}: token in argv`);
  }
});

test("a Devin newer than the tested release is unavailable: its tool list is unverified", async () => {
  const exec: Exec = async (_c, args) => (args[0] === "--version" ? { code: 0, stdout: "devin 3000.18.2 (abc)", stderr: "" } : { code: 0, stdout: "Logged in", stderr: "" });
  const a = await DRIVERS.devin.available(exec);
  assert.equal(a.loggedIn, false);
  assert.match(a.reason ?? "", /newer than the tested 3000\.17/);
  const ok: Exec = async (_c, args) => (args[0] === "--version" ? { code: 0, stdout: "devin 3000.17.20 (abc)", stderr: "" } : { code: 0, stdout: "Logged in", stderr: "" });
  assert.equal((await DRIVERS.devin.available(ok)).loggedIn, true);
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

test("the reason a CLI gives on stdout for a failure is found", () => {
  const codex = '{"type":"turn.started"}\n{"type":"error","message":"usage limit"}\n{"type":"turn.failed","error":{"message":"usage limit"}}\n';
  assert.equal(DRIVERS.codex.parseError!(codex), "usage limit");
  assert.equal(DRIVERS.codex.parseError!('{"type":"turn.completed","usage":{}}'), null);
  assert.equal(DRIVERS["claude-code"].parseError!('{"type":"result","is_error":true,"result":"no such model"}'), "no such model");
  assert.equal(DRIVERS["claude-code"].parseError!('{"type":"result","is_error":false,"result":"done"}'), null);
  assert.equal(DRIVERS["claude-code"].parseError!("not json"), null);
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
