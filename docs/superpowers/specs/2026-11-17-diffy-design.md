# Diffy — AI code review for the org (design)

Date: 2026-11-17
Status: revision 3 (adds skills, §8); rev 2 approved 2026-11-17

## 1. Intent and the why

Diffy is an org-wide AI code reviewer. The author is building it independently
and will **present it to the company**; the first audience is **tech leads**.
The pitch wins if, on a real PR from a real project, Diffy says something a
senior engineer on that codebase would say — especially *concept-level*
questions about how the change fits the existing code — without drowning the
PR in noise.

Long term it should cover all major VCS hosts (GitHub, GitLab, Bitbucket),
with billing and limits per project. The first version proves review quality
on GitHub while keeping the seams for the rest.

## 2. Goals, non-goals, anti-goals

### Goals (v1)
- GitHub App: install on a repo → working reviews in < 5 minutes, no config required.
- Reviews run only on explicit triggers, never on every push.
- Two layers of findings:
  1. **Line-level**: bugs, risks, security issues on changed lines.
  2. **Concept-level**: questions/warnings about design fit, grounded in the
     codebase itself (patterns, boundaries, callers, dependents). Tickets are
     optional extra context.
- **Advisory only**: Diffy never blocks a merge (no failing required checks,
  no "request changes" reviews).
- Config as code: org defaults + per-repo file (ignored paths, triggers, model routing).
- Model routing by budget %, change size, and risk/severity.
- Per-project usage metering recorded from day one (tokens, cost, per review).
- Basic per-project budget limits that drive routing and a hard stop.
- Noise control on input (filtering) and output (verifier pass + feedback tracking).
- Re-reviews cover only the delta since the last reviewed commit.

### Non-goals (v1)
- GitLab / Bitbucket adapters (interface exists; implementations later).
- Billing UI, invoicing, chargeback reports, management dashboard.
- Standalone end-user CLI or gh CLI extension. (A dev-only local runner script is fine.)
- Pre-built semantic index / embeddings of repos.
- Enforcing client confidentiality: projects whose clients forbid AI simply don't install it.
- Integration with wtpl-comparador (possible later: consume its regression results as evidence).

### Anti-goals (failure even if it "works")
- Noisy reviews: many low-value or wrong comments → tech leads mute it. Fewer, sharper findings beat coverage.
- Generic advice not tied to this codebase ("consider adding tests", "add error handling").
- Any path where PR content can make the agent write to the repo, leak secrets, or reach arbitrary network endpoints.
- Unbounded spend on a single PR.

## 3. Constraints

