import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { loadConfig, type Store, type Usage } from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createDashboardHandler } from "./index.ts";

const cli: Usage = { provider: "codex", model: "test", role: "orchestrator", inputTokens: 1, cachedInputTokens: 0, outputTokens: 2, costUsd: 0, billing: "subscription" };
const api: Usage = { ...cli, provider: "openai", billing: "api", costUsd: 0.25 };

async function dashboard(t: TestContext, store: Store) {
  const handler = createDashboardHandler({ store, config: loadConfig({}).config, workdir: "." });
  const server = createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`);
    const body = await res.text();
    assert.equal(res.status, 200, body);
    return body;
  };
}

async function record(store: Store, projectId: string, prNumber: number, usage: Usage[]) {
  await store.upsertProject({ id: projectId, installationId: 0 });
  const run = await store.startReview({ projectId, prNumber, headSha: "feedface", trigger: prNumber ? "manual" : "local" });
  assert.ok("reviewId" in run);
  await store.recordUsage(run.reviewId, usage);
  await store.finishReview(run.reviewId, {
    status: "posted", findings: [],
    meta: {
      fromSha: "deadbeef",
      reviewer: prNumber ? undefined : { cli: "codex", family: "openai", models: { large: "gpt<test>" }, authorsKnown: true, sameFamily: false },
      authorship: { families: ["anthropic"], source: "detected", evidence: ["marker"] },
    },
  });
  return run.reviewId;
}

test("local subscription reviews show the reviewer and range without fake GitHub links", async (t) => {
  const store = createSqliteStore(":memory:");
  const id = await record(store, "local/my #repo", 0, [cli]);
  const get = await dashboard(t, store);
  const projects = await get("/");
  assert.match(projects, /href="\/p\/local\/my%20%23repo"/);
  const project = await get("/p/local/my%20%23repo");
  const detail = await get(`/r/${id}`);
  for (const html of [projects, project, detail, await get("/usage")]) {
    assert.match(html, /subscription/);
    assert.doesNotMatch(html, /github\.com|#0\b|\$0\.00/);
  }
  assert.match(detail, /reviewed by Codex \(openai gpt&lt;test&gt;\) · code by anthropic \(detected: 1 marker\)/);
  assert.match(detail, /deadbee…feedfac/);
  assert.match(detail, /feedface/);
});

test("a real PR keeps GitHub links and API billing even when the owner is named local", async (t) => {
  const store = createSqliteStore(":memory:");
  const id = await record(store, "local/demo", 42, [api]);
  const get = await dashboard(t, store);
  const html = await get(`/r/${id}`);
  assert.match(html, /github\.com\/local\/demo\/pull\/42\/commits\/feedface/);
  assert.match(html, /github\.com\/local\/demo\/compare\/deadbeef\.\.\.feedface/);
  assert.match(html, /\$0\.25/);
  assert.doesNotMatch(html, /subscription/);
});

test("mixed billing is preserved for the same role and model, including monthly totals", async (t) => {
  const store = createSqliteStore(":memory:");
  const id = await record(store, "local/demo", 0, [api, cli]);
  const get = await dashboard(t, store);
  for (const path of ["/", "/p/local/demo", `/r/${id}`, "/usage"]) {
    assert.match(await get(path), /\$0\.25 \+ subscription/, path);
  }
});
