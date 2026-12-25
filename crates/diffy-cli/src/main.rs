//! `diffy`: register local repositories as projects and run Diffy reviews on them.

use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use diffy_local::outcome::Layer;
use diffy_local::{Engine, Project, Registry, ReviewOutcome, ReviewRequest};

#[derive(Parser)]
#[command(name = "diffy", version, about = "Run Diffy reviews on local projects")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

const REVIEWERS: [&str; 6] = ["auto", "api", "claude-code", "codex", "copilot", "devin"];

#[derive(Subcommand)]
enum Cmd {
    /// Register the git repository containing PATH as a project.
    Add {
        path: PathBuf,
        /// Project name (default: the repository's folder name).
        #[arg(long)]
        name: Option<String>,
        /// Branch reviews compare against.
        #[arg(long, default_value = "main")]
        base: String,
    },
    /// List registered projects.
    #[command(alias = "ls")]
    List,
    /// Unregister a project (the repository itself is left alone).
    #[command(alias = "rm")]
    Remove { name: String },
    /// Change the branch a project's reviews compare against.
    Base { name: String, branch: String },
    /// Remember which model families write a project's code (used when commits carry no AI markers),
    /// e.g. `diffy written-with shop anthropic`. `none` forgets it.
    WrittenWith {
        name: String,
        #[arg(required = true, value_parser = ["anthropic", "openai", "google", "cognition", "xai", "other", "none"])]
        families: Vec<String>,
    },
    /// List who can review, and why the others can't right now.
    Reviewers,
    /// Always review a project with one reviewer, e.g. `diffy review-with shop codex`. `auto` picks each time.
    ReviewWith {
        name: String,
        #[arg(value_parser = REVIEWERS)]
        reviewer: String,
    },
    /// Review projects by name or path. With none given, reviews the project you are in. Spends model tokens.
    Review {
        projects: Vec<String>,
        /// Review every registered project.
        #[arg(long, conflicts_with = "projects")]
        all: bool,
        /// Override the project's base branch for this run.
        #[arg(long)]
        base: Option<String>,
        #[arg(long, default_value = "HEAD")]
        head: String,
        /// Print one JSON document per project, one per line.
        #[arg(long)]
        json: bool,
        /// Who reviews this time: auto (a CLI from another model family), api (API keys), or a CLI.
        #[arg(long, value_parser = REVIEWERS)]
        reviewer: Option<String>,
        /// Who wrote the change, when commits don't say (comma-separated families).
        #[arg(long, value_delimiter = ',')]
        written_with: Option<Vec<String>>,
    },
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<ExitCode> {
    let mut reg = Registry::load_default()?;
    match cli.command {
        Cmd::Add { path, name, base } => {
            let p = reg.add(&path, name.as_deref(), Some(&base))?;
            println!("added {} → {} (base {})", p.name, p.path.display(), p.base);
        }
        Cmd::List => {
            if reg.projects().is_empty() {
                println!("no projects yet: diffy add <path>");
            }
            let width = reg.projects().iter().map(|p| p.name.len()).max().unwrap_or(0);
            for p in reg.projects() {
                println!("{:width$}  {}  (base {})", p.name, p.path.display(), p.base);
            }
        }
        Cmd::Remove { name } => {
            let p = reg.remove(&name)?;
            println!("removed {} ({})", p.name, p.path.display());
        }
        Cmd::Base { name, branch } => {
            reg.set_base(&name, &branch)?;
            println!("{name} now compares against {branch}");
        }
        Cmd::WrittenWith { name, families } => {
            let families = if families.iter().any(|f| f == "none") { None } else { Some(families) };
            reg.set_written_with(&name, families.clone())?;
            match families {
                Some(f) => println!("{name} is written with {}", f.join(" + ")),
                None => println!("{name}: authorship comes from commit markers only"),
            }
        }
        Cmd::Reviewers => {
            for r in Engine::locate()?.reviewers()? {
                println!("{} {:12} {}", if r.available { "✓" } else { "✗" }, r.name, r.reason.unwrap_or(r.label));
            }
        }
        Cmd::ReviewWith { name, reviewer } => {
            let fixed = (reviewer != "auto").then_some(reviewer.as_str());
            reg.set_reviewer(&name, fixed)?;
            match fixed {
                Some(r) => println!("{name} is reviewed with {r}"),
                None => println!("{name}: the reviewer is picked for each review"),
            }
        }
        Cmd::Review { projects, all, base, head, json, reviewer, written_with } => {
            let targets = pick(&reg, &projects, all)?;
            let engine = Engine::locate()?;
            let mut failed = false;
            for p in targets {
                let req = ReviewRequest {
                    base: base.clone().unwrap_or_else(|| p.base.clone()),
                    head: head.clone(),
                    reviewer: reviewer.clone().or_else(|| p.reviewer.clone()),
                    written_with: written_with.clone(),
                    ..ReviewRequest::for_project(&p)
                };
                eprintln!("▶ {}  {}..{}", p.name, req.base, req.head);
                match engine.review(&req, |line| eprintln!("  {line}")) {
                    Ok(o) if json => println!("{}", serde_json::json!({ "project": p.name, "outcome": to_json(&o) })),
                    Ok(o) => print_outcome(&p, &o),
                    Err(e) => {
                        failed = true;
                        eprintln!("✗ {}: {e:#}", p.name);
                    }
                }
            }
            if failed {
                return Ok(ExitCode::FAILURE);
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn pick(reg: &Registry, queries: &[String], all: bool) -> Result<Vec<Project>> {
    if all {
        if reg.projects().is_empty() {
            bail!("no projects registered: diffy add <path>");
        }
        return Ok(reg.projects().to_vec());
    }
    if queries.is_empty() {
        let cwd = std::env::current_dir()?;
        let p = reg
            .find(&cwd.to_string_lossy())
            .with_context(|| format!("{} is not a registered project: name one, or diffy add .", cwd.display()))?;
        return Ok(vec![p.clone()]);
    }
    queries.iter().map(|q| reg.find(q).cloned().with_context(|| format!("no project matches \"{q}\" (see diffy list)"))).collect()
}

/// Only the fields this side parses, so `--json` stays a stable subset of the engine's output.
fn to_json(o: &ReviewOutcome) -> serde_json::Value {
    serde_json::json!({
        "status": o.status,
        "note": o.note,
        "headSha": o.head_sha,
        "durationMs": o.duration_ms,
        "costUsd": o.cost_usd(),
        "cost": o.cost_label(),
        "reviewedBy": o.reviewed_by,
        "notReviewed": o.not_reviewed,
        "findings": o.findings.iter().map(|f| serde_json::json!({
            "severity": f.severity.label().to_lowercase(),
            "layer": if f.layer == Layer::Concept { "concept" } else { "line" },
            "file": f.file, "line": f.line, "title": f.title, "body": f.body, "skill": f.skill,
        })).collect::<Vec<_>>(),
    })
}

fn print_outcome(p: &Project, o: &ReviewOutcome) {
    println!();
    println!("{} — {}{}", p.name, o.status, o.note.as_ref().map(|n| format!(": {n}")).unwrap_or_default());
    if let Some(line) = &o.reviewed_by {
        println!("{line}");
    }
    if let Some(plan) = &o.plan {
        println!("plan: {} ({} unit(s)) — {}", plan.mode, plan.units.len(), plan.rationale);
    }
    let findings = o.sorted_findings();
    if findings.is_empty() {
        println!("no findings");
    }
    for f in findings {
        println!(
            "  [{}] {}  {}{}",
            f.severity.label(),
            f.title,
            f.location(),
            f.skill.as_ref().map(|s| format!("  [{s}]")).unwrap_or_default()
        );
        for line in f.body.lines() {
            println!("      {line}");
        }
    }
    if !o.not_reviewed.is_empty() {
        println!("not reviewed: {}", o.not_reviewed.join(", "));
    }
    println!("cost {} · {}s · details in the dashboard (pnpm dashboard)", o.cost_label(), o.duration_ms / 1000);
}
