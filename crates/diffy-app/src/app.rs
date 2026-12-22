//! App state, actions and the window layout; each tab renders from `views`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use diffy_local::git::{self, Branch};
use diffy_local::github::{GhCli, GitHub, PrDetail, PullRequest};
use diffy_local::registry::branches;
use diffy_local::{Engine, Project, Registry, ReviewOutcome, ReviewRequest};
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, PathPromptOptions, Render, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder, px, rgb,
};

use crate::snapshot::{Snapshot, load_github, load_local, next_interval, run_key};
use crate::views::{Tab, available_tabs};
use crate::widgets::*;

/// How many engine progress lines a running review shows.
const LOG_LINES: usize = 12;

pub(crate) enum Run {
    Running { started: Instant, log: Arc<Mutex<Vec<String>>> },
    Done(Box<ReviewOutcome>),
    Failed(String),
}

pub(crate) struct DiffyApp {
    pub(crate) registry: Registry,
    pub(crate) engine: Result<Engine, String>,
    pub(crate) selected: Option<String>,
    /// Latest run per project name.
    pub(crate) runs: HashMap<(String, String), Run>,
    /// Run key of each project's latest review (the Review tab shows that run).
    pub(crate) latest_by_project: HashMap<String, String>,
    /// Projects asking the engine who wrote the change (no model calls; a second or two).
    pub(crate) detecting: HashSet<String>,
    pub(crate) snapshots: HashMap<String, Snapshot>,
    pub(crate) gh: Arc<dyn GitHub>,
    /// Branches offered while the base picker is open.
    pub(crate) base_picker: Option<Vec<String>>,
    /// Commits carry no AI markers: ask who wrote the change before reviewing this project.
    pub(crate) author_prompt: Option<AuthorPrompt>,
    pub(crate) error: Option<String>,
    /// The tab the user picked; `None` shows the project's first tab (Pull requests on GitHub).
    pub(crate) tab: Option<Tab>,
    pub(crate) selected_pr: Option<u64>,
    pub(crate) pr_details: HashMap<(String, u64), Result<PrDetail, String>>,
    /// Run key of the latest review of each PR, so a newer push or a new base shows it as outdated.
    pub(crate) latest_pr_head: HashMap<(String, u64), String>,
}

pub(crate) struct AuthorPrompt {
    pub(crate) project: String,
    /// The commit detection ran on; the review is filed under it.
    pub(crate) head: String,
    pub(crate) remember: bool,
}

/// Families offered in the "who wrote this change?" row: (value passed to the engine, label).
pub(crate) const AUTHOR_CHOICES: [(&str, &str); 4] =
    [("anthropic", "Anthropic"), ("openai", "OpenAI"), ("google", "Google"), ("cognition", "Cognition")];

impl DiffyApp {
    pub(crate) fn new() -> Self {
        // On a load error, start empty. Every change reloads first and stops if that fails,
        // so an unreadable projects.json is never overwritten.
        let file = Registry::default_file().unwrap_or_else(|_| "projects.json".into());
        let (registry, error) = match Registry::load(file.clone()) {
            Ok(r) => (r, None),
            Err(e) => (Registry::empty(file), Some(format!("{e:#}"))),
        };
        let selected = registry.projects().first().map(|p| p.name.clone());
        Self {
            registry,
            engine: Engine::locate().map_err(|e| format!("{e:#}")),
            selected,
            runs: HashMap::new(),
            latest_by_project: HashMap::new(),
            detecting: HashSet::new(),
            snapshots: HashMap::new(),
            gh: Arc::new(GhCli::default()),
            base_picker: None,
            author_prompt: None,
            error,
            tab: None,
            selected_pr: None,
            pr_details: HashMap::new(),
            latest_pr_head: HashMap::new(),
        }
    }

    /// Re-read the registry, so changes made with the CLI meanwhile are neither hidden nor overwritten.
    /// Returns false (and shows the error) when the file can't be read: callers must not save then.
    fn reload(&mut self) -> bool {
        match Registry::load(self.registry.file().to_path_buf()) {
            Ok(r) => self.registry = r,
            Err(e) => {
                self.error = Some(format!("{e:#}"));
                return false;
            }
        }
        if self.selected.as_ref().is_some_and(|s| self.registry.by_name(s).is_none()) {
            self.selected = self.registry.projects().first().map(|p| p.name.clone());
        }
        true
    }

