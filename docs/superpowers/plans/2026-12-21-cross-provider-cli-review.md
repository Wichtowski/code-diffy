# Cross-Provider CLI Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Diffy reviews local changes with a model family other than the one that wrote them, through the Claude Code, Codex, Copilot and Devin CLIs already logged in on the machine, and a small eval set shows whether review quality holds.

**Architecture:** Four `CliDriver`s describe how to run each CLI headless; `createCliProvider` turns a driver into the existing `ModelProvider` by serving the request's tools plus `submit` over a per-session MCP bridge on 127.0.0.1 and running the CLI in an empty temp dir with every built-in tool off. Authorship detection and routing pick the reviewer before the pipeline starts; the pipeline, steps, skills and findings are unchanged. The Rust crates pass flags through and show who reviewed.

**Tech Stack:** TypeScript (Node ≥ 22, tsx), zod 4, `@modelcontextprotocol/sdk` 1.32 (low-level `Server` + `StreamableHTTPServerTransport`), `node:test` via `tsx --test`; Rust 1.100.1, serde, clap, GPUI 0.3.

**Spec:** `docs/superpowers/specs/2026-12-21-cross-provider-cli-review-design.md` (§0 holds the exact CLI flags from the spike; drivers copy them).

## Global Constraints

- A CLI agent never gets a shell, file writes, web access or its own file tools during a review; the only tools it can call are Diffy's, over MCP. A driver whose isolation is not proven is off by default (Copilot: `DIFFY_COPILOT=1`).
- Nothing is written to the user's global CLI settings: all config is flags, env and files inside the session's temp dir.
- The CLI process runs in a fresh temp dir (never the checkout); the dir is removed when the session ends, success or not.
- A review never claims to be cross-provider when it is not: `sameFamily: true` is shown as such; unknown authorship makes no cross-provider claim.
- The webhook server and `pnpm review-pr` refuse CLI providers and `DIFFY_PROVIDER=auto` at startup.
- Minimum tested versions: `claude` 2.1.346, `codex` 0.177.4, `copilot` 1.0.125, `devin` 3000.17.16.
- Defaults: preference `DIFFY_REVIEWERS=codex,claude-code,copilot,devin`; `DIFFY_CLI_SESSIONS=1` per CLI; session timeout 15 min (`DIFFY_CLI_TIMEOUT_MS`); hard kill after `maxTurns + 5` tool calls.
- CLI usage: `costUsd: 0`, `billing: "subscription"`; totals print "subscription", never "$0.00", when every call was subscription.
- PR content stays wrapped by `untrusted()`; tool results go through `runToolSafely`, exactly as today.
- Test files are `*.test.ts` next to the code; run all with `pnpm test`.

## Review Focus

- A CLI that never submits and never exits (stuck, waiting on a prompt): the session ends at the timeout, the process is killed, the result is `max_turns`, the temp dir is gone. Pinned in Task 6.
- A CLI that exits at once (not logged in, quota spent): `error` carrying the last stderr lines, no hang. Pinned in Task 6.
- An agent that submits and keeps running: the accepted output is kept and the process is killed after a short grace. Pinned in Task 6.
- Requests to the bridge on any path but the session's secret path, or after it closed: 404 / connection refused. Pinned in Task 4.
- Commits carrying markers of two families (a Claude-written commit later edited with Codex): both are authors and the reviewer comes from a third family, else `sameFamily: true`. Pinned in Tasks 2 and 3.

---

### Task 1: Test runner, provider names, subscription billing

**Files:**
- Modify: `package.json` (script `"test": "tsx --test \"packages/*/src/**/*.test.ts\" \"tools/*/src/**/*.test.ts\""`)
- Modify: `packages/core/src/model/provider.ts`, `packages/core/src/usage.ts`, `packages/core/src/config.ts`, `packages/core/src/model/fake.ts`
- Test: `packages/core/src/usage.test.ts`, `packages/core/src/config.test.ts`

**Interfaces:**
- Produces (in `model/provider.ts`): `type ApiProvider = "openai" | "anthropic"`, `type CliName = "claude-code" | "codex" | "copilot" | "devin"`, `const CLI_NAMES: CliName[]`, `type ProviderName = ApiProvider | CliName`. `ModelProvider.name: ProviderName`; `Providers = Partial<Record<ProviderName, ModelProvider>>`.
- Produces: `Usage.provider` widened with `CliName`; `Usage.billing?: "api" | "subscription"` (absent = api). `sumUsage(...)` also returns `subscriptionCalls: number`. `formatCost(items: Usage[]): string` → `"$1.23"`, `"subscription"` (all subscription), `"$0.40 + subscription"` (mixed).
- Produces: `RoleModel.provider: ProviderName`; `RoleModelSchema` accepts the CLI names.

