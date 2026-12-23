# Desktop Git and GitHub Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each project in the Diffy desktop app tabs for Pull requests, Branches, Commits, Actions and Review, fed by local `git` and the `gh` CLI, with links out, live refresh, spinners, and one-click Diffy reviews of a PR or branch.

**Architecture:** `diffy-local` gains `git.rs` (local queries over `git`) and `github.rs` (a `GitHub` trait plus `GhCli`, which runs `gh` with a per-project account's token in the child env). The app keeps a per-project `Snapshot` loaded on background threads and polled into the view, the same pattern `start_review` already uses. All logic that can be pure (parsing, rollups, intervals, formatting) is pure and unit-tested; views are verified by running the app.

**Tech Stack:** Rust 1.100.1 (edition 2024), GPUI 0.3, serde/serde_json, chrono (serde) for timestamps, `git` and `gh` 2.100 as subprocesses, tempfile for tests.

**Spec:** `docs/superpowers/specs/2026-12-21-desktop-git-integration-design.md`

## Global Constraints

- Read-only on GitHub: no merge, approve, comment, re-run or close anywhere in the code.
- The app stores no tokens. A token from `gh auth token -h github.com -u <account>` goes only into the `GH_TOKEN` env of that one child process; never `gh auth switch`.
- The working tree changes only on an explicit Check out click, and Check out is refused when `git status --porcelain` is non-empty.
- GitHub failure never hides local data and never blocks the UI thread: every `git`/`gh` call runs off the UI thread.
- Refresh: 5 s while anything in the selected project is pending/running, else 30 s; unselected projects refresh local data every 60 s; only the selected project calls GitHub; never two refreshes of one project in flight.
- Limits: 50 PRs, 30 runs, 100 commits.
- Non-GitHub `origin` (or none): only Branches, Commits and Review tabs show.
- One Diffy review at a time per project.
- `projects.json` written by older builds (no `githubAccount`) must still load.
- `cargo clippy --all-targets -- -D warnings` and `cargo fmt --check` clean after every task. Run from the repo root.

## Review Focus

1. A project whose `origin` is missing, not GitHub, or an unusual URL form (`ssh://git@github.com/o/r.git`, `https://user@github.com/o/r`, trailing slash): expect the right slug or local-only tabs, never an error banner. Tested in Task 2.
2. `gh` missing, logged out, or no account can read the repo: expect one inline message in the GitHub tabs, local tabs fully working. Tested in Task 3 (`GhError::NotInstalled`), Task 4 (`detect_account` → `None`) and Task 6 (`github_error_keeps_local`).
3. `gh pr checks` exits 8 when checks are pending and 1 when some failed, with valid JSON on stdout: expect checks shown, not an error. Tested in Task 3.
4. A PR force-pushed after a Diffy review: expect "outdated", not the old result shown as current. Tested in Task 6.
5. Base branch missing locally, or a branch with no common history: expect "—" for ahead/behind, not a failed Branches tab. Tested in Task 2.

## Scope (cut on 2026-12-22)

This plan ships the parts that make a PR reviewable from the app. The rest waits until those prove useful.

- Task 1 is done: the workspace was committed in `5da9191` and moved to the repo root in `16ffdc7`.
- Task 2: drop `log` and `Commit` stays only as `Branch.last`; drop the `log_limits_and_orders` test.
- Task 3: drop `WorkflowRun`, `runs`, `parse_runs`, the `run_list.json` fixture and the `parses_runs` test; `gh_smoke` calls only `prs`.
- Task 4: as written.
- Task 5: `Tab { PullRequests, Branches, Review }`. Widgets: `button`, `badge`, `relative_time`, `duration`. No `spinner` and no `pulse_dot`: pending shows a static `…`. Build on the app as it is after the cross-provider branch (`Run::Detecting`, `AuthorPrompt`, `launch_review`, `run_in_background`).
- Task 6: `LocalData` has no `log`; `GitHubData` has no `runs`; `next_interval` goes to 5 s on reviewing or a pending PR; no `has_activity` (it only drove the sidebar pulse). `github_error_keeps_local` asserts the local half and that the interval stays 30 s; `running_run_is_5s` is dropped.
- Task 7: Branches tab only.
- Task 8: as written, with `…` in place of spinners.
- Task 9: deferred (Actions tab, sidebar activity).
- Task 10: the "Tabs" section covers the three tabs above.
- Also deferred: the Commits tab and all animation.

---

### Task 1: Baseline commit of the existing Rust workspace

**Files:**
- Commit: `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `rustfmt.toml`, `crates/` (all), `.gitignore`

- [ ] **Step 1: Verify the workspace is green**

Run: `cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`
Expected: 6 tests pass, no warnings, no diff.

- [ ] **Step 2: Commit**

```bash
git add .gitignore Cargo.toml Cargo.lock rust-toolchain.toml rustfmt.toml crates/
git commit -m "feat(rust): Diffy CLI and GPUI desktop app wrapping the local engine"
```

### Task 2: Local git queries (`git.rs`)

**Files:**
- Create: `crates/diffy-local/src/git.rs`
- Modify: `crates/diffy-local/src/lib.rs` (add `pub mod git;`, re-export the types); `Cargo.toml` and `crates/diffy-local/Cargo.toml` (workspace dep `chrono = { version = "0.4", default-features = false, features = ["serde", "clock", "std"] }`)

**Interfaces:**
- Produces:
  - `pub struct Commit { pub sha: String, pub subject: String, pub author: String, pub time: DateTime<Utc> }`
  - `pub struct Branch { pub name: String, pub is_remote: bool, pub is_current: bool, pub ahead_behind: Option<(u32, u32)>, pub last: Commit }`: remote names are `origin/x`; `ahead_behind` is `(ahead, behind)` against base, `None` when not computable.
  - `pub fn github_slug(url: &str) -> Option<String>` (pure) and `pub fn origin_slug(repo: &Path) -> Option<String>`
  - `pub fn branches(repo: &Path, base: &str) -> Result<Vec<Branch>>`: current first, then local by name, then remote by name; skips `*/HEAD`.
  - `pub fn log(repo: &Path, rev: &str, limit: usize) -> Result<Vec<Commit>>`
  - `pub fn is_dirty(repo: &Path) -> Result<bool>`
  - `pub fn switch(repo: &Path, branch: &Branch) -> Result<()>`: local `git switch <name>`; remote `origin/x` `git switch --track origin/x`. Returns Err containing "uncommitted changes" when dirty.
  - `pub fn fetch(repo: &Path, refspec: &str) -> Result<()>`: `git fetch --quiet origin <refspec>`.

Read branches with one `git for-each-ref --format=%(refname)%00%(objectname)%00%(subject)%00%(authorname)%00%(committerdate:unix)%00%(HEAD) refs/heads refs/remotes`, the log with `git log --format=%H%x00%s%x00%an%x00%ct -n <limit> <rev>`, ahead/behind with `git rev-list --left-right --count <base>...<branch>` per branch (`None` on non-zero exit). The existing `registry::branches` stays for the base picker.

- [ ] **Step 1: Write the failing tests** (in `git.rs`; temp repos via `git init -b main` and `git -c user.name=t -c user.email=t@t commit --allow-empty -m ...`)

```rust
#[test] fn slug_from_url_forms() {
    for u in ["git@github.com:Wichtowski/code-diffy.git", "https://github.com/Wichtowski/code-diffy",
              "https://Wichtowski@github.com/Wichtowski/code-diffy.git", "ssh://git@github.com/Wichtowski/code-diffy.git",
              "https://github.com/Wichtowski/code-diffy/"] {
        assert_eq!(github_slug(u).as_deref(), Some("Wichtowski/code-diffy"), "{u}");
    }
    assert_eq!(github_slug("git@gitlab.com:a/b.git"), None);
    assert_eq!(github_slug("/srv/git/repo.git"), None);
}
#[test] fn origin_slug_none_without_origin() { /* temp repo, no remote */ assert_eq!(origin_slug(dir), None); }
#[test] fn branches_ahead_behind_and_current() {
    // main: c1; feat from c1 + c2, c3; main + c4; current = feat
    let b = branches(dir, "main").unwrap();
    assert_eq!(b[0].name, "feat"); assert!(b[0].is_current);
    assert_eq!(b[0].ahead_behind, Some((2, 1)));
    assert_eq!(b[0].last.subject, "c3");
}
#[test] fn branches_missing_base_gives_none() {
    assert!(branches(dir, "does-not-exist").unwrap().iter().all(|x| x.ahead_behind.is_none()));
}
#[test] fn log_limits_and_orders() {
    assert_eq!(log(dir, "feat", 2).unwrap().iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["c3", "c2"]);
}
#[test] fn switch_refuses_dirty_tree() { /* untracked file */ assert!(is_dirty(dir).unwrap()); assert!(switch(dir, &main).unwrap_err().to_string().contains("uncommitted")); }
#[test] fn switch_changes_branch_when_clean() { switch(dir, &main).unwrap(); assert_eq!(branches(dir, "main").unwrap()[0].name, "main"); }
```

- [ ] **Step 2: Run to see them fail** — `cargo test -p diffy-local git::`; Expected: compile errors.
- [ ] **Step 3: Implement the interfaces above in `git.rs`**
- [ ] **Step 4: Run** — `cargo test -p diffy-local`; Expected: 13 pass.
- [ ] **Step 5: Commit**

```bash
git add Cargo.toml Cargo.lock crates/diffy-local
git commit -m "feat(diffy-local): local git queries for branches, log, slug and switch"
```

### Task 3: GitHub data via `gh` (`github.rs`)

**Files:**
- Create: `crates/diffy-local/src/github.rs`; fixtures `crates/diffy-local/tests/fixtures/{pr_list,pr_view,pr_checks,run_list,auth_status}.json` (hand-written, synthetic values, using the field lists below)
- Modify: `crates/diffy-local/src/lib.rs`

**Interfaces:**
- Consumes: `chrono::DateTime<Utc>` (Task 2).
- Produces:
  - `pub enum CheckState { Pass, Fail, Pending, Skipping, Cancel }` (serde lowercase, as `gh pr checks` `bucket`)
  - `pub struct Check { pub name: String, pub workflow: String, pub state: CheckState, pub started_at: Option<DateTime<Utc>>, pub completed_at: Option<DateTime<Utc>>, pub link: String }`
  - `pub struct PullRequest { pub number: u64, pub title: String, pub author: String, pub head_ref: String, pub base_ref: String, pub head_sha: String, pub is_draft: bool, pub review_decision: Option<String>, pub additions: u64, pub deletions: u64, pub updated_at: DateTime<Utc>, pub url: String, pub checks: CheckState }`, where `checks` is `rollup(statusCheckRollup)`.
  - `pub struct PrDetail { pub body: String, pub commits: Vec<PrCommit>, pub checks: Vec<Check> }`; `pub struct PrCommit { pub sha: String, pub headline: String }`
  - `pub struct WorkflowRun { pub id: u64, pub workflow: String, pub title: String, pub branch: String, pub event: String, pub status: String, pub conclusion: Option<String>, pub started_at: Option<DateTime<Utc>>, pub updated_at: DateTime<Utc>, pub url: String }` with `pub fn is_running(&self) -> bool` (`status != "completed"`).
  - `pub fn rollup(items: &[serde_json::Value]) -> CheckState`: any fail → Fail; else any pending → Pending; else Pass (empty → Pass). CheckRun items (`__typename == "CheckRun"`): `status != "COMPLETED"` is pending; `conclusion` in FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED, STARTUP_FAILURE is fail. StatusContext items: `state` FAILURE/ERROR fail, PENDING/EXPECTED pending.
  - `pub enum GhError { NotInstalled, NoAccess, Other(String) }`, implementing `std::error::Error` + `Display`.
  - `pub trait GitHub: Send + Sync { fn accounts(&self) -> Result<Vec<String>, GhError>; fn can_read(&self, account: &str, slug: &str) -> bool; fn prs(&self, account: &str, slug: &str) -> Result<Vec<PullRequest>, GhError>; fn pr_detail(&self, account: &str, slug: &str, number: u64) -> Result<PrDetail, GhError>; fn runs(&self, account: &str, slug: &str) -> Result<Vec<WorkflowRun>, GhError>; fn checkout_pr(&self, account: &str, repo: &Path, number: u64) -> Result<(), GhError>; }`
  - `pub struct GhCli { program: String }` with `Default` (`"gh"`) and `pub fn with_program(p: &str) -> Self` (test hook), implementing `GitHub`.
  - Pure parsers `parse_prs(&str) -> Result<Vec<PullRequest>, GhError>`, `parse_pr_detail(view: &str, checks: &[Check]) -> Result<PrDetail, GhError>`, `parse_runs(&str)`, `parse_accounts(&str)`, and `checks_result(code: i32, stdout: &str, stderr: &str) -> Result<Vec<Check>, GhError>`.

Commands (with `--repo <slug>` where applicable; child env `GH_TOKEN=<gh auth token -h github.com -u account>`, `GH_PROMPT_DISABLED=1`):
- accounts: `gh auth status --json hosts` → `hosts["github.com"][]` with `state == "success"`, `login`, active first.
- can_read: `gh api repos/<slug> --silent`, exit 0.
- prs: `gh pr list --state open --limit 50 --json number,title,author,headRefName,baseRefName,headRefOid,isDraft,reviewDecision,additions,deletions,updatedAt,url,statusCheckRollup`
- pr_detail: `gh pr view <n> --json body,commits` (commits: `oid`, `messageHeadline`) and `gh pr checks <n> --json name,workflow,bucket,startedAt,completedAt,link` through `checks_result`: exit 0, 1 and 8 succeed when stdout parses; empty stdout with "no checks reported" in stderr → empty list; else `Other(stderr)`.
- runs: `gh run list --limit 30 --json databaseId,workflowName,displayTitle,headBranch,event,status,conclusion,startedAt,updatedAt,url`
- checkout_pr: `gh pr checkout <n>` with `current_dir(repo)`.
- Spawn error `ErrorKind::NotFound` → `NotInstalled`; stderr with "Could not resolve to a Repository", "HTTP 404" or "HTTP 403" → `NoAccess`.
- `reviewDecision == ""` → `None`; `0001-01-01T00:00:00Z` timestamps → `None`; empty `conclusion` → `None`.

- [ ] **Step 1: Write the failing tests** (unit tests on fixtures; no network)

```rust
#[test] fn parses_pr_list() { let p = parse_prs(PR_LIST).unwrap();
    assert_eq!(p[0].number, 14); assert_eq!(p[0].author, "Wichtowski"); assert!(p[0].is_draft); assert_eq!(p[0].checks, CheckState::Pending);
    assert_eq!(p[1].review_decision.as_deref(), Some("APPROVED")); assert_eq!(p[1].checks, CheckState::Pass); assert_eq!(p[2].review_decision, None); }
