import { mkdirSync } from "node:fs";
import path from "node:path";

// node:sqlite prints a one-time ExperimentalWarning. It is stable enough for
// our needs and avoids a native build step (better-sqlite3), so we silence
// just that warning rather than all of them.
const originalEmit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (msg && msg.includes("SQLite is an experimental feature")) return;
  return (originalEmit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const { DatabaseSync } = await import("node:sqlite");
export type DB = InstanceType<typeof DatabaseSync>;

/**
 * Schema. The unit of memory is an *episode*: one question and the answer it
 * got, stamped with the instant and the user's time zone at that instant.
 * Everything else hangs off episodes:
 *
 *   episodes ─┬─ sources   (every page the answer saw, with retrieval time)
 *             ├─ searches  (every query run, latency, cache hit)
 *             ├─ claims    (atomic, dated facts; versioned via superseded_by)
 *             └─ entity links, collections, facts, watches
 *
 * Claims are bitemporal-lite: `observed_at` is when we learned it (transaction
 * time), `source_date` is when the source says it was true (valid time).
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    asked_at INTEGER NOT NULL,
    answered_at INTEGER,
    tz TEXT NOT NULL,
    local_date TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    summary TEXT NOT NULL DEFAULT '',
    entities TEXT NOT NULL DEFAULT '',
    trace_json TEXT,
    extracted_at INTEGER,
    origin TEXT NOT NULL DEFAULT 'live'
  );
  CREATE INDEX episodes_asked ON episodes(asked_at);
  CREATE INDEX episodes_thread ON episodes(thread_id, seq);

  CREATE VIRTUAL TABLE episodes_fts USING fts5(
    question, answer, summary, entities,
    content='episodes', content_rowid='rowid',
    tokenize='porter unicode61'
  );
  CREATE TRIGGER episodes_ai AFTER INSERT ON episodes BEGIN
    INSERT INTO episodes_fts(rowid, question, answer, summary, entities)
    VALUES (new.rowid, new.question, new.answer, new.summary, new.entities);
  END;
  CREATE TRIGGER episodes_ad AFTER DELETE ON episodes BEGIN
    INSERT INTO episodes_fts(episodes_fts, rowid, question, answer, summary, entities)
    VALUES ('delete', old.rowid, old.question, old.answer, old.summary, old.entities);
  END;
  CREATE TRIGGER episodes_au AFTER UPDATE OF question, answer, summary, entities ON episodes BEGIN
    INSERT INTO episodes_fts(episodes_fts, rowid, question, answer, summary, entities)
    VALUES ('delete', old.rowid, old.question, old.answer, old.summary, old.entities);
    INSERT INTO episodes_fts(rowid, question, answer, summary, entities)
    VALUES (new.rowid, new.question, new.answer, new.summary, new.entities);
  END;

  CREATE TABLE sources (
    id INTEGER PRIMARY KEY,
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    domain TEXT NOT NULL,
    published_at TEXT,
    snippet TEXT NOT NULL DEFAULT '',
    retrieved_at INTEGER NOT NULL,
    cited INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX sources_episode ON sources(episode_id);

  CREATE TABLE searches (
    id INTEGER PRIMARY KEY,
    episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
    query TEXT NOT NULL,
    params_json TEXT NOT NULL,
    provider TEXT NOT NULL,
    lane TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    result_count INTEGER NOT NULL,
    from_cache INTEGER NOT NULL
  );

  CREATE TABLE claims (
    id INTEGER PRIMARY KEY,
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    attribute TEXT NOT NULL,
    value TEXT NOT NULL,
    volatility TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    source_date TEXT,
    source_urls TEXT NOT NULL DEFAULT '[]',
    evidence TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    superseded_by INTEGER
  );
  CREATE INDEX claims_entity ON claims(entity COLLATE NOCASE, attribute COLLATE NOCASE);
  CREATE INDEX claims_episode ON claims(episode_id);

  CREATE TABLE entities (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    kind TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '[]',
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );

  CREATE TABLE episode_entities (
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    entity TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (episode_id, entity)
  );

  CREATE TABLE collections (
    id INTEGER PRIMARY KEY,
    episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    members_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE facts (
    key TEXT PRIMARY KEY COLLATE NOCASE,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    episode_id TEXT REFERENCES episodes(id) ON DELETE SET NULL
  );

  CREATE TABLE watches (
    id INTEGER PRIMARY KEY,
    episode_id TEXT REFERENCES episodes(id) ON DELETE SET NULL,
    description TEXT NOT NULL,
    entities_json TEXT NOT NULL,
    query TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_checked_at INTEGER,
    status TEXT NOT NULL DEFAULT 'active'
  );

  CREATE TABLE nudges (
    id INTEGER PRIMARY KEY,
    watch_id INTEGER REFERENCES watches(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    seen_at INTEGER
  );

  CREATE TABLE search_cache (
    key TEXT PRIMARY KEY,
    response_json TEXT NOT NULL,
    retrieved_at INTEGER NOT NULL
  );
  `,
];

export function openDb(file: string): DB {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)");
  const row = db.prepare("SELECT v FROM schema_version").get() as { v: number } | undefined;
  let v = row?.v ?? 0;
  if (!row) db.prepare("INSERT INTO schema_version (v) VALUES (0)").run();
  while (v < MIGRATIONS.length) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      v++;
      db.prepare("UPDATE schema_version SET v = ?").run(v);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return db;
}
