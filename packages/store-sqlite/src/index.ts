import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { CLI_NAMES, type Finding, type ReviewDetail, type ReviewSummary, type Store, type Usage, type UsageRow, type UsageTotals } from "@diffy/core";

const STALE_RUNNING_MS = 30 * 60 * 1000;
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

export function createSqliteStore(path: string): Store {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  // Before billing was persisted, only the CLI providers ran on subscriptions.
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM pragma_table_info('usage') WHERE name = 'billing'").get()) return;
    db.exec("ALTER TABLE usage ADD COLUMN billing TEXT NOT NULL DEFAULT 'api'");
    const backfill = db.prepare("UPDATE usage SET billing = 'subscription' WHERE provider = ?");
    for (const cli of CLI_NAMES) backfill.run(cli);
  }).immediate();

  const now = () => new Date().toISOString();

  const TOTALS = `COUNT(u.review_id) AS calls, COUNT(*) FILTER (WHERE u.billing = 'subscription') AS subscriptionCalls,
    COALESCE(SUM(u.cost_usd), 0) AS costUsd`;
  const SUMMARY_SQL = `SELECT r.id, r.project_id, r.pr_number, r.head_sha, r.trigger, r.status, r.note, r.started_at, r.finished_at,
      r.findings_json, r.meta_json, ${TOTALS}
    FROM reviews r LEFT JOIN usage u ON u.review_id = r.id`;
  type Row = UsageTotals & { id: string; project_id: string; pr_number: number; head_sha: string; trigger: string; status: ReviewSummary["status"]; note: string | null; started_at: string; finished_at: string | null; findings_json: string; meta_json: string | null };
  const toSummary = (r: Row): ReviewSummary => {
    const meta = r.meta_json ? (JSON.parse(r.meta_json) as ReviewDetail["meta"]) : null;
    return {
      id: r.id,
      projectId: r.project_id,
      prNumber: r.pr_number,
      headSha: r.head_sha,
      trigger: r.trigger,
      status: r.status,
      note: r.note,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      findingsCount: (JSON.parse(r.findings_json) as unknown[]).length,
      costUsd: r.costUsd,
      calls: r.calls,
      subscriptionCalls: r.subscriptionCalls,
      reviewer: meta?.reviewer,
      mode: meta?.plan?.mode ?? null,
    };
  };

  return {
    async listReviews(projectId, limit = 100) {
      return (db.prepare(`${SUMMARY_SQL} WHERE r.project_id = ? GROUP BY r.id ORDER BY r.started_at DESC LIMIT ?`).all(projectId, limit) as Row[]).map(toSummary);
    },

    async getReview(reviewId): Promise<ReviewDetail | null> {
      const r = db.prepare(`${SUMMARY_SQL} WHERE r.id = ? GROUP BY r.id`).get(reviewId) as Row | undefined;
      if (!r) return null;
      const usage = db.prepare(`SELECT provider, model, role, billing, input_tokens AS inputTokens,
          cached_input_tokens AS cachedInputTokens, output_tokens AS outputTokens, cost_usd AS costUsd
        FROM usage WHERE review_id = ? ORDER BY rowid`).all(reviewId) as Usage[];
      return { ...toSummary(r), findings: JSON.parse(r.findings_json) as Finding[], meta: r.meta_json ? JSON.parse(r.meta_json) : null, usage };
    },

    async usageBreakdown(projectId) {
      const sql = `SELECT r.project_id AS projectId, substr(u.at, 1, 7) AS month, u.role, u.model, ${TOTALS},
          SUM(u.input_tokens) AS inputTokens, SUM(u.cached_input_tokens) AS cachedInputTokens, SUM(u.output_tokens) AS outputTokens
        FROM usage u JOIN reviews r ON r.id = u.review_id ${projectId ? "WHERE r.project_id = ?" : ""}
        GROUP BY r.project_id, month, u.role, u.model ORDER BY month DESC, costUsd DESC`;
      return (projectId ? db.prepare(sql).all(projectId) : db.prepare(sql).all()) as UsageRow[];
    },

    async upsertProject(p) {
      db.prepare("INSERT INTO projects (id, installation_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET installation_id = excluded.installation_id").run(p.id, p.installationId);
    },

    async listProjects() {
      return db.prepare("SELECT id, installation_id AS installationId FROM projects ORDER BY id").all() as { id: string; installationId: number }[];
    },

    async getBrief(projectId, sha) {
      const row = db.prepare("SELECT brief FROM briefs WHERE project_id = ? AND sha = ?").get(projectId, sha) as { brief: string } | undefined;
      return row?.brief ?? null;
    },

    async putBrief(projectId, sha, brief) {
      db.prepare("INSERT OR REPLACE INTO briefs (project_id, sha, brief) VALUES (?, ?, ?)").run(projectId, sha, brief);
    },

    async startReview(r) {
      const id = randomUUID();
      // A crashed process leaves rows "running" forever; treat runs older than 30 minutes as failed.
      const stale = new Date(Date.now() - STALE_RUNNING_MS).toISOString();
      db.prepare("UPDATE reviews SET status = 'failed', note = 'interrupted (stale running review)', finished_at = ? WHERE status = 'running' AND started_at < ?").run(now(), stale);
      try {
        db.prepare("INSERT INTO reviews (id, project_id, pr_number, head_sha, trigger, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)").run(
          id,
          r.projectId,
          r.prNumber,
          r.headSha,
          r.trigger,
          now(),
        );
        return { reviewId: id };
      } catch (e) {
        if ((e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") return { alreadyRunning: true as const };
        throw e;
      }
    },

    async finishReview(reviewId, r) {
      db.prepare("UPDATE reviews SET status = ?, note = ?, findings_json = ?, meta_json = ?, finished_at = ? WHERE id = ?").run(
        r.status,
        r.note ?? null,
        JSON.stringify(r.findings),
        r.meta === undefined ? null : JSON.stringify(r.meta),
        now(),
        reviewId,
      );
    },

    async recordUsage(reviewId, items) {
      const stmt = db.prepare("INSERT INTO usage (review_id, provider, model, role, input_tokens, cached_input_tokens, output_tokens, cost_usd, billing, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const at = now();
      db.transaction(() => {
        for (const u of items) stmt.run(reviewId, u.provider, u.model, u.role, u.inputTokens, u.cachedInputTokens, u.outputTokens, u.costUsd, u.billing ?? "api", at);
      })();
    },

    async lastReviewedSha(projectId, prNumber) {
      const row = db
        .prepare("SELECT head_sha FROM reviews WHERE project_id = ? AND pr_number = ? AND status = 'posted' ORDER BY finished_at DESC, rowid DESC LIMIT 1")
        .get(projectId, prNumber) as { head_sha: string } | undefined;
      return row?.head_sha ?? null;
    },

    async monthlyUsage(projectId, month) {
      return db.prepare(`SELECT ${TOTALS} FROM usage u JOIN reviews r ON r.id = u.review_id
        WHERE r.project_id = ? AND substr(u.at, 1, 7) = ?`).get(projectId, month) as UsageTotals;
    },

    async linkComment(reviewId, findingId, commentId) {
      db.prepare("INSERT OR REPLACE INTO comments (comment_id, review_id, finding_id) VALUES (?, ?, ?)").run(commentId, reviewId, findingId);
    },

    async findingByComment(commentId) {
      const row = db
        .prepare("SELECT c.review_id AS reviewId, c.finding_id AS findingId, r.project_id AS projectId, r.pr_number AS prNumber FROM comments c JOIN reviews r ON r.id = c.review_id WHERE c.comment_id = ?")
        .get(commentId) as { reviewId: string; findingId: string; projectId: string; prNumber: number } | undefined;
      return row ?? null;
    },

    async addReply(commentId, reply) {
      db.prepare("INSERT INTO replies (comment_id, author, body, at) VALUES (?, ?, ?, ?)").run(commentId, reply.author, reply.body, reply.at);
    },

    async setReactions(commentId, up, down, actedOn) {
      db.prepare("UPDATE comments SET up = ?, down = ?, acted_on = ? WHERE comment_id = ?").run(up, down, actedOn ? 1 : 0, commentId);
    },

    async postedComments(projectId) {
      return db
        .prepare("SELECT c.comment_id AS commentId, r.pr_number AS prNumber FROM comments c JOIN reviews r ON r.id = c.review_id WHERE r.project_id = ? ORDER BY c.comment_id")
        .all(projectId) as { commentId: number; prNumber: number }[];
    },

    async feedback(projectId) {
      const rows = db
        .prepare(
          "SELECT c.comment_id, c.review_id, c.finding_id, c.up, c.down, c.acted_on, r.findings_json FROM comments c JOIN reviews r ON r.id = c.review_id WHERE r.project_id = ? ORDER BY c.comment_id",
        )
        .all(projectId) as { comment_id: number; review_id: string; finding_id: string; up: number; down: number; acted_on: number; findings_json: string }[];
      const replies = db.prepare("SELECT author, body, at FROM replies WHERE comment_id = ? ORDER BY at, rowid");
      return rows.map((row) => {
        const f = (JSON.parse(row.findings_json) as Finding[]).find((x) => x.id === row.finding_id);
        return {
          findingId: row.finding_id,
          reviewId: row.review_id,
          thumbsUp: row.up,
          thumbsDown: row.down,
          actedOn: row.acted_on === 1,
          replies: replies.all(row.comment_id) as { author: string; body: string; at: string }[],
          layer: f?.layer ?? "unknown",
          severity: f?.severity ?? "unknown",
        };
      });
    },
  };
}
