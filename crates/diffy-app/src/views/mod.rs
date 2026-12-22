//! The per-project tabs.

pub mod branches;
pub mod prs;
pub mod review;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    PullRequests,
    Branches,
    Review,
}

impl Tab {
    pub fn label(self) -> &'static str {
        match self {
            Tab::PullRequests => "Pull requests",
            Tab::Branches => "Branches",
            Tab::Review => "Review",
        }
    }
}

/// The GitHub tab only shows for a project whose `origin` is on GitHub.
pub fn available_tabs(has_slug: bool) -> Vec<Tab> {
    let mut tabs = vec![Tab::Branches, Tab::Review];
    if has_slug {
        tabs.insert(0, Tab::PullRequests);
    }
    tabs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_tabs_only_with_a_slug() {
        assert_eq!(available_tabs(false), [Tab::Branches, Tab::Review]);
        assert_eq!(available_tabs(true), [Tab::PullRequests, Tab::Branches, Tab::Review]);
    }
}
