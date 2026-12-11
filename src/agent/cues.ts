// Lexical cues used by both recall (to weight time windows) and the router
// (to pick effort, prefetch and verification). Deterministic on purpose:
// an LLM planner would add 0.5–2 s before the first useful byte, and these
// decisions are cheap to get right with patterns plus a safe default (the
// model can always search on its own if the router guessed "no search").

export const RECALL_CUE =
  /\b(did i|have i|i asked|i'd asked|asked you|you (said|told|answered|recommended|suggested|mentioned|found|gave)|we (discussed|talked|shortlisted|looked|compared|decided|picked|chose|went over|covered)|earlier|before|last time|previous(ly)?|remember|recall|what did|my (question|questions|last)|shortlist(ed)?|your (answer|recommendation|list))\b/i;

export const VERIFY_CUE =
  /\b(still (correct|true|accurate|valid|right|the case|current|up to date)|is (that|this|it|your answer) still|has (it|that|anything|any of (them|these|those)|any|the price|pricing)\b.*\b(change|changed|moved)|(any|anything) (changes?|new|changed|different)|changed since|since then|out of date|outdated|shipped|launched|released something|what'?s new|any news)\b/i;

export const FRESH_CUE =
  /\b(latest|current(ly)?|today|right now|now|this (week|month|year)|recent(ly)?|news|price[sd]?|pricing|cost[s]?|how much|version|release[sd]?|launch(ed|es)?|update[sd]?|who is|ceo|stock|score|weather|20[2-3]\d|deadline|announce(d|ment)?|still|trending|available|availability|rate[s]?)\b/i;

export const SMALLTALK =
  /^\s*(hi|hey|hello|yo|hiya|thanks|thank you|thx|ok(ay)?|cool|great|nice|got it|perfect|good (morning|afternoon|evening|night)|bye|see you|who are you|what can you do)[\s!.?,]*$/i;

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does doing for from had has have having he her here him his how i if in into is it its " +
    "just me more most my no nor not of off on once only or other our out over own same she should so some such than that the their them then there " +
    "these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours " +
    "ask asked asking question questions answer answered tell told said say about any anything something everything still correct right true today " +
    "now since changed change changes last week weeks month months year years ago yesterday tomorrow earlier before previous previously remember recall " +
    "monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december " +
    "jan feb mar apr jun jul aug sep sept oct nov dec please thanks hey hello also really much many lot get got let know think want need like " +
    "new latest current currently has have shipped big anything news is are"
  ).split(/\s+/),
);

/** Content words of a message, in order, deduplicated. */
export function contentTerms(text: string, max = 10): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().match(/[a-z0-9][a-z0-9.+#'-]*/g) ?? []) {
    const t = raw.replace(/['.-]+$/g, "").replace(/'s$/, "");
    if (t.length < 2 || STOPWORDS.has(t) || /^\d{1,2}(st|nd|rd|th)?$/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** An FTS5 MATCH expression (OR of prefix terms) that cannot be malformed. */
export function ftsQuery(text: string): string {
  return contentTerms(text)
    .map((t) => t.replace(/[^a-z0-9]/g, ""))
    .filter((t) => t.length >= 2)
    .map((t) => `${t}*`)
    .join(" OR ");
}
