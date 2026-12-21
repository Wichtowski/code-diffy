// Test helper: a fake CLI agent. Connects to the MCP URL in argv[2] and follows AGENT_SCRIPT (JSON):
// { calls: [{ name, args }], sleepMs?, exitCode?, stderr?, mark? }. `mark` is a file it appends start/end times to.
import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const script = JSON.parse(process.env.AGENT_SCRIPT ?? "{}");
if (script.mark) appendFileSync(script.mark, `start ${Date.now()}\n`);
const client = new Client({ name: "test-agent", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(process.argv[2])));
for (const c of script.calls ?? []) await client.callTool({ name: c.name, arguments: c.args ?? {} });
await client.close();
process.stdout.write(JSON.stringify({ usage: { input_tokens: 5, output_tokens: 2 } }) + "\n");
if (script.stderr) process.stderr.write(script.stderr + "\n");
if (script.sleepMs) await new Promise((r) => setTimeout(r, script.sleepMs));
if (script.mark) appendFileSync(script.mark, `end ${Date.now()}\n`);
process.exit(script.exitCode ?? 0);
