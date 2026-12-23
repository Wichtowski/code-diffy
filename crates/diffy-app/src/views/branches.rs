//! The Branches tab: local and remote branches with ahead/behind, their open PR, Check out and Review.

use chrono::Utc;
use diffy_local::Project;
use diffy_local::git::Branch;
use diffy_local::github::PullRequest;
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div, prelude::FluentBuilder,
    rgb,
};

use crate::app::DiffyApp;
use crate::widgets::*;

/// "↑ahead ↓behind" against the base, or "—" when git can't compare them.
pub fn ahead_behind_label(ab: Option<(u32, u32)>) -> String {
    match ab {
        Some((ahead, behind)) => format!("↑{ahead} ↓{behind}"),
        None => "—".into(),
    }
}

/// The open PR whose head is this branch (`origin/x` matches head `x`). A fork's PR never matches:
/// its `main` is not ours.
pub fn pr_for_branch<'a>(b: &Branch, prs: &'a [PullRequest]) -> Option<&'a PullRequest> {
    let name = if b.is_remote { b.name.strip_prefix("origin/")? } else { b.name.as_str() };
    prs.iter().find(|p| !p.is_cross_repo && p.head_ref == name)
}

impl DiffyApp {
    pub(crate) fn render_branches(&self, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let snap = self.snapshots.get(&project.name);
        let local = match snap.and_then(|s| s.local.as_ref()) {
            None => return placeholder("Loading branches…"),
            Some(Err(e)) => return placeholder(e.clone()),
            Some(Ok(l)) => l,
        };
        let prs = snap.map(|s| s.prs()).unwrap_or_default();
        let reviewing = self.is_reviewing(&project.name);
        let blocked = if local.dirty {
            Some("Commit or stash changes first")
        } else if reviewing {
            Some("Wait for the review to finish")
        } else {
            None
        };
        let now = Utc::now();
        let rows = local.branches.iter().enumerate().map(|(ix, b)| {
            let pr = pr_for_branch(b, prs).map(|pr| {
                let url = pr.url.clone();
                div()
                    .id(("branch-pr", ix))
                    .cursor_pointer()
                    .child(badge(format!("#{}", pr.number), rgb(ACCENT).into()))
                    .on_click(move |_, _, cx| cx.open_url(&url))
            });
            let checkout = (!b.is_current).then(|| match blocked {
                Some(why) => disabled_button(("checkout", ix), "Check out").tooltip(text_tooltip(why)).into_any_element(),
                None => {
                    let branch = b.clone();
                    button(("checkout", ix), "Check out", false)
                        .on_click(cx.listener(move |app, _, _, cx| app.checkout_branch(branch.clone(), cx)))
                        .into_any_element()
                }
            });
            let review = if reviewing {
                disabled_button(("review-branch", ix), "Review").tooltip(text_tooltip("A review is already running")).into_any_element()
            } else {
                let rev = b.refname.clone();
                button(("review-branch", ix), "Review", false)
                    .on_click(cx.listener(move |app, _, _, cx| app.review_rev(rev.clone(), cx)))
                    .into_any_element()
            };
            div()
                .id(("branch-row", ix))
                .flex()
                .items_center()
                .gap_3()
                .px_2()
                .py_1()
                .rounded_md()
                .hover(|s| s.bg(rgb(PANEL)))
                .child(div().w_3().text_color(rgb(ACCENT)).child(if b.is_current { "●" } else { "" }))
                .child(div().text_color(rgb(if b.is_remote { MUTED } else { TEXT })).whitespace_nowrap().child(b.name.clone()))
                .child(div().text_xs().text_color(rgb(MUTED)).whitespace_nowrap().child(ahead_behind_label(b.ahead_behind)))
                .children(pr)
                .child(div().flex_1().overflow_hidden().whitespace_nowrap().text_ellipsis().text_sm().child(b.last.subject.clone()))
                .child(div().text_xs().text_color(rgb(MUTED)).whitespace_nowrap().child(format!(
                    "{} · {}",
                    b.last.author,
                    relative_time(b.last.time, now)
                )))
                .children(checkout)
                .child(review)
        });
        div()
            .id("branches")
            .flex_1()
            .flex()
            .flex_col()
            .gap_1()
            .overflow_y_scroll()
            .when(local.branches.is_empty(), |d| d.child(placeholder("No branches yet.")))
            .children(rows)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use diffy_local::git::Commit;
    use diffy_local::github::CheckState;

    fn branch(name: &str, is_remote: bool) -> Branch {
        Branch {
            name: name.into(),
            is_remote,
            is_current: false,
            ahead_behind: None,
            refname: if is_remote { format!("refs/remotes/{name}") } else { format!("refs/heads/{name}") },
            last: Commit { sha: "s".into(), subject: "x".into(), author: "a".into(), time: Utc::now() },
        }
    }

    fn pr(number: u64, head_ref: &str) -> PullRequest {
        PullRequest {
            number,
            title: "t".into(),
            author: "a".into(),
            head_ref: head_ref.into(),
            base_ref: "main".into(),
            head_sha: "h".into(),
            is_draft: false,
            review_decision: None,
            additions: 0,
            deletions: 0,
            updated_at: Utc::now(),
            url: String::new(),
            checks: CheckState::Pass,
            is_cross_repo: false,
        }
    }

    #[test]
    fn ahead_behind_labels() {
        assert_eq!(ahead_behind_label(Some((2, 1))), "↑2 ↓1");
        assert_eq!(ahead_behind_label(Some((0, 0))), "↑0 ↓0");
        assert_eq!(ahead_behind_label(None), "—");
    }

    #[test]
    fn open_pr_matches_local_and_remote_names() {
        let prs = [pr(3, "feat"), pr(4, "fix/x")];
        assert_eq!(pr_for_branch(&branch("feat", false), &prs).map(|p| p.number), Some(3));
        assert_eq!(pr_for_branch(&branch("origin/fix/x", true), &prs).map(|p| p.number), Some(4));
        assert_eq!(pr_for_branch(&branch("origin/feat-2", true), &prs), None);
        assert_eq!(pr_for_branch(&branch("main", false), &prs), None);
        assert_eq!(pr_for_branch(&branch("upstream/feat", true), &prs), None, "only origin's branches are the PR's");
        let fork = PullRequest { is_cross_repo: true, ..pr(5, "main") };
        assert_eq!(pr_for_branch(&branch("main", false), std::slice::from_ref(&fork)), None, "a fork's main is not ours");
    }
}