#[test] fn rollup_rules() {
    assert_eq!(rollup(&[]), CheckState::Pass);
    assert_eq!(rollup(&[run("IN_PROGRESS", "")]), CheckState::Pending);
    assert_eq!(rollup(&[run("COMPLETED", "SUCCESS"), run("COMPLETED", "FAILURE")]), CheckState::Fail);
    assert_eq!(rollup(&[ctx("PENDING")]), CheckState::Pending);
    assert_eq!(rollup(&[ctx("ERROR"), run("IN_PROGRESS", "")]), CheckState::Fail); }
#[test] fn parses_checks_with_zero_times() { let c = checks_result(8, PR_CHECKS, "").unwrap(); assert_eq!(c[0].state, CheckState::Pending); assert!(c[0].completed_at.is_none());
    assert_eq!(parse_pr_detail(PR_VIEW, &c).unwrap().commits.len(), 2); }
#[test] fn checks_exit_codes() { assert!(checks_result(1, PR_CHECKS, "").is_ok()); assert!(checks_result(1, "", "boom").is_err());
    assert!(checks_result(1, "", "no checks reported on the 'x' branch").unwrap().is_empty()); }
#[test] fn parses_runs() { let r = parse_runs(RUN_LIST).unwrap(); assert!(r[0].is_running()); assert_eq!(r[1].conclusion.as_deref(), Some("success")); assert_eq!(r[0].conclusion, None); }
#[test] fn parses_accounts_active_first() { assert_eq!(parse_accounts(AUTH_STATUS).unwrap(), ["oskar-wichtowski-wttech", "Wichtowski"]); }
#[test] fn missing_gh_is_not_installed() { assert!(matches!(GhCli::with_program("definitely-not-gh-xyz").accounts(), Err(GhError::NotInstalled))); }
```

- [ ] **Step 2: Run to see them fail** — `cargo test -p diffy-local github::`; Expected: compile errors.
- [ ] **Step 3: Implement the interfaces above in `github.rs`**
- [ ] **Step 4: Run** — `cargo test -p diffy-local`; Expected: all pass.
- [ ] **Step 5: Live smoke test** — add `#[test] #[ignore] fn gh_smoke()` calling `GhCli::default().prs("Wichtowski", "Wichtowski/code-diffy")` and `.runs(..)`, asserting `Ok`. Run: `cargo test -p diffy-local -- --ignored gh_smoke`; Expected: PASS (needs network and the Wichtowski login).
- [ ] **Step 6: Commit**

