export const REPORT_TYPES = [
  "sales",
  "collections",
  "salesperson-sales",
  "inventory-summary",
  "stock-movement",
  "returns-warranty",
] as const;

export const SALE_SOURCES = ["DIRECT_SALE", "CUSTOMER_ORDER"] as const;
/**
 * One choice decides both which receipts the sales period contains and which
 * date it is measured on, because the two are not independent: a receipt
 * Accounting has not confirmed has no verification date to be measured by.
 *
 * - SALE_DATE, the default, dates every receipt by the day it was issued and
 *   shows confirmed and unconfirmed side by side, with an unconfirmed receipt
 *   marked in place of its verification date.
 * - VERIFIED_DATE dates by the day Accounting confirmed the receipt, so only
 *   confirmed receipts can appear and every row is Y.
 * - UNVERIFIED dates by the day the receipt was issued and shows only what
 *   Accounting has not confirmed, so every row is N.
 */
export const SALES_VIEWS = ["SALE_DATE", "VERIFIED_DATE", "UNVERIFIED"] as const;
export type SalesView = (typeof SALES_VIEWS)[number];

export const SALES_VIEW_LABELS: Record<SalesView, string> = {
  SALE_DATE: "Sale date (all receipts)",
  VERIFIED_DATE: "Verification date (verified only)",
  UNVERIFIED: "Not verified only",
};
export const PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CREDIT_CARD", "SPLIT"] as const;
export const PRODUCT_STATUSES = ["ACTIVE", "INACTIVE"] as const;
export const RETURN_CASE_TYPES = ["BACKJOB", "CUSTOMER_WARRANTY", "SUPPLIER_CLAIM"] as const;
export const RETURN_STATUSES = [
  "DRAFT", "SCHEDULED", "IN_PROGRESS", "ASSESSMENT", "APPROVED_REPAIR", "APPROVED_REPLACEMENT",
  "WAITING_STOCK", "READY", "RELEASED", "PENDING", "WAITING_REPLACEMENT", "PARTIAL",
  "REPLACEMENT_RECEIVED", "COMPLETED", "CANCELLED", "REJECTED",
] as const;
export const RETURN_RESOLUTIONS = ["COVERED", "CHARGEABLE", "REPAIR", "REPLACEMENT", "REFUND", "CREDIT"] as const;

export type ReportType = (typeof REPORT_TYPES)[number];
export type ReportOption = { id: string; label: string };
export type ReportBreakdown = { label: string; count: number };

export function reportMonthEnd(date: string) {
  const end = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1);
  end.setUTCDate(0);
  return end.toISOString().slice(0, 10);
}

export type ReportFilterOptions = {
  locations: ReportOption[];
  defaultLocationId: string | null;
  /**
   * One entry per person, not per Personnel record. A salesperson is registered
   * separately at each branch they work at, so the same name came back once per
   * branch and each entry filtered to a slice of that person's own receipts.
   */
  salespersons: ReportOption[];
  brands: ReportOption[];
};

/**
 * Which person a receipt belongs to, for grouping and for the filter. The
 * Personnel id splits one person's receipts into as many piles as they have
 * branches, and the report is about the person, so the name is the key. Two
 * spellings of one name are two people here; nothing else ties them together.
 */
export function salespersonKey(row: { salespersonId: string | null; salesperson: string }) {
  return row.salespersonId === null ? "" : row.salesperson.trim().replace(/\s+/g, " ");
}

export type ReportMeta = {
  type: ReportType;
  generatedAt: string;
  dateFrom: string | null;
  dateTo: string | null;
  effectiveScope: ReportOption[];
  appliedFilters: Array<{ label: string; value: string }>;
  filters: ReportFilterOptions;
};

/**
 * Money received, one row per receipt: a downpayment, a later payment and a
 * release are three rows, and a deposit on goods still in the warehouse counts
 * here though nothing has been sold. For what was sold, see SalesReport.
 */
