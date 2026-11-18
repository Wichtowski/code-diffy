import { Octokit, type App } from "octokit";
import type { DiffFile, PullRequestInfo, ReviewOutcome, VcsAdapter } from "@diffy/core";
import { findingMarker, formatInlineComment, formatSummary, splitByCommentable } from "./format.ts";

export * from "./format.ts";

function split(projectId: string): { owner: string; repo: string } {
  const [owner, repo] = projectId.split("/");
  if (!owner || !repo) throw new Error(`bad project id ${projectId}`);
  return { owner, repo };
}

const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/** GitHub App mode (org rollout): one installation token per installation. */
export function createGithubAdapter(app: App, installationId: number): VcsAdapter {
  // The App created by the server uses octokit's full Octokit (REST + paginate plugins).
  let client: Octokit | null = null;
  const octokit = async (): Promise<Octokit> => (client ??= (await app.getInstallationOctokit(installationId)) as unknown as Octokit);
  return adapterFor(octokit, async () => ((await (await octokit()).auth({ type: "installation" })) as { token: string }).token);
}

/** Personal-token mode (demo without an org-approved App): acts as the token's user. */
export function createGithubTokenAdapter(token: string): VcsAdapter {
  const client = new Octokit({ auth: token });
  return adapterFor(async () => client, async () => token);
}

function adapterFor(octokit: () => Promise<Octokit>, token: () => Promise<string>): VcsAdapter {

  return {
    async getPullRequest(projectId, prNumber): Promise<PullRequestInfo> {
      const { owner, repo } = split(projectId);
      const { data } = await (await octokit()).rest.pulls.get({ owner, repo, pull_number: prNumber });
      return {
        title: data.title,
        body: data.body ?? "",
        headSha: data.head.sha,
        baseRef: data.base.ref,
        defaultBranch: data.base.repo.default_branch,
        isFork: data.head.repo?.full_name !== data.base.repo.full_name,
        draft: !!data.draft,
      };
    },

    async cloneUrl(projectId) {
      return `https://x-access-token:${await token()}@github.com/${projectId}.git`;
    },

    async hasWriteAccess(projectId, user) {
      const { owner, repo } = split(projectId);
      try {
        const { data } = await (await octokit()).rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: user });
        return WRITE_PERMISSIONS.has(data.permission) || WRITE_PERMISSIONS.has(String((data as { role_name?: string }).role_name));
      } catch {
        return false;
      }
    },

    async react(projectId, commentId, kind, reaction) {
      const { owner, repo } = split(projectId);
      const o = await octokit();
      if (kind === "issue") await o.rest.reactions.createForIssueComment({ owner, repo, comment_id: commentId, content: reaction });
      else await o.rest.reactions.createForPullRequestReviewComment({ owner, repo, comment_id: commentId, content: reaction });
    },

    async postReview(projectId, prNumber, headSha, outcome: ReviewOutcome, diffFiles: DiffFile[]) {
      const { owner, repo } = split(projectId);
      const o = await octokit();
      const { inline, offDiff } = splitByCommentable(outcome.findings, diffFiles);
      const comments = inline.map((f) => ({ path: f.file, line: f.line!, side: "RIGHT" as const, body: formatInlineComment(f) }));

      let reviewId: number;
      try {
        const { data } = await o.rest.pulls.createReview({ owner, repo, pull_number: prNumber, commit_id: headSha, event: "COMMENT", body: formatSummary(outcome, offDiff), comments });
        reviewId = data.id;
      } catch (e) {
        if ((e as { status?: number }).status !== 422 || comments.length === 0) throw e;
        // GitHub rejected an inline anchor: post everything in the body instead.
        const { data } = await o.rest.pulls.createReview({ owner, repo, pull_number: prNumber, commit_id: headSha, event: "COMMENT", body: formatSummary(outcome, [], true), comments: [] });
        reviewId = data.id;
      }

      const posted = await o.paginate(o.rest.pulls.listCommentsForReview, { owner, repo, pull_number: prNumber, review_id: reviewId, per_page: 100 });
      const links: { findingId: string; commentId: number }[] = [];
      for (const f of inline) {
        const c = posted.find((p) => p.body?.includes(findingMarker(f.id)));
        if (c) links.push({ findingId: f.id, commentId: c.id });
      }
      return links;
    },

    async comment(projectId, prNumber, body) {
      const { owner, repo } = split(projectId);
      await (await octokit()).rest.issues.createComment({ owner, repo, issue_number: prNumber, body });
    },

    async reviewCommentState(projectId, commentId) {
      const { owner, repo } = split(projectId);
      const o = await octokit();
      try {
        const { data } = await o.rest.pulls.getReviewComment({ owner, repo, comment_id: commentId });
        const reactions = await o.paginate(o.rest.reactions.listForPullRequestReviewComment, { owner, repo, comment_id: commentId, per_page: 100 });
        return {
          up: reactions.filter((r) => r.content === "+1").length,
          down: reactions.filter((r) => r.content === "-1").length,
          outdated: (data as { position?: number | null }).position === null,
        };
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }
    },
  };
}
