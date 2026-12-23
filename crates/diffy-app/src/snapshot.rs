//! Per-project data loaded off the UI thread: local git state and, for the selected project, GitHub.

use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};

use diffy_local::git::{self, Branch};
use diffy_local::github::{CheckState, GhError, GitHub, PullRequest, detect_account};

use crate::app::Run;

#[derive(Debug, Clone)]
pub struct LocalData {
    pub branches: Vec<Branch>,
    pub dirty: bool,
    pub slug: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GitHubData {
    pub account: String,
    pub prs: Vec<PullRequest>,
}

#[derive(Debug, Default)]
pub struct Snapshot {
    pub local: Option<Result<LocalData, String>>,
    pub github: Option<Result<GitHubData, String>>,
    pub fetched_at: Option<Instant>,
    pub in_flight: bool,
}

impl Snapshot {
    pub fn slug(&self) -> Option<&str> {
        self.local.as_ref()?.as_ref().ok()?.slug.as_deref()
    }

    pub fn prs(&self) -> &[PullRequest] {
        match &self.github {
            Some(Ok(g)) => &g.prs,
            _ => &[],
        }
    }

    pub fn is_due(&self, interval: Duration) -> bool {
        !self.in_flight && self.fetched_at.is_none_or(|t| t.elapsed() >= interval)
    }
}

/// 60 s for projects not on screen; 5 s for the selected one while a review or a PR check is
/// running; otherwise 30 s.
pub fn next_interval(s: &Snapshot, reviewing: bool, selected: bool) -> Duration {
    if !selected {
        Duration::from_secs(60)
    } else if reviewing || s.prs().iter().any(|p| p.checks == CheckState::Pending) {
        Duration::from_secs(5)
    } else {
        Duration::from_secs(30)
    }
}

/// Runs are filed per base and head: the same commit reviewed against another base is another result.
pub fn run_key(base: &str, head: &str) -> String {
    format!("{base}..{head}")
}

/// The base a PR review compares against: `origin`'s branch by full refname, so a tag of the same
/// name can't stand in for it.
pub fn pr_base(base_ref: &str) -> String {
    format!("refs/remotes/origin/{base_ref}")
}

pub enum ReviewView<'a> {
    None,
    Current(&'a Run),
    Outdated(&'a Run),
}

/// The run filed under `current` (a [`run_key`]); else the last one, now outdated; else none.
pub fn review_for<'a>(
    runs: &'a HashMap<(String, String), Run>,
    project: &str,
    current_head: &str,
    last_reviewed_head: Option<&str>,
) -> ReviewView<'a> {
    let get = |head: &str| runs.get(&(project.to_string(), head.to_string()));
    if let Some(r) = get(current_head) {
        ReviewView::Current(r)
    } else if let Some(r) = last_reviewed_head.and_then(get) {
        ReviewView::Outdated(r)
    } else {
        ReviewView::None
    }
}

/// Local half: branches against `base`, a dirty flag and the GitHub slug of `origin`.
pub fn load_local(repo: &Path, base: &str) -> Result<LocalData, String> {
    Ok(LocalData {
        branches: git::branches(repo, base).map_err(|e| format!("{e:#}"))?,
        dirty: git::is_dirty(repo).map_err(|e| format!("{e:#}"))?,
        slug: git::origin_slug(repo),
    })
}

