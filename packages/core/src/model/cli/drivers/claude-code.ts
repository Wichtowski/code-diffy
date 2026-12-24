import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkAvailable, defaultExec, writePrivate, type CliDriver } from "../driver.ts";

export const claudeCode: CliDriver = {
  name: "claude-code",
  label: "Claude Code",
  minVersion: "2.1.346",
  available(exec = defaultExec) {
    return checkAvailable({ name: "claude-code", label: "Claude Code", minVersion: "2.1.346", cmd: "claude" }, exec, async (x) => {
      const r = await x("claude", ["auth", "status"]);
      try {
        return r.code === 0 && JSON.parse(r.stdout).loggedIn === true;
      } catch {
        return false;
      }
    });
  },
  async invocation(i) {
    const mcpFile = join(i.sessionDir, "mcp.json");
    await writePrivate(mcpFile, JSON.stringify({ mcpServers: { diffy: { type: "http", url: i.mcpUrl, headers: { Authorization: `Bearer ${i.mcpToken}` } } } }));
    const systemFile = join(i.sessionDir, "system.txt");
    await writePrivate(systemFile, i.systemPrompt);
    const cwd = join(i.sessionDir, "run");
    await mkdir(cwd, { recursive: true });
    return {
      cmd: "claude",
      args: [
        "-p",
        "--strict-mcp-config", "--mcp-config", mcpFile,
        "--tools", "",
        "--allowedTools", i.toolNames.map((t) => `mcp__diffy__${t}`).join(","),
        "--append-system-prompt-file", systemFile,
        "--setting-sources", "",
        "--output-format", "json",
        "--model", i.model,
      ],
      env: {},
      cwd,
      // Prompts go through stdin and files: argv is visible to other users and capped at 128 KB per argument.
      stdin: i.userPrompt,
    };
  },
  parseUsage(stdout) {
    try {
      const u = JSON.parse(stdout.trim().split("\n").at(-1) ?? "").usage;
      if (!u) return null;
      const cached = u.cache_read_input_tokens ?? 0;
      return { inputTokens: (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0), cachedInputTokens: cached, outputTokens: u.output_tokens ?? 0 };
    } catch {
      return null;
    }
  },
  parseError(stdout) {
    try {
      const r = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
      return r.is_error && typeof r.result === "string" ? r.result : null;
    } catch {
      return null;
    }
  },
};