    fn selected_project(&self) -> Option<Project> {
        self.selected.as_ref().and_then(|n| self.registry.by_name(n)).cloned()
    }

    /// The project's latest review, whatever commit it was for.
    pub(crate) fn latest_run(&self, project: &str) -> Option<&Run> {
        let head = self.latest_by_project.get(project)?;
        self.runs.get(&(project.to_string(), head.clone()))
    }

    /// One review at a time per project: detecting authors or running.
    pub(crate) fn is_reviewing(&self, project: &str) -> bool {
        self.detecting.contains(project) || self.runs.iter().any(|((p, _), r)| p == project && matches!(r, Run::Running { .. }))
    }

    pub(crate) fn select(&mut self, name: String, cx: &mut Context<Self>) {
        // Refresh now: GitHub data is only fetched for the selected project.
        self.snapshots.entry(name.clone()).or_default().fetched_at = None;
        self.selected = Some(name);
        self.base_picker = None;
        self.tab = None;
        self.selected_pr = None;
        cx.notify();
    }

    /// Every second, refresh each project whose interval has passed.
    pub(crate) fn start_ticker(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this.update(cx, |app, cx| app.tick(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn tick(&mut self, cx: &mut Context<Self>) {
        let names: Vec<String> = self.registry.projects().iter().map(|p| p.name.clone()).collect();
        for name in names {
            let selected = self.selected.as_deref() == Some(name.as_str());
            let reviewing = self.is_reviewing(&name);
            let snap = self.snapshots.entry(name.clone()).or_default();
            if snap.is_due(next_interval(snap, reviewing, selected)) {
                self.refresh(name, selected, cx);
            }
        }
        // Keeps "updated Ns ago" current.
        cx.notify();
    }

    fn refresh(&mut self, name: String, with_github: bool, cx: &mut Context<Self>) {
        let Some(project) = self.registry.by_name(&name).cloned() else { return };
        self.snapshots.entry(name.clone()).or_default().in_flight = true;
        let gh = self.gh.clone();
        run_in_background(
            cx,
            move || {
                let local = load_local(&project.path, &project.base);
                let slug = local.as_ref().ok().and_then(|l| l.slug.clone());
                let github = slug.filter(|_| with_github).map(|slug| load_github(gh.as_ref(), project.github_account.as_deref(), &slug));
                (local, github)
            },
            move |app, (local, github), cx| {
                let Some(snap) = app.snapshots.get_mut(&name) else { return };
                snap.in_flight = false;
                snap.fetched_at = Some(Instant::now());
                snap.local = Some(local);
                let reload_detail = app.selected.as_deref() == Some(name.as_str()) && github.is_some();
                if let Some((data, save)) = github {
                    snap.github = Some(data);
                    if let Some(account) = save
                        && app.reload()
                        && let Err(e) = app.registry.set_github_account(&name, account.as_deref())
                    {
                        app.error = Some(format!("{e:#}"));
                    }
                }
                if reload_detail && let Some(n) = app.selected_pr {
                    app.load_pr_detail(n, cx);
                }
                cx.notify();
            },
        );
    }

    pub(crate) fn select_pr(&mut self, number: u64, cx: &mut Context<Self>) {
        self.selected_pr = Some(number);
        self.load_pr_detail(number, cx);
        cx.notify();
    }

    /// The selected PR's body, commits and checks, off the UI thread.
    fn load_pr_detail(&mut self, number: u64, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        let Some((account, slug)) = self.github_target(&project.name) else { return };
        let gh = self.gh.clone();
        let name = project.name.clone();
        run_in_background(
            cx,
            move || gh.pr_detail(&account, &slug, number).map_err(|e| e.to_string()),
            move |app, r, cx| {
                app.pr_details.insert((name, number), r);
                cx.notify();
            },
        );
    }

    /// The account and slug GitHub calls for this project use, once a snapshot has loaded them.
    fn github_target(&self, project: &str) -> Option<(String, String)> {
        let snap = self.snapshots.get(project)?;
        let account = snap.github.as_ref()?.as_ref().ok()?.account.clone();
        Some((account, snap.slug()?.to_string()))
    }

    /// Fetch the PR's head and base, then review exactly that head against `origin/<base>`.
    pub(crate) fn review_pr(&mut self, pr: PullRequest, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        if self.is_reviewing(&project.name) {
            return;
        }
        let engine = match &self.engine {
            Ok(e) => e.clone(),
            Err(e) => {
                self.error = Some(e.clone());
                cx.notify();
                return;
            }
        };
        let name = project.name.clone();
        let head = pr.head_sha.clone();
        let base = format!("origin/{}", pr.base_ref);
        let key = run_key(&base, &head);
        let log = Arc::new(Mutex::new(Vec::new()));
        let progress = log.clone();
        self.runs.insert((name.clone(), key.clone()), Run::Running { started: Instant::now(), log });
        self.latest_by_project.insert(name.clone(), key.clone());
        self.latest_pr_head.insert((name.clone(), pr.number), key.clone());
        cx.notify();
        let req = ReviewRequest { base, head, ..ReviewRequest::for_project(&project) };
        run_in_background(
            cx,
            move || {
                git::fetch(&req.repo, &format!("pull/{}/head", pr.number)).map_err(|e| format!("{e:#}"))?;
                git::fetch(&req.repo, &pr.base_ref).map_err(|e| format!("{e:#}"))?;
                engine
                    .review(&req, |line| {
                        let mut l = progress.lock().unwrap();
                        l.push(line.to_string());
                        let excess = l.len().saturating_sub(LOG_LINES);
                        l.drain(..excess);
                    })
                    .map_err(|e| format!("{e:#}"))
            },
            move |app, r, cx| {
                let run = match r {
                    Ok(o) => Run::Done(Box::new(o)),
                    Err(e) => Run::Failed(e),
                };
                app.runs.insert((name, key), run);
                cx.notify();
            },
        );
    }

    /// `gh pr checkout` off the UI thread, then refresh.
    pub(crate) fn checkout_pr(&mut self, number: u64, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        if self.is_reviewing(&project.name) {
            return;
        }
        let Some((account, slug)) = self.github_target(&project.name) else { return };
        let gh = self.gh.clone();
        let name = project.name.clone();
        run_in_background(
            cx,
            move || gh.checkout_pr(&account, &slug, &project.path, number).map_err(|e| e.to_string()),
            move |app, r, cx| {
                if let Err(e) = r {
                    app.error = Some(e);
                }
                app.snapshots.entry(name).or_default().fetched_at = None;
                cx.notify();
            },
        );
    }

    fn add_projects(&mut self, cx: &mut Context<Self>) {
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: true,
            prompt: Some("Add as Diffy project".into()),
        });
        cx.spawn(async move |this, cx| {
            let paths = match picked.await {
                Ok(Ok(Some(paths))) => paths,
                Ok(Err(e)) => {
                    this.update(cx, |app, cx| {
                        app.error = Some(format!("could not open the folder picker: {e:#}"));
                        cx.notify();
                    })
                    .ok();
                    return;
                }
                _ => return, // cancelled
            };
            this.update(cx, |app, cx| {
                if !app.reload() {
                    cx.notify();
                    return;
                }
                let mut errors = Vec::new();
                for path in paths {
                    match app.registry.add(&path, None, None) {
                        Ok(p) => app.selected = Some(p.name),
                        Err(e) => errors.push(format!("{e:#}")),
                    }
                }
                app.error = (!errors.is_empty()).then(|| errors.join("\n"));
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn remove_selected(&mut self, cx: &mut Context<Self>) {
        let Some(name) = self.selected.clone() else { return };
        if !self.reload() {
            cx.notify();
            return;
        }
        if let Err(e) = self.registry.remove(&name) {
            self.error = Some(format!("{e:#}"));
        }
        self.runs.retain(|(p, _), _| *p != name);
        self.latest_by_project.remove(&name);
        self.snapshots.remove(&name);
        self.base_picker = None;
        self.selected = self.registry.projects().first().map(|p| p.name.clone());
        cx.notify();
    }

    fn toggle_base_picker(&mut self, cx: &mut Context<Self>) {
        self.base_picker = match (&self.base_picker, self.selected_project()) {
            (None, Some(p)) => match branches(&p.path) {
                Ok(b) => Some(b),
                Err(e) => {
                    self.error = Some(format!("{e:#}"));
                    None
                }
            },
            _ => None,
        };
        cx.notify();
    }

    pub(crate) fn set_base(&mut self, branch: String, cx: &mut Context<Self>) {
        if let Some(name) = self.selected.clone()
            && self.reload()
            && let Err(e) = self.registry.set_base(&name, &branch)
        {
            self.error = Some(format!("{e:#}"));
        }
        self.base_picker = None;
        cx.notify();
    }

    /// Run review: first ask the engine who wrote the change; if nobody can tell, ask the user.
    fn start_review(&mut self, cx: &mut Context<Self>) {
        self.review_rev("HEAD".into(), cx);
    }

    /// Review `rev` (a branch name or "HEAD") against the project's base; progress shows on the Review tab.
    pub(crate) fn review_rev(&mut self, rev: String, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        if self.is_reviewing(&project.name) {
            return;
        }
        let engine = match &self.engine {
            Ok(e) => e.clone(),
            Err(e) => {
                self.error = Some(e.clone());
                cx.notify();
                return;
            }
        };
        self.author_prompt = None;
        self.detecting.insert(project.name.clone());
        cx.notify();
        self.tab = Some(Tab::Review);
        let req = ReviewRequest { head: rev, ..ReviewRequest::for_project(&project) };
        let name = project.name.clone();
        run_in_background(
            cx,
            move || {
                let head = git::rev_parse(&req.repo, &req.head).map_err(|e| format!("{e:#}"));
                (head, engine.detect_authors(&req).map_err(|e| format!("{e:#}")))
            },
            move |app, (head, detected), cx| {
                app.detecting.remove(&name);
                let head = match head {
                    Ok(h) => h,
                    Err(e) => {
                        app.error = Some(e);
                        cx.notify();
                        return;
                    }
                };
                match detected {
                    Ok(a) if a.source == "unknown" => {
                        app.author_prompt = Some(AuthorPrompt { project: name, head, remember: true });
                        cx.notify();
                    }
                    // Detection failing must not block the review: the engine detects again itself.
                    _ => app.launch_review(name, head, None, cx),
                }
            },
        );
    }

    /// Switch the working tree to `b` off the UI thread, then refresh.
    pub(crate) fn checkout_branch(&mut self, b: Branch, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        if self.is_reviewing(&project.name) {
            return;
        }
        let name = project.name.clone();
        run_in_background(
            cx,
            move || git::switch(&project.path, &b).map_err(|e| format!("{e:#}")),
            move |app, r, cx| {
                if let Err(e) = r {
                    app.error = Some(e);
                }
                app.snapshots.entry(name).or_default().fetched_at = None;
                cx.notify();
            },
        );
    }

    /// The user answered "who wrote this change?": remember it if asked, then review.
    pub(crate) fn choose_author(&mut self, family: Option<&str>, cx: &mut Context<Self>) {
        let Some(prompt) = self.author_prompt.take() else { return };
        let families = family.map(|f| vec![f.to_string()]);
        if prompt.remember
            && families.is_some()
            && self.reload()
            && let Err(e) = self.registry.set_written_with(&prompt.project, families.clone())
        {
            self.error = Some(format!("{e:#}"));
        }
        self.launch_review(prompt.project, prompt.head, families, cx);
    }

    /// The engine blocks for minutes, so it runs on its own thread; a foreground loop
    /// redraws progress until the result lands.
    fn launch_review(&mut self, name: String, head: String, written_with: Option<Vec<String>>, cx: &mut Context<Self>) {
        let (Some(project), Ok(engine)) = (self.registry.by_name(&name).cloned(), self.engine.clone()) else { return };
        let log = Arc::new(Mutex::new(Vec::new()));
        // Review exactly the commit the run is filed under, even if HEAD moves meanwhile.
        let req = ReviewRequest { head: head.clone(), written_with, ..ReviewRequest::for_project(&project) };
        let key = run_key(&req.base, &head);
        let progress = log.clone();
        self.runs.insert((name.clone(), key.clone()), Run::Running { started: Instant::now(), log });
        self.latest_by_project.insert(name.clone(), key.clone());
        cx.notify();
        run_in_background(
            cx,
            move || {
                engine
                    .review(&req, |line| {
                        let mut l = progress.lock().unwrap();
                        l.push(line.to_string());
                        let excess = l.len().saturating_sub(LOG_LINES);
                        l.drain(..excess);
                    })
                    .map_err(|e| format!("{e:#}"))
            },
            move |app, r, cx| {
                let run = match r {
                    Ok(o) => Run::Done(Box::new(o)),
                    Err(e) => Run::Failed(e),
                };
                app.runs.insert((name, key), run);
                cx.notify();
            },
        );
    }

    // ---- rendering ----

    fn render_sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let items = self.registry.projects().iter().enumerate().map(|(ix, p)| {
            let selected = self.selected.as_deref() == Some(&p.name);
            let (dot, dot_color) = match self.latest_run(&p.name) {
                _ if self.detecting.contains(&p.name) => ("●", ACCENT),
                Some(Run::Running { .. }) => ("●", ACCENT),
                Some(Run::Done(o)) if o.findings.is_empty() => ("●", OK),
                Some(Run::Done(_)) => ("●", WARN),
                Some(Run::Failed(_)) => ("●", DANGER),
                None => ("○", MUTED),
            };
            let name = p.name.clone();
            div()
                .id(("project", ix))
                .flex()
                .items_center()
                .gap_2()
                .px_3()
                .py_2()
                .rounded_md()
                .cursor_pointer()
                .when(selected, |d| d.bg(rgb(SURFACE)))
                .hover(|s| s.bg(rgb(SURFACE_HOVER)))
                .on_click(cx.listener(move |app, _, _, cx| app.select(name.clone(), cx)))
                .child(div().text_color(rgb(dot_color)).child(dot))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(div().text_color(rgb(TEXT)).whitespace_nowrap().text_ellipsis().child(p.name.clone()))
                        .child(
                            div().text_xs().text_color(rgb(MUTED)).whitespace_nowrap().text_ellipsis().child(format!("base {}", p.base)),
                        ),
                )
        });

        div()
            .flex()
            .flex_col()
            .w(px(260.))
            .h_full()
            .bg(rgb(PANEL))
            .border_r_1()
            .border_color(rgb(SURFACE))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_center()
                    .px_4()
                    .py_3()
                    .child(div().text_lg().text_color(rgb(TEXT)).child("Diffy"))
                    .child(button("reload", "↻", false).on_click(cx.listener(|app, _, _, cx| {
                        if app.reload() {
                            app.error = None;
                        }
                        cx.notify();
                    }))),
            )
            .child(div().id("projects").flex_1().flex().flex_col().gap_1().px_2().overflow_y_scroll().children(items))
            .child(div().p_3().child(button("add", "+ Add projects…", true).on_click(cx.listener(|app, _, _, cx| app.add_projects(cx)))))
    }

    fn render_main(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(project) = self.selected_project() else {
            return div()
                .flex_1()
                .flex()
                .flex_col()
                .justify_center()
                .items_center()
                .gap_3()
                .text_color(rgb(MUTED))
                .child("No projects yet.")
                .child("Add a git repository to review its branch against a base, or use `diffy add <path>`.")
                .into_any_element();
        };
        let running = self.is_reviewing(&project.name);

        let header = div()
            .flex()
            .justify_between()
            .items_start()
            .gap_4()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .overflow_hidden()
                    .child(div().text_xl().text_color(rgb(TEXT)).child(project.name.clone()))
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(MUTED))
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .child(project.path.display().to_string()),
                    ),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        button("base", format!("HEAD vs {} ▾", project.base), false)
                            .on_click(cx.listener(|app, _, _, cx| app.toggle_base_picker(cx))),
                    )
                    .child(
                        button("run", if running { "Reviewing…" } else { "Run review" }, !running)
                            .on_click(cx.listener(|app, _, _, cx| app.start_review(cx))),
                    )
                    .child(button("remove", "Remove", false).on_click(cx.listener(|app, _, _, cx| app.remove_selected(cx)))),
            );

