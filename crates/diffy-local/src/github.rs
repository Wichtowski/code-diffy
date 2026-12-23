//! Read-only GitHub data (pull requests, checks, accounts) through the `gh` CLI.
//!
//! Each call runs `gh` with one account's token in that child's `GH_TOKEN`: Diffy stores no tokens
//! and never switches the user's active `gh` account.

use std::fmt;
use std::io::ErrorKind;
use std::path::Path;
use std::process::{Command, Output};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckState {
    Pass,
    Fail,
    Pending,
    Skipping,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    #[serde(default)]
    pub workflow: String,
    #[serde(rename = "bucket")]
    pub state: CheckState,
    #[serde(default, deserialize_with = "opt_time")]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(default, deserialize_with = "opt_time")]
    pub completed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub link: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub author: String,
    pub head_ref: String,
    pub base_ref: String,
    pub head_sha: String,
    pub is_draft: bool,
    pub review_decision: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub updated_at: DateTime<Utc>,
    pub url: String,
    /// Roll-up of the PR's checks.
    pub checks: CheckState,
    /// The head branch lives in a fork.
    pub is_cross_repo: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrCommit {
    pub sha: String,
    pub headline: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PrDetail {
    pub body: String,
    pub commits: Vec<PrCommit>,
    pub checks: Vec<Check>,
}

#[derive(Debug)]
pub enum GhError {
    NotInstalled,
    NoAccess,
    Other(String),
}

impl fmt::Display for GhError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GhError::NotInstalled => f.write_str("Install the GitHub CLI (gh) and run gh auth login"),
            GhError::NoAccess => f.write_str("No gh account can read this repository"),
            GhError::Other(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for GhError {}

pub trait GitHub: Send + Sync {
    fn accounts(&self) -> Result<Vec<String>, GhError>;
    fn can_read(&self, account: &str, slug: &str) -> bool;
    fn prs(&self, account: &str, slug: &str) -> Result<Vec<PullRequest>, GhError>;
    fn pr_detail(&self, account: &str, slug: &str, number: u64) -> Result<PrDetail, GhError>;
    /// `gh pr checkout` of PR `number` in `slug` into the clone at `repo`, with git hooks off (the
    /// PR's code may define them). Refused when the working tree has uncommitted changes.
    fn checkout_pr(&self, account: &str, slug: &str, repo: &Path, number: u64) -> Result<(), GhError>;
}

/// The first account that can read `slug`, trying the one named like the slug's owner first.
pub fn detect_account(gh: &dyn GitHub, slug: &str) -> Option<String> {
    let mut accounts = gh.accounts().ok()?;
    let owner = slug.split('/').next().unwrap_or("");
    if let Some(i) = accounts.iter().position(|a| a.eq_ignore_ascii_case(owner)) {
        let a = accounts.remove(i);
        accounts.insert(0, a);
    }
    accounts.into_iter().find(|a| gh.can_read(a, slug))
}

/// Any failing check wins, then any pending one; otherwise (including no checks) pass.
pub fn rollup(items: &[Value]) -> CheckState {
    let mut pending = false;
    for item in items {
        let s = |k: &str| item.get(k).and_then(Value::as_str).unwrap_or("");
        let (fail, wait) = if s("__typename") == "CheckRun" {
            let done = s("status") == "COMPLETED";
            (done && matches!(s("conclusion"), "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"), !done)
        } else {
            (matches!(s("state"), "FAILURE" | "ERROR"), matches!(s("state"), "PENDING" | "EXPECTED"))
        };
        if fail {
            return CheckState::Fail;
        }
        pending |= wait;
    }
    if pending { CheckState::Pending } else { CheckState::Pass }
}

/// `gh`'s "no time" (`0001-01-01T00:00:00Z`) and empty strings become `None`.
fn opt_time<'de, D: Deserializer<'de>>(d: D) -> Result<Option<DateTime<Utc>>, D::Error> {
    let s: Option<String> = Option::deserialize(d)?;
    Ok(s.filter(|s| !s.is_empty() && !s.starts_with("0001-")).and_then(|s| s.parse().ok()))
}

fn bad_json(what: &str, e: serde_json::Error) -> GhError {
    GhError::Other(format!("unexpected gh output for {what}: {e}"))
}

pub fn parse_prs(json: &str) -> Result<Vec<PullRequest>, GhError> {
    #[derive(Deserialize)]
    struct Author {
        login: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Raw {
        number: u64,
        title: String,
        author: Option<Author>,
        head_ref_name: String,
        base_ref_name: String,
        head_ref_oid: String,
        #[serde(default)]
        is_draft: bool,
        #[serde(default)]
        review_decision: Option<String>,
        #[serde(default)]
        additions: u64,
        #[serde(default)]
        deletions: u64,
        updated_at: DateTime<Utc>,
        url: String,
        #[serde(default)]
        status_check_rollup: Option<Vec<Value>>,
        #[serde(default)]
        is_cross_repository: bool,
    }
    let raw: Vec<Raw> = serde_json::from_str(json).map_err(|e| bad_json("pr list", e))?;
    Ok(raw
        .into_iter()
        .map(|r| PullRequest {
            number: r.number,
            title: r.title,
            author: r.author.map(|a| a.login).unwrap_or_default(),
            head_ref: r.head_ref_name,
            base_ref: r.base_ref_name,
            head_sha: r.head_ref_oid,
            is_draft: r.is_draft,
            review_decision: r.review_decision.filter(|d| !d.is_empty()),
            additions: r.additions,
            deletions: r.deletions,
            updated_at: r.updated_at,
            url: r.url,
            checks: rollup(r.status_check_rollup.as_deref().unwrap_or(&[])),
            is_cross_repo: r.is_cross_repository,
        })
        .collect())
}

pub fn parse_pr_detail(view: &str, checks: &[Check]) -> Result<PrDetail, GhError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawCommit {
        oid: String,
        message_headline: String,
    }
    #[derive(Deserialize)]
    struct Raw {
        #[serde(default)]
        body: String,
        #[serde(default)]
        commits: Vec<RawCommit>,
    }
    let raw: Raw = serde_json::from_str(view).map_err(|e| bad_json("pr view", e))?;
    Ok(PrDetail {
        body: raw.body,
        commits: raw.commits.into_iter().map(|c| PrCommit { sha: c.oid, headline: c.message_headline }).collect(),
        checks: checks.to_vec(),
    })
}

/// Logged-in github.com accounts, the active one first.
pub fn parse_accounts(json: &str) -> Result<Vec<String>, GhError> {
    #[derive(Deserialize)]
    struct Account {
        state: String,
        #[serde(default)]
        active: bool,
        login: String,
    }
    #[derive(Deserialize)]
    struct Raw {
        #[serde(default)]
        hosts: std::collections::HashMap<String, Vec<Account>>,
    }
    let raw: Raw = serde_json::from_str(json).map_err(|e| bad_json("auth status", e))?;
    let mut list: Vec<Account> =
        raw.hosts.into_iter().filter(|(h, _)| h == "github.com").flat_map(|(_, a)| a).filter(|a| a.state == "success").collect();
    list.sort_by_key(|a| !a.active);
    Ok(list.into_iter().map(|a| a.login).collect())
}

/// `gh pr checks` exits 8 while checks are pending and 1 when some failed, still printing valid JSON.
pub fn checks_result(code: i32, stdout: &str, stderr: &str) -> Result<Vec<Check>, GhError> {
    if matches!(code, 0 | 1 | 8) && !stdout.trim().is_empty() {
        return serde_json::from_str(stdout).map_err(|e| bad_json("pr checks", e));
    }
    if stdout.trim().is_empty() && stderr.contains("no checks reported") {
        return Ok(Vec::new());
    }
    Err(classify(stderr.trim()))
}

fn classify(stderr: &str) -> GhError {
    if ["Could not resolve to a Repository", "HTTP 404", "HTTP 403"].iter().any(|m| stderr.contains(m)) {
        GhError::NoAccess
    } else {
        GhError::Other(stderr.to_string())
    }
}

pub struct GhCli {
    program: String,
}

impl Default for GhCli {
    fn default() -> Self {
        Self::with_program("gh")
    }
}

impl GhCli {
    /// Run another binary in place of `gh` (tests).
    pub fn with_program(p: &str) -> Self {
        Self { program: p.to_string() }
    }

    fn spawn(&self, args: &[&str], token: Option<&str>, dir: Option<&Path>) -> Result<Output, GhError> {
        self.spawn_with(args, token, dir, &[])
    }

    fn spawn_with(&self, args: &[&str], token: Option<&str>, dir: Option<&Path>, env: &[(&str, &str)]) -> Result<Output, GhError> {
        let mut cmd = Command::new(&self.program);
        cmd.envs(env.iter().copied());
        cmd.args(args)
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env_remove("GITHUB_TOKEN")
            .env_remove("GH_REPO")
            .env_remove("GH_HOST");
        if let Some(t) = token {
            cmd.env("GH_TOKEN", t);
        }
        if let Some(d) = dir {
            cmd.current_dir(d);
        }
        cmd.output().map_err(|e| if e.kind() == ErrorKind::NotFound { GhError::NotInstalled } else { GhError::Other(e.to_string()) })
    }

    fn token(&self, account: &str) -> Result<String, GhError> {
        let out = self.spawn(&["auth", "token", "--hostname=github.com", &format!("--user={account}")], None, None)?;
        let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.status.success() || token.is_empty() {
            return Err(GhError::NoAccess);
        }
        Ok(token)
    }

    /// Run `gh` as `account` and return stdout, mapping failures to [`GhError`].
    fn run(&self, account: &str, args: &[&str]) -> Result<String, GhError> {
        let out = self.spawn(args, Some(&self.token(account)?), None)?;
        if !out.status.success() {
            return Err(classify(String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }
}

impl GitHub for GhCli {
    fn accounts(&self) -> Result<Vec<String>, GhError> {
        let out = self.spawn(&["auth", "status", "--json", "hosts"], None, None)?;
        parse_accounts(&String::from_utf8_lossy(&out.stdout))
    }

    fn can_read(&self, account: &str, slug: &str) -> bool {
        self.run(account, &["api", &format!("repos/{slug}"), "--silent"]).is_ok()
    }

    fn prs(&self, account: &str, slug: &str) -> Result<Vec<PullRequest>, GhError> {
        let fields = "number,title,author,headRefName,baseRefName,headRefOid,isDraft,reviewDecision,additions,deletions,updatedAt,url,statusCheckRollup,isCrossRepository";
        parse_prs(
            &self.run(account, &["pr", "list", &format!("--repo={slug}"), "--state=open", "--limit=50", &format!("--json={fields}")])?,
        )
    }

    fn pr_detail(&self, account: &str, slug: &str, number: u64) -> Result<PrDetail, GhError> {
        let n = number.to_string();
        let repo = format!("--repo={slug}");
        let view = self.run(account, &["pr", "view", &n, &repo, "--json=body,commits"])?;
        let out = self.spawn(
            &["pr", "checks", &n, &repo, "--json=name,workflow,bucket,startedAt,completedAt,link"],
            Some(&self.token(account)?),
            None,
        )?;
        let checks =
            checks_result(out.status.code().unwrap_or(-1), &String::from_utf8_lossy(&out.stdout), &String::from_utf8_lossy(&out.stderr))?;
        parse_pr_detail(&view, &checks)
    }

    fn checkout_pr(&self, account: &str, slug: &str, repo: &Path, number: u64) -> Result<(), GhError> {
        match crate::git::is_dirty(repo) {
            Ok(false) => {}
            Ok(true) => return Err(GhError::Other(format!("{} has uncommitted changes: commit or stash them first", repo.display()))),
            Err(e) => return Err(GhError::Other(e.to_string())),
        }
        let out = self.spawn_with(
            &["pr", "checkout", &number.to_string(), &format!("--repo={slug}")],
            Some(&self.token(account)?),
            Some(repo),
            &crate::git::NO_REPO_COMMANDS,
        )?;
        if !out.status.success() {
            return Err(classify(String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PR_LIST: &str = include_str!("../tests/fixtures/pr_list.json");
    const PR_VIEW: &str = include_str!("../tests/fixtures/pr_view.json");
    const PR_CHECKS: &str = include_str!("../tests/fixtures/pr_checks.json");
    const AUTH_STATUS: &str = include_str!("../tests/fixtures/auth_status.json");

    fn run(status: &str, conclusion: &str) -> serde_json::Value {
        json!({"__typename": "CheckRun", "status": status, "conclusion": conclusion})
    }
    fn ctx(state: &str) -> serde_json::Value {
        json!({"__typename": "StatusContext", "state": state})
    }

    #[test]
    fn parses_pr_list() {
        let p = parse_prs(PR_LIST).unwrap();
        assert_eq!(p.len(), 3);
        assert_eq!(p[0].number, 14);
        assert_eq!(p[0].author, "Wichtowski");
        assert!(p[0].is_draft);
        assert_eq!(p[0].checks, CheckState::Pending);
        assert_eq!(p[0].head_ref, "desktop-git");
        assert_eq!(p[0].head_sha, "1111111111111111111111111111111111111111");
        assert_eq!((p[0].additions, p[0].deletions), (120, 7));
        assert_eq!(p[1].review_decision.as_deref(), Some("APPROVED"));
        assert_eq!(p[1].checks, CheckState::Pass);
        assert_eq!(p[2].review_decision, None);
        assert_eq!(p[2].checks, CheckState::Pass);
        assert!(!p[0].is_cross_repo);
        assert!(p[1].is_cross_repo);
        assert!(!p[2].is_cross_repo, "missing field reads as same-repo");
    }

    #[test]
    fn rollup_rules() {
        assert_eq!(rollup(&[]), CheckState::Pass);
        assert_eq!(rollup(&[run("IN_PROGRESS", "")]), CheckState::Pending);
        assert_eq!(rollup(&[run("COMPLETED", "SUCCESS"), run("COMPLETED", "FAILURE")]), CheckState::Fail);
        assert_eq!(rollup(&[run("COMPLETED", "TIMED_OUT")]), CheckState::Fail);
        assert_eq!(rollup(&[run("COMPLETED", "SKIPPED"), run("COMPLETED", "NEUTRAL")]), CheckState::Pass);
        assert_eq!(rollup(&[ctx("PENDING")]), CheckState::Pending);
        assert_eq!(rollup(&[ctx("ERROR"), run("IN_PROGRESS", "")]), CheckState::Fail);
    }

    #[test]
    fn parses_checks_with_zero_times() {
        let c = checks_result(8, PR_CHECKS, "").unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].state, CheckState::Pending);
        assert!(c[0].completed_at.is_none());
        assert!(c[0].started_at.is_some());
        assert_eq!(c[1].state, CheckState::Pass);
        assert_eq!(c[1].workflow, "ci");
        let d = parse_pr_detail(PR_VIEW, &c).unwrap();
        assert_eq!(d.commits.len(), 2);
        assert_eq!(d.commits[1].headline, "fix: tab order");
        assert_eq!(d.checks.len(), 2);
        assert!(d.body.starts_with("Adds tabs."));
    }

    #[test]
    fn checks_exit_codes() {
        assert!(checks_result(0, PR_CHECKS, "").is_ok());
        assert!(checks_result(1, PR_CHECKS, "").is_ok());
        assert!(checks_result(1, "", "boom").is_err());
        assert!(checks_result(1, "", "no checks reported on the 'x' branch").unwrap().is_empty());
        assert!(matches!(checks_result(1, "", "GraphQL: Could not resolve to a Repository with the name 'a/b'."), Err(GhError::NoAccess)));
        assert!(checks_result(2, PR_CHECKS, "").is_err());
    }

    #[test]
    fn parses_accounts_active_first() {
        assert_eq!(parse_accounts(AUTH_STATUS).unwrap(), ["oskar-wichtowski-wttech", "Wichtowski"]);
        assert!(parse_accounts(r#"{"hosts": {}}"#).unwrap().is_empty());
    }

    #[test]
    fn classifies_errors() {
        assert!(matches!(classify("HTTP 404: Not Found (https://api.github.com/repos/a/b)"), GhError::NoAccess));
        assert!(matches!(classify("HTTP 403: Resource not accessible"), GhError::NoAccess));
        assert!(matches!(classify("something else"), GhError::Other(m) if m == "something else"));
    }

    #[test]
    fn missing_gh_is_not_installed() {
        assert!(matches!(GhCli::with_program("definitely-not-gh-xyz").accounts(), Err(GhError::NotInstalled)));
    }

    #[test]
    fn checkout_refuses_dirty_tree() {
        let t = tempfile::TempDir::new().unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).arg(t.path()).status().unwrap().success());
        std::fs::write(t.path().join("x"), "1").unwrap();
        let e = GhCli::with_program("definitely-not-gh-xyz").checkout_pr("a", "o/r", t.path(), 1).unwrap_err();
        assert!(e.to_string().contains("uncommitted changes"), "{e}");
    }

    /// A stand-in `gh` that prints a token for `auth token` and records argv and env for anything else.
    fn recording_gh(dir: &Path) -> GhCli {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join("gh");
        let out = dir.join("out");
        std::fs::write(
            &script,
            format!("#!/bin/sh\nif [ \"$1\" = auth ]; then echo tok; exit 0; fi\necho \"$@\" > {0}.args\nenv > {0}.env\n", out.display()),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        GhCli::with_program(script.to_str().unwrap())
    }

    #[test]
    fn checkout_names_the_repo_and_disables_hooks() {
        let t = tempfile::TempDir::new().unwrap();
        let repo = t.path().join("r");
        assert!(std::process::Command::new("git").args(["init", "-q"]).arg(&repo).status().unwrap().success());
        recording_gh(t.path()).checkout_pr("a", "o/r", &repo, 7).unwrap();
        let args = std::fs::read_to_string(t.path().join("out.args")).unwrap();
        assert_eq!(args.trim(), "pr checkout 7 --repo=o/r");
        let env = std::fs::read_to_string(t.path().join("out.env")).unwrap();
        assert!(env.contains("GIT_CONFIG_KEY_0=core.hooksPath\n"), "{env}");
        assert!(env.contains("GIT_CONFIG_VALUE_0=/dev/null\n"));
        assert!(env.contains("GIT_CONFIG_COUNT=2\n"));
        assert!(env.contains("GIT_CONFIG_KEY_1=core.fsmonitor\n"));
        assert!(!env.lines().any(|l| l.starts_with("GH_REPO=") || l.starts_with("GH_HOST=")));
    }

    struct FakeGh {
        accounts: Vec<String>,
        readable: Vec<(String, String)>,
    }

    impl FakeGh {
        fn new(accounts: &[&str], readable: &[(&str, &str)]) -> Self {
            Self {
                accounts: accounts.iter().map(|a| a.to_string()).collect(),
                readable: readable.iter().map(|(a, s)| (a.to_string(), s.to_string())).collect(),
            }
        }
    }

    impl GitHub for FakeGh {
        fn accounts(&self) -> Result<Vec<String>, GhError> {
            if self.accounts.is_empty() { Err(GhError::NotInstalled) } else { Ok(self.accounts.clone()) }
        }
        fn can_read(&self, account: &str, slug: &str) -> bool {
            self.readable.iter().any(|(a, s)| a == account && s == slug)
        }
        fn prs(&self, _: &str, _: &str) -> Result<Vec<PullRequest>, GhError> {
            Ok(Vec::new())
        }
        fn pr_detail(&self, _: &str, _: &str, _: u64) -> Result<PrDetail, GhError> {
            Err(GhError::NoAccess)
        }
        fn checkout_pr(&self, _: &str, _: &str, _: &Path, _: u64) -> Result<(), GhError> {
            Ok(())
        }
    }

    #[test]
    fn owner_account_tried_first() {
        let gh = FakeGh::new(&["work", "Wichtowski"], &[("work", "Wichtowski/r"), ("Wichtowski", "Wichtowski/r")]);
        assert_eq!(detect_account(&gh, "Wichtowski/r").as_deref(), Some("Wichtowski"));
    }

    #[test]
    fn owner_match_ignores_case() {
        let gh = FakeGh::new(&["work", "Wichtowski"], &[("work", "wichtowski/r"), ("Wichtowski", "wichtowski/r")]);
        assert_eq!(detect_account(&gh, "wichtowski/r").as_deref(), Some("Wichtowski"));
    }

    #[test]
    fn falls_back_to_any_reader() {
        let gh = FakeGh::new(&["work", "Wichtowski"], &[("work", "acme/r")]);
        assert_eq!(detect_account(&gh, "acme/r").as_deref(), Some("work"));
    }

    #[test]
    fn none_when_nobody_can_read() {
        assert_eq!(detect_account(&FakeGh::new(&["work"], &[]), "acme/r"), None);
        assert_eq!(detect_account(&FakeGh::new(&[], &[]), "acme/r"), None);
    }

    #[test]
    #[ignore = "needs network and a gh login"]
    fn gh_smoke() {
        let gh = GhCli::default();
        let account = gh.accounts().unwrap().remove(0);
        assert!(gh.can_read(&account, "cli/cli"));
        assert!(!gh.prs(&account, "cli/cli").unwrap().is_empty());
    }
}
