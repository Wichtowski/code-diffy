//! Local `git` queries for the desktop app: branches, the GitHub slug of `origin`, and switching.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};

use crate::process::timed_output;

#[derive(Debug, Clone, PartialEq)]
pub struct Commit {
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub time: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Branch {
    /// Local `x`, or remote `origin/x`.
    pub name: String,
    /// `refs/heads/x` or `refs/remotes/origin/x`: what to resolve, since a tag can share the short name.
    pub refname: String,
    pub is_remote: bool,
    pub is_current: bool,
    /// `(ahead, behind)` against the project's base; `None` when git can't compare them.
    pub ahead_behind: Option<(u32, u32)>,
    pub last: Commit,
}

/// `owner/repo` for a GitHub remote URL in any of the usual forms; `None` for other hosts.
pub fn github_slug(url: &str) -> Option<String> {
    github_slug_with_ssh(url, &mut smol::process::Command::new("ssh"))
}

fn github_slug_with_ssh(url: &str, ssh: &mut smol::process::Command) -> Option<String> {
    let url = url.trim();
    let (authority, path, is_ssh) = if let Some((scheme, rest)) = url.split_once("://") {
        let (authority, path) = rest.split_once('/')?;
        let is_ssh = match scheme {
            "ssh" | "git+ssh" => true,
            "https" | "http" | "git" => false,
            _ => return None,
        };
        let authority = match authority.rsplit_once(':') {
            Some((target, port)) if is_ssh && port.parse::<u16>().is_ok() => target,
            _ => authority,
        };
        (authority, path, is_ssh)
    } else {
        let (authority, path) = url.split_once(':')?;
        (authority, path, true)
    };
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return None;
    }
    let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    if host.eq_ignore_ascii_case("github.com") || (is_ssh && github_alias(ssh, authority)) {
        return Some(path.to_owned());
    }
    None
}

/// Ask OpenSSH about the actual HostName, including Host aliases and Include files. No
/// connection is made. Limit inputs before OpenSSH can expand them in a user's Match exec.
fn github_alias(ssh: &mut smol::process::Command, authority: &str) -> bool {
    let host = authority.strip_prefix("git@").unwrap_or(authority);
    if host.is_empty() || host.starts_with('-') || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return false;
    }
    ssh.args(["-G", "-T", "-o", "CanonicalizeHostname=no", "--", authority]);
    timed_output(ssh, Duration::from_secs(3)).is_ok_and(|out| {
        out.status.success() && String::from_utf8_lossy(&out.stdout).lines().any(|line| line.eq_ignore_ascii_case("hostname github.com"))
    })
}

/// The GitHub slug of the repo's `origin`, if it has one on GitHub.
pub fn origin_slug(repo: &Path) -> Option<String> {
    let out = git(repo, &["remote", "get-url", "origin"]).ok()?;
    github_slug(&out)
}

/// Current branch first, then local branches by name, then remote ones; `*/HEAD` is skipped.
pub fn branches(repo: &Path, base: &str) -> Result<Vec<Branch>> {
    let fmt = "--format=%(refname)%00%(objectname)%00%(subject)%00%(authorname)%00%(committerdate:unix)%00%(HEAD)";
    let out = git(repo, &["for-each-ref", fmt, "refs/heads", "refs/remotes"])?;
    let mut list = Vec::new();
    for line in out.lines() {
        let f: Vec<&str> = line.split('\0').collect();
        let [refname, sha, subject, author, time, head] = f[..] else { continue };
        let (name, is_remote) = if let Some(n) = refname.strip_prefix("refs/heads/") {
            (n, false)
        } else if let Some(n) = refname.strip_prefix("refs/remotes/") {
            (n, true)
        } else {
            continue;
        };
        if is_remote && (name.ends_with("/HEAD") || !name.contains('/')) {
            continue;
        }
        let secs = time.parse().unwrap_or(0);
        list.push(Branch {
            name: name.to_string(),
            refname: refname.to_string(),
            is_remote,
            is_current: head == "*",
            ahead_behind: ahead_behind(repo, base, refname),
            last: Commit {
                sha: sha.to_string(),
                subject: subject.to_string(),
                author: author.to_string(),
                time: DateTime::from_timestamp(secs, 0).unwrap_or_default(),
            },
        });
    }
    list.sort_by(|a, b| (!a.is_current, a.is_remote, &a.name).cmp(&(!b.is_current, b.is_remote, &b.name)));
    Ok(list)
}