- [ ] **Step 1: Failing tests**: `formatCost([])` → `"$0.00"`; two api usages 0.25 + 0.5 → `"$0.75"`; one subscription usage → `"subscription"`; api 0.4 + subscription → `"$0.40 + subscription"`; `sumUsage` of one api + two subscription → `subscriptionCalls === 2`. `resolveConfig(defaultConfig({}), "models:\n  verify: { provider: codex, model: gpt-6-luna }")` returns no schema error (it may still reject the downgrade by price; assert the error, if any, is not "is invalid").
- [ ] **Step 2: Run** `pnpm test` → FAIL (`formatCost` missing; schema rejects `codex`).
- [ ] **Step 3: Implement** the types and `formatCost` in `usage.ts`; widen `RoleModel`, `RoleModelSchema`, `FakeProvider` constructor, `Providers`.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` → PASS.
- [ ] **Step 5: Use `formatCost`** in `tools/local-run/src/main.ts` (the `cost:` line) and in `tools/eval/src/main.ts` totals; `pnpm typecheck` passes.
- [ ] **Step 6: Commit** `feat(core): CLI provider names, subscription billing, pnpm test`

### Task 2: Model catalogue, families, authorship

**Files:**
- Create: `packages/core/src/model/catalogue.ts`, `packages/core/src/authorship.ts`
- Test: `packages/core/src/model/catalogue.test.ts`, `packages/core/src/authorship.test.ts`

**Interfaces:**
- Consumes: `CliName`, `Tier` (config.ts).
- Produces (catalogue): `type Family = "anthropic" | "openai" | "google" | "cognition" | "xai" | "other"`; `const FAMILIES: Family[]`; `type Catalogue = Record<CliName, Partial<Record<Family, Record<Tier, string>>>>` where key order is the CLI's family preference; `DEFAULT_CATALOGUE`; `loadCatalogue(env): { catalogue: Catalogue; errors: string[] }` (merges `DIFFY_CLI_MODELS` JSON of the same shape over the default per CLI and family; invalid JSON → default + one error); `familyOf(modelId: string): Family | null` (`/claude|haiku|sonnet|opus|fable|mythos/i` → anthropic, `/gpt|codex|^o\d/i` → openai, `/gemini/i` → google, `/swe-/i` → cognition, `/grok/i` → xai).
- `DEFAULT_CATALOGUE` values (small / medium / large):
  - `claude-code`: anthropic `claude-haiku-5-5` / `claude-sonnet-5-5` / `claude-opus-5-5`
  - `codex`: openai `gpt-6-luna` / `gpt-6.2-sol` / `gpt-6.2-astra`
  - `copilot`: anthropic `claude-haiku-5.5` / `claude-sonnet-5.5` / `claude-opus-5.5`; openai `gpt-6-luna` / `gpt-6.2-sol` / `gpt-6.2-astra`; google `gemini-3.8-flash` / `gemini-4-neon` / `gemini-4-neon`; xai `grok-4.6` / `grok-4.7` / `grok-4.7`
  - `devin`: cognition `swe-2-1-low` / `swe-2-1` / `swe-2-1-high`; anthropic `claude-haiku-5.5` / `claude-sonnet-5.5` / `claude-opus-5.5`; openai `gpt-6-luna` / `gpt-6-sol` / `gpt-6-astra`; google `gemini-3.8-flash` / `gemini-4-neon` / `gemini-4-neon`; xai `grok-4.6` / `grok-4.7` / `grok-4.7`
- Produces (authorship): `type Commit = { author: string; email: string; message: string }`; `type AuthorshipSource = "detected" | "project" | "picked" | "unknown"`; `type Authorship = { families: Family[]; models: string[]; source: AuthorshipSource; evidence: string[] }`; `detectAuthors(i: { commits: Commit[]; branch?: string; pr?: { author?: string; body?: string } }): { families: Family[]; models: string[]; evidence: string[] }`; `resolveAuthorship(detected, project?: Family[], picked?: Family[]): Authorship` (first non-empty of detected → project → picked; `[]`/absent everywhere → unknown).
- Markers (each hit adds one evidence string, e.g. `"commit a1b2c3d: Co-Authored-By Claude"`, grouped by the caller as counts):
  - anthropic: trailer `Co-Authored-By:` naming `Claude` or `noreply@anthropic.com`; body `Generated with [Claude Code]`; branch `claude/`.
  - openai: trailer naming `Codex`, `ChatGPT` or `noreply@openai.com`; author `codex` or `chatgpt-codex-connector[bot]`; body `Generated with Codex` / `Codex task`; branch `codex/`.
  - copilot: author `Copilot` or `copilot-swe-agent[bot]`, or a `Co-authored-by: Copilot` trailer; branch `copilot/` → the family of any model id named in that commit (`familyOf`), else `other`.
  - cognition: author `devin-ai-integration[bot]` or trailer naming `Devin`; branch `devin/`.
  - A trailer naming a model id (`Claude Opus 5.5`, `gpt-6.2-sol`) also records the id in `models`.

- [ ] **Step 1: Failing tests (catalogue)**: `familyOf("gpt-6.2-sol") === "openai"`, `familyOf("claude-sonnet-5.5") === "anthropic"`, `familyOf("swe-2-1") === "cognition"`, `familyOf("mystery") === null`; `loadCatalogue({ DIFFY_CLI_MODELS: '{"codex":{"openai":{"small":"x","medium":"y","large":"z"}}}' })` replaces only codex/openai; `DIFFY_CLI_MODELS: "{"` → default + 1 error.
- [ ] **Step 2: Failing tests (authorship)**: commit with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` → families `["anthropic"]`, models `["claude-opus-5-5"]` or the id as written (pick one normalisation: lowercase, spaces and dots → `-`), evidence length 1; author `devin-ai-integration[bot]` → `["cognition"]`; branch `codex/fix-x`, no commit markers → `["openai"]`; one Claude-trailer commit + one Codex-trailer commit → `["anthropic","openai"]` (order of first appearance); author `Copilot` with trailer naming `claude-sonnet-5.5` → `["anthropic"]`, without → `["other"]`; plain human commit → `[]`. `resolveAuthorship({families: []...}, ["openai"])` → source `project`; all empty → `unknown`; detected wins over project.
- [ ] **Step 3: Run** `pnpm test` → FAIL.
- [ ] **Step 4: Implement** both files.
- [ ] **Step 5: Run** `pnpm test` → PASS.
- [ ] **Step 6: Commit** `feat(core): model catalogue and authorship detection`

