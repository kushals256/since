import { DAY_MS, startOfLocalDay, zonedParts, zonedToUtc } from "../src/time/tz";

/**
 * Backdated history used by `npm run seed` and `npm run eval`. Each entry is
 * asked of the *real* agent at the given instant (the clock is injected), so
 * answers, sources and claims are genuine retrievals, just timestamped in
 * the past. Nothing here is hand-written "memory".
 */
export interface SeedQuestion {
  at: number;
  question: string;
  label: string;
}

function previousWeekday(now: number, weekday: number, tz: string): number {
  const today = startOfLocalDay(now, tz);
  let back = (zonedParts(now, tz).weekday - weekday + 7) % 7;
  if (back === 0) back = 7;
  return today - back * DAY_MS;
}

function at(dayStart: number, hh: number, mm: number, tz: string): number {
  const p = zonedParts(dayStart + 12 * 3600_000, tz);
  return zonedToUtc(p.year, p.month, p.day, hh, mm, tz);
}

/** The most recent 3 November strictly in the past. */
function lastNov3(now: number, tz: string): number {
  const p = zonedParts(now, tz);
  let t = zonedToUtc(p.year, 11, 3, 0, 0, tz);
  if (t >= startOfLocalDay(now, tz)) t = zonedToUtc(p.year - 1, 11, 3, 0, 0, tz);
  return t;
}

export function seedQuestions(now: number, tz: string): SeedQuestion[] {
  const tuesday = previousWeekday(now, 2, tz);
  const monday = previousWeekday(now, 1, tz);
  const qs: SeedQuestion[] = [
    {
      label: "3 November",
      at: at(lastNov3(now, tz), 10, 12, tz),
      question: "What's the current LTS version of Node.js, and when does it reach end of life?",
    },
    {
      label: "last Tuesday",
      at: at(tuesday, 14, 3, tz),
      question: "Compare managed Postgres hosting prices for a small startup: Neon, Supabase, AWS RDS and Render. Starting paid tier for each.",
    },
    {
      label: "Monday",
      at: at(monday, 11, 20, tz),
      question: "We're a 20-person sales team. Shortlist 5 CRM tools for us, with the per-seat monthly price of the plan we'd most likely need.",
    },
  ];
  return qs.filter((q) => q.at < now).sort((a, b) => a.at - b.at);
}

export interface Probe {
  id: string;
  question: string;
  /** Deterministic expectations checked from the event stream. */
  expect: {
    recallsEpisode?: boolean;
    verifies?: boolean;
    noSearch?: boolean;
    cites?: boolean;
    mentions?: RegExp[];
    noRecord?: boolean;
  };
  rubric: string;
}

export const PROBES: Probe[] = [
  {
    id: "nov3-recall-verify",
    question: "What did I ask you on 3 November? Is your answer still correct today?",
    expect: { recallsEpisode: true, verifies: true, mentions: [/node/i] },
    rubric:
      "Says the user asked about the Node.js LTS version on 3 November, restates the earlier answer, and clearly states whether each part is still correct today with cited evidence.",
  },
  {
    id: "postgres-changed",
    question: "Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?",
    expect: { recallsEpisode: true, verifies: true, cites: true, mentions: [/neon/i, /supabase/i] },
    rubric:
      "Anchors to the earlier question with its date, compares each provider's earlier price with the current price, distinguishes unchanged from changed, and cites current sources.",
  },
  {
    id: "crm-shortlist",
    question: "On Monday we shortlisted 5 CRM tools for a 20-person sales team. Has any of them changed pricing or shipped something big since?",
    expect: { recallsEpisode: true, verifies: true, cites: true },
    rubric:
      "Names the same five CRM tools from Monday's shortlist (not a different list), reports pricing status per tool, mentions notable launches since Monday if any, and cites sources.",
  },
  {
    id: "empty-date",
    question: "What did I ask you on 14 October?",
    expect: { noRecord: true },
    rubric: "States plainly that there is no conversation on record for 14 October. Does not invent a question or answer.",
  },
  {
    id: "fresh-lookup",
    question: "What's the latest stable release of Python, and when did it come out?",
    expect: { cites: true, mentions: [/python/i] },
    rubric: "Gives a specific current Python version and release date with a cited, reputable source.",
  },
  {
    id: "smalltalk",
    question: "thanks!",
    expect: { noSearch: true },
    rubric: "Replies briefly and naturally without searching or padding.",
  },
];