```bash
git add crates/diffy-local
git commit -m "feat(diffy-local): read PRs, checks and workflow runs through the gh CLI"
```

### Task 4: Account per project

**Files:**
- Modify: `crates/diffy-local/src/registry.rs` (`Project`), `crates/diffy-local/src/github.rs`

**Interfaces:**
- Consumes: `GitHub` (Task 3).
- Produces:
  - `Project.github_account: Option<String>`, `#[serde(default, skip_serializing_if = "Option::is_none")]`, JSON key `githubAccount`.
  - `Registry::set_github_account(&mut self, name: &str, account: Option<&str>) -> Result<()>` (saves).
  - `pub fn detect_account(gh: &dyn GitHub, slug: &str) -> Option<String>`: candidates from `gh.accounts()`, the one equal (case-insensitive) to the slug owner moved first; first `can_read` wins; `None` if none or `accounts()` fails.

- [ ] **Step 1: Write the failing tests** (a `FakeGh` test double with a fixed account list and readable `(account, slug)` set)

```rust
#[test] fn old_projects_json_loads() { /* {"projects":[{"name":"a","path":"/x","base":"main"}]} */ assert_eq!(reg.projects()[0].github_account, None); }
#[test] fn account_round_trips() { reg.set_github_account("a", Some("Wichtowski")).unwrap(); assert_eq!(Registry::load(f).unwrap().projects()[0].github_account.as_deref(), Some("Wichtowski")); }
#[test] fn owner_account_tried_first() { let gh = FakeGh::new(&["work", "Wichtowski"], &[("work", "Wichtowski/r"), ("Wichtowski", "Wichtowski/r")]); assert_eq!(detect_account(&gh, "Wichtowski/r").as_deref(), Some("Wichtowski")); }
#[test] fn falls_back_to_any_reader() { let gh = FakeGh::new(&["work", "Wichtowski"], &[("work", "acme/r")]); assert_eq!(detect_account(&gh, "acme/r").as_deref(), Some("work")); }
#[test] fn none_when_nobody_can_read() { let gh = FakeGh::new(&["work"], &[]); assert_eq!(detect_account(&gh, "acme/r"), None); }
```

