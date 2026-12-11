export type Recency = "any" | "day" | "week" | "month" | "year";

export interface SearchRequest {
  query: string;
  /** Only results published within this window. */
  recency?: Recency;
  /** Only results published on/after this date (YYYY-MM-DD). Overrides recency. */
  since?: string;
  /** "news" biases to dated articles: launches, announcements, price changes. */
  kind?: "general" | "news";
  /** "deep" spends more on relevance and longer extracts. */
  depth?: "fast" | "deep";
  maxResults?: number;
}

export interface SearchHit {
  url: string;
  title: string;
  snippet: string;
  publishedAt: string | null;
  score?: number;
}

export interface SearchProvider {
  readonly name: string;
  search(req: SearchRequest, signal?: AbortSignal): Promise<SearchHit[]>;
}

export interface SearchOutcome {
  request: SearchRequest;
  hits: SearchHit[];
  provider: string;
  retrievedAt: number;
  latencyMs: number;
  fromCache: boolean;
  error?: string;
}
