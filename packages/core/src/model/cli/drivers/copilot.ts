import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAvailable, defaultExec, type CliDriver } from "../driver.ts";

/** Not yet proven by the spike (quota): enabled only with DIFFY_COPILOT=1. */
export const copilot: CliDriver = {
  name: "copilot",
  label: "Copilot",
  minVersion: "1.0.125",
  available(exec = defaultExec) {
    // Copilot has no login-status command; a login or quota problem shows up as a failed run.
    return checkAvailable({ name: "copilot", label: "Copilot", minVersion: "1.0.125", cmd: "copilot" }, exec, async () => existsSync(join(homedir(), ".copilot")));
  },
  async invocation(i) {
    const mcpFile = join(i.sessionDir, "mcp.json");
    await writeFile(mcpFile, JSON.stringify({ mcpServers: { diffy: { type: "http", url: i.mcpUrl, tools: ["*"] } } }));
    const cwd = join(i.sessionDir, "run");
    await mkdir(cwd, { recursive: true });
    return {
      cmd: "copilot",
      args: [
        "-p", `${i.systemPrompt}\n\n${i.userPrompt}`,
        "--additional-mcp-config", `@${mcpFile}`,
        "--disable-builtin-mcps",
        "--available-tools", ...i.toolNames.map((t) => `diffy-${t}`),
        "--allow-tool", "diffy",
        "--no-color",
        "--model", i.model,
      ],
      env: {},
      cwd,
    };
  },
  parseUsage: () => null,
};
