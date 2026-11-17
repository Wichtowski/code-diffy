import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { App } from "octokit";
import SmeeClient from "smee-client";
import { parse as parseYaml } from "yaml";
import { checkOpenAIModelsForKey, createProviders, defaultConfig, MODEL_ROLES, runPipeline, syncFeedback, type DiffyConfig } from "@diffy/core";
import { createDashboardHandler } from "@diffy/dashboard";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createGithubAdapter } from "@diffy/vcs-github";
import { handleEvent } from "./handler.ts";
import { JobQueue } from "./queue.ts";

const env = process.env;
const need = (k: string) => env[k] || (console.error(`[diffy] missing env ${k} (see .env.example and docs/runbook-local.md)`), process.exit(1));

/** Org config = defaults + optional diffy.org.yml (trusted, org-owned: prices, packs, budgets, models). */
function loadOrgConfig(): DiffyConfig {
  const base = defaultConfig(env);
  const path = env.DIFFY_ORG_CONFIG ?? "../../diffy.org.yml";
  if (!existsSync(path)) return base;
  const o = (parseYaml(readFileSync(path, "utf8")) ?? {}) as Partial<DiffyConfig>;
  return { ...base, ...o, models: { ...base.models, ...(o.models ?? {}) }, triggers: { ...base.triggers, ...(o.triggers ?? {}) } };
}

const orgConfig = loadOrgConfig();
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
    console.error(`[diffy] the OpenAI key cannot use: ${missing.join(", ")} — set DIFFY_OPENAI_LARGE_MODEL / DIFFY_OPENAI_SMALL_MODEL`);
    process.exit(1);
  }
  console.log("[diffy] models ok");
}
const unpriced = [...new Set(MODEL_ROLES.map((r) => orgConfig.models[r].model))].filter((m) => !orgConfig.prices[m]);
if (unpriced.length) console.warn(`[diffy] no prices for ${unpriced.join(", ")}: costs and budgets count them as $0 (set prices in diffy.org.yml)`);

const app = new App({ appId: need("GITHUB_APP_ID"), privateKey: readFileSync(need("GITHUB_PRIVATE_KEY_PATH"), "utf8"), webhooks: { secret: need("GITHUB_WEBHOOK_SECRET") } });
const store = createSqliteStore(env.DIFFY_DB_PATH ?? "../../.diffy/diffy.db");
const workdir = env.DIFFY_WORKDIR ?? "../../.diffy/work";
const vcsFor = (installationId: number) => createGithubAdapter(app, installationId);
const seenDeliveries = new Set<string>();

const queue = new JobQueue(2, async (job) => {
  const result = await runPipeline(job, { vcs: vcsFor(job.installationId), store, providers, orgConfig, workdir });
  console.log(`[diffy] ${job.projectId}#${job.prNumber}: ${result === "already_running" ? "already running" : `${result.status} (${result.findings.length} findings)`}`);
});

app.webhooks.onAny(async ({ id, name, payload }) => {
  const r = await handleEvent({ id, name, payload }, { queue, store, vcsFor, seenDeliveries, orgConfig });
  if (r !== "ignored") console.log(`[diffy] ${name} → ${r}`);
});
app.webhooks.onError((e) => console.error(`[diffy] webhook error: ${e.message}`));

const dashboard = createDashboardHandler({ store, config: orgConfig, workdir });
const port = Number(env.PORT ?? 3000);

createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/webhooks") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      await app.webhooks.verifyAndReceive({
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
}).listen(port, () => console.log(`[diffy] listening on :${port} — dashboard at http://localhost:${port}/`));

if (env.SMEE_URL) {
  await new SmeeClient({ source: env.SMEE_URL, target: `http://localhost:${port}/webhooks`, logger: console }).start();
}

const FEEDBACK_EVERY_MS = 15 * 60 * 1000;
setInterval(async () => {
  for (const p of await store.listProjects()) {
    if (p.installationId) await syncFeedback(p.id, { store, vcs: vcsFor(p.installationId) }).catch((e) => console.warn(`[diffy] feedback sync ${p.id}: ${(e as Error).message}`));
  }
}, FEEDBACK_EVERY_MS).unref();
