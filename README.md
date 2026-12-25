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
| `packages/core` | VCS-agnostic pipeline, config, skills, model providers (OpenAI and Anthropic APIs; Claude Code, Codex, Copilot and Devin CLIs), tools |
| `packages/vcs-github` | GitHub App adapter and review formatting (GitLab/Bitbucket adapters plug in here) |
| `packages/store-sqlite` | Runs, usage, briefs, findings, feedback |
| `apps/server` | Webhook receiver, queue, feedback sync, dashboard |
| `apps/dashboard` | Local web dashboard |
| `tools/local-run` | Review any local branch without GitHub |
| `crates/` | `diffy` CLI and desktop app for local projects ([crates/README.md](crates/README.md)) |
| `tools/eval` | Score Diffy against the planted-bug cases in `eval/` |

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
pnpm eval [--only missing-await,off-by-one] [--reviewer auto]   # scored run over eval/ (spends quota or tokens)
pnpm dashboard
pnpm test                             # unit tests (no model calls)
```

### Local reviews: a second opinion from a different AI

Local reviews (`pnpm local-run`, the `diffy` CLI and the desktop app in `crates/`) run on the AI subscriptions already logged in on your machine: Claude Code (`claude`), Codex (`codex`) and Devin (`devin`); Copilot (`copilot`) is off until its isolation is verified (`DIFFY_COPILOT=1` to try it). Diffy works out which model family wrote the change and picks a reviewer from a different one.

- **Who wrote it:** `Co-Authored-By` trailers and bot authors in the commits (Claude, Codex, Copilot, Devin), branch prefixes (`claude/`, `codex/`, …); else the project's setting (`diffy written-with <project> <family>`); else `--written-with <family,…>` or the app's picker.
- **Who reviews:** the first logged-in CLI, in `DIFFY_REVIEWERS` order (default `codex,claude-code,copilot,devin`), whose model family did not write it. If only the author's family is available, the review says "same family". If that CLI has hit its usage limit, the next one takes over and the review says so; Diffy never moves to paid API keys on its own. `--reviewer <cli>` forces one (no swapping); `--reviewer api` uses API keys as configured (`DIFFY_PROVIDER`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`).
- **Safety:** the CLI runs in an empty temp dir with all its own tools off (no shell, file access, web), reads the code only through Diffy's read-only tools over a local MCP server, and gets no API keys from your environment. Nothing is written to your CLI settings.
- **Cost:** shown as "subscription". `DIFFY_CLI_SESSIONS` (default 1) limits parallel sessions per CLI, `DIFFY_CLI_TIMEOUT_MS` (default 15 min) caps one session, `DIFFY_CLI_MODELS` (JSON) overrides the model per CLI, family and tier, and `DIFFY_CLI_LOG_DIR` keeps each session's output for debugging.

The webhook server and `pnpm review-pr` use API keys only: personal subscriptions behind a shared server would break the vendors' terms, so they refuse `DIFFY_PROVIDER=auto` or a CLI name.

## Status and roadmap

Working today: local reviews through subscription CLIs (CLI and desktop app), the GitHub App server on API keys, skills, feedback, dashboard and eval.

What comes next, and what has not been verified yet: [docs/plan.md](docs/plan.md).

Design: [docs/superpowers/specs/2026-11-17-diffy-design.md](docs/superpowers/specs/2026-11-17-diffy-design.md).
