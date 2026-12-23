// Test helper: a fake CLI agent. Connects to the MCP URL in argv[2] and follows AGENT_SCRIPT (JSON):
// { calls: [{ name, args }], sleepMs?, exitCode?, stderr?, mark? }. `mark` is a file it appends start/end times to.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const script = JSON.parse(process.env.AGENT_SCRIPT ?? "{}");
// envFile: record which of these variables the agent can see.
if (script.envFile) writeFileSync(script.envFile, JSON.stringify(Object.fromEntries(["PATH", "HOME", "OPENAI_API_KEY", "GITHUB_TOKEN", "DIFFY_SECRET"].map((k) => [k, process.env[k] ?? null]))));
// orphanPidFile: leave a grandchild in its own session holding our stdout/stderr open.
if (script.orphanPidFile) {
  const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
  writeFileSync(script.orphanPidFile, String(g.pid));
  g.unref();
}
if (script.mark) appendFileSync(script.mark, `start ${Date.now()}\n`);
const client = new Client({ name: "test-agent", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(process.argv[2]), { requestInit: { headers: { Authorization: `Bearer ${process.env.DIFFY_MCP_TOKEN}` } } }));
for (const c of script.calls ?? []) await client.callTool({ name: c.name, arguments: c.args ?? {} });
await client.close();
process.stdout.write(JSON.stringify({ usage: { input_tokens: 5, output_tokens: 2 } }) + "\n");
if (script.stderr) process.stderr.write(script.stderr + "\n");
if (script.sleepMs) await new Promise((r) => setTimeout(r, script.sleepMs));
if (script.mark) appendFileSync(script.mark, `end ${Date.now()}\n`);
process.exit(script.exitCode ?? 0);
