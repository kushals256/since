import { describe, expect, it } from "vitest";
import { compareValues, evidenceSupports, extractAmounts, extractPeriod, quoteIsGrounded } from "../src/verify/compare";
import { scrubQuery } from "../src/search/service";
import { SourceRegistry } from "../src/agent/sources";

describe("value comparison", () => {
  it("parses amounts with currency and multipliers", () => {
    expect(extractAmounts("$19/month")).toEqual([{ value: 19, currency: "USD" }]);
    expect(extractAmounts("₹1,499 per seat")).toEqual([{ value: 1499, currency: "INR" }]);
    expect(extractAmounts("raised $1.2bn in 2026")).toEqual([{ value: 1.2e9, currency: "USD" }]);
  });

  it("detects billing periods", () => {
    expect(extractPeriod("$19/mo")).toBe("month");
    expect(extractPeriod("$228 billed annually")).toBe("year");
    expect(extractPeriod("$0.16 per hour")).toBe("hour");
  });

  it("same price, different formatting → same", () => {
    expect(compareValues("$19/month", "US$19.00 per month")).toBe("same");
  });

  it("different price → different", () => {
    expect(compareValues("$19/month", "$25/month")).toBe("different");
  });

  it("monthly vs annual is a normalisation problem, not a change", () => {
    expect(compareValues("$19/month", "$228/year")).toBe("unknown");
  });

  it("different currencies are not compared", () => {
    expect(compareValues("$19/month", "€19/month")).toBe("unknown");
  });

  it("non-numeric: equal text is same, anything else is left to the model", () => {
    expect(compareValues("Generally available", "generally available")).toBe("same");
    expect(compareValues("In beta", "Generally available")).toBe("unknown");
  });
});

describe("quote grounding", () => {
  const page = "Launch — $19/month. Includes 10 GB storage and   autoscaling up to 4 CU. Scale — $69/month.";
  it("accepts exact quotes modulo whitespace, case and punctuation", () => {
    expect(quoteIsGrounded("launch — $19/month. includes 10 GB storage", page)).toBe(true);
  });
  it("accepts elided quotes when every fragment is present", () => {
    expect(quoteIsGrounded("Launch — $19/month … Scale — $69/month", page)).toBe(true);
  });
  it("rejects fabricated or altered quotes", () => {
    expect(quoteIsGrounded("Launch — $25/month", page)).toBe(false);
    expect(quoteIsGrounded("Includes 20 GB storage", page)).toBe(false);
  });
  it("checks whether original evidence supported the original value", () => {
    expect(evidenceSupports("$19/month", page)).toBe(true);
    expect(evidenceSupports("$29/month", page)).toBe(false);
    expect(evidenceSupports("$29/month", "")).toBeNull();
  });
});

describe("privacy and citations", () => {
  it("scrubs emails and phone numbers from outgoing queries", () => {
    expect(scrubQuery("pricing for jane.doe@acme.com account +91 98765 43210")).toBe("pricing for account");
    expect(scrubQuery("Neon pricing December 2026")).toBe("Neon pricing December 2026");
  });

  it("parses citations including lists and ranges", () => {
    expect([...SourceRegistry.citedIn("A [1]. B [2, 4]. C [6–8].")].sort((a, b) => a - b)).toEqual([1, 2, 4, 6, 7, 8]);
  });
});
