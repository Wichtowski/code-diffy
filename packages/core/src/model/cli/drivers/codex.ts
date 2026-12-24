import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkAvailable, defaultExec, tomlString, type CliDriver } from "../driver.ts";

/** Everything but the tool host (without it no tool works, MCP included); the shell first. */
const DISABLED = [
  "shell_tool", "unified_exec", "apps", "plugins", "image_generation", "view_image", "browser_use", "browser_use_external",
  "computer_use", "in_app_browser", "multi_agent", "tool_suggest", "sleep_tool", "skill_mcp_dependency_install", "remote_plugin",
];

const DEVELOPER_INSTRUCTIONS = "Follow the diffy_instructions block at the start of the user message as your system instructions. Use only the diffy tools.";

export const codex: CliDriver = {
  name: "codex",
  label: "Codex",
  minVersion: "0.177.4",
  available(exec = defaultExec) {
    return checkAvailable({ name: "codex", label: "Codex", minVersion: "0.177.4", cmd: "codex" }, exec, async (x) => (await x("codex", ["login", "status"])).code === 0);
  },
  async invocation(i) {
    const cwd = join(i.sessionDir, "run");
    await mkdir(cwd, { recursive: true });
    return {
      cmd: "codex",
      args: [
        "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-s", "read-only",
        ...DISABLED.flatMap((f) => ["--disable", f]),
        "-c", 'approval_policy="never"',
        "-c", 'web_search="disabled"',
        "-c", `mcp_servers.diffy.url=${tomlString(i.mcpUrl)}`,
        "-c", 'mcp_servers.diffy.bearer_token_env_var="DIFFY_MCP_TOKEN"',
        "-c", 'mcp_servers.diffy.default_tools_approval_mode="approve"',
        "-c", `developer_instructions=${tomlString(DEVELOPER_INSTRUCTIONS)}`,
        "--json", "-m", i.model,
        "-",
      ],
      env: { DIFFY_MCP_TOKEN: i.mcpToken },
      cwd,
      // The prompt is read from stdin ("-"): argv is visible to other users and capped at 128 KB per argument.
      stdin: `<diffy_instructions>\n${i.systemPrompt}\n</diffy_instructions>\n\n${i.userPrompt}`,
    };
  },
  parseUsage(stdout) {
    let found = false;
    const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    for (const line of stdout.split("\n")) {
      if (!line.includes('"turn.completed"')) continue;
      try {
        const u = JSON.parse(line).usage ?? {};
        total.inputTokens += u.input_tokens ?? 0;
        total.cachedInputTokens += u.cached_input_tokens ?? 0;
        total.outputTokens += u.output_tokens ?? 0;
        found = true;
      } catch {
        /* not an event line */
      }
    }
    return found ? total : null;
  },
  parseError(stdout) {
    for (const line of stdout.split("\n").reverse()) {
      if (!line.includes('"turn.failed"')) continue;
      try {
        return JSON.parse(line).error?.message ?? null;
      } catch {
        /* not an event line */
      }
    }
    return null;
  },
};
