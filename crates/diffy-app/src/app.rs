//! App state, actions and the window layout; each tab renders from `views`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use diffy_local::registry::branches;
use diffy_local::{Engine, Project, Registry, ReviewOutcome, ReviewRequest};
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, PathPromptOptions, Render, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder, px, rgb,
};

use crate::views::{Tab, available_tabs};
use crate::widgets::*;

/// How many engine progress lines a running review shows.
const LOG_LINES: usize = 12;

pub(crate) enum Run {
    /// Asking the engine who wrote the change (no model calls; a second or two).
    Detecting,
    Running {
        started: Instant,
        log: Arc<Mutex<Vec<String>>>,
    },
    Done(Box<ReviewOutcome>),
    Failed(String),
}

pub(crate) struct DiffyApp {
    pub(crate) registry: Registry,
    pub(crate) engine: Result<Engine, String>,
    pub(crate) selected: Option<String>,
    /// Latest run per project name.
    pub(crate) runs: HashMap<String, Run>,
    /// Branches offered while the base picker is open.
    pub(crate) base_picker: Option<Vec<String>>,
    /// Commits carry no AI markers: ask who wrote the change before reviewing this project.
    pub(crate) author_prompt: Option<AuthorPrompt>,
    pub(crate) error: Option<String>,
    pub(crate) tab: Tab,
}

pub(crate) struct AuthorPrompt {
    pub(crate) project: String,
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
            base_picker: None,
            author_prompt: None,
            error,
            tab: Tab::Review,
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
        self.runs.remove(&name);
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
        let Some(project) = self.selected_project() else { return };
        if matches!(self.runs.get(&project.name), Some(Run::Running { .. } | Run::Detecting)) {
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
        self.runs.insert(project.name.clone(), Run::Detecting);
        cx.notify();
        let req = ReviewRequest::for_project(&project);
        let name = project.name.clone();
        run_in_background(
            cx,
            move || engine.detect_authors(&req).map_err(|e| format!("{e:#}")),
            move |app, detected, cx| {
                match detected {
                    Ok(a) if a.source == "unknown" => {
                        app.runs.remove(&name);
                        app.author_prompt = Some(AuthorPrompt { project: name, remember: true });
                        cx.notify();
                    }
                    // Detection failing must not block the review: the engine detects again itself.
                    _ => app.launch_review(name, None, cx),
                }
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
        self.launch_review(prompt.project, families, cx);
    }

    /// The engine blocks for minutes, so it runs on its own thread; a foreground loop
    /// redraws progress until the result lands.
    fn launch_review(&mut self, name: String, written_with: Option<Vec<String>>, cx: &mut Context<Self>) {
        let (Some(project), Ok(engine)) = (self.registry.by_name(&name).cloned(), self.engine.clone()) else { return };
        let log = Arc::new(Mutex::new(Vec::new()));
        let req = ReviewRequest { written_with, ..ReviewRequest::for_project(&project) };
        let progress = log.clone();
        self.runs.insert(name.clone(), Run::Running { started: Instant::now(), log });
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
                app.runs.insert(name, run);
                cx.notify();
            },
        );
    }

    // ---- rendering ----

    fn render_sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let items = self.registry.projects().iter().enumerate().map(|(ix, p)| {
            let selected = self.selected.as_deref() == Some(&p.name);
            let (dot, dot_color) = match self.runs.get(&p.name) {
                Some(Run::Running { .. } | Run::Detecting) => ("●", ACCENT),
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
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.selected = Some(name.clone());
                    app.base_picker = None;
                    cx.notify();
                }))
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
        let running = matches!(self.runs.get(&project.name), Some(Run::Running { .. } | Run::Detecting));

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

        let tabs = self.render_tabs(cx);
        let body = match self.tab {
            Tab::Review => self.render_review(&project, cx),
            Tab::Branches => placeholder("Branches are not loaded yet."),
            Tab::PullRequests => placeholder("Pull requests are not loaded yet."),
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

    fn render_tabs(&self, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex()
            .gap_1()
            .border_b_1()
            .border_color(rgb(SURFACE))
            .children(available_tabs(false).into_iter().map(|tab| {
                let active = tab == self.tab;
                div()
                    .id(tab.label())
                    .px_3()
                    .py_1()
                    .cursor_pointer()
                    .text_color(rgb(if active { TEXT } else { MUTED }))
                    .when(active, |d| d.border_b_2().border_color(rgb(ACCENT)))
                    .hover(|s| s.text_color(rgb(TEXT)))
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.tab = tab;
                        cx.notify();
                    }))
                    .child(tab.label())
            }))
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
