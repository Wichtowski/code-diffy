import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAvailable, defaultExec, writePrivate, type CliDriver } from "../driver.ts";

/** Every built-in tool seen in the spike; disabled and denied. */
const BUILTINS = [
  "read", "write", "edit", "exec", "grep", "glob", "webfetch", "websearch", "todo", "ask_user", "skill", "subagent", "multi_edit",
  "apply_patch", "ls", "view_image", "add_workspace_directory", "ask_user_question", "browser_preview", "close_browser_preview",
  "find_file_by_name", "get_output", "kill_shell", "notebook_edit", "notebook_read", "read_page_content", "request_scope",
  "todo_write", "web_search", "write_to_process", "mcp_read_resource",
];

export const devin: CliDriver = {
  name: "devin",
  label: "Devin",
  minVersion: "3000.17.16",
  available(exec = defaultExec) {
    // Devin has no deny-by-default switch (a "*" deny does not block its built-ins), so isolation
    // rests on the BUILTINS list: a newer release may add tools, and is not used until re-tested.
    return checkAvailable({ name: "devin", label: "Devin", minVersion: "3000.17.16", maxTested: "3000.17", cmd: "devin" }, exec, async (x) => (await x("devin", ["auth", "status"])).code === 0);
  },
  async invocation(i) {
    // Devin ignores per-run MCP config and loads the user's (and other tools') MCP servers, so it
    // runs with its own HOME and config dir; credentials stay in the real data dir.
    const home = join(i.sessionDir, "home");
    const config = join(home, ".config");
    await mkdir(join(config, "devin"), { recursive: true });
    await writePrivate(
      join(config, "devin/config.json"),
      JSON.stringify({ version: 1, respect_workspace_trust: false, subagents_enabled: false, disabled_tools: BUILTINS, permissions: { allow: ["mcp__diffy__*"], deny: BUILTINS } }),
    );
    await writePrivate(join(config, "devin/mcp_config.json"), JSON.stringify({ mcpServers: { diffy: { transport: "http", url: i.mcpUrl, headers: { Authorization: `Bearer ${i.mcpToken}` } } } }));
    const promptFile = join(i.sessionDir, "prompt.txt");
    await writePrivate(promptFile, `${i.systemPrompt}\n\n${i.userPrompt}`);
    const cwd = join(i.sessionDir, "run");
    await mkdir(cwd, { recursive: true });
    return {
      cmd: "devin",
      args: [
        "--process-model", "in-process", "--respect-workspace-trust", "false", "--permission-mode", "normal",
        "--model", i.model,
        "-p", "--prompt-file", promptFile,
      ],
      env: { HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: process.env.XDG_DATA_HOME || join(homedir(), ".local/share") },
      cwd,
    };
  },
  parseUsage: () => null,
};
