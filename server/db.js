import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- stage: review   -> client is commenting on current_round
--        revising -> client submitted current_round, agency is working on it
--        final    -> final design uploaded, waiting for client approval
--        approved -> client approved, development started
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  welcome_message TEXT NOT NULL DEFAULT '',
  share_token TEXT NOT NULL UNIQUE,
  max_rounds INTEGER NOT NULL DEFAULT 3,
  current_round INTEGER NOT NULL DEFAULT 1,
  stage TEXT NOT NULL DEFAULT 'review',
  live_url TEXT NOT NULL DEFAULT '',
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS screens (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- round = the review round this file is meant for; max_rounds + 1 means "final"
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL,
  round INTEGER NOT NULL,
  pdf_page INTEGER NOT NULL DEFAULT 1,
  x REAL NOT NULL,
  y REAL NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  agency_reply TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  stored_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS screen_reviews (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  reviewer_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (screen_id, round, reviewer_name)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  actor TEXT NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- AI design reviews (internal): one row per run on a page version; result is the review JSON.
CREATE TABLE IF NOT EXISTS ai_reviews (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL,
  industry TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  result TEXT,
  error TEXT,
  ratings TEXT NOT NULL DEFAULT '{}',
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

-- Who opened a project's client review link (by the name they entered), one row per visit.
CREATE TABLE IF NOT EXISTS share_views (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  viewed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Comment-free preview links for prospects: expire after a few days; each viewer leaves their name.
CREATE TABLE IF NOT EXISTS preview_links (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS preview_views (
  id INTEGER PRIMARY KEY,
  link_id INTEGER NOT NULL REFERENCES preview_links(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  viewed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Per-agency outgoing email account (Zoho Mail, Gmail or any SMTP). Password is encrypted.
CREATE TABLE IF NOT EXISTS mail_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'com',
  zoho_account TEXT NOT NULL DEFAULT 'business',
  host TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 465,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  verified_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_comments_screen ON comments(screen_id);
CREATE INDEX IF NOT EXISTS idx_versions_screen ON versions(screen_id);
CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id);
`;

export function openDb(file = path.join(DATA_DIR, 'portal.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Additive migrations for databases created by earlier versions. */
function migrate(db) {
  const has = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!has('projects', 'notify_emails')) {
    db.exec(`ALTER TABLE projects ADD COLUMN notify_emails TEXT NOT NULL DEFAULT ''`);
  }
  if (!has('projects', 'team_token')) {
    db.exec(`ALTER TABLE projects ADD COLUMN team_token TEXT`);
  }
  const missing = db.prepare('SELECT id FROM projects WHERE team_token IS NULL').all();
  const setToken = db.prepare('UPDATE projects SET team_token = ? WHERE id = ?');
  for (const { id } of missing) setToken.run(crypto.randomBytes(18).toString('base64url'), id);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_team_token ON projects(team_token)');
  // HTML prototypes: versions can be a static site; comments can be anchored to page elements.
  if (!has('versions', 'kind')) db.exec(`ALTER TABLE versions ADD COLUMN kind TEXT NOT NULL DEFAULT 'pdf'`);
  if (!has('versions', 'site_token')) db.exec('ALTER TABLE versions ADD COLUMN site_token TEXT');
  if (!has('versions', 'entry')) db.exec('ALTER TABLE versions ADD COLUMN entry TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_site_token ON versions(site_token)');
  // A page added later on its own can draw images/other pages from an earlier upload of the same project.
  if (!has('versions', 'asset_base')) db.exec('ALTER TABLE versions ADD COLUMN asset_base TEXT');
  if (!has('comments', 'anchor')) db.exec('ALTER TABLE comments ADD COLUMN anchor TEXT');
  if (!has('comments', 'device')) db.exec('ALTER TABLE comments ADD COLUMN device TEXT');
  if (!has('comments', 'status_changed_at')) {
    db.exec(`ALTER TABLE comments ADD COLUMN status_changed_at TEXT`);
  }
  // Team replies: when written, whether the client must read it, and when the client confirmed reading it.
  if (!has('comments', 'replied_at')) db.exec('ALTER TABLE comments ADD COLUMN replied_at TEXT');
  if (!has('comments', 'reply_important')) db.exec('ALTER TABLE comments ADD COLUMN reply_important INTEGER NOT NULL DEFAULT 0');
  if (!has('comments', 'reply_seen_at')) db.exec('ALTER TABLE comments ADD COLUMN reply_seen_at TEXT');
  if (!has('comments', 'reply_seen_by')) db.exec('ALTER TABLE comments ADD COLUMN reply_seen_by TEXT');
  // The client's answer to a team reply (e.g. a question back to them), and when the team saw it.
  if (!has('comments', 'client_reply')) db.exec(`ALTER TABLE comments ADD COLUMN client_reply TEXT NOT NULL DEFAULT ''`);
  if (!has('comments', 'client_reply_at')) db.exec('ALTER TABLE comments ADD COLUMN client_reply_at TEXT');
  if (!has('comments', 'client_reply_by')) db.exec('ALTER TABLE comments ADD COLUMN client_reply_by TEXT');
  if (!has('comments', 'client_reply_seen_at')) db.exec('ALTER TABLE comments ADD COLUMN client_reply_seen_at TEXT');
  // Uploaded after the client approved (e.g. a change they asked for later), kept for the record.
  if (!has('versions', 'after_approval')) db.exec('ALTER TABLE versions ADD COLUMN after_approval INTEGER NOT NULL DEFAULT 0');
  // Extended support rounds beyond the rounds originally included, with terms the client must accept first.
  if (!has('projects', 'included_rounds')) db.exec('ALTER TABLE projects ADD COLUMN included_rounds INTEGER');
  if (!has('projects', 'extended_terms')) db.exec(`ALTER TABLE projects ADD COLUMN extended_terms TEXT NOT NULL DEFAULT ''`);
  if (!has('projects', 'terms_ack_round')) db.exec('ALTER TABLE projects ADD COLUMN terms_ack_round INTEGER');
  if (!has('projects', 'terms_ack_by')) db.exec('ALTER TABLE projects ADD COLUMN terms_ack_by TEXT');
  if (!has('projects', 'terms_ack_at')) db.exec('ALTER TABLE projects ADD COLUMN terms_ack_at TEXT');
  // AI design review settings: the project's industry and brief, and the agency's own design principles.
  if (!has('projects', 'ai_industry')) db.exec(`ALTER TABLE projects ADD COLUMN ai_industry TEXT NOT NULL DEFAULT ''`);
  if (!has('projects', 'ai_brief')) db.exec(`ALTER TABLE projects ADD COLUMN ai_brief TEXT NOT NULL DEFAULT ''`);
  if (!has('users', 'ai_principles')) db.exec(`ALTER TABLE users ADD COLUMN ai_principles TEXT NOT NULL DEFAULT ''`);
  // Impact dashboard: the agency's time estimates and "before the portal" baseline (JSON).
  if (!has('users', 'impact_settings')) db.exec(`ALTER TABLE users ADD COLUMN impact_settings TEXT NOT NULL DEFAULT '{}'`);
}

/** Run fn inside a transaction. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
