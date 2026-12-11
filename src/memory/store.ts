import { randomUUID } from "node:crypto";
import type { DB } from "./db";
import { localDateKey } from "../time/tz";

export type EpisodeStatus = "pending" | "complete" | "error" | "aborted";
export type Volatility = "live" | "volatile" | "slow" | "stable";

export interface ThreadRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
}

export interface EpisodeRow {
  id: string;
  thread_id: string;
  seq: number;
  asked_at: number;
  answered_at: number | null;
  tz: string;
  local_date: string;
  question: string;
  answer: string;
  status: EpisodeStatus;
  summary: string;
  entities: string;
  trace_json: string | null;
  extracted_at: number | null;
  origin: string;
}

export interface SourceRow {
  id: number;
  episode_id: string;
  idx: number;
  url: string;
  title: string;
  domain: string;
  published_at: string | null;
  snippet: string;
  retrieved_at: number;
  cited: number;
}

export interface ClaimRow {
  id: number;
  episode_id: string;
  entity: string;
  attribute: string;
  value: string;
  volatility: Volatility;
  observed_at: number;
  source_date: string | null;
  source_urls: string;
  evidence: string;
  status: "active" | "superseded" | "retracted";
  superseded_by: number | null;
}

export interface CollectionRow {
  id: number;
  episode_id: string | null;
  name: string;
  description: string;
  members_json: string;
  created_at: number;
}

export interface FactRow {
  key: string;
  value: string;
  updated_at: number;
  episode_id: string | null;
}

export interface WatchRow {
  id: number;
  episode_id: string | null;
  description: string;
  entities_json: string;
  query: string;
  created_at: number;
  last_checked_at: number | null;
  status: "active" | "paused";
}

export interface NudgeRow {
  id: number;
  watch_id: number | null;
  title: string;
  body: string;
  sources_json: string;
  created_at: number;
  seen_at: number | null;
}

export interface NewSource {
  idx: number;
  url: string;
  title: string;
  domain: string;
  publishedAt: string | null;
  snippet: string;
  retrievedAt: number;
  cited: boolean;
}

export interface NewClaim {
  episodeId: string;
  entity: string;
  attribute: string;
  value: string;
  volatility: Volatility;
  observedAt: number;
  sourceDate: string | null;
  sourceUrls: string[];
  evidence: string;
}

type Row = Record<string, unknown>;
const as = <T>(r: unknown) => r as T;

/** Thin, synchronous repository over SQLite. All SQL lives here. */
export class Store {
  private entityCache: { name: string; aliases: string[] }[] | null = null;

  constructor(readonly db: DB) {}

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---------------------------------------------------------------- threads

  createThread(title: string, now: number, id: string = randomUUID()): ThreadRow {
    this.db.prepare("INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, title, now, now);
    return { id, title, created_at: now, updated_at: now };
  }

  getThread(id: string): ThreadRow | undefined {
    return as<ThreadRow | undefined>(this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id));
  }

  listThreads(limit = 50): (ThreadRow & { episode_count: number; last_question: string | null })[] {
    return as(
      this.db
        .prepare(
          `SELECT t.*, COUNT(e.id) AS episode_count,
             (SELECT question FROM episodes WHERE thread_id = t.id ORDER BY seq DESC LIMIT 1) AS last_question
           FROM threads t LEFT JOIN episodes e ON e.thread_id = t.id
           GROUP BY t.id ORDER BY t.updated_at DESC LIMIT ?`,
        )
        .all(limit),
    );
  }

  setThreadTitle(id: string, title: string): void {
    this.db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(title, id);
  }

