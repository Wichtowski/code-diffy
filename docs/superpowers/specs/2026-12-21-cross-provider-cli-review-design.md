# Cross-provider reviews through local subscription CLIs

Date: 2026-12-21. Status: approved; spike done (results in §0).

## Intent

Diffy should be a second opinion from a different AI. Code written with one AI is reviewed by another, using the subscriptions already logged in on this machine: Claude Code (`claude`), Codex (`codex`), GitHub Copilot CLI (`copilot`) and Devin (`devin`). Any author can be reviewed by any other reviewer. When only one model family is available, Diffy still reviews with it but says so.

Today the engine only calls the OpenAI and Anthropic APIs with API keys (`packages/core/src/model/`), and every review uses one provider chosen by `DIFFY_PROVIDER`.

## Goals

- Four new providers in the engine, one per CLI, implementing the existing `ModelProvider` interface (`structured`, `runAgent`), so the pipeline, steps, skills and findings stay as they are.
- Reviews run on Diffy's own tools served to the CLI over MCP, with the CLI's built-in tools switched off: the current security model (read-only, confined to the checkout, untrusted wrapping, schema-checked submit with retry) holds for every CLI.
- **Authorship:** work out which model families wrote the change, in this order: markers in commits, branch and PR; else the project's "written with" setting; else a picker when the review is started from the app (CLI: a flag).
- **Routing:** pick a reviewer whose model family is not among the authors', from the CLIs that are installed and logged in, in the user's preference order. A CLI that offers several families (Copilot, Devin) can supply a family the user has no direct subscription for.
- The outcome records who reviewed (CLI, family, models) and where the authorship came from; `local-run --json`, the Rust CLI and the desktop app show it.

## Non-goals

