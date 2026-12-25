//! App state, actions and the window layout; each tab renders from `views`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use diffy_local::git::{self, Branch};
use diffy_local::github::{GhCli, GitHub, PrDetail, PullRequest};
use diffy_local::{Engine, Project, Registry, ReviewOutcome, ReviewRequest, ReviewerOption};
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, PathPromptOptions, Render, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder, px, rgb,
};

use crate::snapshot::{Snapshot, load_github, load_local, next_interval, pr_base, run_key};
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
    /// The list open under the header, if any.
    picker: Option<Picker>,
    /// Who can review on this machine; `None` until the engine first answers.
    pub(crate) reviewers: Option<Result<Vec<ReviewerOption>, String>>,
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Picker {
    Base,
    Reviewer,
}

pub(crate) struct AuthorPrompt {
    pub(crate) project: String,
    /// Keep the exact base and commit used during detection, even if the user switches branches.
    request: ReviewRequest,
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
            picker: None,
            reviewers: None,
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
        self.picker = None;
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
                self.refresh(name, cx);
            }
        }
        // Keeps "updated Ns ago" current.
        cx.notify();
    }

    fn refresh(&mut self, name: String, cx: &mut Context<Self>) {
        let Some(project) = self.registry.by_name(&name).cloned() else { return };
        self.snapshots.entry(name.clone()).or_default().in_flight = true;
        let base = project.base.clone();
        // Make the picker and Branches tab available without waiting for gh.
        run_in_background(
            cx,
            move || load_local(&project.path, &project.base),
            move |app, local, cx| {
                let Some(snap) = app.snapshots.get_mut(&name) else { return };
                snap.in_flight = false;
                if app.registry.by_name(&name).is_none_or(|p| p.base != base) {
                    // The picker changed the base while git was computing ahead/behind.
                    snap.fetched_at = None;
                    return;
                }
                snap.fetched_at = Some(Instant::now());
                // A changed origin must not expose the old repository's PRs while gh loads the new one.
                if snap.slug() != local.as_ref().ok().and_then(|l| l.slug.as_deref()) {
                    snap.github = None;
                    app.pr_details.retain(|(project, _), _| project != &name);
                    app.latest_pr_head.retain(|(project, _), _| project != &name);
                    if app.selected.as_deref() == Some(&name) {
                        app.selected_pr = None;
                    }
                }
                snap.local = Some(local);
                if app.selected.as_deref() == Some(&name)
                    && let Some(slug) = snap.slug().map(str::to_owned)
                {
                    snap.in_flight = true;
                    app.refresh_github(name, project.github_account, slug, cx);
                }
                cx.notify();
            },
        );
    }

    fn refresh_github(&mut self, name: String, account: Option<String>, slug: String, cx: &mut Context<Self>) {
        let gh = self.gh.clone();
        run_in_background(
            cx,
            move || load_github(gh.as_ref(), account.as_deref(), &slug),
            move |app, (data, save), cx| {
                let Some(snap) = app.snapshots.get_mut(&name) else { return };
                snap.in_flight = false;
                snap.github = Some(data);
                if let Some(account) = save
                    && app.reload()
                    && let Err(e) = app.registry.set_github_account(&name, account.as_deref())
                {
                    app.error = Some(format!("{e:#}"));
                }
                if app.selected.as_deref() == Some(&name)
                    && let Some(n) = app.selected_pr
                {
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
        let req = ReviewRequest {
            base: pr_base(&pr.base_ref),
            head: pr.head_sha,
            branch: Some(pr.head_ref),
            ..ReviewRequest::for_project(&project)
        };
        self.launch_review(project.name, req, Some((pr.number, pr.base_ref)), cx);
    }

    /// `gh pr checkout` off the UI thread, then refresh.
    pub(crate) fn checkout_pr(&mut self, number: u64, cx: &mut Context<Self>) {
        let Some((account, slug)) = self.selected.as_ref().and_then(|name| self.github_target(name)) else { return };
        let gh = self.gh.clone();
        self.checkout(move |p| gh.checkout_pr(&account, &slug, &p.path, number).map_err(|e| e.to_string()), cx);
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
                        Ok(p) => app.select(p.name, cx),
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
        self.picker = None;
        self.selected = self.registry.projects().first().map(|p| p.name.clone());
        cx.notify();
    }

    pub(crate) fn set_base(&mut self, branch: String, cx: &mut Context<Self>) {
        if let Some(name) = self.selected.clone()
            && self.reload()
        {
            match self.registry.set_base(&name, &branch) {
                Ok(()) => self.snapshots.entry(name).or_default().fetched_at = None,
                Err(e) => self.error = Some(format!("{e:#}")),
            }
        }
        self.picker = None;
        cx.notify();
    }

    /// Open a header list, or close it if it is the open one.
    fn toggle_picker(&mut self, picker: Picker, cx: &mut Context<Self>) {
        self.picker = (self.picker != Some(picker)).then_some(picker);
        // Logins and CLI versions change while the app runs, so look again each time.
        if self.picker == Some(Picker::Reviewer) {
            self.load_reviewers(cx);
        }
        cx.notify();
    }

    pub(crate) fn load_reviewers(&mut self, cx: &mut Context<Self>) {
        let Ok(engine) = self.engine.clone() else { return };
        run_in_background(
            cx,
            move || engine.reviewers().map_err(|e| format!("{e:#}")),
            |app, r, cx| {
                app.reviewers = Some(r);
                cx.notify();
            },
        );
    }

    /// Who reviews the selected project from now on; `None` picks automatically.
    pub(crate) fn set_reviewer(&mut self, reviewer: Option<String>, cx: &mut Context<Self>) {
        if let Some(name) = self.selected.clone()
            && self.reload()
        {
            match self.registry.set_reviewer(&name, reviewer.as_deref()) {
                // A review waiting for "who wrote this?" has not started yet, so it follows the change.
                Ok(()) => {
                    if let Some(p) = self.author_prompt.as_mut().filter(|p| p.project == name) {
                        p.request.reviewer = reviewer;
                    }
                }
                Err(e) => self.error = Some(format!("{e:#}")),
            }
        }
        self.picker = None;
        cx.notify();
    }

    /// Run review: first ask the engine who wrote the change; if nobody can tell, ask the user.
    fn start_review(&mut self, cx: &mut Context<Self>) {
        self.review_rev("HEAD".into(), cx);
    }

    fn review_engine(&mut self, project: &str, cx: &mut Context<Self>) -> Option<Engine> {
        if self.is_reviewing(project) {
            return None;
        }
        match &self.engine {
            Ok(e) => Some(e.clone()),
            Err(e) => {
                self.error = Some(e.clone());
                cx.notify();
                None
            }
        }
    }

    /// Review `rev` (a branch name or "HEAD") against the project's base; progress shows on the Review tab.
    pub(crate) fn review_rev(&mut self, rev: String, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        let Some(engine) = self.review_engine(&project.name, cx) else { return };
        self.author_prompt = None;
        self.detecting.insert(project.name.clone());
        cx.notify();
        self.tab = Some(Tab::Review);
        let mut req = ReviewRequest { head: rev, ..ReviewRequest::for_project(&project) };
        let name = project.name;
        run_in_background(
            cx,
            move || {
                let authors = engine.detect_authors(&mut req).map_err(|e| format!("{e:#}"))?;
                Ok((req, authors.source == "unknown"))
            },
            move |app, result, cx| {
                app.detecting.remove(&name);
                match result {
                    Ok((request, true)) => {
                        app.author_prompt = Some(AuthorPrompt { project: name, request, remember: true });
                    }
                    Ok((req, false)) => return app.launch_review(name, req, None, cx),
                    Err(e) => app.error = Some(e),
                }
                cx.notify();
            },
        );
    }

    /// Switch the working tree to `b` off the UI thread, then refresh.
    pub(crate) fn checkout_branch(&mut self, b: Branch, cx: &mut Context<Self>) {
        self.checkout(move |p| git::switch(&p.path, &b).map_err(|e| format!("{e:#}")), cx);
    }

    fn checkout(&mut self, work: impl FnOnce(&Project) -> Result<(), String> + Send + 'static, cx: &mut Context<Self>) {
        let Some(project) = self.selected_project() else { return };
        if self.is_reviewing(&project.name) {
            return;
        }
        let name = project.name.clone();
        run_in_background(
            cx,
            move || work(&project),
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
        let Some(mut prompt) = self.author_prompt.take() else { return };
        let families = family.map(|f| vec![f.to_string()]);
        if prompt.remember
            && families.is_some()
            && self.reload()
            && let Err(e) = self.registry.set_written_with(&prompt.project, families.clone())
        {
            self.error = Some(format!("{e:#}"));
        }
        prompt.request.written_with = families;
        self.launch_review(prompt.project, prompt.request, None, cx);
    }

    /// The engine blocks for minutes, so it runs on its own thread; a foreground loop
    /// redraws progress until the result lands.
    fn launch_review(&mut self, name: String, req: ReviewRequest, pr: Option<(u64, String)>, cx: &mut Context<Self>) {
        if self.registry.by_name(&name).is_none_or(|p| p.path != req.repo) {
            return;
        }
        let Some(engine) = self.review_engine(&name, cx) else { return };
        if self.author_prompt.as_ref().is_some_and(|p| p.project == name) {
            self.author_prompt = None;
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        let key = run_key(&req.base, &req.head);
        let progress = log.clone();
        self.runs.insert((name.clone(), key.clone()), Run::Running { started: Instant::now(), log });
        self.latest_by_project.insert(name.clone(), key.clone());
        if let Some((number, _)) = &pr {
            self.latest_pr_head.insert((name.clone(), *number), key.clone());
        }
        cx.notify();
        run_in_background(
            cx,
            move || {
                if let Some((number, base_ref)) = pr {
                    git::fetch_pr_head(&req.repo, number).map_err(|e| format!("{e:#}"))?;
                    git::fetch_branch(&req.repo, &base_ref).map_err(|e| format!("{e:#}"))?;
                }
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
                            .max_w(px(280.))
                            .overflow_hidden()
                            .text_ellipsis()
                            .on_click(cx.listener(|app, _, _, cx| app.toggle_picker(Picker::Base, cx))),
                    )
                    .child(
                        button("reviewer", format!("Reviewer: {} ▾", self.reviewer_label(&project)), false)
                            .on_click(cx.listener(|app, _, _, cx| app.toggle_picker(Picker::Reviewer, cx))),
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
            .children(self.picker.map(|p| match p {
                Picker::Base => self.render_base_picker(&project, cx),
                Picker::Reviewer => self.render_reviewer_picker(&project, cx),
            }))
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
    let mut worker = Some(std::thread::spawn(work));
    cx.spawn(async move |this, cx| {
        let mut done = Some(done);
        loop {
            cx.background_executor().timer(Duration::from_millis(400)).await;
            let finished = worker.take_if(|w| w.is_finished()).map(|w| w.join());
            let alive = this
                .update(cx, |app, cx| {
                    match finished {
                        Some(Ok(v)) => (done.take().expect("called once"))(app, v, cx),
                        // The work panicked: say so instead of waiting forever for a result.
                        Some(Err(_)) => {
                            done = None;
                            app.error = Some("Diffy hit an internal error; restart the app (details are on stderr).".into());
                            cx.notify();
                        }
                        None => cx.notify(),
                    }
                })
                .is_ok();
            if done.is_none() || !alive {
                break;
            }
        }
    })
    .detach();
}
