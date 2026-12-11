import { describe, expect, it } from "vitest";
import { resolveTimeReferences } from "../src/time/resolve";
import { formatDay } from "../src/time/tz";

const TZ = "Asia/Kolkata";
// Friday 11 December 2026, 13:45 IST
const NOW = Date.parse("2026-12-11T13:45:00+05:30");

function labels(text: string, now = NOW, tz = TZ) {
  return resolveTimeReferences(text, now, tz).map((w) => ({
    phrase: w.phrase.trim().toLowerCase(),
    start: formatDay(w.start, tz),
    kind: w.kind,
    alt: w.alternative ? formatDay(w.alternative.start, tz) : undefined,
  }));
}

describe("resolveTimeReferences — everyday phrasings", () => {
  it("'on 3 November' → Tue 3 Nov 2026 (most recent past occurrence)", () => {
    const [w] = labels("What did I ask you on 3 November? Is your answer still correct today?");
    expect(w).toMatchObject({ start: "Tue 3 Nov 2026", kind: "day" });
  });

  it("'Last Tuesday' said on a Friday → Tue 8 Dec, with Tue 1 Dec as the alternative reading", () => {
    const [w] = labels("Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?");
    expect(w).toMatchObject({ start: "Tue 8 Dec 2026", alt: "Tue 1 Dec 2026" });
  });

  it("'On Monday' → the most recent past Monday", () => {
    expect(labels("On Monday we shortlisted 5 CRM tools for a 20-person sales team.")[0]).toMatchObject({ start: "Mon 7 Dec 2026" });
  });

  it("does not treat '20-person' or '5 CRM tools' as dates", () => {
    expect(labels("On Monday we shortlisted 5 CRM tools for a 20-person sales team.")).toHaveLength(1);
  });
});

describe("resolveTimeReferences — relative expressions", () => {
  it("yesterday / today / day before yesterday", () => {
    expect(labels("yesterday")[0]!.start).toBe("Thu 10 Dec 2026");
    expect(labels("earlier today")[0]!.start).toBe("Fri 11 Dec 2026");
    expect(labels("the day before yesterday")[0]!.start).toBe("Wed 9 Dec 2026");
  });

  it("last week is the previous Monday–Sunday", () => {
    const w = resolveTimeReferences("what did we talk about last week", NOW, TZ)[0]!;
    expect(formatDay(w.start, TZ)).toBe("Mon 30 Nov 2026");
    expect(formatDay(w.end - 1, TZ)).toBe("Sun 6 Dec 2026");
  });

  it("last month is November", () => {
    const w = resolveTimeReferences("last month", NOW, TZ)[0]!;
    expect(w.label).toBe("November 2026");
  });

  it("'two weeks ago' is a fuzzy window centred 14 days back", () => {
    const w = resolveTimeReferences("two weeks ago", NOW, TZ)[0]!;
    expect(w.kind).toBe("range");
    expect(w.start).toBeLessThan(Date.parse("2026-11-27T00:00:00+05:30"));
    expect(w.end).toBeGreaterThan(Date.parse("2026-11-28T00:00:00+05:30"));
  });

  it("'last Tuesday' said on a Monday has no ambiguity", () => {
    const monday = Date.parse("2026-12-14T10:00:00+05:30");
    expect(labels("last Tuesday", monday)[0]).toMatchObject({ start: "Tue 8 Dec 2026", alt: undefined });
  });

  it("a bare weekday said on that weekday offers today as the alternative", () => {
    expect(labels("on Friday")[0]).toMatchObject({ start: "Fri 4 Dec 2026", alt: "Fri 11 Dec 2026" });
  });

  it("'since <expr>' becomes an open range ending now", () => {
    const [w] = resolveTimeReferences("anything new since Nov 20?", NOW, TZ);
    expect(w!.kind).toBe("since");
    expect(formatDay(w!.start, TZ)).toBe("Fri 20 Nov 2026");
    expect(w!.end).toBeGreaterThan(NOW);
  });

  it("'between Nov 2 and Nov 5' is one range", () => {
    const ws = resolveTimeReferences("what did I ask between Nov 2 and Nov 5", NOW, TZ);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.label).toBe("Mon 2 Nov 2026 – Thu 5 Nov 2026");
  });

  it("a month name alone is a month window", () => {
    expect(resolveTimeReferences("in October", NOW, TZ)[0]!.label).toBe("October 2026");
  });

  it("a date later in the year than today means last year", () => {
    expect(labels("on 20 December")[0]!.start).toBe("Sat 20 Dec 2025");
  });

  it("flags a weekday that contradicts the date", () => {
    expect(resolveTimeReferences("Wed 3 Nov", NOW, TZ)[0]!.label).toContain("different weekday");
  });

  it("ignores words that only look like dates", () => {
    expect(labels("I may ask about Sun Microsystems and the march of progress")).toHaveLength(0);
  });
});

describe("time zones", () => {
  it("windows are local days: 'yesterday' in New York at 01:00 UTC is still the previous US day", () => {
    const now = Date.parse("2026-12-11T01:00:00Z"); // 20:00 on Dec 10 in New York
    const w = resolveTimeReferences("yesterday", now, "America/New_York")[0]!;
    expect(formatDay(w.start, "America/New_York")).toBe("Wed 9 Dec 2026");
  });

  it("survives a DST transition (US, 8 March 2026)", () => {
    const now = Date.parse("2026-03-10T12:00:00-04:00");
    const w = resolveTimeReferences("on Sunday", now, "America/New_York")[0]!;
    expect(formatDay(w.start, "America/New_York")).toBe("Sun 8 Mar 2026");
    expect((w.end - w.start) / 3600_000).toBe(23); // the short day
  });
});