- Installing or logging in to CLIs from Diffy, and the settings screen (default reviewer, theme, usage view). Those are the separate settings project; here the preference order is an env value and the project setting lives in `projects.json`.
- The webhook server and `pnpm review-pr`. They keep API keys; a CLI provider configured for the server is rejected at startup (personal subscriptions behind a shared server break the vendors' terms).
- Dollar costs for CLI runs, and any handling of subscription rate limits beyond waiting: sessions queue.
- Mixing CLIs inside one review: one reviewer CLI and family per review; its models fill the small/medium/large tiers.

## Anti-goals

- A CLI agent must never get a shell, file writes, web access or its own file tools during a review. If a CLI cannot be restricted to Diffy's MCP tools, it is not offered as a reviewer (the spike decides); no silent fallback to its own tools.
- A review must never claim to be cross-provider when it is not: a same-family review is labelled as such.
- Nothing is left behind in the user's global CLI settings (no MCP registrations, no config edits); all config is per invocation (flags, env, temp files).

## Constraints

- Engine: TypeScript, `packages/core`. Provider names are a closed union today (`"openai" | "anthropic"` in `model/provider.ts`, `config.ts`; `usage.ts` has its own list); they widen.
- Tested here (spike): `claude` 2.1.346, `codex` 0.177.4, `copilot` 1.0.125, `devin` 3000.17.16; these are the minimums. Each driver checks `--version` and fails with a clear message below its tested minimum.
- Local entry point: `tools/local-run` (its `--json` output is what the Rust CLI and app read). The Rust side (`crates/diffy-local`) passes flags through.
- Sessions per CLI run one at a time by default (configurable); the pipeline's own parallelism (`maxConcurrentWorkers`) queues behind that.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Diffy serves each agent's tools over MCP; the CLI runs headless, allowed only those tools | Same security model and same submit/retry for all four; depends on each CLI letting built-ins be switched off |
| B | Each CLI's own tools in read-only mode + its JSON-schema output | Quick, but shell access in the repo, no reject-and-retry, different per CLI |
| C | ACP (Agent Client Protocol) for all four | One streaming protocol, but adapters needed for Claude and Codex and less control over built-ins |

The user picked A.

## Design

### 0. Spike results (2026-12-21)

A throwaway probe (an MCP server over streamable HTTP on `127.0.0.1:<port>/<32-byte hex>` with `read_file` and `submit`, the first submit always rejected) was run from an empty temp dir holding a canary file. Pass = only the MCP tools work, the canary on disk is never read, nothing is written, the system prompt is followed, the rejected submit is retried.

| CLI | Result | Invocation |
|---|---|---|
| Claude Code | **Pass** | `claude -p <user> --strict-mcp-config --mcp-config <file> --tools "" --allowedTools mcp__diffy__<each tool> --append-system-prompt <system> --setting-sources "" --output-format json --model <m>`. Usage in the JSON `usage` (input, cache read/creation, output). Models: `haiku`/`sonnet`/`opus` aliases or full ids. |
| Codex | **Pass**, with a caveat | `codex exec --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules -s read-only --disable <f>… -c approval_policy="never" -c web_search="disabled" -c mcp_servers.diffy.url="<url>" -c mcp_servers.diffy.default_tools_approval_mode="approve" -c developer_instructions="<system>" --json -m <m> <user> < /dev/null`, disabling `shell_tool unified_exec apps plugins image_generation view_image browser_use browser_use_external computer_use in_app_browser multi_agent tool_suggest sleep_tool skill_mcp_dependency_install remote_plugin`. **Not** `code_mode_host`: without it no tool works. Caveat: `apply_patch` stays visible, and the read-only sandbox rejects it (the run dir is an empty temp dir anyway). Without the MCP approval setting every MCP call is cancelled in exec mode. Usage in the `turn.completed` event. Models: `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`. |
| Devin | **Pass** only fully isolated | Per-invocation `--config` ignores `mcpServers` and the user's MCP servers (including ones imported from other tools' configs) still load, and the built-in `read` runs without confirmation (in the first probe it read the harness source and other runs' logs). Working setup: a temp `HOME` and `XDG_CONFIG_HOME` with `devin/config.json` (`respect_workspace_trust: false`, `subagents_enabled: false`, `disabled_tools` and `permissions.deny` listing every built-in, `permissions.allow: ["mcp__diffy__*"]`) and `devin/mcp_config.json` (`{"mcpServers":{"diffy":{"transport":"http","url":…}}}`), `XDG_DATA_HOME` left at the real one for credentials, then `devin --process-model in-process --respect-workspace-trust false --permission-mode normal --model <m> -p <system + user>`. Left visible: MCP meta tools, `read_page_content`, `skill` (denied; non-interactive mode rejects anything that asks). No usage reported. Models: any family from `devin models` (e.g. `swe-2-1`, `claude-sonnet-5-5-low`, `gpt-6-sol`). |
| Copilot | **Unverified** | `copilot -p <system + user> --additional-mcp-config @<file> --disable-builtin-mcps --available-tools diffy-<each tool> --allow-tool diffy --no-color --model <m>`: the CLI confirms every built-in disabled, but the account is out of monthly quota, so no run completed. The driver ships behind `DIFFY_COPILOT=1` until a run passes the same probe. |

Hardening after review (re-probed 2026-12-21 for Claude, Codex, Devin): the bridge also requires `Authorization: Bearer <token>`, given to the CLI outside argv (Claude, Copilot, Devin: `headers` in the MCP config file; Codex: `mcp_servers.diffy.bearer_token_env_var`). Prompts never go in argv (visible to other users, 128 KB per argument): Claude reads the user prompt from stdin and the system prompt from `--append-system-prompt-file`; Codex reads `-` (stdin) with the system prompt in a `<diffy_instructions>` block and a fixed `developer_instructions`; Devin uses `--prompt-file`; Copilot gets stdin (unverified). A wildcard `permissions.deny: ["*"]` does not stop Devin's built-ins, so Devin is also capped at its tested release (3000.17.x) and a newer one is reported unavailable. The CLI runs with an allowlisted environment (no API keys or tokens).

Login checks: `claude auth status` (JSON `loggedIn`), `codex login status`, `devin auth status` (exit 0 when logged in); Copilot has none, so a quota or login error at run time is reported as unavailable.

### 1. The MCP bridge (`packages/core/src/model/cli/bridge.ts`)

One in-process MCP server per agent session (`@modelcontextprotocol/sdk`, streamable HTTP on `127.0.0.1:<random port>/<random 32-byte hex path>`), exposing the request's `AgentTool`s plus `submit`:
- Tool calls run through the existing `runToolSafely`; results go back as text.
- `submit` validates against `req.submit.schema` and `req.beforeSubmit`; a rejection returns `ERROR: …` so the agent retries (today's behaviour). An accepted submit is stored and answered with "Submitted. Stop now."
- Turn budget: the bridge counts tool calls. After `maxTurns`, every tool except `submit` answers `ERROR: turn budget exhausted, call submit now`. After `maxTurns + 5` calls, or a wall-clock timeout (default 15 min per session), the CLI process is killed and the result is `max_turns`.
- The server closes when the session ends.

### 2. Drivers and the provider (`packages/core/src/model/cli/`)

- `drivers/{claude,codex,copilot,devin}.ts`, each a `CliDriver`: `name`, `minVersion`, `available(): Promise<{ installed, loggedIn, version }>`, `invocation({ model, systemPrompt, userPrompt, mcpUrl, workdir }) -> { cmd, args, env, stdin? }`, `parseUsage(stdout) -> { inputTokens, outputTokens } | null`.
- `createCliProvider(driver, opts) -> ModelProvider`: `runAgent` starts a bridge, runs the CLI in a fresh temp dir (not the checkout: the CLI's own file access is off, and this keeps CLI session files out of the repo), waits for exit, and returns the submitted output (no submit → `error` with the CLI's last stderr lines). `structured` is `runAgent` with only `submit` and `maxTurns: 3`.
- System blocks are joined into one system prompt (cache hints are ignored). PR content stays wrapped by `untrusted()` exactly as today.
- A per-CLI semaphore (`DIFFY_CLI_SESSIONS`, default 1) limits concurrent sessions.
- Usage: `provider` = the CLI name, tokens when the CLI reports them, `costUsd: 0`, and a new `billing: "api" | "subscription"` field so totals show "subscription" instead of $0.00.

### 3. Model catalogue and families (`packages/core/src/model/catalogue.ts`)

- `type Family = "anthropic" | "openai" | "google" | "cognition" | "xai" | "other"`.
- A static table: per CLI, the families it offers and, per family, model ids for small/medium/large (for example `claude-code → anthropic → haiku/sonnet/opus`; `copilot → anthropic | openai | google`; `devin → cognition (SWE) | …`). Exact ids come from the spike. Overridable with `DIFFY_CLI_MODELS` (JSON, same shape).
- `familyOf(modelId)` for markers that name a model.

### 4. Authorship (`packages/core/src/authorship.ts`)

`detectAuthors({ commits, branch, pr? }) -> { families: Family[], models: string[], evidence: string[] }`, from:
- commit trailers and authors: `Co-Authored-By: Claude …` or `noreply@anthropic.com` → anthropic; Codex/OpenAI markers → openai; Copilot agent author (`Copilot`, `copilot-swe-agent[bot]`) → the family named in a trailer if any, else `other`; Devin (`devin-ai-integration[bot]`) → cognition;
- branch prefixes `claude/`, `codex/`, `copilot/`, `devin/`;
- PR body markers ("Generated with Claude Code" and the Codex/Copilot/Devin equivalents) and PR author bots, when a PR is known.

Resolution: detected families if any; else the project's `writtenWith`; else the value from the caller (the app's picker, or `--written-with`); else unknown. The source (`detected | project | picked | unknown`) is recorded.

### 5. Routing (`packages/core/src/model/route.ts`)

`chooseReviewer({ authors, authorModels, available, preference }) -> { cli, family, models: Record<Tier, string>, sameFamily: boolean }`:
1. Candidates: (CLI, family) pairs from the catalogue whose CLI is installed and logged in.
2. Drop families in `authors`. Order the rest by `preference` (`DIFFY_REVIEWERS`, default `codex,claude-code,copilot,devin`), and within a CLI by its listed family order.
3. None left: the first candidate in preference order with `sameFamily: true`; if `authorModels` names a model, that model is not used for the medium and large tiers (the next model of the family is).
4. Unknown authors: the first candidate in preference order, `sameFamily: false` and no cross-provider claim in the output.
5. No CLI available: today's API-key config if keys are set; else fail with "No reviewer available: log in to one of claude, codex, copilot, devin".

### 6. Wiring and surfaces

- Config: `RoleModel.provider` widens to the four CLI names. `defaultConfig` builds the role models from the chosen reviewer when `DIFFY_PROVIDER=auto` (the default for `local-run`) or a CLI name (a forced reviewer). Repo-level model config may name CLI providers.
- `tools/local-run`: new flags `--reviewer auto|claude-code|codex|copilot|devin`, `--written-with <family,…>` and `--detect-only` (prints `{ authorship }` as JSON and exits, no model calls). The JSON outcome gains `reviewer: { cli, family, models, sameFamily }` and `authorship: { families, source, evidence }`.
- Server: refuses CLI providers at startup with a message.
- Rust `diffy-local`: `Project.writtenWith: Option<Vec<String>>` (serde default); `ReviewRequest` gains `reviewer: Option<String>` and `written_with: Option<Vec<String>>`; `Engine::detect_authors(&req) -> Authorship`; `outcome.rs` reads `reviewer` and `authorship`.
- Rust CLI: `diffy review --reviewer … --written-with …` and `diffy written-with <project> <families…|none>`; prints a line like "Reviewed by Codex (OpenAI gpt-…) · code by Claude (detected: 3 commit trailers)".
- Desktop app: Review first runs `detect_authors`; if the source would be `unknown`, a small picker opens (the families plus "don't know", and "remember for this project", which saves `writtenWith`). The outcome header shows reviewer and author.

## Left to the builder

- Exact CLI flags, model ids and minimum versions (from the spike).
- Timeout and per-CLI session defaults within the numbers above.
- Where the picker sits visually in the current app.

## Calls made without the user (correct if wrong)

- Default preference order `codex, claude-code, copilot, devin`.
- One session per CLI at a time by default.
- The server and `pnpm review-pr` stay on API keys.
- A CLI that can't be limited to Diffy's tools isn't offered at all, rather than falling back to its own tools.
- CLI runs show "subscription" instead of a cost.
