# Diffy — AI code review that understands your codebase

Diffy is an org-wide AI reviewer for pull requests. It is advisory only (never blocks a merge), runs only when asked, and focuses on what a senior engineer on *this* codebase would say: questions about how a change fits the existing architecture, plus concrete line-level bugs.

## What it does

- **Triggered, not noisy.** Reviews run on `/diffy review`, `/diffy review full`, the `diffy-review` label, or when a draft becomes ready. Never on every push. Only people with write access can trigger.
- **Two layers of findings.**
  - *Concept-level:* "The other services go through `OrderRepository` — is reading `db` directly here intentional, given ADR-0001?"
  - *Line-level:* missing `await`, off-by-one, injection, unchecked `undefined`.
  Concept findings must cite evidence from the code; generic advice is dropped.
- **Orchestrator + parallel workers.** Cheap parallel analysis classifies every group of changed files (change type, risk, blast radius, conventions). A lead model reviews small changes itself, or splits big ones into work units for up to 8 parallel workers, then merges their results. A final verify pass drops weak or duplicate findings.
- **Skills.** Agents must load review playbooks before submitting: org packs ([superpowers](https://github.com/obra/superpowers), [ecc](https://github.com/affaan-m/ecc) skills and reviewer agents, pinned by commit) plus the repo's own skills from its default branch, merged as "repo conventions" on top of the org baseline.
- **Five severity levels.** 🔴 critical (breaks prod, security, data loss) · 🟠 major (real bug, fix before merge) · 🟡 minor (probably wrong or off-convention) · 🔵 trivial (fine to ignore) · ⚪ cosmetic (naming, wording, formatting). The verify pass re-rates every finding, because reviewers over-rate.
- **Tests are out of scope.** Test files (`DEFAULT_TEST_PATHS`: `*.test.*`, `*.spec.*`, `tests/`, `test_*.py`, `*_test.go`, …) are never reviewed or commented on; when functional code is wrong, only the functional code is flagged. Agents may still read tests to understand intent.
- **Config as code.** Defaults live in code (`packages/core/src/config.ts`), models are picked through env; per-repo `.diffy.yml` (read from the default branch only) can only restrict: more ignored paths, fewer findings, cheaper models, lower budget.
- **Cost control.** Usage and cost recorded per call, per review, per project; monthly budget per project; model per role is configurable.
- **Feedback loop.** 👍/👎 on comments, "acted on" detection (the flagged line changed), replies — shown as a useful-rate per project.
- **Dashboard.** Every run shows the exact commit reviewed, linked to the commit in the PR, the PR itself and the compared range. Set `DIFFY_PUBLIC_URL` and each posted review links back to its run page. Projects → runs per project → run detail (plan, units, skills loaded, findings with feedback, cost), usage by role/model, skills catalog.

## Architecture

```
GitHub ──webhook──▶ apps/server ──queue──▶ pipeline (packages/core)
                     │ verify signature       clone PR (token removed from disk)
                     │ trigger + permission   diff → filter → cluster
                     │                        repo brief (cached, from base branch)
                     │                        parallel analysis ─▶ orchestrator plan
                     │                        single reviewer | parallel reviewers ×N (skills enforced) ─▶ merge
                     │                        verify ─▶ post review (COMMENT only)
                     ▼
                  SQLite store ◀── dashboard (apps/dashboard)
```

| Package | Role |
|---|---|
| `packages/core` | VCS-agnostic pipeline, config, skills, model providers (OpenAI, Anthropic), tools |
| `packages/vcs-github` | GitHub App adapter and review formatting (GitLab/Bitbucket adapters plug in here) |
| `packages/store-sqlite` | Runs, usage, briefs, findings, feedback |
| `apps/server` | Webhook receiver, queue, feedback sync, dashboard |
| `apps/dashboard` | Local web dashboard |
| `tools/local-run` | Review any local branch without GitHub |
| `tools/eval` | Score Diffy against a set of PRs with planted issues (the set, `demo/`, has been removed; add a new one to use it) |

**Security.** Agents only have read-only tools confined to the checkout (no shell, no network, no `.git`). Everything from the PR — code, text, tool output, skills, other agents' output — is wrapped as untrusted data. The GitHub token never stays on disk and never reaches a model. Fork PRs are not reviewed.

## Quick start

```bash
pnpm install
cp .env.example .env        # GitHub App, OPENAI_API_KEY, model names
pnpm server                 # http://localhost:3000 (dashboard) + webhooks via smee
```

Full setup, including creating the GitHub App: [docs/runbook-local.md](docs/runbook-local.md).

Without GitHub:

```bash
pnpm local-run --repo ../some-repo --base main --head my-branch
pnpm eval --only <pr-id>              # scored benchmark run; needs a benchmark set in demo/ (spends tokens)
pnpm dashboard
```

## Status and roadmap

- **M1a (this):** demo-ready on a laptop — GitHub, orchestrator + workers on OpenAI, skills, feedback, dashboard, demo repo, eval.
- **M1b:** workers can run the PR's tests in a sandbox (Docker, then Firecracker) to prove findings.
- **M2:** AWS R&D account — Bedrock, SQS + Fargate, central config repo, budget-based model routing.
- **M3–M4:** learnings from replies, Jira context, GitLab and Bitbucket adapters, billing reports.

Design: [docs/superpowers/specs/2026-11-17-diffy-design.md](docs/superpowers/specs/2026-11-17-diffy-design.md).