export type CollectionsReport = ReportMeta & {
  type: "collections";
  view: SalesView;
  /** Receipts issued inside the period that Accounting has not confirmed yet. */
  pending: { count: number; amount: number };
  /**
   * The verified and unverified halves of what is on the page, kept apart so a
   * combined view can never be read as confirmed revenue.
   */
  verifiedTotal: { transactionCount: number; totalAmount: number };
  unverifiedTotal: { transactionCount: number; totalAmount: number };
  rows: Array<{
    id: string;
    soldAt: string;
    /** Null until Accounting confirms the receipt. */
    verifiedAt: string | null;
    manualReceiptNumber: string;
    /**
     * False when no receipt was written, which happens when an order already
     * paid in full is released: no money changes hands, so manualReceiptNumber
     * holds the order reference instead of a handwritten number.
     */
    receiptIssued: boolean;
    branch: string;
    customer: string;
    salespersonId: string | null;
    salesperson: string;
    encoder: string;
    // One row per verified receipt: the money is counted on the day Accounting
    // verified that receipt, so a downpayment and its order's release are
    // separate rows and no peso is counted twice.
    /** "Sale Refund" and "Order Refund" carry a negative amount: money handed back. */
    source:
      | "Direct Sale"
      | "Order Downpayment"
      | "Order Payment"
      | "Order Release"
      | "Sale Refund"
      | "Order Refund";
    paymentMethod: string;
    units: number;
    discountAmount: number;
    totalAmount: number;
    verificationStatus: "VERIFIED" | "UNVERIFIED" | "MISMATCH_REPORTED";
    /*
     * What this row is for. A sale carries what changed hands; a downpayment or
     * an order payment carries what the order is for, which has not been
     * released yet.
     */
    items: Array<{
      itemCode: string;
      name: string;
      quantity: number;
      /**
       * The branch price the line was written against, and what was taken off
       * it. Both are zero on a line with no recorded list price, which is every
       * direct sale: there, the discount is the row's own discountAmount.
       */
      listPrice: number;
      discount: number;
      unitPrice: number;
      amount: number;
      /**
       * What the product fits, as the catalogue records it: "Toyota Hilux
       * 2016-2020". Empty when the product has no fitment on file, which is
       * ordinary for a universal part.
       */
      fitment: string[];
    }>;
    /**
     * True when the items above are still on order rather than released. The
     * row's units stay zero either way: the goods are counted once, on the
     * receipt that releases them, so a report can never add them twice.
     */
    itemsPending: boolean;
  }>;
  branchTotals: Array<{ branch: string; transactionCount: number; units: number; totalAmount: number; percentage: number }>;
  grandTotal: { transactionCount: number; units: number; totalDiscount: number; averageSale: number; totalAmount: number };
};

export type SalespersonSalesReport = Omit<CollectionsReport, "type"> & {
  type: "salesperson-sales";
  salespersonTotals: Array<{
    salespersonId: string | null;
    salesperson: string;
    transactionCount: number;
    units: number;
    totalDiscount: number;
    averageSale: number;
    totalAmount: number;
    percentage: number;
  }>;
};

export type InventoryReportRow = {
  id: string;
  productId: string;
  itemCode: string;
  product: string;
  description: string;
  /**
   * What the part fits, split the way the stock sheet this report is read
   * against splits it. A product fitting several vehicles joins them with a
   * comma in both columns, so which year belongs to which model is lost; the
   * sheet reads the same way, and the pairing lives on the product screen.
   */
  carModel: string;
  yearModel: string;
  /** Null when the product has no photo, which most do not. */
  imageUrl: string | null;
  brand: string;
  productStatus: string;
  available: number;
  availableByLocation: Record<string, number>;
};

/** One column of stock, named as the sheet names it: the location code. */
export type InventoryLocationColumn = { id: string; code: string; name: string };

export type InventorySummaryReport = ReportMeta & {
  type: "inventory-summary";
  /**
   * The stock columns in the order they are printed, the Stock Room ahead of
   * the branches. Stock is held there as much as anywhere, so it is a column
   * here even though it is kept out of every report built from what was sold.
   */
  locations: InventoryLocationColumn[];
  rows: InventoryReportRow[];
  branchTotals: Array<{ locationId: string; available: number; value: number }>;
  /**
   * What the available stock is worth at the price the branch would actually
   * sell it for: its own ProductBranchPrice where one is set, the product
   * price otherwise, which is the rule a POS line is priced by. Cost is
   * deliberately not used: InventoryBalance.unitCost is only written by
   * Receive from Supplier, so everything from the opening import still carries
   * zero and a cost valuation would read a small fraction of the truth while
   * looking like a real figure.
   */
  totals: {
    productCount: number;
    locationCount: number;
    available: number;
    value: number;
    /**
     * Lines holding stock that no price covers, counted at zero. Disclosed
     * beside the figure rather than hidden inside it, because a valuation
     * quietly missing lines is one nobody can reconcile.
     */
    unpricedLines: number;
  };
};

/**
 * How quickly a product sold at one branch over the period, measured as the
 * average number of days between sales. NO_MOVEMENT is the one that matters
 * most in a monthly review: stock nobody bought at all.
 */
export const STOCK_MOVEMENT_GRADES = ["FAST", "SLOW", "NO_MOVEMENT"] as const;
export type StockMovementGrade = (typeof STOCK_MOVEMENT_GRADES)[number];

/** Selling at least this often counts as fast. One a week by default. */
export const FAST_MOVING_DAYS_PER_SALE = 7;

/** Average days between sales; null when the product did not sell at all. */
export function daysPerSale(soldUnits: number, periodDays: number) {
  if (soldUnits <= 0 || periodDays <= 0) return null;
  return periodDays / soldUnits;
}

export function stockMovementGrade(soldUnits: number, periodDays: number): StockMovementGrade {
  const pace = daysPerSale(soldUnits, periodDays);
  if (pace === null) return "NO_MOVEMENT";
  return pace > FAST_MOVING_DAYS_PER_SALE ? "SLOW" : "FAST";
}