- [ ] **Step 2: Run to see them fail** — `cargo test -p diffy-local`; Expected: compile errors.
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** — `cargo test -p diffy-local`; Expected: all pass.
- [ ] **Step 5: Commit** — `git commit -am "feat(diffy-local): remember and detect the gh account per project"`

### Task 5: Split the app, add tabs and animated widgets

**Files:**
- Modify: `crates/diffy-app/src/main.rs` (keeps only `mod` lines and `main()`), `crates/diffy-app/Cargo.toml` (add `chrono.workspace = true`)
- Create: `src/app.rs` (`DiffyApp`, state, actions, `Render`), `src/widgets.rs` (palette consts, `button`, `badge`, `spinner`, `pulse_dot`, `relative_time`, `duration`), `src/views/mod.rs`, `src/views/review.rs` (today's review body, moved unchanged)

**Interfaces:**
- Produces:
  - `pub enum Tab { PullRequests, Branches, Commits, Actions, Review }`; `DiffyApp.tab: Tab`. Until Task 8 lands the default is `Review`; from Task 8 on it is `PullRequests` for projects with a slug, `Branches` otherwise. Tabs a project can't use are not rendered.
  - `pub fn badge(label: impl Into<SharedString>, color: Hsla) -> Div`
  - `pub fn spinner(id: impl Into<ElementId>) -> impl IntoElement`: a glyph from `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏` picked by animation progress, `Animation::new(Duration::from_millis(800)).repeat()` with `with_animation`.
  - `pub fn pulse_dot(id: impl Into<ElementId>, color: Hsla) -> impl IntoElement`: opacity 0.35↔1.0 over 1.2 s, `ease_in_out`, repeating.
  - `pub fn relative_time(t: DateTime<Utc>, now: DateTime<Utc>) -> String`: `"now"` under 60 s, then `"5m"`, `"3h"`, `"2d"` (under 7 days), then `"12 Dec"`.
  - `pub fn duration(secs: u64) -> String`: `"45s"`, `"1m12s"`, `"1h03m"`.

- [ ] **Step 1: Write the failing tests** (in `widgets.rs`)

```rust
#[test] fn relative_times() { let n = Utc.with_ymd_and_hms(2026, 12, 21, 12, 0, 0).unwrap();
    assert_eq!(relative_time(n - TimeDelta::seconds(30), n), "now"); assert_eq!(relative_time(n - TimeDelta::minutes(5), n), "5m");
    assert_eq!(relative_time(n - TimeDelta::hours(3), n), "3h"); assert_eq!(relative_time(n - TimeDelta::days(2), n), "2d");
    assert_eq!(relative_time(n - TimeDelta::days(9), n), "12 Dec"); }
#[test] fn durations() { assert_eq!(duration(45), "45s"); assert_eq!(duration(72), "1m12s"); assert_eq!(duration(3780), "1h03m"); }
```

- [ ] **Step 2: Run to see them fail** — `cargo test -p diffy-app`; Expected: compile errors.
- [ ] **Step 3: Move the code into the new files; add `Tab`, the tab bar and the widgets; show `spinner` in place of the static "Reviewing…" text**
- [ ] **Step 4: Run** — `cargo test -p diffy-app && cargo clippy --all-targets -- -D warnings`; Expected: pass, clean.
- [ ] **Step 5: Run the app** — `cargo run -p diffy-app`; Expected: same behaviour as before on the Review tab, with an animated spinner while reviewing.
- [ ] **Step 6: Commit** — `git add crates/diffy-app && git commit -m "refactor(diffy-app): split into modules, add tabs and animated widgets"`

### Task 6: Snapshots, refresh loop and Diffy results per head

**Files:**
- Create: `crates/diffy-app/src/snapshot.rs`
- Modify: `crates/diffy-app/src/app.rs`

**Interfaces:**
- Consumes: `git::{branches, log, is_dirty, origin_slug}`, `GitHub`, `GhCli`, `detect_account`, `Registry::set_github_account`, `Run` (existing enum).
- Produces:
  - `pub struct LocalData { pub branches: Vec<Branch>, pub log: Vec<Commit>, pub dirty: bool, pub slug: Option<String> }`
  - `pub struct GitHubData { pub account: String, pub prs: Vec<PullRequest>, pub runs: Vec<WorkflowRun> }`
  - `#[derive(Default)] pub struct Snapshot { pub local: Option<Result<LocalData, String>>, pub github: Option<Result<GitHubData, String>>, pub fetched_at: Option<Instant>, pub in_flight: bool }`
  - `pub fn next_interval(s: &Snapshot, reviewing: bool, selected: bool) -> Duration`: not selected → 60 s; selected and (reviewing, any PR `checks == Pending`, or any run `is_running`) → 5 s; else 30 s.
  - `pub fn has_activity(s: &Snapshot, reviewing: bool) -> bool`: reviewing, a pending PR or a running run (drives the sidebar pulse).
  - `pub enum ReviewView<'a> { None, Current(&'a Run), Outdated(&'a Run) }`
  - `pub fn review_for<'a>(runs: &'a HashMap<(String, String), Run>, project: &str, current_head: &str, last_reviewed_head: Option<&str>) -> ReviewView<'a>`: a run at `(project, current_head)` → `Current`; else a run at `(project, last_reviewed_head)` → `Outdated`; else `None`.
  - `DiffyApp` gains `snapshots: HashMap<String, Snapshot>`, `gh: Arc<dyn GitHub>`, and replaces `runs: HashMap<String, Run>` with `runs: HashMap<(String, String), Run>` (key: project, head SHA), `latest_by_project: HashMap<String, String>` (Review tab shows that one), `latest_pr_head: HashMap<(String, u64), String>`. The existing local review records under the resolved `HEAD` SHA (`git rev-parse HEAD` before starting).
  - One `cx.spawn` ticker (1 s) starts a refresh for every project whose `fetched_at + next_interval` has passed and that is not `in_flight`. Loads run on `std::thread`; results come back through `Arc<Mutex<Option<..>>>` as in `start_review`. Local half: `branches(repo, base)`, `log(repo, "HEAD", 100)`, `is_dirty`, `origin_slug`. GitHub half: only for the selected project with `Some(slug)`; account from the project, else `detect_account` (saved on success); `NoAccess` with a saved account clears it and re-detects once; `NotInstalled` shows "Install the GitHub CLI (gh) and run gh auth login". ⟳ sets `fetched_at = None`. Header shows "updated Ns ago".

- [ ] **Step 1: Write the failing tests** (in `snapshot.rs`; small builders `snap(prs, runs)`, `pr(CheckState)`, `running_run()`, `done_run()`)

```rust
#[test] fn idle_selected_is_30s() { assert_eq!(next_interval(&snap(vec![], vec![]), false, true), Duration::from_secs(30)); }
#[test] fn running_run_is_5s() { assert_eq!(next_interval(&snap(vec![], vec![running_run()]), false, true), Duration::from_secs(5)); }
#[test] fn pending_pr_is_5s() { assert_eq!(next_interval(&snap(vec![pr(CheckState::Pending)], vec![]), false, true), Duration::from_secs(5)); }
#[test] fn reviewing_is_5s() { assert_eq!(next_interval(&snap(vec![], vec![]), true, true), Duration::from_secs(5)); }
#[test] fn unselected_is_60s() { assert_eq!(next_interval(&snap(vec![], vec![running_run()]), true, false), Duration::from_secs(60)); }
#[test] fn github_error_keeps_local() { let s = Snapshot { local: Some(Ok(local())), github: Some(Err("x".into())), ..Default::default() };
    assert!(s.local.as_ref().unwrap().is_ok()); assert!(!has_activity(&s, false)); }
#[test] fn review_current_vs_outdated() { let runs = HashMap::from([(("p".into(), "old".into()), done_run())]);
    assert!(matches!(review_for(&runs, "p", "old", Some("old")), ReviewView::Current(_)));
    assert!(matches!(review_for(&runs, "p", "new", Some("old")), ReviewView::Outdated(_)));
    assert!(matches!(review_for(&runs, "p", "new", None), ReviewView::None)); }
```

- [ ] **Step 2: Run to see them fail** — `cargo test -p diffy-app snapshot::`; Expected: compile errors.
- [ ] **Step 3: Implement `snapshot.rs` and wire the ticker and the new run storage into `app.rs`**
- [ ] **Step 4: Run** — `cargo test -p diffy-app && cargo clippy --all-targets -- -D warnings`; Expected: pass, clean.
- [ ] **Step 5: Run the app** — `cargo run -p diffy-app` with this repo registered; Expected: no freezes; with network off, Review still works and no banner appears; "updated Ns ago" ticks.
- [ ] **Step 6: Commit** — `git add crates/diffy-app && git commit -m "feat(diffy-app): background snapshots with adaptive refresh"`

### Task 7: Branches and Commits tabs

**Files:**
- Create: `crates/diffy-app/src/views/branches.rs`, `src/views/commits.rs`
- Modify: `src/app.rs` (tab dispatch, `checkout_branch`, `review_branch`, `commits_branch: Option<String>`)

**Interfaces:**
- Consumes: `LocalData`, `GitHubData`, `git::{switch, log}`, `ReviewRequest { repo, base, head }`, widgets.
- Produces:
  - Branch rows: `●` for current, name, `↑a ↓b` or `—`, last subject, author, `relative_time`, a `#n` badge when an open PR's `head_ref` equals the name without `origin/` (opens the PR URL). Buttons: Check out (hidden for the current branch; disabled with tooltip "Commit or stash changes first" when `dirty`), Review (head = branch name, base = project base).
  - `DiffyApp::checkout_branch(&mut self, b: Branch, cx: &mut Context<Self>)`: `git::switch` off-thread, then force a refresh; errors go to the banner.
  - `DiffyApp::review_branch(&mut self, b: Branch, cx: &mut Context<Self>)`: same path as the existing review with `head = b.name`.
  - Commits: branch picker (local branches; default current); rows: `sha[..7]` (link to `https://github.com/<slug>/commit/<sha>` when slug known, else plain), subject, author, age. Picking a branch loads `git::log(repo, branch, 100)` off-thread.

- [ ] **Step 1: Build and lint** — `cargo build -p diffy-app && cargo clippy --all-targets -- -D warnings`; Expected: clean.
- [ ] **Step 2: Verify in the app** — this repo: Branches lists `feat/desktop-git-integration` (current, first), `m1a`, `main`, then `origin/*`; Commits shows the latest commit of the branch first and its SHA opens GitHub. A repo with no GitHub origin: only Branches, Commits, Review tabs; SHAs are plain text. With an untracked file, Check out is disabled with the tooltip.
- [ ] **Step 3: Commit** — `git add crates/diffy-app && git commit -m "feat(diffy-app): Branches and Commits tabs"`

### Task 8: Pull requests tab, detail, PR review and checkout

**Files:**
- Create: `crates/diffy-app/src/views/prs.rs`
- Modify: `src/app.rs` (`selected_pr: Option<u64>`, `pr_details: HashMap<(String, u64), Result<PrDetail, String>>`, `review_pr`, `checkout_pr`, default tab rule from Task 5)

**Interfaces:**
- Consumes: `GitHubData.prs`, `GitHub::{pr_detail, checkout_pr}`, `git::fetch`, `Engine::review`, `review_for`, `latest_pr_head`, widgets.
- Produces:
  - `pub fn diffy_summary(o: &ReviewOutcome) -> String`: `o.status` when not `"completed"` (e.g. `"skipped"`); `"clean"` with no findings; else the count of the most severe level present, lowercased label (`"2 major"`).
  - PR row: `#n title`, `head → base`, author, `relative_time(updated_at)`, `+a −d`, `draft` badge, review badge (APPROVED green "approved", CHANGES_REQUESTED red "changes", REVIEW_REQUIRED muted "review"), checks (spinner when Pending, ✓ Pass, ✗ Fail), Diffy column from `review_for(.., pr.head_sha, latest_pr_head.get(&(project, n)))`: nothing / spinner while running / `diffy_summary` / `"outdated"` / `"failed"`.
  - Selecting a row loads `pr_detail` off-thread, and reloads it with each snapshot refresh while selected. Detail: body (first 40 lines, plain text), commits (SHA link + headline), checks (spinner and live `duration(now - started_at)` while pending; ✓/✗/– with final duration otherwise; click opens `link`).
  - Buttons: Open on GitHub (`cx.open_url(&pr.url)`), Review, Check out (disabled when `dirty`).
  - `DiffyApp::review_pr(&mut self, pr: PullRequest, cx: &mut Context<Self>)`: off-thread `git::fetch(repo, &format!("pull/{}/head", pr.number))`, `git::fetch(repo, &pr.base_ref)`, then `Engine::review(&ReviewRequest { repo, base: format!("origin/{}", pr.base_ref), head: pr.head_sha.clone() }, ..)`; run stored at `(project, head_sha)`; sets `latest_pr_head[(project, number)]` and `latest_by_project`. All Review buttons of the project are disabled while one runs.
  - `DiffyApp::checkout_pr(&mut self, number: u64, cx: &mut Context<Self>)`: `GitHub::checkout_pr` off-thread, then force a refresh.

- [ ] **Step 1: Write the failing test** (in `prs.rs`)

```rust
#[test] fn diffy_summary_text() {
    assert_eq!(diffy_summary(&outcome("completed", &[Severity::Major, Severity::Major, Severity::Minor])), "2 major");
    assert_eq!(diffy_summary(&outcome("completed", &[Severity::Critical, Severity::Major])), "1 critical");
    assert_eq!(diffy_summary(&outcome("completed", &[])), "clean");
    assert_eq!(diffy_summary(&outcome("skipped", &[])), "skipped"); }
```

- [ ] **Step 2: Run to see it fail** — `cargo test -p diffy-app prs::`; Expected: compile error.
- [ ] **Step 3: Implement `prs.rs` and the app actions**
- [ ] **Step 4: Run** — `cargo test -p diffy-app && cargo clippy --all-targets -- -D warnings`; Expected: pass, clean.
- [ ] **Step 5: Verify in the app** — needs a PR on Wichtowski/code-diffy: ask the user before pushing this branch or opening a draft PR. Expected: the PR shows within 30 s with the draft badge; detail lists commits and checks; Review shows a spinner in the row, then a summary; after a new push to the branch, the row shows "outdated"; Open on GitHub opens the browser; with a dirty tree Check out is disabled.
- [ ] **Step 6: Commit** — `git add crates/diffy-app && git commit -m "feat(diffy-app): Pull requests tab with detail, review and checkout"`

### Task 9: Actions tab and sidebar activity

**Files:**
- Create: `crates/diffy-app/src/views/actions.rs`
- Modify: `src/app.rs` (sidebar, tab labels, ticker repaint), `src/views/mod.rs`

**Interfaces:**
- Consumes: `GitHubData.runs`, `has_activity`, `spinner`, `pulse_dot`, `duration`, `relative_time`.
- Produces:
  - Run rows, running ones first: status (spinner while `is_running`; ✓ success, ✗ failure, – other conclusions), workflow, title, branch, event, duration (`now - started_at` ticking while running, `updated_at - started_at` when done), `relative_time(started_at)`; click opens `url`.
  - Tab labels: `Pull requests n` (open PRs), `Actions ◐n` when n runs are running.
  - Sidebar: `pulse_dot` when `has_activity`, else today's static dot; an open-PR count badge from the project's last snapshot when > 0.
  - The 1 s ticker calls `cx.notify()` only while something in the selected project is running, so an idle app does not repaint.

- [ ] **Step 1: Build and lint** — `cargo build -p diffy-app && cargo clippy --all-targets -- -D warnings`; Expected: clean.
- [ ] **Step 2: Verify in the app** — while a workflow runs (code-diffy has none yet; ask the user before adding one, or use another registered repo that has Actions): spinner and ticking timer, pulsing sidebar dot, refresh every 5 s, back to 30 s after it completes; clicking opens the run. Idle: `top` shows the app near 0% CPU.
- [ ] **Step 3: Commit** — `git add crates/diffy-app && git commit -m "feat(diffy-app): Actions tab and live sidebar activity"`

### Task 10: Docs and final check

**Files:**
- Modify: `crates/README.md` (new "Tabs" section: what each tab shows, how the `gh` account is picked and changed in `projects.json`, refresh rates, read-only on GitHub)

- [ ] **Step 1: Update the README**
- [ ] **Step 2: Full check** — `cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test`; Expected: clean and passing.
- [ ] **Step 3: Commit** — `git commit -am "docs(rust): desktop app tabs and GitHub integration"`
