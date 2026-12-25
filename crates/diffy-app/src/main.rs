//! Diffy desktop app: register local repositories as projects and run Diffy reviews on them.
//! Shares the project registry with the `diffy` CLI, so projects added in one show up in the other.

mod app;
mod snapshot;
mod views;
mod widgets;

use gpui::{App, AppContext, Bounds, QuitMode, TaskExt, WindowBounds, WindowOptions, px, size};

use crate::app::DiffyApp;

fn main() {
    gpui_platform::application().with_quit_mode(QuitMode::LastWindowClosed).run(|cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(1100.), px(720.)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(gpui::TitlebarOptions { title: Some("Diffy".into()), ..Default::default() }),
                ..Default::default()
            },
            |_, cx| {
                cx.new(|cx| {
                    let mut app = DiffyApp::new();
                    app.start_ticker(cx);
                    app.load_reviewers(cx);
                    app
                })
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
