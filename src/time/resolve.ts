import * as chrono from "chrono-node";
import {
  DAY_MS,
  addLocalDays,
  formatDay,
  startOfLocalDay,
  startOfLocalMonth,
  startOfLocalWeek,
  zonedParts,
  zonedToUtc,
} from "./tz";

/**
 * Deterministic resolution of the time expressions people use when talking
 * about the past ("last Tuesday", "on Monday", "3 November", "two weeks ago",
 * "since yesterday") into concrete [start, end) windows in the user's zone.
 *
 * Why not let the model do it: date arithmetic is exactly what LLMs get
 * subtly wrong, it would cost a round-trip before memory can be fetched, and
 * a resolver can be unit-tested. The model receives the resolved windows as
 * facts ("last Tuesday" → Tue 8 Dec 2026) and never does the arithmetic.
 *
 * Ambiguity is explicit: "last Tuesday" said on a Friday could mean three days
 * ago or ten. We pick the nearest past one and attach the other as
 * `alternative`; recall tries the alternative if the primary window is empty.
 */

export type WindowKind = "day" | "week" | "month" | "year" | "range" | "since";

export interface TimeWindow {
  phrase: string;
  start: number; // inclusive, UTC ms
  end: number; // exclusive, UTC ms
  kind: WindowKind;
  label: string;
  alternative?: TimeWindow;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3, weds: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};
// Short forms that are also ordinary English words are only accepted with a
// modifier ("last sat" is fine, a bare "sat" is a verb).
const AMBIGUOUS_SHORT = new Set(["sun", "sat", "wed", "mon"]);

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, couple: 2, "a couple of": 2, "a few": 3, few: 3, several: 3,
};

interface Span {
  start: number;
  end: number;
}

function overlaps(spans: Span[], s: Span): boolean {
  return spans.some((x) => s.start < x.end && x.start < s.end);
}

function dayWindow(phrase: string, dayStart: number, tz: string): TimeWindow {
  return { phrase, start: dayStart, end: addLocalDays(dayStart, 1, tz), kind: "day", label: formatDay(dayStart, tz) };
}

function weekWindow(phrase: string, weekStart: number, tz: string, endOverride?: number): TimeWindow {
  const end = endOverride ?? addLocalDays(weekStart, 7, tz);
  const lastDay = addLocalDays(end, -1, tz);
  return {
    phrase,
    start: weekStart,
    end,
    kind: "week",
    label: `${formatDay(weekStart, tz)} – ${formatDay(Math.max(weekStart, lastDay), tz)}`,
  };
}

function monthLabel(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, month: "long", year: "numeric" }).format(new Date(ms));
}

function monthWindow(phrase: string, monthStart: number, tz: string, endOverride?: number): TimeWindow {
  const p = zonedParts(monthStart, tz);
  const end = endOverride ?? zonedToUtc(p.year, p.month + 1, 1, 0, 0, tz);
  return { phrase, start: monthStart, end, kind: "month", label: monthLabel(monthStart, tz) };
}

/** Most recent occurrence of `weekday` strictly before today. */
function previousWeekday(nowMs: number, weekday: number, tz: string): number {
  const today = startOfLocalDay(nowMs, tz);
  const todayDow = zonedParts(nowMs, tz).weekday;
  let back = (todayDow - weekday + 7) % 7;
  if (back === 0) back = 7;
  return addLocalDays(today, -back, tz);
}

function parseCount(word: string): number | null {
  const w = word.toLowerCase().trim();
  if (/^\d+$/.test(w)) return Number(w);
  return NUMBER_WORDS[w] ?? null;
}

