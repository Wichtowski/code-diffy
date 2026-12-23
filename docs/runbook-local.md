# Running Diffy locally

Everything runs on your laptop: GitHub webhooks reach it through a smee.io tunnel, models are called with the R&D OpenAI key, data lives in `.diffy/diffy.db`.

## 1. Create the GitHub App

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App** (on your user or the org).

- **Webhook URL:** create a channel at <https://smee.io/new> and paste its URL.
- **Webhook secret:** any random string (you'll put it in `.env`).
- **Repository permissions:** Pull requests **Read & write**, Contents **Read**, Issues **Read & write**, Metadata **Read**.
- **Subscribe to events:** Issue comment, Pull request, Pull request review comment. (Installation events are always sent.)
- Create it, note the **App ID**, then **Generate a private key** and save the `.pem` in the repo root (it is git-ignored).

## 2. Configure

```bash
cp .env.example .env
```

Fill in `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET`, `SMEE_URL`, `OPENAI_API_KEY`, and the model tiers: `DIFFY_PROVIDER` (openai or anthropic) and `DIFFY_MODEL_SMALL` / `_MEDIUM` / `_LARGE` (e.g. luna-6 / sol 6.2 / astra 6.2, or Haiku / Sonnet / Opus 5.5). If an id is wrong, the server prints the luna/sol/astra ids your key can use.

Model prices for the default tier models are in `KNOWN_PRICES` (`packages/core/src/config.ts`); the monthly budget defaults to $20. A model without a known price is counted as $0, and the server warns at startup.

The server runs on API keys only: it refuses `DIFFY_PROVIDER=auto` or a CLI name (`claude-code`, `codex`, `copilot`, `devin`), which are for local reviews on your own subscriptions.

**Set a monthly spending limit on the OpenAI project of the R&D key** before running anything.

## 3. Run

```bash
pnpm install
pnpm server        # webhooks + queue + dashboard on http://localhost:3000/ (binds 127.0.0.1)
```

It checks your models, prints `models ok`, and connects to smee. The first review clones the skill packs (superpowers, ecc) into `.diffy/work/skill-packs`.

## 4. Use it

1. Install the App on the demo repo (App settings → Install App).
2. On a PR, comment `/diffy review` (or `/diffy review full`), add the `diffy-review` label, or mark a draft **Ready for review**. Only people with write access can trigger; pushes never trigger.
3. Diffy reacts 👀, then posts one review (advisory, never blocking) with inline comments and a summary.
4. Open the dashboard: projects → runs per project → run detail (plan, skills loaded, findings, feedback, cost).

Without GitHub, review any local branch (recorded under `local/<repo>` in the dashboard):

```bash
pnpm local-run --repo ../some-repo --base main --head my-branch   # path relative to where you run it
pnpm dashboard      # standalone dashboard on :3001 if the server isn't running
```