        let snap = self.snapshots.get(&project.name);
        let tabs_available = available_tabs(snap.and_then(Snapshot::slug).is_some());
        let tab = self.tab.filter(|t| tabs_available.contains(t)).unwrap_or(tabs_available[0]);
        let tabs = self.render_tabs(&project.name, &tabs_available, tab, cx);
        let body = match tab {
            Tab::Review => self.render_review(&project, cx),
            Tab::Branches => self.render_branches(&project, cx),
            Tab::PullRequests => self.render_prs(&project, cx),
        };

        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap_4()
            .p_6()
            .overflow_hidden()
            .child(header)
            .child(tabs)
            .child(div().flex_1().flex().flex_col().overflow_hidden().child(body))
            .into_any_element()
    }

    fn render_tabs(&self, project: &str, tabs: &[Tab], current: Tab, cx: &mut Context<Self>) -> AnyElement {
        let updated = match self.snapshots.get(project) {
            Some(s) if s.in_flight => "updating…".to_string(),
            Some(Snapshot { fetched_at: Some(t), .. }) => format!("updated {}s ago", t.elapsed().as_secs()),
            _ => String::new(),
        };
        let name = project.to_string();
        let refresh = div().ml_auto().flex().items_center().gap_2().text_xs().text_color(rgb(MUTED)).child(updated).child(
            button("refresh", "⟳", false).on_click(cx.listener(move |app, _, _, cx| {
                app.snapshots.entry(name.clone()).or_default().fetched_at = None;
                cx.notify();
            })),
        );
        div()
            .flex()
            .items_center()
            .gap_1()
            .border_b_1()
            .border_color(rgb(SURFACE))
            .children(tabs.iter().copied().map(|tab| {
                let active = tab == current;
                div()
                    .id(tab.label())
                    .px_3()
                    .py_1()
                    .cursor_pointer()
                    .text_color(rgb(if active { TEXT } else { MUTED }))
                    .when(active, |d| d.border_b_2().border_color(rgb(ACCENT)))
                    .hover(|s| s.text_color(rgb(TEXT)))
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.tab = Some(tab);
                        cx.notify();
                    }))
                    .child(tab.label())
            }))
            .child(refresh)
            .into_any_element()
    }
}

