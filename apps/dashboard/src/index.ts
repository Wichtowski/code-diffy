import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  computeStats,
  loadPackSkills,
  monthOf,
  normalizeSeverity,
  reviewAsText,
  reviewModeLabel,
  SEVERITIES,
  SEVERITY_ICON,
  SEVERITY_LABEL,
  sumUsage,
  type DiffyConfig,
  type Finding,
  type ReviewDetail,
  type ReviewSummary,
  type Store,
} from "@diffy/core";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const money = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const when = (iso: string | null) => (iso ? esc(iso.replace("T", " ").slice(0, 16)) : "—");
// Old runs stored risk / warning / info; show everything on the five-level scale.
const sevOf = (f: Finding) => normalizeSeverity(f.severity);
const sevPill = (f: Finding) => `<span class="pill sev-${sevOf(f)}">${SEVERITY_ICON[sevOf(f)]} ${SEVERITY_LABEL[sevOf(f)]}</span>`;
const sevCounts = (fs: Finding[]) =>
  SEVERITIES.map((s) => [s, fs.filter((f) => sevOf(f) === s).length] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => `${SEVERITY_ICON[s]} ${n} ${SEVERITY_LABEL[s].toLowerCase()}`)
    .join(" · ");
const STATUS: Record<string, string> = { posted: "ok", incomplete: "warn", skipped: "muted", failed: "bad", running: "run" };

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)} · Diffy</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--fg:#1d2330;--muted:#6b7385;--line:#e3e6ec;--bg:#f7f8fa;--accent:#3b5bdb}
@media (prefers-color-scheme:dark){:root{--fg:#e6e8ee;--muted:#9aa2b5;--line:#2c3140;--bg:#151821;--accent:#7c95ff}}
body{margin:0;font:14px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg)}
header{display:flex;gap:20px;align-items:center;padding:12px 24px;border-bottom:1px solid var(--line)}
header b{font-size:16px}header a{color:var(--muted);text-decoration:none}header a:hover{color:var(--fg)}
main{max-width:1200px;margin:0 auto;padding:20px 24px}
h1{font-size:20px;margin:0 0 16px}h2{font-size:15px;margin:28px 0 8px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
a{color:var(--accent)}code{font-size:12px}.muted{color:var(--muted)}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid var(--line)}
.ok{color:#2b8a3e}.warn{color:#e67700}.bad{color:#c92a2a}.run{color:var(--accent)}
.tiles{display:flex;gap:12px;flex-wrap:wrap}.tile{border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:140px}
.tile .v{font-size:20px;font-variant-numeric:tabular-nums}.tile .k{color:var(--muted);font-size:12px}
.sev-critical{border-color:#d1242f;color:#d1242f}.sev-major{border-color:#bc4c00;color:#bc4c00}.sev-minor{border-color:#9a6700;color:#9a6700}
.copy{margin-top:28px;padding:7px 14px;border:1px solid var(--line);border-radius:6px;background:transparent;color:var(--fg);font:inherit;cursor:pointer}.copy:hover{border-color:var(--accent)}
.finding{border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:8px 0}.finding p{margin:6px 0;white-space:pre-wrap}
</style></head><body><header><b>Diffy</b><a href="/">Projects</a><a href="/usage">Usage</a><a href="/skills">Skills</a></header><main>${body}</main></body></html>`;
}

// Links into the code host. Projects are GitHub "owner/repo" today; other hosts plug in here.
const repoUrl = (projectId: string) => `https://github.com/${projectId.split("/").map(encodeURIComponent).join("/")}`;
const prUrl = (projectId: string, pr: number) => `${repoUrl(projectId)}/pull/${pr}`;
const commitUrl = (projectId: string, pr: number, sha: string) => `${prUrl(projectId, pr)}/commits/${encodeURIComponent(sha)}`;
const ext = (href: string, label: string) => `<a href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`;
const shaLink = (projectId: string, pr: number, sha: string) => ext(commitUrl(projectId, pr, sha), `<code>${esc(sha.slice(0, 7))}</code>`);

const tile = (k: string, v: string) => `<div class="tile"><div class="v">${v}</div><div class="k">${esc(k)}</div></div>`;
const status = (s: string) => `<span class="pill ${STATUS[s] ?? ""}">${esc(s)}</span>`;
const duration = (r: ReviewSummary) => (r.finishedAt ? `${Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)}s` : "—");

async function projectsPage(store: Store, config: DiffyConfig): Promise<string> {
  const month = monthOf(new Date());
  const rows: string[] = [];
  for (const p of await store.listProjects()) {
    const runs = await store.listReviews(p.id, 1000);
    const cost = await store.monthlyCostUsd(p.id, month);
    const stats = computeStats(await store.feedback(p.id));
    rows.push(`<tr><td><a href="/p/${esc(p.id)}">${esc(p.id)}</a></td><td class="n">${runs.length}</td><td>${runs[0] ? `${when(runs[0].startedAt)} ${status(runs[0].status)}` : "—"}</td>
<td class="n">${money(cost)} / ${money(config.budgetUsdPerMonth)}</td><td class="n">${stats.withSignal ? `${pct(stats.usefulRate)} <span class="muted">(${stats.withSignal})</span>` : "—"}</td></tr>`);
  }
  return page(
    "Projects",
    `<h1>Projects</h1><table><tr><th>Project</th><th class="n">Runs</th><th>Last run</th><th class="n">Cost ${esc(month)} / budget</th><th class="n">Useful</th></tr>${rows.join("") || `<tr><td colspan="5" class="muted">No projects yet. Install the GitHub App on a repo.</td></tr>`}</table>`,
  );
}

async function projectPage(store: Store, projectId: string): Promise<string> {
  const runs = await store.listReviews(projectId, 200);
  const stats = computeStats(await store.feedback(projectId));
  const total = runs.reduce((n, r) => n + r.costUsd, 0);
  const rows = runs
    .map(
      (r) => `<tr><td><a href="/r/${esc(r.id)}">${when(r.startedAt)}</a></td><td>${ext(prUrl(projectId, r.prNumber), `#${r.prNumber}`)} ${shaLink(projectId, r.prNumber, r.headSha)}</td><td>${esc(r.trigger)}</td>
<td>${status(r.status)}</td><td>${esc(r.mode ?? "—")}</td><td class="n">${r.findingsCount}</td><td class="n">${money(r.costUsd)}</td><td class="n">${duration(r)}</td><td class="muted">${esc(r.note ?? "")}</td></tr>`,
    )
    .join("");
  const layers = Object.entries(stats.byLayer).map(([k, b]) => tile(`useful · ${k}`, b.withSignal ? pct(b.usefulRate) : "—")).join("");
  return page(
    projectId,
    `<h1>${esc(projectId)}</h1><div class="tiles">${tile("runs", String(runs.length))}${tile("total cost", money(total))}${tile("findings with feedback", String(stats.withSignal))}${tile("useful", stats.withSignal ? pct(stats.usefulRate) : "—")}${layers}</div>
<h2>Runs</h2><table><tr><th>Started</th><th>PR · commit</th><th>Trigger</th><th>Status</th><th>Scope</th><th class="n">Findings</th><th class="n">Cost</th><th class="n">Time</th><th>Note</th></tr>${rows || `<tr><td colspan="9" class="muted">No runs yet.</td></tr>`}</table>`,
  );
}

/** Copies the whole review as plain markdown. Works on localhost and HTTPS (secure contexts). */
function copyButton(text: string): string {
  return `<textarea id="review-text" hidden>${esc(text)}</textarea>
<button class="copy" id="copy-review" type="button">📋 Copy review</button>
<script>
document.getElementById("copy-review").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget, text = document.getElementById("review-text").value;
  try { await navigator.clipboard.writeText(text); btn.textContent = "✓ Copied"; }
  catch { btn.textContent = "Copy failed: select the text below"; const t = document.getElementById("review-text"); t.hidden = false; t.style.cssText = "width:100%;height:240px"; t.select(); }
  setTimeout(() => { btn.textContent = "📋 Copy review"; }, 2000);
});
</script>`;
}

async function runPage(store: Store, r: ReviewDetail): Promise<string> {
  const feedback = new Map((await store.feedback(r.projectId)).filter((f) => f.reviewId === r.id).map((f) => [f.findingId, f]));
  const meta = (r.meta ?? {}) as {
    plan?: { mode: string; rationale: string; units: { id: string; tier: string; question: string; skills: string[]; ok: boolean; error?: string }[] };
    skillsUsed?: string[];
    skillNotes?: string[];
    notReviewed?: string[];
    ignored?: string[];
    dropped?: { title: string; reason: string }[];
    configErrors?: string[];
    fromSha?: string;
  };
  const finding = (f: Finding) => {
    const fb = feedback.get(f.id);
    const signal = fb ? `👍 ${fb.thumbsUp} · 👎 ${fb.thumbsDown}${fb.actedOn ? " · <span class=\"ok\">acted on</span>" : ""}${fb.replies.length ? ` · ${fb.replies.length} repl${fb.replies.length > 1 ? "ies" : "y"}` : ""}` : `<span class="muted">not inline</span>`;
    const replies = fb?.replies.map((x) => `<p class="muted">↳ <b>${esc(x.author)}</b>: ${esc(x.body)}</p>`).join("") ?? "";
    return `<div class="finding">${sevPill(f)} <b>${esc(f.title)}</b> <span class="pill">${esc(f.layer)}</span>${f.skill ? ` <span class="pill">skill: ${esc(f.skill)}</span>` : ""}${f.unitId ? ` <span class="pill">${esc(f.unitId)}</span>` : ""}
<div class="muted"><code>${esc(f.file)}${f.line ? `:${f.line}` : ""}</code> · ${signal}</div><p>${esc(f.body)}</p>${f.evidence.length ? `<div class="muted">evidence: ${f.evidence.map((e) => `<code>${esc(e.file)}:${e.line}</code>`).join(", ")}</div>` : ""}${replies}</div>`;
  };
  const units = meta.plan?.units.length
    ? `<table><tr><th>Unit</th><th>Tier</th><th>Question</th><th>Skills</th><th>Result</th></tr>${meta.plan.units.map((u) => `<tr><td>${esc(u.id)}</td><td>${esc(u.tier)}</td><td>${esc(u.question)}</td><td>${esc(u.skills.join(", "))}</td><td>${u.ok ? '<span class="ok">ok</span>' : `<span class="bad">failed</span> ${esc(u.error ?? "")}`}</td></tr>`).join("")}</table>`
    : "";
  const byRole = sumUsage(r.usage).byRole;
  const usage = `<table><tr><th>Role</th><th class="n">Calls</th><th class="n">Cost</th></tr>${Object.entries(byRole).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${v.calls}</td><td class="n">${money(v.costUsd)}</td></tr>`).join("")}</table>`;
  const list = (title: string, items?: string[]) => (items?.length ? `<h2>${esc(title)}</h2><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  return page(
    `Run ${r.id.slice(0, 8)}`,
    `<h1><a href="/p/${esc(r.projectId)}">${esc(r.projectId)}</a> · ${ext(prUrl(r.projectId, r.prNumber), `PR #${r.prNumber}`)} ${status(r.status)}</h1>
<p>Reviewed commit ${ext(commitUrl(r.projectId, r.prNumber, r.headSha), `<code>${esc(r.headSha)}</code>`)}${
      meta.fromSha
        ? ` · diff ${ext(`${repoUrl(r.projectId)}/compare/${encodeURIComponent(meta.fromSha)}...${encodeURIComponent(r.headSha)}`, `<code>${esc(meta.fromSha.slice(0, 7))}…${esc(r.headSha.slice(0, 7))}</code>`)}`
        : ""
    } · ${ext(repoUrl(r.projectId), "repository")}</p>
<div class="tiles">${tile("review", esc(reviewModeLabel(meta.plan?.mode, meta.plan?.units.length ?? 0)))}${tile("findings", String(r.findings.length))}${tile("cost", money(r.costUsd))}${tile("time", duration(r))}${tile("trigger", esc(r.trigger))}</div>
${r.note ? `<p><b>${esc(r.note)}</b></p>` : ""}${meta.plan ? `<h2>Plan</h2><p>${esc(meta.plan.rationale)}</p>${units}` : ""}
<h2>Findings</h2>${r.findings.length ? `<p class="muted">${sevCounts(r.findings)}</p>` : ""}${[...r.findings].sort((a, b) => SEVERITIES.indexOf(sevOf(a)) - SEVERITIES.indexOf(sevOf(b))).map(finding).join("") || '<p class="muted">No findings.</p>'}
${list("Skills loaded", meta.skillsUsed)}${list("Skill catalog notes", meta.skillNotes)}${list("Dropped by verification", meta.dropped?.map((d) => `${d.title} — ${d.reason}`))}
${list("Not reviewed (file cap)", meta.notReviewed)}${list("Not reviewed (ignored, tests, binary, deleted)", meta.ignored)}${list(".diffy.yml problems", meta.configErrors)}
<h2>Usage</h2>${usage}
${copyButton(reviewAsText({ projectId: r.projectId, prNumber: r.prNumber, headSha: r.headSha, findings: r.findings, note: r.note ?? undefined }))}`,
  );
}

async function usagePage(store: Store): Promise<string> {
  const rows = await store.usageBreakdown();
  const body = rows
    .map((u) => `<tr><td>${esc(u.month)}</td><td><a href="/p/${esc(u.projectId)}">${esc(u.projectId)}</a></td><td>${esc(u.role)}</td><td><code>${esc(u.model)}</code></td><td class="n">${u.calls}</td><td class="n">${u.inputTokens.toLocaleString()}</td><td class="n">${u.cachedInputTokens.toLocaleString()}</td><td class="n">${u.outputTokens.toLocaleString()}</td><td class="n">${money(u.costUsd)}</td></tr>`)
    .join("");
  const total = rows.reduce((n, u) => n + u.costUsd, 0);
  return page(
    "Usage",
    `<h1>Usage</h1><div class="tiles">${tile("total cost", money(total))}${tile("model calls", String(rows.reduce((n, u) => n + u.calls, 0)))}</div>
<table><tr><th>Month</th><th>Project</th><th>Role</th><th>Model</th><th class="n">Calls</th><th class="n">Input</th><th class="n">Cached</th><th class="n">Output</th><th class="n">Cost</th></tr>${body || '<tr><td colspan="9" class="muted">No usage yet.</td></tr>'}</table>`,
  );
}

async function skillsPage(store: Store, config: DiffyConfig, workdir: string): Promise<string> {
  const used = new Map<string, number>();
  for (const p of await store.listProjects()) {
    for (const r of await store.listReviews(p.id, 1000)) {
      const d = await store.getReview(r.id);
      for (const s of ((d?.meta as { skillsUsed?: string[] } | null)?.skillsUsed ?? [])) used.set(s, (used.get(s) ?? 0) + 1);
    }
  }
  const sections: string[] = [];
  for (const pack of config.skillPacks) {
    let rows = "";
    try {
      const skills = await loadPackSkills(pack, join(workdir, "skill-packs"));
      rows = skills
        .sort((a, b) => (used.get(b.name) ?? 0) - (used.get(a.name) ?? 0) || a.name.localeCompare(b.name))
        .map((s) => `<tr><td><b>${esc(s.name)}</b></td><td>${esc(s.description)}</td><td class="n">${used.get(s.name) ?? 0}</td></tr>`)
        .join("");
    } catch (e) {
      rows = `<tr><td colspan="3" class="bad">unavailable: ${esc((e as Error).message)}</td></tr>`;
    }
    sections.push(`<h2>${esc(pack.name)} <span class="muted">${esc(pack.url)} @ <code>${esc(pack.commit.slice(0, 7))}</code>${pack.path ? ` /${esc(pack.path)}` : ""}${config.lockedSkills.length ? "" : ""}</span></h2>
<table><tr><th>Skill</th><th>Description</th><th class="n">Runs that loaded it</th></tr>${rows}</table>`);
  }
  const locked = config.lockedSkills.length ? `<p>Locked (repos cannot extend): ${config.lockedSkills.map((s) => `<code>${esc(s)}</code>`).join(", ")}</p>` : "";
  return page(
    "Skills",
    `<h1>Skills</h1><p class="muted">Org packs, before the per-PR relevance filter. Repo skills are merged per run; see each run's catalog notes.</p>${locked}${sections.join("")}`,
  );
}

/** Returns a request handler; it answers GET pages and returns false for anything else (e.g. webhooks). */
export function createDashboardHandler(deps: { store: Store; config: DiffyConfig; workdir: string }) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.method !== "GET") return false;
    let html: string | null = null;
    try {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://local").pathname);
      if (path === "/") html = await projectsPage(deps.store, deps.config);
      else if (path === "/usage") html = await usagePage(deps.store);
      else if (path === "/skills") html = await skillsPage(deps.store, deps.config, deps.workdir);
      else if (path.startsWith("/p/")) html = await projectPage(deps.store, path.slice(3));
      else if (path.startsWith("/r/")) {
        const r = await deps.store.getReview(path.slice(3));
        html = r ? await runPage(deps.store, r) : null;
      } else return false;
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" }).end(`dashboard error: ${(e as Error).message}`);
      return true;
    }
    if (html === null) res.writeHead(404, { "content-type": "text/html" }).end(page("Not found", "<h1>Not found</h1>"));
    else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    return true;
  };
}
