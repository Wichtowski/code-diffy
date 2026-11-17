import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { Finding, Store } from "@diffy/core";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

export function createSqliteStore(path: string): Store {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);

  const now = () => new Date().toISOString();

  return {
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
      db.prepare("UPDATE reviews SET status = ?, note = ?, findings_json = ?, finished_at = ? WHERE id = ?").run(r.status, r.note ?? null, JSON.stringify(r.findings), now(), reviewId);
    },

    async recordUsage(reviewId, items) {
      const stmt = db.prepare("INSERT INTO usage (review_id, provider, model, role, input_tokens, cached_input_tokens, output_tokens, cost_usd, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const at = now();
      db.transaction(() => {
        for (const u of items) stmt.run(reviewId, u.provider, u.model, u.role, u.inputTokens, u.cachedInputTokens, u.outputTokens, u.costUsd, at);
      })();
    },

    async lastReviewedSha(projectId, prNumber) {
      const row = db
        .prepare("SELECT head_sha FROM reviews WHERE project_id = ? AND pr_number = ? AND status = 'posted' ORDER BY finished_at DESC, rowid DESC LIMIT 1")
        .get(projectId, prNumber) as { head_sha: string } | undefined;
      return row?.head_sha ?? null;
    },

    async monthlyCostUsd(projectId, month) {
      const row = db
        .prepare("SELECT COALESCE(SUM(u.cost_usd), 0) AS total FROM usage u JOIN reviews r ON r.id = u.review_id WHERE r.project_id = ? AND substr(u.at, 1, 7) = ?")
        .get(projectId, month) as { total: number };
      return row.total;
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
