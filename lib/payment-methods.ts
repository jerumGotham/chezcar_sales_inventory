/**
 * What a payment method is called in front of a person, and how a figure backed
 * by more than one receipt says what it came in as.
 *
 * An order is paid across as many receipts as the customer brings in, each with
 * its own method, so one order release can be part cash and part GCash. Naming
 * a single method for the whole order is what made the Sales report read "Cash"
 * for money that was never cash, so a row carries every method behind it.
 */
const LABELS: Record<string, string> = {
  CASH: "Cash",
  GCASH: "GCash",
  MAYA: "Maya",
  BANK_TRANSFER: "Bank Transfer",
  CREDIT_CARD: "Credit Card",
  SPLIT: "Split",
};

export function humanizePaymentMethod(method: string) {
  return LABELS[method] ?? method.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Empty means no receipt has collected anything against this row: a release
 * that went out on credit, or one against an order that owes nothing. Saying
 * "No receipt" claims nothing about how the money arrived, which is the point
 * -- the default that claimed "Cash" is the bug this replaces.
 */
export function formatPaymentMethods(methods: readonly string[]) {
  if (methods.length === 0) return "No receipt";
  return methods.map(humanizePaymentMethod).join(", ");
}
