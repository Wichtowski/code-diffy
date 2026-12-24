CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  installation_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS briefs (
  project_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  brief TEXT NOT NULL,
  PRIMARY KEY (project_id, sha)
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT,
  findings_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_running_review ON reviews (project_id, pr_number, head_sha) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS usage (
  review_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  role TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  billing TEXT NOT NULL DEFAULT 'api',
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  comment_id INTEGER PRIMARY KEY,
  review_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  acted_on INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS replies (
  comment_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_by_review ON usage (review_id);
CREATE INDEX IF NOT EXISTS reviews_by_project ON reviews (project_id, started_at);