export type StockMovementReport = ReportMeta & {
  type: "stock-movement";
  rows: Array<{
    id: string;
    productId: string;
    locationId: string;
    itemCode: string;
    product: string;
    brand: string;
    branch: string;
    onHand: number;
    reserved: number;
    quarantined: number;
    available: number;
    soldUnits: number;
    soldAmount: number;
    lastSoldAt: string | null;
    /** Average days between sales in the period; null when nothing sold. */
    daysPerSale: number | null;
    grade: StockMovementGrade;
  }>;
  /** Days in the applied period, which is what the pace is measured against. */
  periodDays: number;
  totals: {
    productCount: number;
    locationCount: number;
    onHand: number;
    available: number;
    soldUnits: number;
    soldAmount: number;
    noMovementCount: number;
    slowCount: number;
    fastCount: number;
  };
};

export type ReturnsWarrantyReport = ReportMeta & {
  type: "returns-warranty";
  rows: Array<{
    id: string;
    recordType: "Backjob" | "Customer Warranty" | "Supplier Claim";
    caseDate: string;
    reference: string;
    originalReference: string;
    branch: string;
    party: string;
    product: string;
    quantity: number | null;
    assignedPersonnel: string;
    salesperson: string;
    status: string;
    resolution: string;
    targetDate: string | null;
    overdue: boolean;
    linkedCase: string;
    unresolvedQuarantinedQuantity: number;
    backjobChargeAmount: number | null;
    supplierRefundAmount: number;
    supplierCreditAmount: number;
  }>;
  totals: {
    total: number;
    open: number;
    completed: number;
    overdue: number;
    unresolvedQuarantinedQuantity: number;
    backjobChargeAmount: number;
    supplierRefundAmount: number;
    supplierCreditAmount: number;
    byType: ReportBreakdown[];
    byStatus: ReportBreakdown[];
    byBranch: ReportBreakdown[];
    byResolution: ReportBreakdown[];
  };
};

/**
 * The monthly sales report: what left the premises in the period.
 *
 * Built from Sale rows, not the payment ledger, so a released order is counted
 * once at its full value on the day the goods went out, and a deposit taken on
 * an order still waiting in the warehouse is not counted at all -- that money
 * is owed back until the goods are handed over. It is the same measure the
 * dashboard's Sales card shows.
 *
 * Returns are subtracted and shown rather than hidden or offered as an option:
 * a figure whose definition moves cannot be compared with last month's.
 */
export type SalesReport = ReportMeta & {
  type: "sales";
  /**
   * Posted sales in the period whose receipt Accounting has not confirmed yet.
   * They are counted -- the goods did leave -- but the report says how much of
   * the total is still unchecked.
   */
  unverified: { count: number; amount: number };
  rows: Array<{
    id: string;
    /** The day the goods changed hands, not the day the sale was keyed. */
    soldAt: string;
    manualReceiptNumber: string;
    /** False when a release collected nothing, so it carries the order reference. */
    receiptIssued: boolean;
    branch: string;
    customer: string;
    salespersonId: string | null;
    salesperson: string;
    encoder: string;
    source: "Direct Sale" | "Order Release";
    /**
     * Every method the money behind this row came in as, in the order it was
     * collected. A direct sale is one receipt and so one method. An order
     * release carries the whole order's value, which arrived across every
     * receipt paid against that order, so it can carry several -- and none at
     * all when the goods went out on credit. The Sale's own column names only
     * the release receipt, and was defaulted to "CASH" when the release
     * collected nothing, so it is not what this reports.
     */
    paymentMethods: string[];
    units: number;
    /** Before the order's discount; grossAmount - discountAmount = netAmount. */
    grossAmount: number;
    discountAmount: number;
    netAmount: number;
    /** Money already handed back against this sale, inside the period or after. */
    refundedAmount: number;
    verificationStatus: "VERIFIED" | "UNVERIFIED" | "MISMATCH_REPORTED";
    items: Array<{
      itemCode: string;
      name: string;
      quantity: number;
      /** The branch price the line was discounted from; 0 when none was recorded. */
      listPrice: number;
      discount: number;
      unitPrice: number;
      amount: number;
      /** What the part fits, as the catalogue records it. */
      fitment: string[];
    }>;
  }>;
  /** Refunds dated inside the period, whatever month the sale itself fell in. */
  returns: Array<{
    id: string;
    refundedAt: string;
    reference: string;
    branch: string;
    customer: string;
    amount: number;
    reason: string;
  }>;
  branchTotals: Array<{ branch: string; receiptCount: number; units: number; netAmount: number; percentage: number }>;
  /**
   * The four lines of a sales report, in the order they are read: gross, what
   * was taken off, what came back, and what is left.
   */
  grandTotal: {
    receiptCount: number;
    units: number;
    grossAmount: number;
    totalDiscount: number;
    totalReturns: number;
    netAmount: number;
    averageSale: number;
  };
};

export type ReportResult = SalesReport | CollectionsReport | SalespersonSalesReport | InventorySummaryReport | StockMovementReport | ReturnsWarrantyReport;
