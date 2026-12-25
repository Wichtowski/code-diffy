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
diffy reviewers                         # who can review here, and why the others can't
diffy review-with shop codex            # always use this reviewer for the project (auto: pick each time)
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
- **Reviewer: Auto ▾** picks who reviews this project: automatic, one CLI, or your API keys. Reviewers that can't be used right now show why. The choice is saved with the project.
- **Run review** first checks who wrote the change. If the commits don't say and the project has no setting, it asks (Anthropic, OpenAI, Google, Cognition or Don't know, with "Remember for this project"). Then it shows the engine's progress live, and the findings, most severe first, under a line saying who reviewed. Different projects can review at the same time, one review per project.

### Tabs

Each project has up to three tabs. Pull requests shows only when `origin` is on GitHub; SSH host aliases from `~/.ssh/config` are resolved.

- **Pull requests**: the open PRs (up to 50). Each row shows checks (✓ ✗ …), draft and review badges, and Diffy's result for that PR's head. That result reads "outdated" once someone pushes again. Click a row to see the PR's description, commits and checks; links open GitHub. **Review** fetches the PR and reviews exactly its head against `origin/<base>`. **Check out** runs `gh pr checkout`.
- **Branches**: local branches first, then `origin`'s, each with ↑ahead ↓behind the base (— when git can't tell), the last commit, and the PR it heads. **Check out** switches to the branch; **Review** reviews it against the project's base.
- **Review**: the latest review of the project, whether it was started here, from a branch or from a PR.

Check out refuses while the working tree has changes ("Commit or stash changes first") or while a review runs.

**GitHub.** Diffy reads GitHub through the `gh` CLI and never writes to it: no merge, approve, comment or re-run. It stores no tokens. The first time, it picks a logged-in `gh` account that can read the repo, trying the one named like the repo's owner first. It saves that account as `github_account` in `projects.json`; edit or delete that key to change it. Each `gh` call gets only that account's token, in its own environment, and your active `gh` account never changes. Without `gh`, or without an account that can read the repo, the Pull requests tab says so, and Branches and Review work as before.

**Refresh.** The selected project refreshes every 30 s, or every 5 s while a review or a PR check is running. Other projects refresh their local data every 60 s and don't call GitHub. ⟳ refreshes now.

**Safety.** Git runs with hooks and `core.fsmonitor` off, so checking out or reviewing a branch never runs scripts it carries.

## Where things live

| What | Where |
|---|---|
| Project list | `$DIFFY_PROJECTS_FILE`, else `$XDG_CONFIG_HOME/diffy/projects.json`, else `~/.config/diffy/projects.json` |
| Diffy checkout used to run reviews | `$DIFFY_ROOT`, else the checkout the binaries were built from |
| Run history | the engine's SQLite store, as for `pnpm local-run` |

Crates: `diffy-local` (project list, engine runner, outcome types), `diffy-cli`, `diffy-app`.