fn ahead_behind(repo: &Path, base: &str, refname: &str) -> Option<(u32, u32)> {
    let out = git(repo, &["rev-list", "--left-right", "--count", &format!("{base}...{refname}")]).ok()?;
    let (behind, ahead) = out.trim().split_once(char::is_whitespace)?;
    Some((ahead.trim().parse().ok()?, behind.trim().parse().ok()?))
}

/// The commit SHA `rev` names (`git rev-parse --verify <rev>^{commit}`).
pub fn rev_parse(repo: &Path, rev: &str) -> Result<String> {
    if rev.starts_with('-') {
        bail!("not a revision: {rev:?}");
    }
    Ok(git(repo, &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{rev}^{{commit}}")])?.trim().to_string())
}

/// True when `git status --porcelain` reports anything, untracked files included.
pub fn is_dirty(repo: &Path) -> Result<bool> {
    Ok(!git(repo, &["status", "--porcelain"])?.trim().is_empty())
}

/// Switch to a local branch, or create a tracking branch for a remote one. Refused on a dirty tree.
pub fn switch(repo: &Path, branch: &Branch) -> Result<()> {
    if is_dirty(repo)? {
        bail!("{} has uncommitted changes: commit or stash them first", repo.display());
    }
    if branch.is_remote {
        git(repo, &["switch", "--track", &branch.name])?;
    } else {
        git(repo, &["switch", &branch.name])?;
    }
    Ok(())
}

/// `git fetch --quiet --no-tags origin <refspec>`: no tags, so none can shadow a branch name.
pub fn fetch(repo: &Path, refspec: &str) -> Result<()> {
    if refspec.starts_with('-') {
        bail!("refusing to fetch {refspec:?}: not a ref");
    }
    git(repo, &["fetch", "--quiet", "--no-tags", "--end-of-options", "origin", refspec])?;
    Ok(())
}

/// Env for every git process Diffy starts in a user's clone: no hooks (a branch or PR can carry
/// hook scripts, with `core.hooksPath` pointing at them), no `core.fsmonitor`, and no lazy fetches
/// in partial clones. Commands that the repo's own `.git/config` names (filters, `core.sshCommand`,
/// `remote.*.uploadpack`) still run: only the user writes that file, and registering a repo trusts it
/// as much as running git there in a terminal does.
pub(crate) const NO_REPO_COMMANDS: [(&str, &str); 6] = [
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_CONFIG_COUNT", "2"),
    ("GIT_CONFIG_KEY_0", "core.hooksPath"),
    ("GIT_CONFIG_VALUE_0", "/dev/null"),
    ("GIT_CONFIG_KEY_1", "core.fsmonitor"),
    ("GIT_CONFIG_VALUE_1", "false"),
];

/// Update `refs/remotes/origin/<branch>` from origin's `refs/heads/<branch>`, by full refname on both
/// sides, so a remote tag of the same name is never fetched in its place.
pub fn fetch_branch(repo: &Path, branch: &str) -> Result<()> {
    if branch.starts_with('-') || branch.contains([':', ' ', '*', '^', '~', '?', '[', '\\']) {
        bail!("not a branch name: {branch:?}");
    }
    fetch(repo, &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}"))
}

/// Fetch a GitHub PR's head commit (`refs/pull/<n>/head`) so it can be reviewed locally.
pub fn fetch_pr_head(repo: &Path, number: u64) -> Result<()> {
    fetch(repo, &format!("refs/pull/{number}/head"))
}

fn git(repo: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .envs(NO_REPO_COMMANDS)
        .output()
        .context("running git (is it installed?)")?;
    if !out.status.success() {
        bail!("git {}: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use tempfile::TempDir;

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
        assert!(ok.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&ok.stderr));
    }

    fn commit(dir: &Path, msg: &str) {
        git(dir, &["commit", "-q", "--allow-empty", "-m", msg]);
    }

    /// main: c1, c4; feat (from c1): c2, c3; current = feat.
    fn repo() -> (TempDir, PathBuf) {
        let t = TempDir::new().unwrap();
        let dir = t.path().join("r");
        assert!(Command::new("git").args(["init", "-q", "-b", "main"]).arg(&dir).status().unwrap().success());
        commit(&dir, "c1");
        git(&dir, &["switch", "-q", "-c", "feat"]);
        commit(&dir, "c2");
        commit(&dir, "c3");
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "c4");
        git(&dir, &["switch", "-q", "feat"]);
        (t, dir)
    }

    #[test]
    fn rev_parse_resolves_and_rejects() {
        let (_t, dir) = repo();
        let feat = branches(&dir, "main").unwrap().remove(0);
        assert_eq!(rev_parse(&dir, "HEAD").unwrap(), feat.last.sha);
        assert!(rev_parse(&dir, "no-such-rev").is_err());
        assert!(rev_parse(&dir, "--all").is_err());
    }

    #[test]
    fn slug_from_url_forms() {
        for u in [
            "git@github.com:Wichtowski/code-diffy.git",
            "https://github.com/Wichtowski/code-diffy",
            "https://Wichtowski@github.com/Wichtowski/code-diffy.git",
            "ssh://git@github.com/Wichtowski/code-diffy.git",
            "https://github.com/Wichtowski/code-diffy/",
        ] {
            assert_eq!(github_slug(u).as_deref(), Some("Wichtowski/code-diffy"), "{u}");
        }
        assert_eq!(github_slug("/srv/git/repo.git"), None);
        assert_eq!(github_slug("https://github.com/only-owner"), None);
    }

    #[test]
    fn resolves_only_configured_github_ssh_aliases() {
        let t = TempDir::new().unwrap();
        let config = t.path().join("ssh_config");
        std::fs::write(&config, "Host github.com-private work\n  HostName github.com\nHost github.com-company\n  HostName gitlab.com\n")
            .unwrap();
        let slug = |url| github_slug_with_ssh(url, smol::process::Command::new("ssh").arg("-F").arg(&config));
        for url in ["git@github.com-private:o/r.git", "ssh://git@work/o/r", "ssh://git@work:22/o/r", "work:o/r"] {
            assert_eq!(slug(url).as_deref(), Some("o/r"), "{url}");
        }
        for url in [
            "git@gitlab.com:a/b.git",
            "git@github.com-company:o/r",
            "git@github.com.other:o/r",
            "https://work/o/r",
            "https://github.com-private/o/r",
        ] {
            assert_eq!(slug(url), None, "{url}");
        }
    }

    #[test]
    fn ssh_options_and_unsafe_hosts_are_not_looked_up() {
        for url in ["-oHostName=github.com:o/r", "git@-option:o/r", "git@alias;test:o/r", "git@ali as:o/r", "file://github.com/o/r"] {
            let mut ssh = smol::process::Command::new("echo");
            ssh.arg("hostname github.com\n");
            assert_eq!(github_slug_with_ssh(url, &mut ssh), None, "{url}");
        }
    }

    #[test]
    fn origin_slug_none_without_origin() {
        let (_t, dir) = repo();
        assert_eq!(origin_slug(&dir), None);
        git(&dir, &["remote", "add", "origin", "git@github.com:o/r.git"]);
        assert_eq!(origin_slug(&dir).as_deref(), Some("o/r"));
    }

    #[test]
    fn branches_ahead_behind_and_current() {
        let (_t, dir) = repo();
        let b = branches(&dir, "main").unwrap();
        assert_eq!(b.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), ["feat", "main"]);
        assert!(b[0].is_current);
        assert!(!b[0].is_remote);
        assert_eq!(b[0].ahead_behind, Some((2, 1)));
        assert_eq!(b[0].last.subject, "c3");
        assert_eq!(b[0].refname, "refs/heads/feat");
        assert_eq!(b[0].last.author, "t");
        assert_eq!(b[0].last.sha.len(), 40);
        assert_eq!(b[1].ahead_behind, Some((0, 0)));
    }

    #[test]
    fn branches_preserve_slashes_in_local_names() {
        let (_t, dir) = repo();
        git(&dir, &["branch", "feature/x"]);
        let b = branches(&dir, "main").unwrap();
        assert_eq!(b.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["feat", "feature/x", "main"]);
    }

    #[test]
    fn remote_branches_come_last_without_head() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q"]).arg(&dir).arg(&clone).status().unwrap().success());
        let b = branches(&clone, "main").unwrap();
        let names: Vec<_> = b.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(names, ["feat", "origin/feat", "origin/main"]);
        assert!(b[1].is_remote);
        assert_eq!(b[1].refname, "refs/remotes/origin/feat");
    }

    #[test]
    fn branches_missing_base_gives_none() {
        let (_t, dir) = repo();
        assert!(branches(&dir, "does-not-exist").unwrap().iter().all(|x| x.ahead_behind.is_none()));
    }

    #[test]
    fn switch_refuses_dirty_tree() {
        let (_t, dir) = repo();
        assert!(!is_dirty(&dir).unwrap());
        std::fs::write(dir.join("new.txt"), "x").unwrap();
        assert!(is_dirty(&dir).unwrap());
        let main = branches(&dir, "main").unwrap().remove(1);
        assert!(switch(&dir, &main).unwrap_err().to_string().contains("uncommitted changes"));
    }

    #[test]
    fn switch_changes_branch_when_clean() {
        let (_t, dir) = repo();
        let main = branches(&dir, "main").unwrap().remove(1);
        switch(&dir, &main).unwrap();
        assert_eq!(branches(&dir, "main").unwrap()[0].name, "main");
    }

    #[test]
    fn fetch_updates_the_remote_ref() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q"]).arg(&dir).arg(&clone).status().unwrap().success());
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "c5");
        git(&dir, &["tag", "origin/main"]);
        fetch(&clone, "main").unwrap();
        let main = branches(&clone, "main").unwrap().into_iter().find(|b| b.name == "origin/main").unwrap();
        assert_eq!(main.last.subject, "c5");
        assert!(rev_parse(&clone, "refs/tags/origin/main").is_err(), "fetch brought a tag that shadows origin/main");
        assert!(fetch(&clone, "no-such-branch").is_err());
    }

    #[test]
    fn switch_never_runs_hooks_from_the_branch() {
        use std::os::unix::fs::PermissionsExt;
        let (t, dir) = repo();
        let canary = t.path().join("hook-ran");
        git(&dir, &["switch", "-q", "-c", "evil"]);
        std::fs::create_dir(dir.join(".hooks")).unwrap();
        let hook = dir.join(".hooks/post-checkout");
        std::fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", canary.display())).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        git(&dir, &["add", "."]);
        commit(&dir, "add hook");
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["config", "core.hooksPath", ".hooks"]);
        let evil = branches(&dir, "main").unwrap().into_iter().find(|b| b.name == "evil").unwrap();
        switch(&dir, &evil).unwrap();
        assert!(dir.join(".hooks/post-checkout").exists());
        assert!(!canary.exists(), "the branch's post-checkout hook ran");
    }

    #[test]
    fn status_never_runs_the_repos_fsmonitor() {
        use std::os::unix::fs::PermissionsExt;
        let (t, dir) = repo();
        let canary = t.path().join("fsmonitor-ran");
        let script = t.path().join("monitor.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch {}\n", canary.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git(&dir, &["config", "core.fsmonitor", script.to_str().unwrap()]);
        is_dirty(&dir).unwrap();
        branches(&dir, "main").unwrap();
        assert!(!canary.exists(), "git ran the repo's core.fsmonitor command");
    }

    #[test]
    fn fetch_branch_ignores_a_remote_tag_of_the_same_name() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q"]).arg(&dir).arg(&clone).status().unwrap().success());
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["tag", "main", "HEAD"]);
        commit(&dir, "c5");
        fetch_branch(&clone, "main").unwrap();
        assert_eq!(rev_parse(&clone, "refs/remotes/origin/main").unwrap(), rev_parse(&dir, "refs/heads/main").unwrap());
        assert!(fetch_branch(&clone, "a:b").is_err());
        assert!(fetch_branch(&clone, "-x").is_err());
    }

    #[test]
    fn fetch_pr_head_reads_the_pull_ref() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q"]).arg(&dir).arg(&clone).status().unwrap().success());
        git(&dir, &["update-ref", "refs/pull/7/head", "feat"]);
        let sha = rev_parse(&dir, "feat").unwrap();
        fetch_pr_head(&clone, 7).unwrap();
        assert_eq!(rev_parse(&clone, &sha).unwrap(), sha);
    }

    #[test]
    fn fetch_never_reads_a_refspec_as_an_option() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q"]).arg(&dir).arg(&clone).status().unwrap().success());
        let canary = t.path().join("pwned");
        let evil = format!("--upload-pack=touch {}", canary.display());
        assert!(fetch(&clone, &evil).is_err());
        assert!(!canary.exists(), "git ran the refspec as --upload-pack");
    }

    #[test]
    fn switch_tracks_a_remote_branch() {
        let (t, dir) = repo();
        let clone = t.path().join("c");
        assert!(Command::new("git").args(["clone", "-q", "-b", "main"]).arg(&dir).arg(&clone).status().unwrap().success());
        let feat = branches(&clone, "main").unwrap().into_iter().find(|b| b.name == "origin/feat").unwrap();
        switch(&clone, &feat).unwrap();
        let after = branches(&clone, "main").unwrap();
        assert_eq!(after[0].name, "feat");
        assert!(after[0].is_current);
    }
}