- **Language**: TypeScript, **monorepo**.
- **Cloud**: AWS. Models via **Amazon Bedrock** (Claude models) so code stays within the org's AWS account.
- **VCS first**: GitHub (GitHub.com; GitHub App auth).
- Agent runtime must be sandboxed: read-only tools, network egress limited to GitHub API and Bedrock (and the ticket system, if enabled).
- Long-running reviews (minutes) → containers, not Lambda, for the worker.
- **Funding: no personal spend.** The only paid model access in M1 is the org R&D **OpenAI API key** (user's constraint). So M1 is **OpenAI-first**: every role can run on OpenAI models, including tool-using agents. The Anthropic provider is still built and switched on by config once the org provides a key or Bedrock. Personal consumer subscriptions (ChatGPT/Claude logins) are never used to power the Diffy server; local reviews may use them since the [cross-provider spec](2026-12-21-cross-provider-cli-review-design.md). Development and tests run on a fake provider at zero cost; real calls happen only for deliberate reviews and eval runs. The OpenAI project gets a monthly spending limit.
- **Target AWS account: the org's R&D account, which isn't available yet.** So the system must also run fully **locally** (designer's call):
  - Models go through a `ModelProvider` interface with two implementations: **Anthropic API** (local/dev, used with the fake demo repo only, so no client code is involved) and **Bedrock** (AWS target).
  - **OpenAI** is a third `ModelProvider` (user's decision). With the R&D OpenAI key as the only funded access, it serves every role in M1, including the orchestrator and tool-using workers (see §5.3).
  - Each model *role* (triage, brief, review, verify) maps to a provider and model in config, so moving any role between providers is a config change.
  - Caution: calling OpenAI's API sends diff content outside the AWS account. For client projects on AWS, the cheap role should use an in-account option (e.g. OpenAI open-weight models or Claude Haiku on Bedrock), and project config gets an allowlist of providers that may see its code.
  - Queue and store also sit behind interfaces, with in-process/SQLite versions locally and SQS + the chosen datastore on AWS.
  - Webhooks reach the local machine through a tunnel (e.g. smee.io or a similar forwarder).
  - Infrastructure as code is written so it deploys as soon as the account exists.

## 4. Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Single-pass: diff + changed files → one model call | Cheap, fast, predictable; can't see callers/patterns, so concept-level findings are generic | Rejected — fails the core pitch |
| **B** | **Agentic reviewer** exploring a checked-out repo with read-only tools, in a triage → review → verify pipeline | Deep, codebase-grounded findings; variable cost/latency; needs sandboxing | **Chosen** |
| C | Pre-indexed repo (summaries/embeddings maintained on `main`) + retrieval | Fast per review; heavy infra, staleness, becomes a search product | Rejected for v1 |

**Chosen: B plus a "repo brief"** borrowed from C: a cached, model-generated
summary of the repo's architecture and conventions, regenerated per `main`
commit (lazily, on first review that needs it), used as stable cached context
for every review.

## 5. Decided parts of the how

### 5.1 Architecture

```
GitHub ──webhook──▶ Ingress (API GW + Lambda) ──▶ SQS ──▶ Worker (ECS Fargate task)
                       │ verify signature                    │ clone PR (shallow + base)
                       │ resolve trigger & config            │ triage → review agent → verify
                       │ budget pre-check                    │ post results to GitHub
                       ▼                                     ▼
                    Store (projects, config, reviews, usage, feedback, repo briefs)
                                          ▲
                                          └── Bedrock (Claude models)
```

- Ingress is thin: validate webhook, decide "is this a trigger?", enqueue.
- Worker does all model work; one task per review job; hard wall-clock timeout.
- Store: builder's call (DynamoDB or Postgres/RDS), must support per-project usage aggregation.

### 5.2 Triggers (no review per commit)
- `/diffy review` comment on the PR (re-review: delta since last reviewed SHA).
- `/diffy review full` — full re-review.
- Adding a configurable label (default `diffy-review`).
- PR moved from draft to **ready for review** (configurable, default on).
- Pushes alone never trigger. Configurable: auto-trigger on open for PRs under N changed lines (default off).
- **Who can trigger** (designer's call): only users with write access to the repo (commands and labels from others are ignored). Fork PRs are not supported in v1.
- Checkout uses enough history for `git log/blame` on touched files (full clone or treeless partial clone, not depth=1).

### 5.3 Review pipeline (inside worker) — orchestrator + parallel workers (user's decision)
1. **Prepare**: clone, compute diff vs base (or vs last reviewed SHA), apply ignore rules
   (lockfiles, generated, vendored, binary, minified, plus per-repo globs). Group changed files into **clusters** (same directory/module, plus files that import each other). If nothing reviewable remains → post a short "nothing to review" note.
2. **Repo brief**: load cached brief for base `main` SHA; generate if missing.
3. **Parallel analysis** (cheap models, all concurrently, no tools needed): per cluster —
   - *change type*: refactor / new feature / bug fix / config / dependency / tests;
   - *risk*: touches auth, money, data access, external input, security-sensitive code;
   - *blast radius*: callers/dependents of changed symbols (deterministic `git grep` + cheap summary);
   - *conventions*: fit against the repo brief.
   Results merge into a **triage report** with a severity per cluster.
4. **Orchestrator plans** (strongest configured model): reads triage report + brief and chooses:
   - **single reviewer** (`single`) — small/simple change: the orchestrator reviews itself (single agent run);
   - **parallel reviewers** (`parallel`) — big change or new feature: splits into **work units** (cluster + a specific question), assigns each a worker tier (`small` for mechanical checks, `medium` for logic), and whether the unit may use the **sandbox** (§5.10). Caps: max 8 workers per review, 4 concurrent (configurable down only).
5. **Workers** (parallel): small agents with the read-only tools (+ sandbox tools if granted), scoped to their unit; return candidate findings plus established **facts** ("`DiscountService` reads `db` directly at file:line").
6. **Orchestrator synthesizes**: merges and dedupes worker output, adds cross-cutting concept-level questions that only the whole picture reveals.
7. **Verify** (separate model call): re-check each finding against the code; drop low-confidence, duplicate, generic, or evidence-less findings; findings proven by a sandbox run are marked **verified by execution**; cap total count (default ~10).
8. **Post**: one PR review with inline comments (state `COMMENT`, never `REQUEST_CHANGES`) + a summary comment (concept-level findings first, then line-level, then the plan that ran: units, models, sandbox runs, cost). A neutral Check Run is allowed for visibility but never fails.

Model **roles** are config-driven: `analysis` (cheap), `brief`, `orchestrator`, `worker.small`, `worker.medium`, `verify`, each `{ provider, model, effort? }`. M1 defaults are all OpenAI (exact model names set in config); Anthropic defaults (e.g. Opus orchestrator, Haiku/Sonnet workers) are ready for when a key exists. The repo brief is placed first in every prompt so calls on the same model share the provider's prompt cache.

### 5.4 Security / prompt injection
- PR content (code, comments, descriptions, ticket text) is treated as untrusted data, clearly delimited in prompts.
- Agent tools on the host are read-only and confined to the checkout; no shell, no write, no arbitrary network. The only way to execute code is the sandbox (§5.10), which runs isolated from the host with no secrets and no network after setup.
- GitHub write access lives outside the agent: only the poster step writes, and only review comments.
- Primary containment is the tool set: the agent has no network tool at all. Network limits are defense in depth: v1 uses a VPC endpoint for Bedrock and HTTPS-only egress via NAT; domain-level filtering (AWS Network Firewall or proxy) is a later hardening step (designer's call).
- No secrets in the agent's environment; findings are posted as data, not executed.

### 5.5 Config as code
- **Project = one GitHub repo** (designer's call). Installing the App on a repo auto-creates the project with org-default budget and config — no registration step. Grouping repos per client for billing is a later concern.
- **Org defaults** live in a central config repo (e.g. `<org>/diffy-config`), editable via normal PRs by Diffy admins; this is also the admin path for budgets until a UI exists.
- **Trust rule** (designer's call): `.diffy.yml` is read from the **default branch only**, never from the PR branch. **Budgets and model-tier ceilings are set centrally only**; the repo file may only *restrict* (lower budget, cheaper models, more ignores, fewer findings), never raise.
- Per-repo `.diffy.yml` overrides within those bounds.
- Covers: ignored paths, triggers, auto-trigger threshold, model routing rules, budget, max findings, languages/areas to emphasize, optional ticket integration, extra context files (e.g. ADR folder, AGENTS.md/CLAUDE.md).
- Invalid config → review still runs with defaults and the summary notes the config error.

### 5.6 Model routing & limits
Rule-based, evaluated at triage. Inputs: budget used % (this project, this period), diff size, risk/severity from triage. Example default:
- budget < 50%: strongest model for review.
- 50–80%: strongest model only for risky or large changes; mid model otherwise.
- 80–100%: mid/cheap model; tighter turn cap.
- ≥ 100%: no review; post one notice per PR.

Budget period and amounts per project in config; usage recorded per review (input/output/cache tokens, model, cost estimate).

### 5.7 Context sources
- Primary: the code itself (via agent exploration) + repo brief.
- Repo docs: README, ADRs, AGENTS.md/CLAUDE.md, configured context files.
- Optional, **not required for the pitch milestone** (designer's call, since the user chose to center on code): ticket integration (Atlassian Jira first, via MCP or REST; v1 ships the `TicketAdapter` interface, the Jira adapter follows) — linked ticket + its epic's sibling tickets, used for "future work" questions (e.g. "a later ticket in this epic changes X; is this premature/conflicting?"). Ticket quality varies, so this is enrichment, never required.

### 5.8 Feedback & noise metrics
- Track per finding: resolved/outdated (code changed at that line), thumbs reactions, developer replies.
- Developer replies to a finding (e.g. "intentional, see ADR-12") are recorded as repo-level learnings and fed into future reviews as context.
- **Learnings guardrails** (designer's call): only replies from users with write access become learnings; each stores author, source PR and date; they're listed in the summary when applied, can be removed with `/diffy forget <id>`, and expire after a configurable period (default 180 days). Learnings are treated as untrusted context, like PR text.
- Metric for the pitch: % of findings acted on.
- **In M1** (moved up from M3, user's decision): 👍/👎 reactions per finding, "acted on" detection (the flagged line changed in a later push), developer replies stored, and a `stats` command printing useful-rate per repo and per finding type/layer. Learnings (feeding replies back into reviews) stay in M3.

### 5.10 Code-execution sandbox (user's decision: the LLM can run code)
Workers granted sandbox access can run commands against the PR code to prove or disprove a finding — run the repo's tests, run a single test file, or write and run a small reproduction test.
- **Interface** `Sandbox` with two implementations: **Docker** (first; available everywhere) and **Firecracker microVM** (stronger isolation; the dev laptop has KVM). The AWS target needs KVM, so Fargate cannot host Firecracker: M2 decides between bare-metal/`*.metal` EC2 workers, or Docker+gVisor on Fargate (builder's research item).
- **Lifecycle**: per review, one sandbox image is prepared from the PR checkout: dependencies installed **once** from the lockfile with egress allowed **only to package registries** (npm, PyPI, etc.); then the network is **cut** and the image is snapshotted. Each worker command runs in a fresh copy of that snapshot, so runs can't affect each other.
- **Limits** per command: wall-clock timeout (default 120 s), CPU (2), memory (2 GB), pids, disk; output truncated; total sandbox minutes per review capped (default 10).
- **Tools exposed to workers**: `run_command(cmd, timeoutSec)` (argv, executed inside the sandbox only), `write_scratch_file(path, content)` (writes only inside a scratch dir in the sandbox copy, never the real checkout or repo).
- **Safety**: PR code is untrusted and may be malicious. The sandbox holds **no secrets** (no GitHub token, no model keys); it can't reach the host, the metadata endpoint, or the internet after setup. Sandbox output is untrusted text when fed back to models.
- **Language support M1**: Node/TypeScript (the demo repo). Others via per-language setup recipes later; a repo can disable execution in `.diffy.yml` (restrict-only).

### 5.9 Monorepo shape (proposed)
- `packages/core` — pipeline, findings schema, routing, config schema (VCS-agnostic).
- `packages/vcs-github` — GitHub App adapter behind a `VcsAdapter` interface (fetch PR, diff, post review, reactions).
- `packages/tickets-jira` — optional ticket adapter behind a `TicketAdapter` interface.
- `apps/ingress`, `apps/worker` — deployables.
- `infra/` — IaC (builder's choice: CDK recommended for TypeScript).
- `tools/local-run` — dev script: run the pipeline on a local repo + diff, print findings.

## 6. Demo and milestones

The pitch shows a **live, running demo** on a **fake demo repo**.

### Demo repo (`demo/` or a separate GitHub repo)
- A small but realistic TypeScript service with clear architecture (e.g. layered: routes → services → repositories, a shared error/logging convention, a few ADRs and an AGENTS.md). It has to have real conventions to deviate from, because that's what concept-level findings need.
- Builder may reuse the domain of comparador's "Azulejo" sample shop for familiarity, but the code is new.
- A set of **prepared demo PRs**, each planting known issues:
  - concept-level: a new service that bypasses the repository layer; duplicating an existing helper; a change that breaks an assumption in an ADR; a hard-coded value that a sibling module makes configurable
  - line-level: an off-by-one, a missing await, an unchecked null, a SQL/injection risk
  - noise bait: a big lockfile change and generated files that must be ignored
  - one **clean PR** where the right result is "nothing important"
- The same PRs double as the **eval set**: expected findings are written down, and each run is scored (caught / missed / false positives).

### Milestones
1. **M1a — Demo-ready review (local):** GitHub App, triggers + permission check, orchestrator + parallel workers pipeline, OpenAI provider with tool-using agents (Anthropic provider built, off by default), basic `.diffy.yml`, usage recorded, feedback capture + `stats`, demo repo + eval set + scoring. Runs on a laptop via webhook tunnel.
2. **M1b — Sandbox execution (local):** `Sandbox` interface, Docker implementation, sandbox tools for workers, "verified by execution" findings; then the Firecracker implementation. Demo PRs gain at least one finding proven by a failing test.
3. **M2 — AWS R&D:** IaC deploy, Bedrock provider, central config repo, budgets + model routing + hard stop, sandbox hosting decision (metal EC2 vs gVisor).
4. **M3 — Trust & signal:** learnings with guardrails, richer metrics.
5. **M4 — Breadth:** Jira adapter, GitLab adapter, then Bitbucket; billing reports.

## 7. Left to the builder
- Datastore choice and schema; IaC tool (CDK suggested).
- Agent framework (Claude Agent SDK on Bedrock vs. a hand-written tool loop).
- Exact Bedrock model IDs per tier, prompts, turn/token caps defaults.
- Repo brief format and size.
- How evals are run (strongly recommended: a fixed set of real past PRs with known issues to tune prompts and the verifier).
- Exact `.diffy.yml` schema shape.

## 8. Revision 3 — Skills for review agents (user's decision, 2026-11-17)

Agents must have **skills** at their disposal and must use them.

- **Sources** (loaded per review):
  1. **Bundled Diffy skills**: none. The hand-written ones were dropped (user, 2026-11-17); the loader stays for future org-written skills in `skills/`.
  2. **Org skill packs** — defaults (user's decision): **superpowers** (`obra/superpowers`, `skills/`) and **ecc** (`affaan-m/ecc`, `skills/` plus reviewer agents in `agents/` read as one skill per `.md`), each pinned to a commit; loaded, not vendored. Both MIT-licensed.
  3. **Repo skills**: `.claude/skills/**/SKILL.md`, `.agents/skills/**/SKILL.md`, `skills/**/SKILL.md`, read from the **default branch only**.
- **Format**: `SKILL.md` with YAML frontmatter `name`, `description`; other files in the skill directory are readable through a tool.
- **Relevance filter**: only review-relevant skills reach agents (keyword/tag filter for review, security, testing, language patterns; plus the PR's languages). Writing/process skills (brainstorming, git workflow, plan execution) are excluded.
- **Combination rule (user's decision: org baseline + repo conventions)**:
  - Bundled and org-pack skills form the **org layer**; if both have the same name, the org pack wins.
  - A repo skill that overlaps an org skill (same name, or description similarity above a threshold) becomes an **addendum** to it: `load_skill` returns the org text, then a section "This repo's conventions (these take precedence for repo-specific details)".
  - Repo skills with no overlap are added as their own skills.
  - Exact duplicates (same normalized content) are dropped and noted.
- **Disposition**: every agent's system prompt contains the skill catalog (name + one-line description, stable and cacheable); tools `load_skill(name)` and `read_skill_file(name, path)`. Prompts say tool names inside skills refer to other environments; apply the guidance with the agent's own tools.
- **Must use**: the orchestrator assigns 1–3 skills to each unit (also in single-reviewer mode); `submit_findings` is rejected until the agent has loaded its assigned skills; each finding may name the skill that guided it, shown in the summary.
- **Safety**: skill text from packs and repos is untrusted guidance and cannot override core rules (read-only tools, advisory only, evidence required).
