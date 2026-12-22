//! The Pull requests tab: open PRs with checks and Diffy's result, a detail pane, Review and Check out.

use chrono::{DateTime, Utc};
use diffy_local::github::{CheckState, PullRequest};
use diffy_local::{Project, ReviewOutcome};
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div, prelude::FluentBuilder,
    px, rgb,
};

use crate::app::{DiffyApp, Run};
use crate::snapshot::{ReviewView, review_for, run_key};
use crate::widgets::*;

/// One word for a finished review: its status when it didn't post, "clean", or the count of the
/// most severe level found ("2 major").
pub fn diffy_summary(o: &ReviewOutcome) -> String {
    if o.status != "posted" {
        return o.status.clone();
    }
    let Some(worst) = o.findings.iter().map(|f| f.severity).min() else { return "clean".into() };
    let n = o.findings.iter().filter(|f| f.severity == worst).count();
    format!("{n} {}", worst.label().to_lowercase())
}

/// How long a check ran, or has been running.
pub fn check_time(started: Option<DateTime<Utc>>, completed: Option<DateTime<Utc>>, now: DateTime<Utc>) -> String {
    let Some(s) = started else { return String::new() };
    let end = completed.unwrap_or(now);
    duration((end - s).num_seconds().max(0) as u64)
}

fn check_glyph(state: CheckState) -> (&'static str, u32) {
    match state {
        CheckState::Pass => ("✓", OK),
        CheckState::Fail => ("✗", DANGER),
        CheckState::Pending => ("…", ACCENT),
        CheckState::Skipping | CheckState::Cancel => ("–", MUTED),
    }
}

impl DiffyApp {
    fn diffy_cell(&self, project: &str, pr: &PullRequest) -> (String, u32) {
        let last = self.latest_pr_head.get(&(project.to_string(), pr.number)).map(String::as_str);
        match review_for(&self.runs, project, &run_key(&format!("origin/{}", pr.base_ref), &pr.head_sha), last) {
            ReviewView::None => (String::new(), MUTED),
            ReviewView::Current(Run::Running { .. }) => ("reviewing…".into(), ACCENT),
            ReviewView::Current(Run::Done(o)) => (diffy_summary(o), if o.findings.is_empty() { OK } else { WARN }),
            ReviewView::Current(Run::Failed(_)) => ("failed".into(), DANGER),
            // Keep the old result visible, marked as being about an earlier head.
            ReviewView::Outdated(Run::Done(o)) => (format!("outdated · {}", diffy_summary(o)), MUTED),
            ReviewView::Outdated(_) => ("outdated".into(), MUTED),
        }
    }

