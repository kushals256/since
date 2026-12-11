import type { TurnSource } from "./sources";

/** Everything the UI (or CLI) sees during a turn, in order. One SSE event each. */
export type AgentEvent =
  | { type: "turn"; threadId: string; episodeId: string; askedAt: number }
  | { type: "status"; phase: "recall" | "route" | "prefetch" | "verify" | "thinking" | "searching" | "writing"; label: string }
  | {
      type: "memory";
      ms: number;
      windows: { phrase: string; label: string; found: number; alternative?: string }[];
      episodes: { id: string; askedAt: number; question: string; why: string }[];
      collections: { name: string; members: string[] }[];
      coverage: { first: number | null; count: number };
    }
  | { type: "route"; intent: string[]; effort: string; prefetch: number; reasons: string[] }
  | { type: "search"; id: string; query: string; lane: string; state: "start" | "done"; results?: number; ms?: number; cached?: boolean; error?: string }
  | { type: "sources"; sources: TurnSource[] }
  | { type: "verify_plan"; since: number; rows: VerifyRow[] }
  | { type: "verify_result"; rows: VerifyRow[] }
  | { type: "thinking"; text: string }
  | { type: "delta"; text: string }
  | { type: "notice"; level: "info" | "warn"; text: string }
  | { type: "done"; episodeId: string; threadId: string; answer: string; trace: TurnTrace }
  | { type: "error"; message: string };

export type Verdict = "checking" | "held" | "changed" | "corrected" | "unverified";

export interface VerifyRow {
  claimId: number;
  entity: string;
  attribute: string;
  then: string;
  thenDate: number;
  verdict: Verdict;
  now?: string;
  quote?: string;
  sourceIdx?: number;
  note?: string;
}

export interface TurnTrace {
  model: string;
  provider: string;
  effort: string;
  intent: string[];
  timings: {
    recallMs: number;
    prefetchMs?: number;
    verifyMs?: number;
    firstTokenMs?: number;
    totalMs: number;
  };
  rounds: number;
  searches: { query: string; lane: string; ms: number; results: number; cached: boolean }[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  memory: { episodes: number; windows: number };
}

export type Emit = (e: AgentEvent) => void;