  deleteThread(id: string): void {
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  // --------------------------------------------------------------- episodes

  createEpisode(input: { threadId: string; askedAt: number; tz: string; question: string; origin?: string }): EpisodeRow {
    const id = randomUUID();
    const seqRow = as<{ s: number | null }>(this.db.prepare("SELECT MAX(seq) AS s FROM episodes WHERE thread_id = ?").get(input.threadId));
    const seq = (seqRow.s ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO episodes (id, thread_id, seq, asked_at, tz, local_date, question, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.threadId, seq, input.askedAt, input.tz, localDateKey(input.askedAt, input.tz), input.question, input.origin ?? "live");
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(input.askedAt, input.threadId);
    return this.getEpisode(id)!;
  }

  completeEpisode(id: string, r: { answer: string; status: EpisodeStatus; answeredAt: number; trace?: unknown }): void {
    this.db
      .prepare("UPDATE episodes SET answer = ?, status = ?, answered_at = ?, trace_json = ? WHERE id = ?")
      .run(r.answer, r.status, r.answeredAt, r.trace === undefined ? null : JSON.stringify(r.trace), id);
  }

  getEpisode(id: string): EpisodeRow | undefined {
    return as<EpisodeRow | undefined>(this.db.prepare("SELECT * FROM episodes WHERE id = ?").get(id));
  }

  threadEpisodes(threadId: string, limit = 50): EpisodeRow[] {
    return as<EpisodeRow[]>(
      this.db
        .prepare("SELECT * FROM (SELECT * FROM episodes WHERE thread_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC")
        .all(threadId, limit),
    );
  }

  episodesBetween(start: number, end: number, limit = 20): EpisodeRow[] {
    return as<EpisodeRow[]>(
      this.db.prepare("SELECT * FROM episodes WHERE asked_at >= ? AND asked_at < ? ORDER BY asked_at ASC LIMIT ?").all(start, end, limit),
    );
  }

  nearestEpisodes(start: number, end: number): { before?: EpisodeRow; after?: EpisodeRow } {
    const before = as<EpisodeRow | undefined>(
      this.db.prepare("SELECT * FROM episodes WHERE asked_at < ? ORDER BY asked_at DESC LIMIT 1").get(start),
    );
    const after = as<EpisodeRow | undefined>(
      this.db.prepare("SELECT * FROM episodes WHERE asked_at >= ? ORDER BY asked_at ASC LIMIT 1").get(end),
    );
    return { before, after };
  }

  /** BM25 full-text search over question, answer, summary and entity names. */
  searchEpisodes(match: string, limit = 10): { episode: EpisodeRow; rank: number }[] {
    if (!match) return [];
    try {
      const rows = as<(EpisodeRow & { rank: number })[]>(
        this.db
          .prepare(
            `SELECT e.*, bm25(episodes_fts, 1.0, 0.6, 1.4, 2.0) AS rank
             FROM episodes_fts JOIN episodes e ON e.rowid = episodes_fts.rowid
             WHERE episodes_fts MATCH ? ORDER BY rank LIMIT ?`,
          )
          .all(match, limit),
      );
      return rows.map(({ rank, ...episode }) => ({ episode: episode as EpisodeRow, rank }));
    } catch {
      return []; // malformed MATCH expression: recall degrades, never fails the turn
    }
  }

  coverage(): { first: number | null; count: number } {
    const r = as<{ first: number | null; count: number }>(
      this.db.prepare("SELECT MIN(asked_at) AS first, COUNT(*) AS count FROM episodes WHERE status != 'pending'").get(),
    );
    return { first: r.first, count: r.count };
  }

  timeline(limit = 300): EpisodeRow[] {
    return as<EpisodeRow[]>(
      this.db.prepare("SELECT * FROM episodes ORDER BY asked_at DESC LIMIT ?").all(limit),
    );
  }

  /** "Forget this": removes the episode and everything derived from it. */
  deleteEpisode(id: string): void {
    this.tx(() => {
      const ep = this.getEpisode(id);
      // Forget means forget: watches created from this answer go too (their
      // nudges cascade). Facts the user stated stay, and are deleted separately.
      this.db.prepare("DELETE FROM watches WHERE episode_id = ?").run(id);
      this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id);
      if (ep) {
        const left = as<{ n: number }>(this.db.prepare("SELECT COUNT(*) AS n FROM episodes WHERE thread_id = ?").get(ep.thread_id));
        if (left.n === 0) this.deleteThread(ep.thread_id);
      }
    });
    this.entityCache = null;
  }

  pendingExtraction(): EpisodeRow[] {
    return as<EpisodeRow[]>(
      this.db.prepare("SELECT * FROM episodes WHERE status = 'complete' AND extracted_at IS NULL ORDER BY asked_at ASC").all(),
    );
  }

  setExtracted(id: string, summary: string, entities: string[], now: number): void {
    this.db.prepare("UPDATE episodes SET summary = ?, entities = ?, extracted_at = ? WHERE id = ?").run(summary, entities.join(", "), now, id);
  }

  // ---------------------------------------------------------------- sources

  saveSources(episodeId: string, sources: NewSource[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO sources (episode_id, idx, url, title, domain, published_at, snippet, retrieved_at, cited)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.tx(() => {
      for (const s of sources) {
        stmt.run(episodeId, s.idx, s.url, s.title, s.domain, s.publishedAt, s.snippet.slice(0, 4000), s.retrievedAt, s.cited ? 1 : 0);
      }
    });
  }

  sourcesFor(episodeId: string): SourceRow[] {
    return as<SourceRow[]>(this.db.prepare("SELECT * FROM sources WHERE episode_id = ? ORDER BY idx").all(episodeId));
  }

  logSearch(s: {
    episodeId: string | null;
    query: string;
    params: unknown;
    provider: string;
    lane: string;
    startedAt: number;
    latencyMs: number;
    resultCount: number;
    fromCache: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO searches (episode_id, query, params_json, provider, lane, started_at, latency_ms, result_count, from_cache)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.episodeId, s.query, JSON.stringify(s.params), s.provider, s.lane, s.startedAt, s.latencyMs, s.resultCount, s.fromCache ? 1 : 0);
  }

  searchesFor(episodeId: string): Row[] {
    return as<Row[]>(this.db.prepare("SELECT * FROM searches WHERE episode_id = ? ORDER BY id").all(episodeId));
  }

  // ----------------------------------------------------------------- claims

  /**
   * Insert a claim and supersede the previous active claim for the same
   * (entity, attribute). Returns the previous claim so callers can tell a
   * confirmation from a change.
   */
  insertClaim(c: NewClaim): { id: number; previous?: ClaimRow } {
    return this.tx(() => {
      const previous = as<ClaimRow | undefined>(
        this.db
          .prepare(
            `SELECT * FROM claims WHERE entity = ? COLLATE NOCASE AND attribute = ? COLLATE NOCASE AND status = 'active'
             ORDER BY observed_at DESC LIMIT 1`,
          )
          .get(c.entity, c.attribute),
      );
      const res = this.db
        .prepare(
          `INSERT INTO claims (episode_id, entity, attribute, value, volatility, observed_at, source_date, source_urls, evidence)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(c.episodeId, c.entity, c.attribute, c.value, c.volatility, c.observedAt, c.sourceDate, JSON.stringify(c.sourceUrls), c.evidence.slice(0, 1000));
      const id = Number(res.lastInsertRowid);
      if (previous && previous.observed_at <= c.observedAt) {
        this.db.prepare("UPDATE claims SET status = 'superseded', superseded_by = ? WHERE id = ?").run(id, previous.id);
      }
      return { id, previous };
    });
  }

  claimsForEpisode(episodeId: string): ClaimRow[] {
    return as<ClaimRow[]>(this.db.prepare("SELECT * FROM claims WHERE episode_id = ? ORDER BY id").all(episodeId));
  }

  activeClaimsForEntity(entity: string, limit = 12): ClaimRow[] {
    return as<ClaimRow[]>(
      this.db
        .prepare("SELECT * FROM claims WHERE entity = ? COLLATE NOCASE AND status = 'active' ORDER BY observed_at DESC LIMIT ?")
        .all(entity, limit),
    );
  }

  claimHistory(entity: string, attribute: string): ClaimRow[] {
    return as<ClaimRow[]>(
      this.db
        .prepare("SELECT * FROM claims WHERE entity = ? COLLATE NOCASE AND attribute = ? COLLATE NOCASE ORDER BY observed_at ASC")
        .all(entity, attribute),
    );
  }

  /** Existing attribute vocabulary per entity, shown to the extractor so it reuses keys. */
  attributesFor(entities: string[]): { entity: string; attribute: string }[] {
    if (!entities.length) return [];
    const ph = entities.map(() => "?").join(",");
    return as(
      this.db
        .prepare(`SELECT DISTINCT entity, attribute FROM claims WHERE entity COLLATE NOCASE IN (${ph}) LIMIT 80`)
        .all(...entities),
    );
  }

  // --------------------------------------------------------------- entities

  upsertEntity(name: string, kind: string, aliases: string[], now: number): void {
    const existing = as<{ aliases: string } | undefined>(this.db.prepare("SELECT aliases FROM entities WHERE name = ?").get(name));
    if (existing) {
      const merged = Array.from(new Set([...(JSON.parse(existing.aliases) as string[]), ...aliases]));
      this.db.prepare("UPDATE entities SET aliases = ?, last_seen = ? WHERE name = ?").run(JSON.stringify(merged), now, name);
    } else {
      this.db
        .prepare("INSERT INTO entities (name, kind, aliases, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)")
        .run(name, kind, JSON.stringify(aliases), now, now);
    }
    this.entityCache = null;
  }

  linkEntity(episodeId: string, entity: string): void {
    this.db.prepare("INSERT OR IGNORE INTO episode_entities (episode_id, entity) VALUES (?, ?)").run(episodeId, entity);
  }

  allEntities(): { name: string; aliases: string[] }[] {
    if (!this.entityCache) {
      const rows = as<{ name: string; aliases: string }[]>(this.db.prepare("SELECT name, aliases FROM entities").all());
      this.entityCache = rows.map((r) => ({ name: r.name, aliases: JSON.parse(r.aliases) as string[] }));
    }
    return this.entityCache;
  }

  episodesForEntities(entities: string[], limit = 8): EpisodeRow[] {
    if (!entities.length) return [];
    const ph = entities.map(() => "?").join(",");
    return as<EpisodeRow[]>(
      this.db
        .prepare(
          `SELECT e.* FROM episodes e JOIN episode_entities x ON x.episode_id = e.id
           WHERE x.entity COLLATE NOCASE IN (${ph})
           GROUP BY e.id ORDER BY COUNT(*) DESC, e.asked_at DESC LIMIT ?`,
        )
        .all(...entities, limit),
    );
  }

  // ------------------------------------------------------------ collections

  addCollection(c: { episodeId: string; name: string; description: string; members: string[]; createdAt: number }): void {
    this.db
      .prepare("INSERT INTO collections (episode_id, name, description, members_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(c.episodeId, c.name, c.description, JSON.stringify(c.members), c.createdAt);
  }

  collectionsBetween(start: number, end: number): CollectionRow[] {
    return as<CollectionRow[]>(
      this.db.prepare("SELECT * FROM collections WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC").all(start, end),
    );
  }

  recentCollections(limit = 10): CollectionRow[] {
    return as<CollectionRow[]>(this.db.prepare("SELECT * FROM collections ORDER BY created_at DESC LIMIT ?").all(limit));
  }

  collectionsForEpisodes(ids: string[]): CollectionRow[] {
    if (!ids.length) return [];
    const ph = ids.map(() => "?").join(",");
    return as<CollectionRow[]>(this.db.prepare(`SELECT * FROM collections WHERE episode_id IN (${ph})`).all(...ids));
  }

  // ------------------------------------------------------------------ facts

  upsertFact(key: string, value: string, now: number, episodeId: string | null): void {
    this.db
      .prepare(
        `INSERT INTO facts (key, value, updated_at, episode_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, episode_id = excluded.episode_id`,
      )
      .run(key, value, now, episodeId);
  }

  listFacts(): FactRow[] {
    return as<FactRow[]>(this.db.prepare("SELECT * FROM facts ORDER BY updated_at DESC LIMIT 40").all());
  }

  deleteFact(key: string): void {
    this.db.prepare("DELETE FROM facts WHERE key = ?").run(key);
  }

  // ---------------------------------------------------------------- watches

  createWatch(w: { episodeId: string | null; description: string; entities: string[]; query: string; now: number }): WatchRow {
    const res = this.db
      .prepare("INSERT INTO watches (episode_id, description, entities_json, query, created_at, last_checked_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(w.episodeId, w.description, JSON.stringify(w.entities), w.query, w.now, w.now);
    return this.getWatch(Number(res.lastInsertRowid))!;
  }

  getWatch(id: number): WatchRow | undefined {
    return as<WatchRow | undefined>(this.db.prepare("SELECT * FROM watches WHERE id = ?").get(id));
  }

  listWatches(): WatchRow[] {
    return as<WatchRow[]>(this.db.prepare("SELECT * FROM watches ORDER BY created_at DESC").all());
  }

  dueWatches(olderThan: number): WatchRow[] {
    return as<WatchRow[]>(
      this.db
        .prepare("SELECT * FROM watches WHERE status = 'active' AND (last_checked_at IS NULL OR last_checked_at < ?) ORDER BY last_checked_at ASC")
        .all(olderThan),
    );
  }

  markWatchChecked(id: number, now: number): void {
    this.db.prepare("UPDATE watches SET last_checked_at = ? WHERE id = ?").run(now, id);
  }

  deleteWatch(id: number): void {
    this.db.prepare("DELETE FROM watches WHERE id = ?").run(id);
  }

  // ----------------------------------------------------------------- nudges

  createNudge(n: { watchId: number | null; title: string; body: string; sources: { url: string; title: string }[]; now: number }): NudgeRow {
    const res = this.db
      .prepare("INSERT INTO nudges (watch_id, title, body, sources_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(n.watchId, n.title, n.body, JSON.stringify(n.sources), n.now);
    return as<NudgeRow>(this.db.prepare("SELECT * FROM nudges WHERE id = ?").get(Number(res.lastInsertRowid)));
  }

  listNudges(limit = 30): NudgeRow[] {
    return as<NudgeRow[]>(this.db.prepare("SELECT * FROM nudges ORDER BY created_at DESC LIMIT ?").all(limit));
  }

  unseenNudges(): NudgeRow[] {
    return as<NudgeRow[]>(this.db.prepare("SELECT * FROM nudges WHERE seen_at IS NULL ORDER BY created_at DESC").all());
  }

  markNudgeSeen(id: number, now: number): void {
    this.db.prepare("UPDATE nudges SET seen_at = ? WHERE id = ?").run(now, id);
  }

  // ----------------------------------------------------------- search cache

  cacheGet(key: string, maxAgeMs: number, now: number): { response: unknown; retrievedAt: number } | undefined {
    const r = as<{ response_json: string; retrieved_at: number } | undefined>(
      this.db.prepare("SELECT response_json, retrieved_at FROM search_cache WHERE key = ?").get(key),
    );
    if (!r || now - r.retrieved_at > maxAgeMs) return undefined;
    return { response: JSON.parse(r.response_json), retrievedAt: r.retrieved_at };
  }

  cachePut(key: string, response: unknown, now: number): void {
    this.db
      .prepare(
        `INSERT INTO search_cache (key, response_json, retrieved_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET response_json = excluded.response_json, retrieved_at = excluded.retrieved_at`,
      )
      .run(key, JSON.stringify(response), now);
  }

  pruneCache(olderThan: number): void {
    this.db.prepare("DELETE FROM search_cache WHERE retrieved_at < ?").run(olderThan);
  }

  // ------------------------------------------------------------------ stats

  stats(): Record<string, number> {
    const n = (sql: string) => (as<{ n: number }>(this.db.prepare(sql).get())).n;
    return {
      episodes: n("SELECT COUNT(*) AS n FROM episodes"),
      claims: n("SELECT COUNT(*) AS n FROM claims"),
      activeClaims: n("SELECT COUNT(*) AS n FROM claims WHERE status = 'active'"),
      entities: n("SELECT COUNT(*) AS n FROM entities"),
      sources: n("SELECT COUNT(*) AS n FROM sources"),
      searches: n("SELECT COUNT(*) AS n FROM searches"),
      watches: n("SELECT COUNT(*) AS n FROM watches"),
    };
  }
}
