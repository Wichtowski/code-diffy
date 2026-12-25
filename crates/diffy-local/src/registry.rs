//! Local repositories registered as Diffy projects, kept in one JSON file:
//! `$DIFFY_PROJECTS_FILE`, else `$XDG_CONFIG_HOME/diffy/projects.json`, else `~/.config/diffy/projects.json`.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

pub const DEFAULT_BASE: &str = "main";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    /// Short unique name, used by `diffy review <name>`.
    pub name: String,
    /// Root of the git repository (absolute).
    pub path: PathBuf,
    /// Branch reviews compare against.
    #[serde(default = "default_base")]
    pub base: String,
    /// Model families that write this project's code, when commits carry no markers ("openai", …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written_with: Option<Vec<String>>,
    /// Who reviews this project: "api" or a CLI name ("codex", …). `None` picks automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<String>,
    /// The `gh` account that reads this project's GitHub repository; detected on first use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_account: Option<String>,
}

fn default_base() -> String {
    DEFAULT_BASE.to_string()
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    projects: Vec<Project>,
}

#[derive(Debug)]
pub struct Registry {
    file: PathBuf,
    projects: Vec<Project>,
}

impl Registry {
    pub fn default_file() -> Result<PathBuf> {
        if let Some(p) = std::env::var_os("DIFFY_PROJECTS_FILE") {
            return Ok(PathBuf::from(p));
        }
        let config = match std::env::var_os("XDG_CONFIG_HOME") {
            Some(x) if !x.is_empty() => PathBuf::from(x),
            _ => PathBuf::from(std::env::var_os("HOME").context("HOME is not set")?).join(".config"),
        };
        Ok(config.join("diffy").join("projects.json"))
    }

    pub fn load_default() -> Result<Self> {
        Self::load(Self::default_file()?)
    }

    /// A missing file is an empty registry.
    pub fn load(file: PathBuf) -> Result<Self> {
        let projects = match std::fs::read_to_string(&file) {
            Ok(s) => serde_json::from_str::<File>(&s).with_context(|| format!("reading {}", file.display()))?.projects,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", file.display())),
        };
        Ok(Self { file, projects })
    }

    /// An empty registry that would save to `file`, for when loading it failed.
    pub fn empty(file: PathBuf) -> Self {
        Self { file, projects: Vec::new() }
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    pub fn projects(&self) -> &[Project] {
        &self.projects
    }

    /// Register the git repository containing `dir`. The name defaults to the repository's folder
    /// name, with `-2`, `-3`… added if that name is taken. Saves the registry.
    pub fn add(&mut self, dir: &Path, name: Option<&str>, base: Option<&str>) -> Result<Project> {
        let root = git_root(dir)?;
        if let Some(p) = self.projects.iter().find(|p| p.path == root) {
            bail!("{} is already registered as \"{}\"", root.display(), p.name);
        }
        let name = match name {
            Some(n) => {
                let n = n.trim();
                if n.is_empty() {
                    bail!("project name is empty");
                }
                if self.by_name(n).is_some() {
                    bail!("a project named \"{n}\" already exists");
                }
                n.to_string()
            }
            None => self.unique_name(&root),
        };
        let project = Project {
            name,
            path: root,
            base: base.unwrap_or(DEFAULT_BASE).to_string(),
            written_with: None,
            reviewer: None,
            github_account: None,
        };
        self.projects.push(project.clone());
        self.save()?;
        Ok(project)
    }

    pub fn remove(&mut self, name: &str) -> Result<Project> {
        let ix = self.projects.iter().position(|p| p.name == name).with_context(|| format!("no project named \"{name}\""))?;
        let p = self.projects.remove(ix);
        self.save()?;
        Ok(p)
    }

    pub fn set_base(&mut self, name: &str, base: &str) -> Result<()> {
        let p = self.project_mut(name)?;
        p.base = base.to_string();
        self.save()
    }

    /// Remember (or with `None`, forget) which model families write this project's code.
    pub fn set_written_with(&mut self, name: &str, families: Option<Vec<String>>) -> Result<()> {
        let p = self.project_mut(name)?;
        p.written_with = families.filter(|f| !f.is_empty());
        self.save()
    }

    /// Always review this project with `reviewer`, or with `None` pick automatically.
    pub fn set_reviewer(&mut self, name: &str, reviewer: Option<&str>) -> Result<()> {
        let p = self.project_mut(name)?;
        p.reviewer = reviewer.map(str::to_string);
        self.save()
    }

    /// Remember (or with `None`, forget) the `gh` account used for this project.
    pub fn set_github_account(&mut self, name: &str, account: Option<&str>) -> Result<()> {
        let p = self.project_mut(name)?;
        p.github_account = account.map(str::to_string);
        self.save()
    }

    fn project_mut(&mut self, name: &str) -> Result<&mut Project> {
        self.projects.iter_mut().find(|p| p.name == name).with_context(|| format!("no project named \"{name}\""))
    }

    pub fn by_name(&self, name: &str) -> Option<&Project> {
        self.projects.iter().find(|p| p.name == name)
    }

    /// Find a project by name, or by a path inside its repository.
    pub fn find(&self, query: &str) -> Option<&Project> {
        if let Some(p) = self.by_name(query) {
            return Some(p);
        }
        let root = git_root(Path::new(query)).ok()?;
        self.projects.iter().find(|p| p.path == root)
    }

    fn unique_name(&self, root: &Path) -> String {
        let stem = root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into());
        if self.by_name(&stem).is_none() {
            return stem;
        }
        (2..).map(|i| format!("{stem}-{i}")).find(|n| self.by_name(n).is_none()).unwrap()
    }

