//! The Review tab: base picker, "who wrote this?" prompt, and the run's progress or outcome.

use diffy_local::outcome::Layer;
use diffy_local::{Project, ReviewOutcome, Severity};
use gpui::{
    AnyElement, Context, Hsla, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::FluentBuilder, px, rgb,
};

use crate::app::{AUTHOR_CHOICES, DiffyApp, Run};
use crate::widgets::*;

impl DiffyApp {
    pub(crate) fn render_review(&self, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let picker = self.base_picker.as_ref().map(|bs| {
            div()
                .id("base-picker")
                .flex()
                .flex_col()
                .max_h(px(220.))
                .overflow_y_scroll()
                .p_1()
                .rounded_md()
                .bg(rgb(PANEL))
                .border_1()
                .border_color(rgb(SURFACE))
                .when(bs.is_empty(), |d| d.child(div().p_2().text_color(rgb(MUTED)).child("No branches found.")))
                .children(bs.iter().enumerate().map(|(ix, b)| {
                    let branch = b.clone();
                    div()
                        .id(("branch", ix))
                        .px_2()
                        .py_1()
                        .rounded_sm()
                        .cursor_pointer()
                        .text_color(rgb(if *b == project.base { ACCENT } else { TEXT }))
                        .hover(|s| s.bg(rgb(SURFACE_HOVER)))
                        .on_click(cx.listener(move |app, _, _, cx| app.set_base(branch.clone(), cx)))
                        .child(b.clone())
                }))
        });

        let author_row = self.author_prompt.as_ref().filter(|p| p.project == project.name).map(|p| {
            let remember = p.remember;
            div()
                .flex()
                .flex_col()
                .gap_2()
                .p_3()
                .rounded_md()
                .bg(rgb(PANEL))
                .border_1()
                .border_color(rgb(ACCENT))
                .child(
                    div()
                        .text_color(rgb(TEXT))
                        .child("Who wrote this change? Its commits don't say, and Diffy reviews with a different model family."),
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_2()
                        .children(AUTHOR_CHOICES.iter().map(|&(family, label)| {
                            button(family, label, false).on_click(cx.listener(move |app, _, _, cx| app.choose_author(Some(family), cx)))
                        }))
                        .child(
                            button("author-unknown", "Don't know", false)
                                .on_click(cx.listener(|app, _, _, cx| app.choose_author(None, cx))),
                        ),
                )
                .child(
                    div()
                        .id("remember")
                        .cursor_pointer()
                        .text_sm()
                        .text_color(rgb(MUTED))
                        .child(format!("{} Remember for this project", if remember { "☑" } else { "☐" }))
                        .on_click(cx.listener(|app, _, _, cx| {
                            if let Some(p) = &mut app.author_prompt {
                                p.remember = !p.remember;
                            }
                            cx.notify();
                        })),
                )
        });

        let body: AnyElement = match self.latest_run(&project.name) {
            _ if self.detecting.contains(&project.name) => {
                div().text_color(rgb(ACCENT)).child("Checking who wrote this change…").into_any_element()
            }
            None => div()
                .text_color(rgb(MUTED))
                .child(format!(
                    "Reviews the changes on HEAD since it branched from {}, with a model family other than the one that wrote them.",
                    project.base
                ))
                .into_any_element(),
            Some(Run::Running { started, log }) => {
                let lines = log.lock().unwrap().clone();
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(div().text_color(rgb(ACCENT)).child(format!("Reviewing… {}s", started.elapsed().as_secs())))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .p_3()
                            .rounded_md()
                            .bg(rgb(PANEL))
                            .text_xs()
                            .text_color(rgb(MUTED))
                            .when(lines.is_empty(), |d| d.child("starting the engine…"))
                            .children(lines),
                    )
                    .into_any_element()
            }
            Some(Run::Failed(e)) => div()
                .flex()
                .flex_col()
                .gap_2()
                .child(div().text_color(rgb(DANGER)).child("Review failed"))
                .child(div().p_3().rounded_md().bg(rgb(PANEL)).text_sm().text_color(rgb(TEXT)).children(e.lines().map(String::from)))
                .into_any_element(),
            Some(Run::Done(o)) => render_outcome(o),
        };

        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap_4()
            .overflow_hidden()
            .children(picker)
            .children(author_row)
            .child(div().id("results").flex_1().overflow_y_scroll().child(body))
            .into_any_element()
    }
}

fn render_outcome(o: &ReviewOutcome) -> AnyElement {
    let summary = format!(
        "{}{} · {} finding(s) · {} · {}s",
        o.status,
        o.note.as_ref().map(|n| format!(": {n}")).unwrap_or_default(),
        o.findings.len(),
        o.cost_label(),
        o.duration_ms / 1000
    );
    let reviewed_by = o.reviewed_by().map(|l| div().text_sm().text_color(rgb(ACCENT)).child(l));
    let plan = o
        .plan
        .as_ref()
        .map(|p| div().text_sm().text_color(rgb(MUTED)).child(format!("Plan: {} ({} unit(s)) — {}", p.mode, p.units.len(), p.rationale)));
    let not_reviewed = (!o.not_reviewed.is_empty())
        .then(|| div().text_sm().text_color(rgb(MUTED)).child(format!("Not reviewed: {}", o.not_reviewed.join(", "))));

    let cards = o.sorted_findings().into_iter().map(|f| {
        let (label, color) = severity_style(f.severity);
        let kind = if f.layer == Layer::Concept { "approach" } else { "line" };
        div()
            .flex()
            .flex_col()
            .gap_2()
            .p_4()
            .rounded_md()
            .bg(rgb(PANEL))
            .border_l_4()
            .border_color(color)
            .child(
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .child(div().text_xs().px_2().rounded_sm().bg(color).text_color(rgb(BG)).child(label))
                    .child(div().text_color(rgb(TEXT)).child(f.title.clone())),
            )
            .child(div().text_xs().text_color(rgb(MUTED)).child(format!(
                "{} · {}{}",
                f.location(),
                kind,
                f.skill.as_ref().map(|s| format!(" · {s}")).unwrap_or_default()
            )))
            .child(div().text_sm().text_color(rgb(TEXT)).flex().flex_col().children(f.body.lines().map(String::from)))
    });

    div()
        .flex()
        .flex_col()
        .gap_3()
        .child(div().text_color(rgb(if o.findings.is_empty() { OK } else { TEXT })).child(summary))
        .children(reviewed_by)
        .children(plan)
        .children(cards)
        .children(not_reviewed)
        .child(div().text_xs().text_color(rgb(MUTED)).child("Full run in the dashboard: pnpm dashboard"))
        .into_any_element()
}

fn severity_style(s: Severity) -> (&'static str, Hsla) {
    let c = match s {
        Severity::Critical => 0xf38ba8,
        Severity::Major => 0xfab387,
        Severity::Minor => 0xf9e2af,
        Severity::Trivial => 0x89b4fa,
        Severity::Cosmetic => 0x9399b2,
    };
    (s.label(), rgb(c).into())
}