    pub(crate) fn render_prs(&self, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let snap = self.snapshots.get(&project.name);
        let data = match snap.and_then(|s| s.github.as_ref()) {
            None => return placeholder("Loading pull requests…"),
            Some(Err(e)) => return placeholder(e.clone()),
            Some(Ok(d)) => d,
        };
        let now = Utc::now();
        let rows = data.prs.iter().enumerate().map(|(ix, pr)| {
            let selected = self.selected_pr == Some(pr.number);
            let (checks, checks_color) = check_glyph(pr.checks);
            let (diffy, diffy_color) = self.diffy_cell(&project.name, pr);
            let review = match pr.review_decision.as_deref() {
                Some("APPROVED") => Some(badge("approved", rgb(OK).into())),
                Some("CHANGES_REQUESTED") => Some(badge("changes", rgb(DANGER).into())),
                Some("REVIEW_REQUIRED") => Some(badge("review", rgb(MUTED).into())),
                _ => None,
            };
            let number = pr.number;
            div()
                .id(("pr-row", ix))
                .flex()
                .flex_col()
                .gap_1()
                .px_3()
                .py_2()
                .rounded_md()
                .cursor_pointer()
                .when(selected, |d| d.bg(rgb(SURFACE)))
                .hover(|s| s.bg(rgb(PANEL)))
                .on_click(cx.listener(move |app, _, _, cx| app.select_pr(number, cx)))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(div().text_color(rgb(checks_color)).child(checks))
                        .child(div().text_color(rgb(MUTED)).child(format!("#{}", pr.number)))
                        .child(div().flex_1().overflow_hidden().whitespace_nowrap().text_ellipsis().child(pr.title.clone()))
                        .when(pr.is_draft, |d| d.child(badge("draft", rgb(MUTED).into())))
                        .children(review)
                        .child(div().text_sm().text_color(rgb(diffy_color)).whitespace_nowrap().child(diffy)),
                )
                .child(div().text_xs().text_color(rgb(MUTED)).whitespace_nowrap().child(format!(
                    "{} → {} · {} · {} · +{} −{}",
                    pr.head_ref,
                    pr.base_ref,
                    pr.author,
                    relative_time(pr.updated_at, now),
                    pr.additions,
                    pr.deletions
                )))
        });
        let list = div()
            .id("prs")
            .flex_1()
            .flex()
            .flex_col()
            .gap_1()
            .overflow_y_scroll()
            .when(data.prs.is_empty(), |d| d.child(placeholder("No open pull requests.")))
            .children(rows);
        let detail =
            self.selected_pr.and_then(|n| data.prs.iter().find(|p| p.number == n)).map(|pr| self.render_pr_detail(project, pr, cx));
        div()
            .flex_1()
            .flex()
            .gap_4()
            .overflow_hidden()
            .child(list)
            .children(detail)
            .child(div().absolute().bottom_0().right_0().text_xs().text_color(rgb(MUTED)).child(format!("as {}", data.account)))
            .into_any_element()
    }

    fn render_pr_detail(&self, project: &Project, pr: &PullRequest, cx: &mut Context<Self>) -> AnyElement {
        let now = Utc::now();
        let slug = self.snapshots.get(&project.name).and_then(|s| s.slug()).unwrap_or_default().to_string();
        let reviewing = self.is_reviewing(&project.name);
        let dirty = self.snapshots.get(&project.name).and_then(|s| s.local.as_ref()).and_then(|l| l.as_ref().ok()).is_some_and(|l| l.dirty);
        let url = pr.url.clone();
        let open = button("pr-open", "Open on GitHub", false).on_click(move |_, _, cx| cx.open_url(&url));
        let review = if reviewing {
            disabled_button("pr-review", "Review").tooltip(text_tooltip("A review is already running")).into_any_element()
        } else {
            let p = pr.clone();
            button("pr-review", "Review", true).on_click(cx.listener(move |app, _, _, cx| app.review_pr(p.clone(), cx))).into_any_element()
        };
        let checkout = match (dirty, reviewing) {
            (true, _) => {
                disabled_button("pr-checkout", "Check out").tooltip(text_tooltip("Commit or stash changes first")).into_any_element()
            }
            (_, true) => {
                disabled_button("pr-checkout", "Check out").tooltip(text_tooltip("Wait for the review to finish")).into_any_element()
            }
            _ => {
                let n = pr.number;
                button("pr-checkout", "Check out", false)
                    .on_click(cx.listener(move |app, _, _, cx| app.checkout_pr(n, cx)))
                    .into_any_element()
            }
        };
        let body: AnyElement = match self.pr_details.get(&(project.name.clone(), pr.number)) {
            None => placeholder("Loading…"),
            Some(Err(e)) => placeholder(e.clone()),
            Some(Ok(d)) => {
                let text: Vec<String> = d.body.lines().take(40).map(String::from).collect();
                let commits = d.commits.iter().enumerate().map(|(ix, c)| {
                    let link = format!("https://github.com/{slug}/commit/{}", c.sha);
                    div()
                        .id(("pr-commit", ix))
                        .flex()
                        .gap_2()
                        .text_sm()
                        .cursor_pointer()
                        .on_click(move |_, _, cx| cx.open_url(&link))
                        .child(div().text_color(rgb(ACCENT)).child(c.sha.chars().take(7).collect::<String>()))
                        .child(div().overflow_hidden().whitespace_nowrap().text_ellipsis().child(c.headline.clone()))
                });
                let checks = d.checks.iter().enumerate().map(|(ix, c)| {
                    let (glyph, color) = check_glyph(c.state);
                    let link = c.link.clone();
                    div()
                        .id(("pr-check", ix))
                        .flex()
                        .gap_2()
                        .text_sm()
                        .cursor_pointer()
                        .on_click(move |_, _, cx| cx.open_url(&link))
                        .child(div().text_color(rgb(color)).child(glyph))
                        .child(
                            div()
                                .flex_1()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .child(format!("{} / {}", c.workflow, c.name)),
                        )
                        .child(div().text_xs().text_color(rgb(MUTED)).child(check_time(c.started_at, c.completed_at, now)))
                });
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(div().text_sm().flex().flex_col().children(text))
                    .child(div().text_xs().text_color(rgb(MUTED)).child(format!("Commits ({})", d.commits.len())))
                    .children(commits)
                    .child(div().text_xs().text_color(rgb(MUTED)).child(format!("Checks ({})", d.checks.len())))
                    .when(d.checks.is_empty(), |e| e.child(div().text_sm().text_color(rgb(MUTED)).child("No checks.")))
                    .children(checks)
                    .into_any_element()
            }
        };
        div()
            .id("pr-detail")
            .w(px(420.))
            .flex()
            .flex_col()
            .gap_3()
            .p_3()
            .rounded_md()
            .bg(rgb(PANEL))
            .overflow_y_scroll()
            .child(div().text_color(rgb(TEXT)).child(format!("#{} {}", pr.number, pr.title)))
            .child(div().flex().flex_wrap().gap_2().child(open).child(review).child(checkout))
            .child(body)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use diffy_local::Severity;

    fn outcome(status: &str, severities: &[Severity]) -> ReviewOutcome {
        let findings: Vec<_> = severities
            .iter()
            .map(|s| {
                let sev = format!("{s:?}").to_lowercase();
                serde_json::json!({"layer": "line", "severity": sev, "file": "a.ts", "line": 1, "title": "t", "body": "b", "skill": null})
            })
            .collect();
        serde_json::from_value(serde_json::json!({"status": status, "findings": findings})).unwrap()
    }

    #[test]
    fn diffy_summary_text() {
        assert_eq!(diffy_summary(&outcome("posted", &[Severity::Major, Severity::Major, Severity::Minor])), "2 major");
        assert_eq!(diffy_summary(&outcome("posted", &[Severity::Critical, Severity::Major])), "1 critical");
        assert_eq!(diffy_summary(&outcome("posted", &[])), "clean");
        assert_eq!(diffy_summary(&outcome("skipped", &[])), "skipped");
    }

    #[test]
    fn check_durations() {
        use chrono::{TimeDelta, Utc};
        let now = Utc::now();
        let started = now - TimeDelta::seconds(72);
        assert_eq!(check_time(Some(started), None, now), "1m12s");
        assert_eq!(check_time(Some(started), Some(started + TimeDelta::seconds(45)), now), "45s");
        assert_eq!(check_time(None, None, now), "");
    }
}
