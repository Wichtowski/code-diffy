import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createSqliteStore } from "./index.ts";

test("reopening legacy usage backfills CLI subscriptions and preserves zero-cost API calls", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diffy-billing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "legacy.db");
  const legacy = new Database(path);
  try {
    legacy.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
    legacy.exec(`
      ALTER TABLE usage DROP COLUMN billing;
      INSERT INTO reviews (id, project_id, pr_number, head_sha, trigger, status, started_at)
        VALUES ('r1', 'local/demo', 0, 'abc', 'local', 'posted', '2026-12-01');
      INSERT INTO usage (review_id, provider, model, role, input_tokens, cached_input_tokens, output_tokens, cost_usd, at)
        VALUES ('r1', 'codex',  'm', 'analysis', 1, 0, 1, 0,    '2026-12-01'),
               ('r1', 'openai', 'm', 'analysis', 1, 0, 1, 0,    '2026-12-01'),
               ('r1', 'openai', 'm', 'analysis', 1, 0, 1, 0.25, '2026-12-01');
    `);
  } finally {
    legacy.close();
  }

  for (let i = 0; i < 2; i++) {
    const store = createSqliteStore(path);
    const review = await store.getReview("r1");
    assert.deepEqual(review?.usage.map((u) => u.billing), ["subscription", "api", "api"]);
    assert.deepEqual(await store.monthlyUsage("local/demo", "2026-12"), { calls: 3, subscriptionCalls: 1, costUsd: 0.25 });
  }
});
