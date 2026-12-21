# Diffy for local projects: CLI and desktop app

Register local git repositories as projects and run Diffy reviews on them, from a terminal (`diffy`) or a GPUI desktop app (`diffy-app`). Both share one project list.

They drive the TypeScript engine in this repository (`pnpm local-run --json`). Nothing is reimplemented in Rust. So you need this checkout with `pnpm install` done, and either an AI CLI logged in (`claude`, `codex` or `devin`: the review is done by a model family other than the one that wrote the change, on your subscription) or a model key in `.env`. See "Local reviews" in the main README. Reviews run in a temporary worktree, never in your working tree, and show up in `pnpm dashboard` under `local/<folder>`.

## Build

```sh
cargo build --release            # binaries in target/release: diffy, diffy-app
```

`rust-toolchain.toml` pins Rust 1.100.1, because GPUI 0.3 needs a recent stable. rustup installs it on first build.

The app uses Wayland by default. For X11, build with `--features x11`. On Debian/Ubuntu that also needs `libxkbcommon-x11-dev`. Other GPUI system packages are listed in GPUI's Linux docs (`libwayland-dev libxkbcommon-dev libxcb1-dev libfontconfig-dev libvulkan1`).

## CLI

```sh
diffy add ~/code/shop                   # registers the repo root, name "shop", base main
diffy add ~/code/api --name api --base develop
diffy list
diffy base shop release/2.0             # change what reviews compare against
diffy review shop api                   # by name or path; spends model tokens
diffy review                            # the project you are in
diffy review --all --json               # one JSON line per project
diffy review shop --reviewer devin      # force a reviewer: auto (default), api, claude-code, codex, copilot, devin
diffy review shop --written-with openai # who wrote it, when the commits don't say
diffy written-with shop anthropic       # remember that for the project (none: forget)
diffy remove api                        # unregisters; the repo is left alone
```

A review prints who reviewed and why, e.g. `reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 3 markers)`.

`diffy review` compares `HEAD` with where it branched from the project's base. Override with `--base` and `--head`.

## Desktop app

```sh
cargo run --release -p diffy-app
```

- **Add projects…** opens a folder picker, and you can pick several at once.
- **HEAD vs main ▾** picks the base branch.
- **Run review** first checks who wrote the change. If the commits don't say and the project has no setting, it asks (Anthropic, OpenAI, Google, Cognition or Don't know, with "Remember for this project"). Then it shows the engine's progress live, and the findings, most severe first, under a line saying who reviewed. Different projects can review at the same time.

## Where things live

| What | Where |
|---|---|
| Project list | `$DIFFY_PROJECTS_FILE`, else `$XDG_CONFIG_HOME/diffy/projects.json`, else `~/.config/diffy/projects.json` |
| Diffy checkout used to run reviews | `$DIFFY_ROOT`, else the checkout the binaries were built from |
| Run history | the engine's SQLite store, as for `pnpm local-run` |

Crates: `diffy-local` (project list, engine runner, outcome types), `diffy-cli`, `diffy-app`.
