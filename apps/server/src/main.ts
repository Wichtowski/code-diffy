import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { Webhooks } from "@octokit/webhooks";
import { App } from "octokit";
import SmeeClient from "smee-client";
import { cliProviderRefusal, checkOpenAIModelsForKey, suggestOpenAIModels, createProviders, diffyPaths, loadConfig, MODEL_ROLES, runPipeline, syncFeedback } from "@diffy/core";
import { createDashboardHandler } from "@diffy/dashboard";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createGithubAdapter, createGithubTokenAdapter } from "@diffy/vcs-github";
import { handleEvent } from "./handler.ts";
import { JobQueue } from "./queue.ts";

const refusal = cliProviderRefusal(process.env);
if (refusal) {
  console.error(`[diffy] ${refusal}`);
  process.exit(1);
}

const env = process.env;
const need = (k: string) => env[k] || (console.error(`[diffy] missing env ${k} (see .env.example and docs/runbook-local.md)`), process.exit(1));

const { config: orgConfig, warnings } = loadConfig(env);
warnings.forEach((w) => console.warn(`[diffy] ${w}`));
const paths = diffyPaths(env);
const providers = createProviders(env, orgConfig.prices);
for (const role of MODEL_ROLES) {
  if (!providers[orgConfig.models[role].provider]) {
    console.error(`[diffy] role ${role} uses ${orgConfig.models[role].provider}, which has no API key set`);
    process.exit(1);
  }
}
if (providers.openai) {
  const missing = await checkOpenAIModelsForKey(env.OPENAI_API_KEY!, MODEL_ROLES.filter((r) => orgConfig.models[r].provider === "openai").map((r) => orgConfig.models[r].model));
  if (missing.length) {
    const near = await suggestOpenAIModels(env.OPENAI_API_KEY!, ["luna", "sol", "astra"]).catch(() => []);
    console.error(`[diffy] the OpenAI key cannot use: ${missing.join(", ")} — set DIFFY_MODEL_SMALL / _MEDIUM / _LARGE in .env${near.length ? `\n[diffy] models this key can use: ${near.join(", ")}` : ""}`);
    process.exit(1);
  }
  console.log("[diffy] models ok");
}

// Two GitHub modes: a GitHub App (org rollout) or a personal token + repo webhook (demo without an org-approved App).
const appMode = !!env.GITHUB_APP_ID;
const app = appMode
  ? new App({ appId: need("GITHUB_APP_ID"), privateKey: readFileSync(need("GITHUB_PRIVATE_KEY_PATH"), "utf8"), webhooks: { secret: need("GITHUB_WEBHOOK_SECRET") } })
  : null;
const personalToken = appMode ? "" : env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const webhooks = app ? app.webhooks : new Webhooks({ secret: need("GITHUB_WEBHOOK_SECRET") });
console.log(`[diffy] GitHub mode: ${appMode ? "GitHub App" : "personal token (gh auth)"}`);
const store = createSqliteStore(paths.dbPath);
const workdir = paths.workdir;
const tokenAdapter = personalToken ? createGithubTokenAdapter(personalToken) : null;
const vcsFor = (installationId: number) => (app && installationId ? createGithubAdapter(app, installationId) : tokenAdapter!);
const seenDeliveries = new Set<string>();

const queue = new JobQueue(2, async (job) => {
  const result = await runPipeline(job, { vcs: vcsFor(job.installationId), store, providers, orgConfig, workdir, publicUrl: process.env.DIFFY_PUBLIC_URL });
  console.log(`[diffy] ${job.projectId}#${job.prNumber}: ${result === "already_running" ? "already running" : `${result.status} (${result.findings.length} findings)`}`);
});

webhooks.onAny(async ({ id, name, payload }) => {
  const r = await handleEvent({ id, name, payload }, { queue, store, vcsFor, seenDeliveries, orgConfig });
  if (r !== "ignored") console.log(`[diffy] ${name} → ${r}`);
});
webhooks.onError((e) => console.error(`[diffy] webhook error: ${e.message}`));

const dashboard = createDashboardHandler({ store, config: orgConfig, workdir });
const port = Number(env.PORT ?? 3000);

createServer((req, res) => void handleHttp(req, res).catch((e) => {
  console.error(`[diffy] http error: ${(e as Error).message}`);
  if (!res.headersSent) res.writeHead(500).end();
})).listen(port, env.HOST ?? "127.0.0.1", () => console.log(`[diffy] listening on 127.0.0.1:${port} — dashboard at http://localhost:${port}/`));

async function handleHttp(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  if (req.method === "POST" && req.url === "/webhooks") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      await webhooks.verifyAndReceive({
        id: String(req.headers["x-github-delivery"] ?? ""),
        name: String(req.headers["x-github-event"] ?? "") as any,
        signature: String(req.headers["x-hub-signature-256"] ?? ""),
        payload: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(202).end();
    } catch (e) {
      res.writeHead((e as { status?: number }).status ?? 400).end();
    }
    return;
  }
  if (req.method === "GET" && req.url === "/healthz") return void res.writeHead(200).end(JSON.stringify(queue.size));
  if (!(await dashboard(req, res))) res.writeHead(404).end();
}

if (env.SMEE_URL) {
  await new SmeeClient({ source: env.SMEE_URL, target: `http://localhost:${port}/webhooks`, logger: console }).start();
}

const FEEDBACK_EVERY_MS = 15 * 60 * 1000;
setInterval(() => {
  void (async () => {
    for (const p of await store.listProjects()) {
      if (p.installationId || tokenAdapter) await syncFeedback(p.id, { store, vcs: vcsFor(p.installationId) }).catch((e) => console.warn(`[diffy] feedback sync ${p.id}: ${(e as Error).message}`));
    }
  })().catch((e) => console.warn(`[diffy] feedback sync failed: ${(e as Error).message}`));
}, FEEDBACK_EVERY_MS).unref();