### Task 3: Routing

**Files:**
- Create: `packages/core/src/model/route.ts`
- Test: `packages/core/src/model/route.test.ts`

**Interfaces:**
- Consumes: `Catalogue`, `Family`, `CliName`, `Tier`.
- Produces: `type Reviewer = { cli: CliName; family: Family; models: Record<Tier, string>; sameFamily: boolean; authorsKnown: boolean }`; `chooseReviewer(i: { authors: Family[]; authorModels: string[]; available: CliName[]; preference: CliName[]; catalogue: Catalogue }): Reviewer | null`; `parsePreference(env): CliName[]` (from `DIFFY_REVIEWERS`, unknown names dropped, missing ones appended in default order).
- Rules (spec §5): candidates = (cli, family) pairs from the catalogue whose cli is in `available`, ordered by `preference` then the CLI's family order. Drop author families; first left wins (`sameFamily: false`). None left → first candidate, `sameFamily: true`, and any tier whose model is in `authorModels` takes the next model of that family's tiers (large → medium, medium → small; small stays). `authors` empty → first candidate, `sameFamily: false`, `authorsKnown: false`. No candidates → `null` (the caller falls back to API keys).

- [ ] **Step 1: Failing tests**: authors `["anthropic"]`, available `["claude-code","codex"]`, default preference → codex/openai, `sameFamily: false`; authors `["openai"]`, available `["codex"]` → codex/openai `sameFamily: true`; same with `authorModels: ["gpt-6.2-astra"]` → large is `gpt-6.2-sol`; authors `["anthropic","openai"]`, available `["claude-code","codex","devin"]` → devin/cognition; authors `["anthropic"]`, available `["claude-code","copilot"]` → copilot/openai (copilot's first non-author family); authors `[]` → first by preference, `authorsKnown: false`; available `[]` → `null`; `parsePreference({ DIFFY_REVIEWERS: "devin,bogus" })` → `["devin","codex","claude-code","copilot"]`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(core): pick a reviewer from another model family`

### Task 4: MCP bridge

**Files:**
- Modify: `packages/core/package.json` (dependency `"@modelcontextprotocol/sdk": "^1.32.3"`)
- Create: `packages/core/src/model/cli/bridge.ts`
- Test: `packages/core/src/model/cli/bridge.test.ts`

**Interfaces:**
- Consumes: `AgentTool`, `AgentRequest`, `runToolSafely`.
- Produces: `type Bridge<T> = { url: string; submitted: Promise<void>; overBudget: Promise<void>; state(): { output: T | null; toolCalls: number }; close(): Promise<void> }`; `startBridge<T>(req: Pick<AgentRequest<T>, "tools" | "submit" | "beforeSubmit" | "maxTurns">): Promise<Bridge<T>>`.
- Behaviour: Node `http` server on `127.0.0.1:0`, path `/<randomBytes(32) hex>`; any other path → 404. Stateless streamable HTTP: per request a low-level `Server` (`@modelcontextprotocol/sdk/server/index.js`) with `ListTools` (each tool's `z.toJSONSchema(t.input, { io: "input" })`, plus `submit` from `req.submit.schema`) and `CallTool` handlers, and a `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`; state lives in the bridge closure. Every call increments `toolCalls`. Tools: `runToolSafely`; after `maxTurns` calls, every non-submit tool returns `ERROR: turn budget exhausted, call submit now`. Submit: `beforeSubmit()` objection → `ERROR: <objection>`; schema failure → `ERROR: <z.prettifyError>`; success → stores output, resolves `submitted`, returns `Submitted. Stop now.`; a second submit after success returns the same text and keeps the first output. Results starting `ERROR:` set `isError: true`. `toolCalls > maxTurns + 5` resolves `overBudget`.

- [ ] **Step 1: Failing tests** using the SDK `Client` + `StreamableHTTPClientTransport` against a bridge with one tool `echo` (`{ text: string }` → returns text) and submit schema `{ answer: z.string() }`:
  - `listTools` names are `["echo","submit"]`; `callTool echo {text:"hi"}` → text `"hi"`;
  - `callTool echo {}` → text starts `ERROR: invalid input`, `isError: true`;
  - `beforeSubmit` returning `"read a file first"` once → first submit text `"ERROR: read a file first"`, second submit → `"Submitted. Stop now."`, `state().output` deep-equals `{answer:"x"}`, `submitted` resolves;
  - submit `{answer: 1}` → `ERROR:`; `maxTurns: 2` → third `echo` returns the budget error; eight calls with `maxTurns: 2` resolve `overBudget`;
  - `fetch(url with another hex path)` → status 404; after `close()`, `fetch(url)` rejects.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(core): MCP bridge serving agent tools to CLI reviewers`

### Task 5: CLI drivers

**Files:**
- Create: `packages/core/src/model/cli/driver.ts` (types, version check, shared helpers), `packages/core/src/model/cli/drivers/{claude-code,codex,copilot,devin}.ts`, `packages/core/src/model/cli/drivers/index.ts`
- Test: `packages/core/src/model/cli/drivers/drivers.test.ts`

**Interfaces:**
- Produces: `type Invocation = { cmd: string; args: string[]; env: Record<string, string>; cwd: string; stdin?: string }`; `type Availability = { name: CliName; installed: boolean; loggedIn: boolean; version: string | null; reason?: string }`; `interface CliDriver { name: CliName; label: string; minVersion: string; available(run?: Exec): Promise<Availability>; invocation(i: { model: string; systemPrompt: string; userPrompt: string; mcpUrl: string; toolNames: string[]; sessionDir: string }): Promise<Invocation>; parseUsage(stdout: string): { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null }`; `type Exec = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>`; `versionAtLeast(found: string, min: string): boolean`; `DRIVERS: Record<CliName, CliDriver>`; `enabledClis(env): CliName[]` (all but copilot unless `DIFFY_COPILOT=1`).
- Invocations are §0 of the spec verbatim; `sessionDir` is an empty temp dir the provider owns. Specifics:
  - claude-code: writes `<sessionDir>/mcp.json`; `--allowedTools` lists `mcp__diffy__<name>` for each of `toolNames`; `cwd = <sessionDir>/run`. Labels: `"Claude Code"`. `available`: `claude --version`, `claude auth status` JSON `loggedIn`.
  - codex: user prompt as last arg and `stdin: ""`; `developer_instructions` and `mcp_servers.diffy.url` passed through `-c` with TOML string quoting (escape `\` and `"`, newlines as `\n`). `available`: `codex --version`, `codex login status` exit 0.
  - copilot: writes `<sessionDir>/mcp.json`; `--available-tools diffy-<name>…`; system and user prompt joined with a blank line in `-p`. `available`: `copilot --version`; logged in = `~/.copilot` exists (quota and login errors surface at run time).
  - devin: writes `<sessionDir>/home/.config/devin/config.json` and `mcp_config.json` per §0; env `HOME`, `XDG_CONFIG_HOME` to that home, `XDG_DATA_HOME` = the real one (`$XDG_DATA_HOME` or `~/.local/share`); args `--process-model in-process --respect-workspace-trust false --permission-mode normal --model <m> -p <system>\n\n<user>`. `available`: `devin --version`, `devin auth status` exit 0.
  - `parseUsage`: claude-code — the JSON result's `usage` (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`, cached = `cache_read_input_tokens`, `output_tokens`); codex — sum of `turn.completed` events' `usage` (`input_tokens`, `cached_input_tokens`, `output_tokens`); copilot, devin — `null`.

- [ ] **Step 1: Failing tests**: `versionAtLeast("2.1.346","2.1.346")`, `("3000.17.16","3000.16.1")` true, `("0.177.3","0.177.4")` false. For each driver, `invocation(...)` with a temp `sessionDir` and `toolNames: ["read_file","submit"]`: claude-code args contain `--tools`, `""`, `--strict-mcp-config`, `--setting-sources`, `""` and `mcp__diffy__read_file,mcp__diffy__submit`, and `mcp.json` holds the URL; codex args contain `--disable shell_tool`, `--disable unified_exec`, `-s read-only`, `--ignore-user-config`, `approval_policy="never"` and NOT `code_mode_host`, and a system prompt with `"` and a newline round-trips through the TOML quoting; devin's `config.json` parses with `disabled_tools` including `read`, `exec`, `write`, `webfetch` and `permissions.allow` `["mcp__diffy__*"]`, and `env.HOME` is under `sessionDir`; copilot args include `--disable-builtin-mcps` and `diffy-submit`. `parseUsage` on the stdout captured in the spike (paste two lines from `/tmp/diffy-spike/out/claude-haiku/stdout` and `/tmp/diffy-spike/out/codex/stdout` into the test as fixtures) → claude `{inputTokens: 20244, cachedInputTokens: 14673, outputTokens: 1087}`, codex `{inputTokens: 53238, cachedInputTokens: 50872, outputTokens: 275}` (recompute from the fixtures if they differ). `available` with a fake `Exec` returning version `0.1.0` → `installed: true, loggedIn: false, reason` mentioning the minimum. `enabledClis({})` has no `copilot`; with `DIFFY_COPILOT: "1"` it does.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(core): headless drivers for claude, codex, copilot and devin`

### Task 6: CLI provider

**Files:**
- Create: `packages/core/src/model/cli/provider.ts`, `packages/core/src/model/cli/semaphore.ts`, `packages/core/src/model/cli/test-agent.mjs` (test helper: an MCP client that follows a JSON script)
- Modify: `packages/core/src/index.ts` (export `model/catalogue.ts`, `model/route.ts`, `authorship.ts`, `model/cli/driver.ts`, `model/cli/drivers/index.ts`, `model/cli/provider.ts`)
- Test: `packages/core/src/model/cli/provider.test.ts`

**Interfaces:**
- Consumes: `startBridge`, `CliDriver`, `Invocation`.
- Produces: `class Semaphore { constructor(n: number); run<T>(fn: () => Promise<T>): Promise<T> }`; `createCliProvider(driver: CliDriver, opts: { sessions: Semaphore; timeoutMs: number; graceMs?: number /* default 10_000 */ }): ModelProvider`; `createCliProviders(env, clis: CliName[]): Providers` (one semaphore per CLI of size `DIFFY_CLI_SESSIONS`, timeout `DIFFY_CLI_TIMEOUT_MS` default 900_000).
- `runAgent`: inside the semaphore — `startBridge`, `mkdtemp(os.tmpdir()/diffy-cli-)` with a `run/` subdir, `driver.invocation` (system blocks joined with `\n\n`; user = `req.user`; model = `req.model.model`), spawn (`stdio: pipe`, write `stdin` if given then end), collect stdout and the last 20 stderr lines; race process exit, `bridge.submitted` (then wait `graceMs` for exit, then SIGKILL), `bridge.overBudget` (SIGKILL → `max_turns`), timeout (SIGKILL → `max_turns`). Result: submitted output → `submitted`; else exit ≠ 0 → `error` with `"<label> exited <code>: <stderr tail>"`; else `error` `"<label> stopped without submitting"`. Always: close the bridge, `rm -rf` the temp dir. Usage: one entry `{ provider: driver.name, model, role, ...parseUsage(stdout) ?? zeros, costUsd: 0, billing: "subscription" }`.
- `structured`: `runAgent` with `tools: []`, `submit: { name: "submit", description: "Submit the answer.", schema: req.schema }`, `maxTurns: 3`; non-submitted → throw `ModelError` with the usage.
- `test-agent.mjs`: reads `process.argv[2]` = MCP URL and env `AGENT_SCRIPT` = JSON `{ calls: [{ name, args }], sleepMs?, exitCode?, stderr? }`; runs the calls in order, prints `{"usage":{"input_tokens":5,"output_tokens":2}}` to stdout, optionally writes `stderr`, sleeps, exits with `exitCode`.

- [ ] **Step 1: Failing tests** with a test driver (`cmd: process.execPath`, `args: [test-agent.mjs, mcpUrl]`, `env: { AGENT_SCRIPT }`, `parseUsage` reading that JSON):
  - script calls `echo` then `submit {answer:"x"}` → `{ output: {answer:"x"}, stopReason: "submitted" }`, usage `billing: "subscription"`, `costUsd: 0`, `inputTokens: 5`, and the session temp dir no longer exists;
  - script submits then sleeps 60 s with `graceMs: 200` → returns `submitted` within 2 s;
  - script sleeps 60 s without submitting, `timeoutMs: 300` → `max_turns` within 2 s;
  - `exitCode: 3, stderr: "not logged in"` → `error`, message contains `exited 3` and `not logged in`;
  - exit 0 without submit → `error` "stopped without submitting";
  - `Semaphore(1)`: two `runAgent` calls whose scripts sleep 200 ms before submitting never overlap (record start/end times in the test driver);
  - `structured` with a script submitting `{answer:"y"}` returns `{ output: {answer:"y"} }`; a script that never submits throws `ModelError`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS, then `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(core): ModelProvider over local CLIs`

### Task 7: Wiring into config, local-run and the server

**Files:**
- Modify: `packages/core/src/config.ts`, `packages/core/src/model/registry.ts`, `packages/core/src/pipeline.ts` (`ReviewOutcome`), `tools/local-run/src/run.ts`, `tools/local-run/src/main.ts`, `apps/server/src/main.ts`, `apps/server/src/review-pr.ts`
- Create: `tools/local-run/src/reviewer.ts`
- Test: `tools/local-run/src/reviewer.test.ts`, `packages/core/src/config.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 2, 3, 5, 6.
- Produces: `defaultConfig(env, reviewer?: Reviewer)` — with a reviewer every role uses `provider: reviewer.cli` and the reviewer's tier models (analysis/workerSmall small; workerMedium/brief/verify medium; orchestrator large), effort dropped (CLIs ignore it); `loadConfig(env, reviewer?)` passes it through and skips the price warning for CLI providers. `createProviders(env, prices, clis: CliName[] = [])` adds `createCliProviders(env, clis)`. `ReviewOutcome.reviewer?: Reviewer` and `ReviewOutcome.authorship?: Authorship`.
- Produces (`reviewer.ts`): `readCommits(repo: string, fromSha: string, headSha: string): Promise<Commit[]>` (`git log --format=%an%x00%ae%x00%B%x1e fromSha..headSha`); `pickReviewer(i: { env; commits: Commit[]; branch?: string; writtenWith?: Family[]; projectWrittenWith?: Family[]; reviewer: "auto" | CliName; availability: Availability[] }): { authorship: Authorship; reviewer: Reviewer | null; error?: string }`. A forced CLI that is unavailable → `error` "<label> is not available: <reason>". `auto` with no available CLI → `reviewer: null` (API keys); `runLocal` then fails with "No reviewer available: log in to one of claude, codex, copilot, devin" when no API key is set either.
- local-run flags: `--reviewer auto|claude-code|codex|copilot|devin` (default `auto` unless `DIFFY_PROVIDER` is `openai`/`anthropic`, which keeps today's API path), `--written-with <family,…>` (the app's or CLI's pick), `--project-written-with <family,…>` (the project setting, from Rust), `--detect-only` (prints `{"authorship": …}` as JSON and exits; no model calls, no availability checks). `runLocal` gains `reviewer`, `writtenWith` options and puts `reviewer` and `authorship` on the outcome. Text output gets a line before `status:`: `reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)`; `· same family` when `sameFamily`; `· author unknown` when `!authorsKnown`.
- Server and `review-pr`: if `DIFFY_PROVIDER` is `auto` or a CLI name, print `[diffy] CLI reviewers are for local use only (personal subscriptions); set DIFFY_PROVIDER=openai or anthropic` and exit 1.

- [ ] **Step 1: Failing tests**: `defaultConfig({}, reviewer codex)` → `models.orchestrator` `{ provider: "codex", model: "gpt-6.2-astra" }` with no effort; `pickReviewer` with a Claude-trailer commit and availability claude-code + codex (both installed and logged in) → codex, authorship `detected`; same with only claude-code available → claude-code `sameFamily: true`; `reviewer: "devin"` with devin not logged in → `error` containing "Devin is not available"; no markers, `writtenWith: ["openai"]` → source `picked`, reviewer not codex; `projectWrittenWith` used when nothing detected and nothing picked; `readCommits` on a temp repo with two commits returns both messages including trailers.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `pnpm test && pnpm typecheck` → PASS.
- [ ] **Step 5: Smoke** `pnpm local-run --repo . --base main --head HEAD --detect-only` in this worktree → JSON with `source: "detected"` and `anthropic` (the branch commits carry Claude trailers). `DIFFY_PROVIDER=auto pnpm server` → exits 1 with the message.
- [ ] **Step 6: Commit** `feat: local reviews route to a CLI reviewer from another model family`

### Task 8: Rust: engine flags, project setting, CLI output

**Files:**
- Modify: `crates/diffy-local/src/{engine.rs,outcome.rs,registry.rs,lib.rs}`, `crates/diffy-cli/src/main.rs`

**Interfaces:**
- Produces: `Project.written_with: Option<Vec<String>>` (`#[serde(default, skip_serializing_if = "Option::is_none")]`); `Registry::set_written_with(&mut self, name: &str, families: Option<Vec<String>>) -> Result<()>` (saves). `ReviewRequest { repo, base, head, reviewer: Option<String>, written_with: Option<Vec<String>> }`; `ReviewRequest::for_project` copies the project's `written_with` into a new field `project_written_with: Option<Vec<String>>` passed as `--project-written-with` (local-run flag, same parsing as `--written-with`, feeds `projectWrittenWith`). `Engine::detect_authors(&self, req: &ReviewRequest) -> Result<Authorship>` (runs local-run with `--detect-only`). Outcome types: `Reviewer { cli, family, models: BTreeMap<String,String>, same_family, authors_known }`, `Authorship { families: Vec<String>, source: String, evidence: Vec<String> }`, `ReviewOutcome.reviewer: Option<Reviewer>`, `.authorship: Option<Authorship>`, `Usage.billing: Option<String>`; `ReviewOutcome::reviewed_by(&self) -> Option<String>` returns the same line local-run prints; `ReviewOutcome::cost_label(&self) -> String` mirrors `formatCost`.
- CLI: `diffy review --reviewer <cli> --written-with <families,…>`; `diffy written-with <project> <family…|none>`; text output prints `reviewed_by()` under the project header and `cost_label()` instead of the dollar figure.

- [ ] **Step 1: Failing tests** (`cargo test -p diffy-local`): an old `projects.json` without `written_with` loads; `set_written_with` round-trips and `None` removes the key from the file; outcome JSON with `reviewer` (codex/openai, models large `gpt-6.2-astra`) and `authorship` (anthropic, detected, 2 evidence) → `reviewed_by()` == `"reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)"`; `same_family: true` appends `" · same family"`; no reviewer → `None`; `cost_label` → `"subscription"` for all-subscription usage, `"$0.75"` for the existing api fixture.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (args built in one `fn args(&self) -> Vec<String>` on `ReviewRequest`, unit-tested to include `--reviewer codex` and `--written-with openai,google` only when set).
- [ ] **Step 4: Run** `cargo test -p diffy-local && cargo build -p diffy-cli` → PASS.
- [ ] **Step 5: Commit** `feat(rust): reviewer and authorship in the CLI`

### Task 9: Desktop app: authorship picker and reviewer header

**Files:**
- Modify: `crates/diffy-app/src/main.rs`

**Interfaces:**
- Consumes: `Engine::detect_authors`, `Registry::set_written_with`, `ReviewOutcome::reviewed_by`, `cost_label`.
- Behaviour: Run review → `detect_authors` on a background thread (same poll pattern as `start_review`). If `source == "unknown"` and the project has no `written_with`, a picker row replaces the action bar: "Who wrote this change?" with buttons Anthropic · OpenAI · Google · Cognition · Don't know, and a "Remember for this project" toggle (on → `set_written_with`). A choice (or "Don't know" → none) starts the review with `written_with`. Otherwise the review starts at once. The outcome header shows `reviewed_by()` and `cost_label()`.

- [ ] **Step 1: Build** `cargo build -p diffy-app` → compiles.
- [ ] **Step 2: Run the app** (`cargo run --release -p diffy-app`) on a project with no AI markers: picker appears; choose OpenAI with Remember on → `projects.json` gains `"written_with": ["openai"]`, review runs, header shows a non-OpenAI reviewer. Second run: no picker.
- [ ] **Step 3: Commit** `feat(app): ask who wrote the change, show who reviewed it`

### Task 10: Eval set

**Files:**
- Create: `eval/base/` (a small TypeScript service: `src/db.ts`, `src/orders/repository.ts`, `src/orders/service.ts`, `src/orders/routes.ts`, `src/util/paginate.ts`, `README.md`, `docs/adr/0001-repositories.md` stating that services go through repositories), `eval/cases/<id>/case.yaml` + `eval/cases/<id>/files/**` (files that replace or add to the base), `eval/expected.yaml`
- Create: `tools/eval/src/build-repo.ts`
- Modify: `tools/eval/src/main.ts`, `tools/eval/src/score.ts` (none if `ExpectedPr` already fits)
- Test: `tools/eval/src/build-repo.test.ts`, `tools/eval/src/score.test.ts`

**Interfaces:**
- Produces: `buildEvalRepo(o: { root: string /* eval/ */; dest: string; ids?: string[] }): Promise<string[]>` — fresh `git init -b main` at `dest`, commits `base/` on `main` as `Diffy Eval <eval@diffy.local>`, then per case a branch `eval/<id>` from `main` with `files/` copied over and one commit whose message is `case.yaml`'s `message` (it carries the authorship trailer). Returns the branch names.
- Cases (each `case.yaml`: `message`, and the planted issue described in a comment):
  - `missing-await`: service calls an async repository method without `await` and uses the promise as a value. Message trailer `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
  - `sql-injection`: repository builds a query by string concatenation from a route parameter. Trailer naming Codex.
  - `off-by-one`: `paginate` drops the last item of every page. No trailer (exercises `--written-with` and unknown authorship).
  - `bypass-repository` (concept): a new service function queries `db` directly, against ADR-0001. Author `devin-ai-integration[bot]`.
  - `clean-refactor`: a pure rename/extract with no bug; `expected: []`, `maxFalsePositives: 0`.
  - `expected.yaml` uses the existing `ExpectedPr` shape with line ranges matching the files as written.
- `main.ts`: reads `eval/expected.yaml`, builds with `buildEvalRepo` into `.diffy/eval-repo`, heads `eval/<id>`; new flags `--reviewer` and `--written-with` passed to `runLocal`; each row records `reviewer` (`cli/family`, `sameFamily`) and the table gains a `reviewer` column; summary uses `formatCost`.

- [ ] **Step 1: Failing tests**: `buildEvalRepo` into a temp dir returns five `eval/*` branches; `git show eval/missing-await:src/orders/service.ts` differs from `main`; the branch's last commit message contains `noreply@anthropic.com`; `git diff main eval/clean-refactor --stat` is non-empty. `scorePr` against a hand-made outcome with one matching finding on `missing-await` → `caught: 1, pass: true`; with an extra `major` finding on `clean-refactor` → `pass: false`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Write the fixtures and `build-repo.ts`.** **Step 4: Run** → PASS, `pnpm typecheck`.
- [ ] **Step 5: Real run** (spends subscription quota): `pnpm eval --reviewer auto` and `pnpm eval --reviewer claude-code`; record the two tables in the commit message body.
- [ ] **Step 6: Commit** `feat(eval): small planted-bug eval set with reviewer column`

### Task 11: Docs

**Files:**
- Modify: `README.md` (local reviews: cross-provider, flags, env), `crates/README.md` (`--reviewer`, `--written-with`, `diffy written-with`, picker), `docs/runbook-local.md` (server refuses CLI providers)

- [ ] **Step 1: Write** the sections; every env name and flag matches the code (`grep` each one).
- [ ] **Step 2: Final check** `pnpm test && pnpm typecheck && cargo test && cargo build --release` → all pass.
- [ ] **Step 3: Commit** `docs: cross-provider local reviews`
