import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAvailable, defaultExec, writePrivate, type CliDriver } from "../driver.ts";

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
    await writePrivate(mcpFile, JSON.stringify({ mcpServers: { diffy: { type: "http", url: i.mcpUrl, headers: { Authorization: `Bearer ${i.mcpToken}` }, tools: ["*"] } } }));
    const cwd = join(i.sessionDir, "run");
    await mkdir(cwd, { recursive: true });
    return {
      cmd: "copilot",
      args: [
        "--additional-mcp-config", `@${mcpFile}`,
        "--disable-builtin-mcps",
        "--available-tools", ...i.toolNames.map((t) => `diffy-${t}`),
        "--allow-tool", "diffy",
        "--no-color",
        "--model", i.model,
      ],
      env: {},
      cwd,
      // Piped stdin is the prompt in non-interactive mode (unverified: see the spec's spike results).
      stdin: `${i.systemPrompt}\n\n${i.userPrompt}`,
    };
  },
  parseUsage: () => null,
};