    /// Write to a temporary file and rename, so a crash never leaves half a registry.
    fn save(&self) -> Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        let tmp = self.file.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(&File { projects: self.projects.clone() })?;
        std::fs::write(&tmp, body + "\n").with_context(|| format!("writing {}", tmp.display()))?;
        std::fs::rename(&tmp, &self.file).with_context(|| format!("writing {}", self.file.display()))?;
        Ok(())
    }
}

/// Absolute root of the git repository containing `dir`.
pub fn git_root(dir: &Path) -> Result<PathBuf> {
    if !dir.is_dir() {
        bail!("{} is not a directory", dir.display());
    }
    let out =
        Command::new("git").arg("-C").arg(dir).args(["rev-parse", "--show-toplevel"]).output().context("running git (is it installed?)")?;
    if !out.status.success() {
        bail!("{} is not inside a git repository", dir.display());
    }
    let root = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    Ok(root.canonicalize().unwrap_or(root))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(parent: &Path, name: &str) -> PathBuf {
        let dir = parent.join(name);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        assert!(Command::new("git").arg("init").arg("-q").arg(&dir).status().unwrap().success());
        dir.canonicalize().unwrap()
    }

    #[test]
    fn add_list_remove_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("cfg/projects.json");
        let a = repo(tmp.path(), "alpha");

        let mut reg = Registry::load(file.clone()).unwrap();
        assert!(reg.projects().is_empty());

        // Adding from a subfolder registers the repository root.
        let p = reg.add(&a.join("sub"), None, Some("develop")).unwrap();
        assert_eq!(
            p,
            Project {
                name: "alpha".into(),
                path: a.clone(),
                base: "develop".into(),
                written_with: None,
                reviewer: None,
                github_account: None
            }
        );

        let reloaded = Registry::load(file.clone()).unwrap();
        assert_eq!(reloaded.projects(), std::slice::from_ref(&p));
        assert_eq!(reloaded.find(a.join("sub").to_str().unwrap()), Some(&p));
        assert_eq!(reloaded.find("alpha"), Some(&p));

        let mut reg = reloaded;
        reg.remove("alpha").unwrap();
        assert!(Registry::load(file).unwrap().projects().is_empty());
    }

    #[test]
    fn old_file_without_written_with_still_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("projects.json");
        std::fs::write(&file, r#"{"projects":[{"name":"a","path":"/x","base":"main"}]}"#).unwrap();
        let reg = Registry::load(file).unwrap();
        assert_eq!(reg.projects()[0].written_with, None);
        assert_eq!(reg.projects()[0].github_account, None);
    }

    #[test]
    fn reviewer_round_trips_and_none_removes_it() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("projects.json");
        let mut reg = Registry::load(file.clone()).unwrap();
        let p = reg.add(&repo(tmp.path(), "alpha"), None, None).unwrap();
        assert_eq!(crate::ReviewRequest::for_project(&p).reviewer, None);
        reg.set_reviewer("alpha", Some("codex")).unwrap();
        let saved = Registry::load(file.clone()).unwrap().projects()[0].clone();
        assert_eq!(crate::ReviewRequest::for_project(&saved).reviewer.as_deref(), Some("codex"));
        reg.set_reviewer("alpha", None).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("reviewer"));
        assert!(reg.set_reviewer("nope", None).is_err());
    }

    #[test]
    fn github_account_round_trips_and_none_removes_it() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("projects.json");
        let a = repo(tmp.path(), "alpha");
        let mut reg = Registry::load(file.clone()).unwrap();
        reg.add(&a, None, None).unwrap();
        reg.set_github_account("alpha", Some("Wichtowski")).unwrap();
        assert_eq!(Registry::load(file.clone()).unwrap().projects()[0].github_account.as_deref(), Some("Wichtowski"));
        reg.set_github_account("alpha", None).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("github_account"));
        assert!(reg.set_github_account("nope", None).is_err());
    }

    #[test]
    fn written_with_round_trips_and_none_removes_it() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("projects.json");
        let a = repo(tmp.path(), "alpha");
        let mut reg = Registry::load(file.clone()).unwrap();
        reg.add(&a, None, None).unwrap();
        reg.set_written_with("alpha", Some(vec!["openai".into()])).unwrap();
        assert_eq!(Registry::load(file.clone()).unwrap().projects()[0].written_with, Some(vec!["openai".to_string()]));
        reg.set_written_with("alpha", None).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("written_with"));
        assert!(reg.set_written_with("nope", None).is_err());
    }

    #[test]
    fn rejects_duplicates_and_non_repos() {
        let tmp = tempfile::tempdir().unwrap();
        let mut reg = Registry::load(tmp.path().join("projects.json")).unwrap();
        let a = repo(tmp.path(), "alpha");
        let other = repo(&tmp.path().join("elsewhere"), "alpha");

        reg.add(&a, None, None).unwrap();
        assert!(reg.add(&a, None, None).unwrap_err().to_string().contains("already registered"));
        // Same folder name, different repo: gets a suffix.
        assert_eq!(reg.add(&other, None, None).unwrap().name, "alpha-2");
        assert!(reg.add(&other, Some("x"), None).is_err());

        let plain = tmp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        assert!(reg.add(&plain, None, None).unwrap_err().to_string().contains("not inside a git repository"));
    }
}
