import { normalizeUrl } from "../search/service";
import type { SearchOutcome } from "../search/types";
import { formatDayTime } from "../time/tz";

export interface TurnSource {
  idx: number;
  url: string;
  title: string;
  domain: string;
  publishedAt: string | null;
  snippet: string;
  retrievedAt: number;
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * One numbering for every page the turn has seen: prefetched results,
 * model-issued searches and verification evidence all share it, so the
 * model cites [n] and the UI resolves [n] to exactly one URL.
 */
export class SourceRegistry {
  private byUrl = new Map<string, TurnSource>();
  private list: TurnSource[] = [];

  add(s: Omit<TurnSource, "idx" | "domain">): TurnSource {
    const key = normalizeUrl(s.url);
    const existing = this.byUrl.get(key);
    if (existing) {
      // Keep the longer extract; a later search may have returned a better chunk.
      if (s.snippet.length > existing.snippet.length) existing.snippet = s.snippet;
      return existing;
    }
    const src: TurnSource = { ...s, idx: this.list.length + 1, domain: domainOf(s.url) };
    this.byUrl.set(key, src);
    this.list.push(src);
    return src;
  }

  addOutcome(o: SearchOutcome): TurnSource[] {
    return o.hits.map((h) =>
      this.add({ url: h.url, title: h.title, publishedAt: h.publishedAt, snippet: h.snippet, retrievedAt: o.retrievedAt }),
    );
  }

  get(idx: number): TurnSource | undefined {
    return this.list[idx - 1];
  }

  byUrlLookup(url: string): TurnSource | undefined {
    return this.byUrl.get(normalizeUrl(url));
  }

  all(): TurnSource[] {
    return [...this.list];
  }

  /** Indices cited as [n] / [n, m] in a text. */
  static citedIn(text: string): Set<number> {
    const out = new Set<number>();
    for (const m of text.matchAll(/\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g)) {
      for (const part of m[1]!.split(/\s*,\s*/)) {
        const range = part.split(/\s*[–-]\s*/).map(Number);
        if (range.length === 2 && range[0]! <= range[1]! && range[1]! - range[0]! < 20) {
          for (let i = range[0]!; i <= range[1]!; i++) out.add(i);
        } else if (!Number.isNaN(range[0])) out.add(range[0]!);
      }
    }
    return out;
  }
}

/** How search results are shown to the model. Dates up front: they decide trust. */
export function formatOutcomeForModel(o: SearchOutcome, sources: TurnSource[], tz: string): string {
  const head = `Results for "${o.request.query}"${o.request.since ? ` (published since ${o.request.since})` : o.request.recency && o.request.recency !== "any" ? ` (past ${o.request.recency})` : ""} — retrieved ${formatDayTime(o.retrievedAt, tz)}${o.fromCache ? " (cached)" : ""}`;
  if (o.error) return `${head}\nSearch failed: ${o.error}. Try a different query or answer from what you have, flagging the gap.`;
  if (!sources.length) return `${head}\nNo results. Try broader or differently-worded terms.`;
  const body = sources
    .map((s) => `[${s.idx}] ${s.title} — ${s.domain}${s.publishedAt ? ` · published ${s.publishedAt}` : " · publish date unknown"}\n${s.snippet}`)
    .join("\n\n");
  return `${head}\n\n${body}`;
}