impl Render for DiffyApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let error = self.error.clone().map(|e| {
            div()
                .id("error")
                .flex()
                .justify_between()
                .gap_4()
                .px_4()
                .py_2()
                .bg(rgb(0x45273a))
                .text_sm()
                .text_color(rgb(DANGER))
                .child(div().flex().flex_col().children(e.lines().map(String::from)))
                .child(div().id("dismiss").cursor_pointer().child("✕").on_click(cx.listener(|app, _, _, cx| {
                    app.error = None;
                    cx.notify();
                })))
        });
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(BG))
            .text_color(rgb(TEXT))
            .children(error)
            .child(div().flex_1().flex().overflow_hidden().child(self.render_sidebar(cx)).child(self.render_main(cx)))
    }
}

/// Run `work` on its own thread and hand its result to `done` on the UI, redrawing every 400 ms
/// meanwhile so progress (timers, log lines) stays live.
pub(crate) fn run_in_background<T: Send + 'static>(
    cx: &mut Context<DiffyApp>,
    work: impl FnOnce() -> T + Send + 'static,
    done: impl FnOnce(&mut DiffyApp, T, &mut Context<DiffyApp>) + 'static,
) {
    let slot: Arc<Mutex<Option<T>>> = Arc::default();
    let writer = slot.clone();
    std::thread::spawn(move || *writer.lock().unwrap() = Some(work()));
    cx.spawn(async move |this, cx| {
        let mut done = Some(done);
        loop {
            cx.background_executor().timer(Duration::from_millis(400)).await;
            let finished = slot.lock().unwrap().take();
            let alive = this
                .update(cx, |app, cx| match finished {
                    Some(v) => (done.take().expect("called once"))(app, v, cx),
                    None => cx.notify(),
                })
                .is_ok();
            if done.is_none() || !alive {
                break;
            }
        }
    })
    .detach();
}
