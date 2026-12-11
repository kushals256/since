import type { Recency, SearchHit, SearchProvider, SearchRequest } from "./types";

const TIMEOUT_MS = 12_000;

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).hostname} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function sinceFromRecency(r: Recency | undefined, now = Date.now()): string | undefined {
  const days = { day: 1, week: 7, month: 31, year: 366, any: 0 }[r ?? "any"];
  if (!days) return undefined;
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

function clean(s: string | null | undefined, max: number): string {
  return (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// ------------------------------------------------------------------ Tavily

interface TavilyResponse {
  results?: { url: string; title: string; content: string; score?: number; published_date?: string | null; raw_content?: string | null }[];
}

export class TavilyProvider implements SearchProvider {
  readonly name = "tavily";
  constructor(private key: string) {}

  async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchHit[]> {
    const deep = req.depth === "deep";
    const body: Record<string, unknown> = {
      query: req.query,
      search_depth: deep ? "advanced" : "basic",
      chunks_per_source: deep ? 3 : 2,
      max_results: req.maxResults ?? (deep ? 8 : 6),
      topic: req.kind === "news" ? "news" : "general",
      include_published_date: true,
    };
    if (req.since) body.start_date = req.since;
    else if (req.recency && req.recency !== "any") body.time_range = req.recency;
    const data = (await postJson("https://api.tavily.com/search", { authorization: `Bearer ${this.key}` }, body, signal)) as TavilyResponse;
    return (data.results ?? []).map((r) => ({
      url: r.url,
      title: clean(r.title, 200),
      snippet: clean(r.content, deep ? 2400 : 1200),
      publishedAt: r.published_date ? new Date(r.published_date).toISOString().slice(0, 10) : null,
      score: r.score,
    }));
  }
}

// --------------------------------------------------------------------- Exa

interface ExaResponse {
  results?: { url: string; title: string | null; publishedDate?: string | null; text?: string; highlights?: string[] }[];
}

export class ExaProvider implements SearchProvider {
  readonly name = "exa";
  constructor(private key: string) {}

  async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchHit[]> {
    const deep = req.depth === "deep";
    const since = req.since ?? sinceFromRecency(req.recency);
    const body: Record<string, unknown> = {
      query: req.query,
      type: "auto",
      numResults: req.maxResults ?? (deep ? 8 : 6),
      contents: { highlights: { maxCharacters: deep ? 2000 : 1000 }, text: { maxCharacters: deep ? 2400 : 1000 } },
    };
    if (since) body.startPublishedDate = `${since}T00:00:00.000Z`;
    if (req.kind === "news") body.category = "news";
    const data = (await postJson("https://api.exa.ai/search", { "x-api-key": this.key }, body, signal)) as ExaResponse;
    return (data.results ?? []).map((r) => ({
      url: r.url,
      title: clean(r.title, 200) || r.url,
      snippet: clean(r.highlights?.length ? r.highlights.join(" … ") : r.text, deep ? 2400 : 1200),
      publishedAt: r.publishedDate ? r.publishedDate.slice(0, 10) : null,
    }));
  }
}

// ------------------------------------------------------------------- Brave

interface BraveRow {
  url: string;
  title: string;
  description?: string;
  page_age?: string;
  extra_snippets?: string[];
}
interface BraveResponse {
  web?: { results?: BraveRow[] };
  results?: BraveRow[]; // news endpoint
}

export class BraveProvider implements SearchProvider {
  readonly name = "brave";
  constructor(private key: string) {}

  async search(req: SearchRequest, signal?: AbortSignal): Promise<SearchHit[]> {
    const params = new URLSearchParams({ q: req.query, count: String(req.maxResults ?? 8), extra_snippets: "true" });
    if (req.since) params.set("freshness", `${req.since}to${new Date().toISOString().slice(0, 10)}`);
    else if (req.recency && req.recency !== "any") params.set("freshness", { day: "pd", week: "pw", month: "pm", year: "py" }[req.recency]);
    const endpoint = req.kind === "news" ? "news" : "web";
    const res = await fetch(`https://api.search.brave.com/res/v1/${endpoint}/search?${params}`, {
      headers: { accept: "application/json", "x-subscription-token": this.key },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`brave ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as BraveResponse;
    const rows = endpoint === "news" ? (data.results ?? []) : (data.web?.results ?? []);
    return rows.map((r) => ({
      url: r.url,
      title: clean(r.title, 200),
      snippet: clean([r.description, ...(r.extra_snippets ?? [])].filter(Boolean).join(" … "), 1400),
      publishedAt: r.page_age ? r.page_age.slice(0, 10) : null,
    }));
  }
}
