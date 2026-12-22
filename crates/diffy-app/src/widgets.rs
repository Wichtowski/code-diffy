//! Palette and small shared widgets.

use chrono::{DateTime, Utc};
use gpui::{
    AnyView, App, AppContext, Context, Div, Hsla, InteractiveElement, IntoElement, ParentElement, Render, SharedString, Stateful, Styled,
    Window, div, rgb,
};

// Palette (dark).
pub const BG: u32 = 0x1e1e2e;
pub const PANEL: u32 = 0x181825;
pub const SURFACE: u32 = 0x313244;
pub const SURFACE_HOVER: u32 = 0x45475a;
pub const TEXT: u32 = 0xcdd6f4;
pub const MUTED: u32 = 0x9399b2;
pub const ACCENT: u32 = 0x89b4fa;
pub const DANGER: u32 = 0xf38ba8;
pub const OK: u32 = 0xa6e3a1;
pub const WARN: u32 = 0xfab387;

pub fn button(id: impl Into<gpui::ElementId>, label: impl Into<SharedString>, primary: bool) -> Stateful<Div> {
    let (bg, hover, fg) = if primary { (ACCENT, 0xb4befe, BG) } else { (SURFACE, SURFACE_HOVER, TEXT) };
    div()
        .id(id)
        .px_3()
        .py_1()
        .rounded_md()
        .cursor_pointer()
        .whitespace_nowrap()
        .bg(rgb(bg))
        .text_color(rgb(fg))
        .hover(move |s| s.bg(rgb(hover)))
        .child(label.into())
}

/// A button that does nothing; pair it with a tooltip saying why.
pub fn disabled_button(id: impl Into<gpui::ElementId>, label: impl Into<SharedString>) -> Stateful<Div> {
    div().id(id).px_3().py_1().rounded_md().whitespace_nowrap().bg(rgb(PANEL)).text_color(rgb(MUTED)).child(label.into())
}

pub struct TextTooltip(SharedString);

impl Render for TextTooltip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px_2()
            .py_1()
            .rounded_md()
            .bg(rgb(PANEL))
            .border_1()
            .border_color(rgb(SURFACE))
            .text_xs()
            .text_color(rgb(TEXT))
            .child(self.0.clone())
    }
}

/// For `.tooltip(...)`: a plain text tooltip.
pub fn text_tooltip(text: &'static str) -> impl Fn(&mut Window, &mut App) -> AnyView {
    move |_, cx| cx.new(|_| TextTooltip(text.into())).into()
}

/// A small rounded label, e.g. "draft" or "approved".
pub fn badge(label: impl Into<SharedString>, color: Hsla) -> Div {
    div().text_xs().px_2().rounded_sm().border_1().border_color(color).text_color(color).child(label.into())
}

/// "now" under a minute, then "5m", "3h", "2d" (under a week), then "12 Dec".
pub fn relative_time(t: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let secs = (now - t).num_seconds();
    match secs {
        ..60 => "now".into(),
        60..3_600 => format!("{}m", secs / 60),
        3_600..86_400 => format!("{}h", secs / 3_600),
        86_400..604_800 => format!("{}d", secs / 86_400),
        _ => t.format("%-d %b").to_string(),
    }
}

/// "45s", "1m12s", "1h03m".
#[cfg_attr(not(test), expect(dead_code, reason = "PR detail checks, Task 8"))]
pub fn duration(secs: u64) -> String {
    match secs {
        ..60 => format!("{secs}s"),
        60..3_600 => format!("{}m{:02}s", secs / 60, secs % 60),
        _ => format!("{}h{:02}m", secs / 3_600, secs % 3_600 / 60),
    }
}

pub fn placeholder(text: impl Into<SharedString>) -> gpui::AnyElement {
    div().text_color(rgb(MUTED)).child(text.into()).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeDelta, TimeZone, Utc};

    #[test]
    fn relative_times() {
        let n = Utc.with_ymd_and_hms(2026, 12, 21, 12, 0, 0).unwrap();
        assert_eq!(relative_time(n - TimeDelta::seconds(30), n), "now");
        assert_eq!(relative_time(n - TimeDelta::minutes(5), n), "5m");
        assert_eq!(relative_time(n - TimeDelta::hours(3), n), "3h");
        assert_eq!(relative_time(n - TimeDelta::days(2), n), "2d");
        assert_eq!(relative_time(n - TimeDelta::days(9), n), "12 Dec");
        assert_eq!(relative_time(n + TimeDelta::minutes(2), n), "now", "clock skew reads as now");
    }

    #[test]
    fn durations() {
        assert_eq!(duration(45), "45s");
        assert_eq!(duration(72), "1m12s");
        assert_eq!(duration(3780), "1h03m");
    }
}
