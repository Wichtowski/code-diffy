# Desktop app: Git and GitHub integration

Date: 2026-12-21. Status: built, except the Commits and Actions tabs, `gh run list` data and all motion, which were cut from this version (see [the plan](../../plan.md)). `can_read` was dropped too: account detection just tries to list the PRs. Where this spec and [crates/README.md](../../../crates/README.md) differ, the README describes what exists.

## Intent

The Diffy desktop app (`crates/diffy-app`, GPUI) today lists registered projects and runs a local Diffy review of `HEAD` against a base branch. That is all it knows. To check a PR, a branch or a CI run you still go to the browser or the terminal.

This change makes each project a working Git and GitHub view: every open PR, every branch, the commit log and GitHub Actions runs, with links out to GitHub, live status for anything in progress, and one-click Diffy reviews of a PR or a branch. The goal is usability: fewer trips to the browser and the terminal.

## Goals

- **Pull requests:** all open PRs of the project's GitHub repo. A row shows number, title, author, head → base, age, size (+/−), draft, review decision, combined checks state, and the Diffy result if this app reviewed that PR head. A selected PR shows a detail panel: body, commits, individual checks (each linking to its log). Actions: Open on GitHub, Review with Diffy, Check out.
- **Branches:** local and remote branches; current-branch marker, ahead/behind against the project base, last commit subject and age, a badge linking to the open PR for that branch. Actions: Check out, Review (branch vs base).
- **Commits:** log of a chosen branch (default: current): short SHA, subject, author, age. Clicking a SHA opens the commit on GitHub.
- **Actions:** recent workflow runs: workflow, title, branch, event, status/conclusion, duration. Running runs get a spinner and a live timer; each row opens the run on GitHub.
- **Review:** the existing review view, unchanged in behaviour.
- **Live:** refresh every 30 s, every 5 s while anything in the project is running (a check, a workflow run, a Diffy review), and on demand (⟳). Header shows "updated N s ago".
- **Motion:** a rotating spinner for running checks, runs and reviews; a pulsing sidebar dot for projects with activity; ticking timers. Nothing decorative beyond that.
- **Accounts:** the GitHub repo comes from the `origin` remote. Each project remembers which `gh` account can read it; detected automatically, changeable.

## Non-goals

- Any write on GitHub: no merge, approve, comment, re-run, close. Read, open and review only.
- Hosts other than GitHub (GitLab, Bitbucket): such projects get the local tabs (Branches, Commits, Review) only.
- Notifications, PRs across all repos ("my inbox"), editing code, diff viewer.

## Anti-goals

- The app must never change the working tree without an explicit Check out click, and must refuse to check out over uncommitted changes.
- No tokens stored by the app: authentication stays with `gh`.
- A slow or failing GitHub call must not freeze the UI or hide local data.

## Constraints

- Rust code wraps tools; it does not reimplement them (existing pattern: `diffy-local` wraps the TypeScript engine).
- GPUI 0.3: `Animation::new(d).repeat()` + `with_animation` for motion, `cx.open_url` for links, background work on threads with results polled into the view (existing pattern in `start_review`).
- `gh` 2.100 is installed with two accounts; the active one is the work account.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Local `git` for branches/commits/ahead-behind; `gh` CLI (`gh pr list --json`, `gh pr view --json`, `gh run list --json`) for GitHub data | Reuses existing logins incl. both accounts, no tokens, same wrap-a-tool pattern; one process per call, fine at 5–30 s polling |
| B | Native client (octocrab) with the token from `gh auth token` | Typed, faster, ETag polling; more code, new deps, own pagination/rate limits |
| C | Through the Diffy server (`packages/vcs-github`) | Needs the webhook server running for a local tool; rejected |

The user picked A. GitHub access sits behind a small trait so B can replace it without touching the UI.

## Design

### Crate layout

- `diffy-local` gains:
  - `git.rs`: local git queries. `branches(repo, base) -> Vec<Branch>` (name, is_remote, is_current, ahead/behind vs base, last commit sha/subject/author/time), `log(repo, rev, limit) -> Vec<Commit>`, `github_slug(repo) -> Option<String>` (parses the `origin` URL, SSH and HTTPS, strips `.git` and any `user@`), `is_dirty(repo)`, `switch(repo, branch)`, `fetch(repo, refspec)`.
  - `github.rs`: `trait GitHub { prs, pr_detail, runs, accounts, can_read, checkout_pr }` and `GhCli` implementing it. Each call runs `gh` with `GH_TOKEN` set from `gh auth token -h github.com -u <account>` in the child's environment only, so the active account is never switched.
  - Types: `PullRequest`, `PrDetail`, `Check` (name, bucket pass/fail/pending/skipping/cancel, started, completed, link), `WorkflowRun`, `Branch`, `Commit`. Serde from `gh` JSON (camelCase).
- `registry.rs`: `Project` gains `github_account: Option<String>` (serde default, so an old `projects.json` still loads).
- `diffy-app`: split `main.rs` into `app.rs` (state, refresh scheduling), `views/{prs,branches,commits,actions,review}.rs`, `widgets.rs` (button, spinner, pulse dot, badge, relative time).

### Data flow

- Per project, a `Snapshot { local: Result<LocalData>, github: Option<Result<GitHubData>>, fetched_at }`. Local and GitHub halves load independently on background threads; either failing shows an inline error in its tabs while the other still renders.
- Only the selected project polls GitHub; others refresh local data and their sidebar summary every 60 s. Interval 5 s if anything is pending or running, else 30 s. A refresh never starts while the previous one for that project is in flight.
- Account detection on first GitHub load: if the slug owner equals a logged-in account, try it first; then the rest in `gh auth status` order; the first that `can_read` wins and is saved to the project. A later 404/403 clears it and re-detects once.

### PR review flow

Review on a PR: `git fetch origin pull/N/head` and `git fetch origin <baseRefName>`, then run the existing `Engine::review` with head = the PR's `headRefOid` and base = `origin/<baseRefName>` (local-run accepts any commit-ish). Works for fork PRs and for branches not checked out. Results are kept in memory keyed by `(project, head_sha)`; the PR row shows the result for the PR's current head, or "outdated" if only an older head was reviewed.

### Check out

Disabled with a tooltip when the working tree is dirty. A PR: `gh pr checkout N` (same account env). A branch: `git switch <name>`; a remote-only branch: `git switch --track origin/<name>`. Errors go to the banner.

## Left to the builder

- Exact visuals within the existing palette; spinner glyphs and timing; column widths.
- Limits (suggested: 50 PRs, 30 runs, 100 commits).
- PR detail fetched on selection (suggested) rather than prefetched.

## Calls made without the user (correct if wrong)

- Diffy results per PR live in memory for the app session only; reading the SQLite run store is later work.
- Only the selected project polls GitHub, to stay well inside rate limits.
- Reviewing a PR runs `git fetch` in the user's repo (adds objects and updates `origin/<base>`, nothing else).
- The account per project is detected automatically and stored in `projects.json`.
- Sidebar PR counts and activity dots for unselected projects come from that project's last GitHub fetch (they may be a little stale) plus live local review state.
- One Diffy review at a time per project, as today; Review buttons are disabled while one runs.
