import { describe, expect, it } from "vitest";

import { formatPaymentMethods, humanizePaymentMethod } from "./payment-methods";

describe("humanizePaymentMethod", () => {
  it("writes each method the way the rest of the app writes it", () => {
    // GCash is the spelling on every picker in the app. A generic humanizer
    // turns the enum into "Gcash", which is the same state named two ways.
    expect(humanizePaymentMethod("GCASH")).toBe("GCash");
    expect(humanizePaymentMethod("CASH")).toBe("Cash");
    expect(humanizePaymentMethod("BANK_TRANSFER")).toBe("Bank Transfer");
    expect(humanizePaymentMethod("CREDIT_CARD")).toBe("Credit Card");
  });

  it("falls back to a readable form for a method it does not know", () => {
    expect(humanizePaymentMethod("STORE_CREDIT")).toBe("Store Credit");
  });
});

describe("formatPaymentMethods", () => {
  it("names the one method behind a single receipt", () => {
    expect(formatPaymentMethods(["GCASH"])).toBe("GCash");
  });

  it("names every method behind an order paid across several receipts", () => {
    // The branches read this column against the cash they are holding, so a
    // part-cash order has to say so rather than pick one of its receipts.
    expect(formatPaymentMethods(["CASH", "GCASH"])).toBe("Cash, GCash");
  });

  it("claims nothing when no receipt has collected anything", () => {
    // The bug this replaces: an absent method was stored as CASH, so goods
    // released on credit reported money that had never arrived.
    expect(formatPaymentMethods([])).toBe("No receipt");
  });
});