/// GitHub half. Uses the saved account, else detects one; an account that lost access is dropped
/// and detection runs once more. The second value is `Some(new)` when the saved account should
/// change (`Some(None)`: forget it).
pub fn load_github(gh: &dyn GitHub, saved: Option<&str>, slug: &str) -> (Result<GitHubData, String>, Option<Option<String>>) {
    if let Err(GhError::NotInstalled) = gh.accounts() {
        return (Err(GhError::NotInstalled.to_string()), None);
    }
    let no_reader = || format!("No gh account can read {slug}. Run gh auth login with an account that can.");
    if let Some(account) = saved {
        match gh.prs(account, slug) {
            Ok(prs) => return (Ok(GitHubData { account: account.to_string(), prs }), None),
            Err(GhError::NoAccess) => {}
            Err(e) => return (Err(e.to_string()), None),
        }
    }
    let Some(account) = detect_account(gh, slug) else {
        return (Err(no_reader()), saved.map(|_| None));
    };
    let save = (saved != Some(account.as_str())).then(|| Some(account.clone()));
    match gh.prs(&account, slug) {
        Ok(prs) => (Ok(GitHubData { account, prs }), save),
        Err(GhError::NoAccess) => (Err(no_reader()), saved.map(|_| None)),
        Err(e) => (Err(e.to_string()), save),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use diffy_local::github::{GhError, PrDetail};
    use std::path::Path;
    use std::sync::Mutex;

    fn pr(checks: CheckState) -> PullRequest {
        PullRequest {
            number: 1,
            title: "t".into(),
            author: "a".into(),
            head_ref: "h".into(),
            base_ref: "main".into(),
            head_sha: "abc".into(),
            is_draft: false,
            review_decision: None,
            additions: 0,
            deletions: 0,
            updated_at: Utc::now(),
            url: String::new(),
            checks,
            is_cross_repo: false,
        }
    }

    fn snap(prs: Vec<PullRequest>) -> Snapshot {
        Snapshot { local: Some(Ok(local())), github: Some(Ok(GitHubData { account: "a".into(), prs })), ..Default::default() }
    }

    fn local() -> LocalData {
        LocalData { branches: vec![], dirty: false, slug: Some("o/r".into()) }
    }

    #[test]
    fn idle_selected_is_30s() {
        assert_eq!(next_interval(&snap(vec![pr(CheckState::Pass)]), false, true), Duration::from_secs(30));
    }

    #[test]
    fn pending_pr_is_5s() {
        assert_eq!(next_interval(&snap(vec![pr(CheckState::Pass), pr(CheckState::Pending)]), false, true), Duration::from_secs(5));
    }

    #[test]
    fn reviewing_is_5s() {
        assert_eq!(next_interval(&snap(vec![]), true, true), Duration::from_secs(5));
    }

    #[test]
    fn unselected_is_60s() {
        assert_eq!(next_interval(&snap(vec![pr(CheckState::Pending)]), true, false), Duration::from_secs(60));
    }

    #[test]
    fn github_error_keeps_local() {
        let s = Snapshot { local: Some(Ok(local())), github: Some(Err("x".into())), ..Default::default() };
        assert!(s.local.as_ref().unwrap().is_ok());
        assert_eq!(next_interval(&s, false, true), Duration::from_secs(30));
    }

    #[test]
    fn pr_base_is_a_full_refname() {
        assert_eq!(pr_base("main"), "refs/remotes/origin/main");
        assert_eq!(pr_base("release/2.0"), "refs/remotes/origin/release/2.0");
    }

    #[test]
    fn a_run_against_another_base_is_not_current() {
        let runs = HashMap::from([(("p".to_string(), run_key("main", "h")), Run::Failed("x".into()))]);
        assert!(matches!(review_for(&runs, "p", &run_key("origin/release", "h"), None), ReviewView::None));
        assert!(matches!(review_for(&runs, "p", &run_key("main", "h"), None), ReviewView::Current(_)));
    }

    #[test]
    fn review_current_vs_outdated() {
        let runs = HashMap::from([(("p".to_string(), "old".to_string()), Run::Failed("x".into()))]);
        assert!(matches!(review_for(&runs, "p", "old", Some("old")), ReviewView::Current(_)));
        assert!(matches!(review_for(&runs, "p", "new", Some("old")), ReviewView::Outdated(_)));
        assert!(matches!(review_for(&runs, "p", "new", None), ReviewView::None));
        assert!(matches!(review_for(&runs, "q", "old", Some("old")), ReviewView::None));
    }

    /// Accounts and which of them can read; `prs` fails with NoAccess for accounts that can't.
    struct FakeGh {
        accounts: Result<Vec<String>, ()>,
        readers: Vec<String>,
        pr_calls: Mutex<Vec<String>>,
    }

    impl FakeGh {
        fn new(accounts: &[&str], readers: &[&str]) -> Self {
            Self {
                accounts: Ok(accounts.iter().map(|a| a.to_string()).collect()),
                readers: readers.iter().map(|a| a.to_string()).collect(),
                pr_calls: Mutex::default(),
            }
        }
    }

    impl GitHub for FakeGh {
        fn accounts(&self) -> Result<Vec<String>, GhError> {
            self.accounts.clone().map_err(|_| GhError::NotInstalled)
        }
        fn can_read(&self, account: &str, _: &str) -> bool {
            self.readers.iter().any(|r| r == account)
        }
        fn prs(&self, account: &str, _: &str) -> Result<Vec<PullRequest>, GhError> {
            self.pr_calls.lock().unwrap().push(account.to_string());
            if self.can_read(account, "") { Ok(vec![pr(CheckState::Pass)]) } else { Err(GhError::NoAccess) }
        }
        fn pr_detail(&self, _: &str, _: &str, _: u64) -> Result<PrDetail, GhError> {
            Err(GhError::NoAccess)
        }
        fn checkout_pr(&self, _: &str, _: &str, _: &Path, _: u64) -> Result<(), GhError> {
            Ok(())
        }
    }

    #[test]
    fn saved_account_is_used_without_detection() {
        let gh = FakeGh::new(&["other", "saved"], &["saved", "other"]);
        let (data, save) = load_github(&gh, Some("saved"), "o/r");
        assert_eq!(data.unwrap().account, "saved");
        assert_eq!(save, None);
        assert_eq!(*gh.pr_calls.lock().unwrap(), ["saved"]);
    }

    #[test]
    fn detected_account_is_returned_for_saving() {
        let gh = FakeGh::new(&["work", "me"], &["me"]);
        let (data, save) = load_github(&gh, None, "o/r");
        assert_eq!(data.unwrap().prs.len(), 1);
        assert_eq!(save, Some(Some("me".to_string())));
    }

    #[test]
    fn lost_access_redetects_once() {
        let gh = FakeGh::new(&["old", "new"], &["new"]);
        let (data, save) = load_github(&gh, Some("old"), "o/r");
        assert_eq!(data.unwrap().account, "new");
        assert_eq!(save, Some(Some("new".to_string())));
        assert_eq!(*gh.pr_calls.lock().unwrap(), ["old", "new"]);
    }

    #[test]
    fn nobody_can_read_clears_the_saved_account() {
        let gh = FakeGh::new(&["old"], &[]);
        let (data, save) = load_github(&gh, Some("old"), "o/r");
        assert!(data.unwrap_err().contains("o/r"));
        assert_eq!(save, Some(None));
    }

    #[test]
    fn missing_gh_says_how_to_install() {
        let gh = FakeGh { accounts: Err(()), readers: vec![], pr_calls: Mutex::default() };
        let (data, save) = load_github(&gh, None, "o/r");
        assert!(data.unwrap_err().contains("Install the GitHub CLI"));
        assert_eq!(save, None);
    }
}
