import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { runToolSafely, type AgentRequest } from "../provider.ts";

export type Bridge<T> = {
  /** `http://127.0.0.1:<port>/<64 hex chars>`: the only path that answers. */
  url: string;
  /** Every request must carry `Authorization: Bearer <token>`; give it to the CLI outside its argv. */
  token: string;
  /** Resolves when a submit is accepted. */
  submitted: Promise<void>;
  /** Resolves once the agent has made more than `maxTurns + 5` tool calls. */
  overBudget: Promise<void>;
  state(): { output: T | null; toolCalls: number };
  close(): Promise<void>;
};

const SUBMITTED = "Submitted. Stop now.";
const OVER_BUDGET_SLACK = 5;

/**
 * Serve one agent session's tools plus `submit` over MCP (streamable HTTP, stateless) on 127.0.0.1,
 * at a random secret path. Tool calls run through `runToolSafely`; submit is checked by
 * `beforeSubmit` and the schema, and a rejection goes back as `ERROR: …` so the agent can retry.
 */
export async function startBridge<T>(req: Pick<AgentRequest<T>, "tools" | "submit" | "beforeSubmit" | "maxTurns">): Promise<Bridge<T>> {
  const path = `/${randomBytes(32).toString("hex")}`;
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (header: string | undefined) => {
    const got = Buffer.from(header ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  let output: T | null = null;
  let toolCalls = 0;
  let markSubmitted!: () => void;
  let markOverBudget!: () => void;
  const submitted = new Promise<void>((r) => (markSubmitted = r));
  const overBudget = new Promise<void>((r) => (markOverBudget = r));

  const toolList = [
    ...req.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input, { io: "input" }) })),
    { name: req.submit.name, description: req.submit.description, inputSchema: z.toJSONSchema(req.submit.schema, { io: "input" }) },
  ];

  async function call(name: string, args: unknown): Promise<string> {
    toolCalls += 1;
    if (toolCalls > req.maxTurns + OVER_BUDGET_SLACK) markOverBudget();
    if (name === req.submit.name) {
      if (output !== null) return SUBMITTED;
      const objection = req.beforeSubmit?.() ?? null;
      if (objection) return `ERROR: ${objection}`;
      const parsed = req.submit.schema.safeParse(args);
      if (!parsed.success) return `ERROR: ${z.prettifyError(parsed.error)}`;
      output = parsed.data;
      markSubmitted();
      return SUBMITTED;
    }
    if (toolCalls > req.maxTurns) return "ERROR: turn budget exhausted, call submit now";
    return runToolSafely(req.tools, name, args);
  }

  function mcpServer(): Server {
    const s = new Server({ name: "diffy", version: "1.0.0" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList as any }));
    s.setRequestHandler(CallToolRequestSchema, async (r) => {
      const text = await call(r.params.name, r.params.arguments ?? {});
      return { content: [{ type: "text", text }], ...(text.startsWith("ERROR:") ? { isError: true } : {}) };
    });
    return s;
  }

  const server = http.createServer(async (httpReq, res) => {
    if (httpReq.url !== path) {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(httpReq.headers.authorization)) {
      res.writeHead(401).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of httpReq) body += chunk;
      const s = mcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void s.close();
      });
      await s.connect(transport);
      await transport.handleRequest(httpReq, res, body ? JSON.parse(body) : undefined);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}${path}`,
    token,
    submitted,
    overBudget,
    state: () => ({ output, toolCalls }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
