# Diffy: plan

Updated 2026-12-24. This is the only list of open work. The specs in `docs/superpowers/specs/` explain why things are built the way they are.

## What Diffy is

An advisory AI code reviewer: it never blocks a merge and runs only when asked. It works in two ways that share one engine (`packages/core`):

- **Locally**, from the `diffy` CLI or the desktop app, on the AI subscriptions logged in on your machine. The reviewer comes from a different model family than the change's author where possible.
- **As a GitHub App server**, on API keys only.

## Decided (2026-12-24)

- **Both ways stay first-class:** a local tool and an org-wide reviewer. Neither is frozen, so changes go into the shared engine where possible.
- **Diffy never supplies models.** There is always a provider, and the user or the organization brings it: a logged-in CLI or an API key locally, the organization's API key on the server. The server keeps refusing personal subscriptions, because sharing them would break the vendors' terms.

## Steps

1. **Review quality.** The most important step, because nothing else matters if the findings are wrong.
   - Grow `pnpm eval` beyond its 5 cases, including clean changes that should get no findings.
   - Run each case several times and report the spread. One run per case can't tell an improvement from luck.
   - Then use the numbers to cut false positives and to tune skill choice.
2. **Provider choice.**
   - Desktop app: show which providers are available and let the user pick one. Today it always picks automatically; only the CLI has `--reviewer`.
   - Fall back when a reviewer is out of quota. Today a CLI that hits its usage limit ends the review as "incomplete". Try the next available reviewer instead, and say so in the result.
3. **Prove the server path.** Run one real PR review end to end: a GitHub App, a webhook, the organization's API key, comments posted on the PR.
4. **History in the app.** Results live in memory, so closing the app loses them. Read past runs from the SQLite store that the engine already writes, for the Review tab and for the results in the Pull requests list.
5. **Prove findings by running tests.** Workers run the PR's tests in a Docker sandbox, so a finding can come with a failing test. Firecracker later, only if Docker's isolation is not enough.
6. **More of GitHub in the app.** A Commits tab, then an Actions tab with live run status and an activity dot in the sidebar.

## Not verified in the December 2026 check

That check covered the local path with subscription CLIs. Try these before relying on them:

- GitHub webhooks, `pnpm review-pr` and the API-key providers (OpenAI, Anthropic): step 3.
- The Copilot CLI: off by default (`DIFFY_COPILOT=1`) until its isolation is verified. Verify it or remove the driver.
- The Devin CLI: Diffy needs version 3000.17.16 or newer, and the installed one was older. Update it and verify, or remove the driver.

## Later, for the organization

- AWS: Bedrock as another provider, a queue and workers, a central config repo, routing to cheaper models as a budget runs out.
- Learning from replies and reactions, with guardrails.
- Jira context; GitLab and Bitbucket adapters; billing reports.
