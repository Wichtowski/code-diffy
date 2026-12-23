//! Runs a review through Diffy's TypeScript engine: `pnpm -F @diffy/local-run start -- --json`
//! in a checkout of this repository. The engine reviews in a temporary worktree, records the run
//! in its SQLite store (so it shows in `pnpm dashboard`) and prints a `ReviewOutcome` as JSON.
//! Its progress and warnings go to stderr, which is streamed to the caller line by line.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};

use crate::outcome::{Authorship, ReviewOutcome};
use crate::registry::Project;

#[derive(Debug, Clone)]
pub struct Engine {
    root: PathBuf,
}

#[derive(Debug, Clone)]
pub struct ReviewRequest {
    pub repo: PathBuf,
    pub base: String,
    pub head: String,
    /// "auto", "api" or a CLI name; `None` lets the engine decide (auto unless DIFFY_PROVIDER says otherwise).
    pub reviewer: Option<String>,
    /// Who wrote the change, as picked by the user for this run.
    pub written_with: Option<Vec<String>>,
    /// The project's remembered setting, used when commits carry no markers.
    pub project_written_with: Option<Vec<String>>,
}

impl ReviewRequest {
    pub fn for_project(p: &Project) -> Self {
        Self {
            repo: p.path.clone(),
            base: p.base.clone(),
            head: "HEAD".into(),
            reviewer: None,
            written_with: None,
            project_written_with: p.written_with.clone(),
        }
    }

    /// Arguments for `local-run` (after `--json`).
    pub fn args(&self) -> Vec<String> {
        let mut a = vec![
            "--repo".into(),
            self.repo.to_string_lossy().into_owned(),
            "--base".into(),
            self.base.clone(),
            "--head".into(),
            self.head.clone(),
        ];
        if let Some(r) = &self.reviewer {
            a.extend(["--reviewer".into(), r.clone()]);
        }
        for (flag, v) in [("--written-with", &self.written_with), ("--project-written-with", &self.project_written_with)] {
            if let Some(f) = v.as_ref().filter(|f| !f.is_empty()) {
                a.extend([flag.to_string(), f.join(",")]);
            }
        }
        a
    }
}

impl Engine {
    /// The Diffy checkout: `$DIFFY_ROOT`, else the checkout these crates were built from.
    pub fn locate() -> Result<Self> {
        let root = match std::env::var_os("DIFFY_ROOT") {
            Some(r) => PathBuf::from(r),
            None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."),
        };
        Self::at(root)
    }

    pub fn at(root: PathBuf) -> Result<Self> {
        let root = root.canonicalize().with_context(|| format!("Diffy checkout {} not found (set DIFFY_ROOT)", root.display()))?;
        if !root.join("tools/local-run/package.json").is_file() {
            bail!("{} is not a Diffy checkout: tools/local-run is missing (set DIFFY_ROOT)", root.display());
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Run one review, blocking until it finishes. Spends model tokens.
    /// `on_progress` gets each line the engine writes to stderr.
    pub fn review(&self, req: &ReviewRequest, mut on_progress: impl FnMut(&str)) -> Result<ReviewOutcome> {
        let mut child = Command::new("pnpm")
            .current_dir(&self.root)
            .args(["--silent", "-F", "@diffy/local-run", "start", "--", "--json"])
            .args(req.args())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("starting pnpm (is it installed and on PATH?)")?;

        // Drain stdout on its own thread so a chatty stderr can't deadlock either pipe.
        let mut stdout = child.stdout.take().expect("piped stdout");
        let reader = std::thread::spawn(move || {
            let mut s = String::new();
            stdout.read_to_string(&mut s).map(|_| s)
        });

        let mut tail: Vec<String> = Vec::new();
        for line in BufReader::new(child.stderr.take().expect("piped stderr")).lines() {
            let line = line.unwrap_or_default();
            on_progress(&line);
            tail.push(line);
            if tail.len() > 20 {
                tail.remove(0);
            }
        }

        let status = child.wait().context("waiting for the engine")?;
        let stdout = reader.join().expect("stdout reader panicked").context("reading engine output")?;
        if !status.success() {
            bail!("the review failed ({status}):\n{}", tail.join("\n"));
        }
        parse_outcome(&stdout)
    }
}

impl Engine {
    /// Who wrote the change under review: commit markers, else the project's setting, else the pick.
    /// No model calls and no CLI checks, so it takes a second or two.
    pub fn detect_authors(&self, req: &ReviewRequest) -> Result<Authorship> {
        let out = Command::new("pnpm")
            .current_dir(&self.root)
            .args(["--silent", "-F", "@diffy/local-run", "start", "--", "--detect-only"])
            .args(req.args())
            .stdin(Stdio::null())
            .output()
            .context("starting pnpm (is it installed and on PATH?)")?;
        if !out.status.success() {
            bail!("detecting authorship failed: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        parse_authorship(&String::from_utf8_lossy(&out.stdout))
    }
}

fn parse_authorship(stdout: &str) -> Result<Authorship> {
    #[derive(serde::Deserialize)]
    struct Wrapper {
        authorship: Authorship,
    }
    let line =
        stdout.lines().rev().find(|l| l.trim_start().starts_with('{')).with_context(|| format!("no authorship JSON in:\n{stdout}"))?;
    Ok(serde_json::from_str::<Wrapper>(line).context("unexpected authorship JSON")?.authorship)
}

/// The JSON document is the last thing on stdout; anything a tool printed before it is skipped.
fn parse_outcome(stdout: &str) -> Result<ReviewOutcome> {
    let start = if stdout.starts_with('{') { Some(0) } else { stdout.find("\n{").map(|i| i + 1) };
    let json = start.map(|i| &stdout[i..]).with_context(|| format!("the engine printed no JSON:\n{stdout}"))?;
    serde_json::from_str(json).context("the engine's JSON did not match the expected review outcome")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_skips_leading_noise() {
        let out = "some banner\n{\n  \"status\": \"skipped\",\n  \"note\": \"no changes\"\n}\n";
        let o = parse_outcome(out).unwrap();
        assert_eq!(o.status, "skipped");
        assert_eq!(o.note.as_deref(), Some("no changes"));
        assert!(parse_outcome("nothing here").is_err());
    }

    #[test]
    fn request_flags_only_when_set() {
        let mut r = ReviewRequest {
            repo: "/r".into(),
            base: "main".into(),
            head: "HEAD".into(),
            reviewer: None,
            written_with: None,
            project_written_with: None,
        };
        let a = r.args();
        assert_eq!(a, vec!["--repo", "/r", "--base", "main", "--head", "HEAD"]);
        r.reviewer = Some("codex".into());
        r.written_with = Some(vec!["openai".into(), "google".into()]);
        r.project_written_with = Some(vec!["anthropic".into()]);
        let a = r.args().join(" ");
        assert!(a.ends_with("--reviewer codex --written-with openai,google --project-written-with anthropic"), "{a}");
    }

    #[test]
    fn parses_authorship_json() {
        let a =
            parse_authorship("noise\n{\"authorship\":{\"families\":[\"openai\"],\"models\":[],\"source\":\"project\",\"evidence\":[]}}\n")
                .unwrap();
        assert_eq!(a.source, "project");
        assert_eq!(a.families, vec!["openai".to_string()]);
    }

    #[test]
    fn locates_this_checkout() {
        let e = Engine::locate().unwrap();
        assert!(e.root().join("tools/local-run").is_dir());
    }
}
