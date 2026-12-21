import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { AgentTool } from "../provider.ts";
import { startBridge } from "./bridge.ts";

const echo: AgentTool = { name: "echo", description: "Echo text.", input: z.object({ text: z.string() }), run: async ({ text }) => text };
const submit = { name: "submit", description: "Submit.", schema: z.object({ answer: z.string() }) };

async function connect(url: string, token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const text = (r: any) => r.content[0].text as string;

test("lists the request's tools plus submit and runs them", async () => {
  const b = await startBridge({ tools: [echo], submit, maxTurns: 10 });
  const c = await connect(b.url, b.token);
  assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ["echo", "submit"]);
  assert.equal(text(await c.callTool({ name: "echo", arguments: { text: "hi" } })), "hi");
  const bad: any = await c.callTool({ name: "echo", arguments: {} });
  assert.match(text(bad), /^ERROR: invalid input/);
  assert.equal(bad.isError, true);
  await c.close();
  await b.close();
});

test("a rejected submit returns ERROR and the agent may submit again", async () => {
  let objections = 1;
  const b = await startBridge({ tools: [echo], submit, maxTurns: 10, beforeSubmit: () => (objections-- > 0 ? "read a file first" : null) });
  const c = await connect(b.url, b.token);
  assert.equal(text(await c.callTool({ name: "submit", arguments: { answer: "x" } })), "ERROR: read a file first");
  assert.match(text(await c.callTool({ name: "submit", arguments: { answer: 1 } })), /^ERROR:/);
  assert.equal(text(await c.callTool({ name: "submit", arguments: { answer: "x" } })), "Submitted. Stop now.");
  await b.submitted;
  assert.deepEqual(b.state().output, { answer: "x" });
  assert.equal(text(await c.callTool({ name: "submit", arguments: { answer: "later" } })), "Submitted. Stop now.");
  assert.deepEqual(b.state().output, { answer: "x" });
  await c.close();
  await b.close();
});

test("after maxTurns tool calls only submit works, and far past it the bridge reports over budget", async () => {
  const b = await startBridge({ tools: [echo], submit, maxTurns: 2 });
  const c = await connect(b.url, b.token);
  await c.callTool({ name: "echo", arguments: { text: "1" } });
  await c.callTool({ name: "echo", arguments: { text: "2" } });
  assert.equal(text(await c.callTool({ name: "echo", arguments: { text: "3" } })), "ERROR: turn budget exhausted, call submit now");
  let over = false;
  b.overBudget.then(() => (over = true));
  for (let n = 0; n < 5; n++) await c.callTool({ name: "echo", arguments: { text: "x" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(over, true);
  assert.equal(b.state().toolCalls, 8);
  await c.close();
  await b.close();
});

test("only the secret path answers, and nothing answers after close", async () => {
  const b = await startBridge({ tools: [echo], submit, maxTurns: 10 });
  const u = new URL(b.url);
  assert.match(u.pathname, /^\/[0-9a-f]{64}$/);
  assert.equal(u.hostname, "127.0.0.1");
  const auth = { Authorization: `Bearer ${b.token}` };
  const wrong = await fetch(`${u.origin}/${"0".repeat(64)}`, { method: "POST", body: "{}", headers: auth });
  assert.equal(wrong.status, 404);
  const noToken = await fetch(b.url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(noToken.status, 401);
  const badToken = await fetch(b.url, { method: "POST", body: "{}", headers: { Authorization: "Bearer nope" } });
  assert.equal(badToken.status, 401);
  await b.close();
  await assert.rejects(fetch(b.url, { method: "POST", body: "{}" }));
});