export function resolveTimeReferences(text: string, nowMs: number, tz: string): TimeWindow[] {
  const found: { span: Span; window: TimeWindow }[] = [];
  const taken: Span[] = [];
  const today = startOfLocalDay(nowMs, tz);

  const take = (m: RegExpExecArray, window: TimeWindow) => {
    const span = { start: m.index, end: m.index + m[0].length };
    if (overlaps(taken, span)) return;
    taken.push(span);
    found.push({ span, window });
  };

  const run = (re: RegExp, fn: (m: RegExpExecArray) => TimeWindow | null) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const w = fn(m);
      if (w) take(m, w);
    }
  };

  // --- Rule layer: the relative expressions chrono handles loosely --------

  run(/\b(?:the\s+)?day\s+before\s+yesterday\b/gi, (m) => dayWindow(m[0], addLocalDays(today, -2, tz), tz));
  run(/\byesterday\b/gi, (m) => dayWindow(m[0], addLocalDays(today, -1, tz), tz));
  run(/\b(?:earlier\s+today|today|this\s+(?:morning|afternoon|evening)|tonight)\b/gi, (m) => dayWindow(m[0], today, tz));

  run(/\b(last|previous|this|past)\s+week\b/gi, (m) => {
    const mod = m[1]!.toLowerCase();
    const thisWeek = startOfLocalWeek(nowMs, tz);
    if (mod === "this") return weekWindow(m[0], thisWeek, tz, nowMs + 1);
    if (mod === "past") return { phrase: m[0], start: today - 7 * DAY_MS, end: nowMs + 1, kind: "range", label: `${formatDay(addLocalDays(today, -7, tz), tz)} – today` };
    return weekWindow(m[0], addLocalDays(thisWeek, -7, tz), tz);
  });

  run(/\b(?:(earlier|later)\s+)?(last|previous|this|past)\s+month\b/gi, (m) => {
    const mod = m[2]!.toLowerCase();
    const thisMonth = startOfLocalMonth(nowMs, tz);
    if (mod === "this") return monthWindow(m[0], thisMonth, tz, nowMs + 1);
    if (mod === "past") return { phrase: m[0], start: addLocalDays(today, -30, tz), end: nowMs + 1, kind: "range", label: `${formatDay(addLocalDays(today, -30, tz), tz)} – today` };
    const p = zonedParts(thisMonth, tz);
    return monthWindow(m[0], zonedToUtc(p.year, p.month - 1, 1, 0, 0, tz), tz);
  });

  run(/\b(last|this)\s+year\b/gi, (m) => {
    const p = zonedParts(nowMs, tz);
    const y = m[1]!.toLowerCase() === "this" ? p.year : p.year - 1;
    const start = zonedToUtc(y, 1, 1, 0, 0, tz);
    const end = m[1]!.toLowerCase() === "this" ? nowMs + 1 : zonedToUtc(y + 1, 1, 1, 0, 0, tz);
    return { phrase: m[0], start, end, kind: "year", label: String(y) };
  });

  run(
    /\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a\s+couple\s+of|a\s+few|couple|few|several)\s+(day|week|month|year)s?\s+ago\b/gi,
    (m) => {
      const n = parseCount(m[1]!.replace(/\s+/g, " "));
      if (n === null) return null;
      const unit = m[2]!.toLowerCase();
      if (unit === "day") return dayWindow(m[0], addLocalDays(today, -n, tz), tz);
      // Fuzzy units get a window centred on the point, wide enough to forgive
      // "two weeks ago" meaning 12 or 17 days.
      const centreDays = unit === "week" ? n * 7 : unit === "month" ? n * 30 : n * 365;
      const halfWidth = unit === "week" ? 3 : unit === "month" ? 10 : 45;
      const start = addLocalDays(today, -(centreDays + halfWidth), tz);
      const end = addLocalDays(today, -(centreDays - halfWidth) + 1, tz);
      return { phrase: m[0], start, end, kind: "range", label: `around ${formatDay(addLocalDays(today, -centreDays, tz), tz)}` };
    },
  );

  run(
    /\b(?:(last|this|next|past|on|since)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|weds?|thu(?:rs?)?|fri|sat|sun)\b/gi,
    (m) => {
      const mod = (m[1] ?? "").toLowerCase();
      const raw = m[2]!.toLowerCase();
      if (!mod && AMBIGUOUS_SHORT.has(raw)) return null;
      // Guard against "Sun Microsystems", "Wed 3 Nov" (an explicit date follows; let chrono take it).
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12);
      if (/^\s*,?\s*\d{1,2}(st|nd|rd|th)?\b/i.test(after)) return null;
      const dow = WEEKDAYS[raw];
      if (dow === undefined) return null;
      const todayDow = zonedParts(nowMs, tz).weekday;

      if (mod === "next") return null; // future; nothing to recall
      if (mod === "this") {
        const d = addLocalDays(startOfLocalWeek(nowMs, tz), (dow + 6) % 7, tz);
        return d > nowMs ? null : dayWindow(m[0], d, tz);
      }

      const primaryStart = previousWeekday(nowMs, dow, tz);
      const primary = dayWindow(m[0], primaryStart, tz);
      if (mod === "since") return { ...primary, kind: "since", end: nowMs + 1, label: `since ${primary.label}` };

      // "last Tuesday" when that Tuesday is in the current week is genuinely
      // ambiguous: many people mean the Tuesday of the previous week.
      const inCurrentWeek = primaryStart >= startOfLocalWeek(nowMs, tz);
      if (mod === "last" && inCurrentWeek) {
        primary.alternative = dayWindow(m[0], addLocalDays(primaryStart, -7, tz), tz);
      }
      // A bare "on Friday" said on a Friday might mean today.
      if ((mod === "" || mod === "on") && todayDow === dow) {
        primary.alternative = dayWindow(m[0], today, tz);
      }
      return primary;
    },
  );

  // --- Chrono layer: explicit calendar dates ("3 November", "Nov 3rd", "2026-11-03") ---

  const ref = { instant: new Date(nowMs), timezone: tzOffsetForChrono(nowMs, tz) };
  for (const r of chrono.casual.parse(text, ref, { forwardDate: false })) {
    const span = { start: r.index, end: r.index + r.text.length };
    if (overlaps(taken, span)) continue;
    const t = r.text.trim().toLowerCase();
    // Single words that chrono over-eagerly reads as dates.
    if (/^(may|march|now|second|sat|sun|wed|mon|today|tonight|yesterday)$/.test(t)) continue;
    // "may"/"march" without a day number are usually the verb/noun unless framed as a period.
    if (!/\d/.test(t) && /^(may|march)\b/.test(t) && !/\b(in|since|during|early|late|mid|last|this|of)\s*$/i.test(text.slice(Math.max(0, r.index - 8), r.index))) continue;
    const s = r.start;
    const month = s.get("month");
    const day = s.get("day");
    if (!month) continue;
    const nowP = zonedParts(nowMs, tz);
    let year = s.isCertain("year") ? s.get("year")! : nowP.year;

    if (s.isCertain("day") && day) {
      let start = zonedToUtc(year, month, day, 0, 0, tz);
      // A past-referring date without a year that lands in the future means last year.
      if (!s.isCertain("year") && start > nowMs) start = zonedToUtc(--year, month, day, 0, 0, tz);
      let w: TimeWindow = dayWindow(r.text, start, tz);
      if (r.end?.isCertain("day")) {
        const e = r.end;
        const endStart = zonedToUtc(e.isCertain("year") ? e.get("year")! : year, e.get("month") ?? month, e.get("day")!, 0, 0, tz);
        w = { phrase: r.text, start, end: addLocalDays(endStart, 1, tz), kind: "range", label: `${formatDay(start, tz)} – ${formatDay(endStart, tz)}` };
      }
      taken.push(span);
      // "Wed 3 Nov" when 3 Nov was a Tuesday: trust the date, surface the conflict.
      const statedDow = s.isCertain("weekday") ? s.get("weekday") : null;
      if (statedDow !== null && statedDow !== zonedParts(start, tz).weekday) {
        w = { ...w, label: `${w.label} (note: the user said a different weekday)` };
      }
      found.push({ span, window: sinceAware(text, span, w, nowMs, tz) });
    } else if (s.isCertain("month")) {
      let start = zonedToUtc(year, month, 1, 0, 0, tz);
      if (!s.isCertain("year") && start > nowMs) start = zonedToUtc(--year, month, 1, 0, 0, tz);
      taken.push(span);
      found.push({ span, window: sinceAware(text, span, monthWindow(r.text, start, tz), nowMs, tz) });
    }
  }

  found.sort((a, b) => a.span.start - b.span.start);

  // "between Nov 2 and Nov 5" / "from Monday to Wednesday" → one range.
  const merged: { span: Span; window: TimeWindow }[] = [];
  for (const cur of found) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const gap = text.slice(prev.span.end, cur.span.start);
      const lead = text.slice(Math.max(0, prev.span.start - 9), prev.span.start);
      if (/^\s*(and|to|until|till|through|thru|-|–)\s*$/i.test(gap) && /\b(between|from)\s*$/i.test(lead)) {
        const start = Math.min(prev.window.start, cur.window.start);
        const end = Math.max(prev.window.end, cur.window.end);
        prev.window = {
          phrase: text.slice(prev.span.start, cur.span.end),
          start,
          end,
          kind: "range",
          label: `${formatDay(start, tz)} – ${formatDay(addLocalDays(end, -1, tz), tz)}`,
        };
        prev.span = { start: prev.span.start, end: cur.span.end };
        continue;
      }
    }
    merged.push({ ...cur });
  }

  // "since <expr>" turns any window into an open range ending now.
  return merged.map(({ span, window }) => sinceAware(text, span, window, nowMs, tz));
}

function sinceAware(text: string, span: Span, w: TimeWindow, nowMs: number, tz: string): TimeWindow {
  if (w.kind === "since") return w;
  const before = text.slice(Math.max(0, span.start - 7), span.start);
  if (/\bsince\s*$/i.test(before)) {
    return { ...w, kind: "since", end: nowMs + 1, label: `since ${formatDay(w.start, tz)}`, alternative: undefined };
  }
  return w;
}

function tzOffsetForChrono(nowMs: number, tz: string): number {
  // chrono accepts a fixed offset in minutes; we only use the calendar
  // components it extracts, so DST drift inside the parse is irrelevant.
  const p = zonedParts(nowMs, tz);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(nowMs / 60_000) * 60_000) / 60_000);
}

/** Compact rendering for the prompt: `"last Tuesday" → Tue 8 Dec 2026`. */
export function describeWindow(w: TimeWindow): string {
  const alt = w.alternative ? ` (could also mean ${w.alternative.label})` : "";
  return `"${w.phrase.trim()}" → ${w.label}${alt}`;
}
