import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import type { BackjobItemDto } from "@/lib/contracts/backjobs";
import {
  PAYMENT_METHODS,
  PRODUCT_STATUSES,
  SALES_VIEWS,
  SALES_VIEW_LABELS,
  STOCK_MOVEMENT_GRADES,
  daysPerSale,
  stockMovementGrade,
  REPORT_TYPES,
  RETURN_CASE_TYPES,
  RETURN_RESOLUTIONS,
  RETURN_STATUSES,
  SALE_SOURCES,
  reportMonthEnd,
  salespersonKey,
  type InventoryReportRow,
  type ReportBreakdown,
  type ReportOption,
  type ReportResult,
  type CollectionsReport,
  type SalesReport,
  type SalespersonSalesReport,
  type StockMovementReport,
} from "@/lib/contracts/reports";
import { availableStock } from "@/lib/inventory-quantity";
import { manilaDayBoundary } from "@/lib/manila-day";
import { humanizePaymentMethod } from "@/lib/payment-methods";
import { reportCapability } from "@/lib/contracts/roles";
import { assertCapability, AuthorizationError, type AuthContext } from "@/lib/server/authorization";
import { hasAllLocationAccess } from "@/lib/server/policy/access";
import { prisma } from "@/lib/server/prisma";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Invalid date");
const optionalText = z.string().trim().min(1).max(100).optional();

const reportQueryBaseSchema = z.object({
  type: z.enum(REPORT_TYPES).default("sales"),
  dateFrom: date.optional(),
  dateTo: date.optional(),
  locationId: optionalText,
  salespersonId: optionalText,
  source: z.enum(SALE_SOURCES).optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  view: z.enum(SALES_VIEWS).optional(),
  search: optionalText,
  brand: optionalText,
  productStatus: z.enum(PRODUCT_STATUSES).optional(),
  caseType: z.enum(RETURN_CASE_TYPES).optional(),
  status: z.enum(RETURN_STATUSES).optional(),
  resolution: z.enum(RETURN_RESOLUTIONS).optional(),
  entitySearch: optionalText,
  movement: z.enum(STOCK_MOVEMENT_GRADES).optional(),
}).strict().superRefine((value, context) => {
  const salesFilters = new Set(["type", "dateFrom", "dateTo", "locationId", "salespersonId", "source", "paymentMethod", "view"]);
  const allowed: Record<(typeof REPORT_TYPES)[number], ReadonlySet<string>> = {
    // No view: a sale is dated by the day the goods left, and a verification
    // date would not move it.
    sales: new Set(["type", "dateFrom", "dateTo", "locationId", "salespersonId", "source", "paymentMethod"]),
    collections: salesFilters,
    "salesperson-sales": salesFilters,
    "inventory-summary": new Set(["type", "locationId", "search", "brand", "productStatus"]),
    "stock-movement": new Set(["type", "dateFrom", "dateTo", "locationId", "search", "brand", "movement"]),
    "returns-warranty": new Set(["type", "dateFrom", "dateTo", "locationId", "caseType", "status", "resolution", "entitySearch"]),
  };
  for (const [key, selected] of Object.entries(value)) {
    if (selected !== undefined && !allowed[value.type].has(key)) {
      context.addIssue({ code: "custom", path: [key], message: `${key} is not a valid ${value.type} report filter` });
    }
  }
});

export const reportQuerySchema = reportQueryBaseSchema.transform((value) => {
  if (!isDatedReport(value.type)) return value;
  const defaults = defaultReportDates();
  return { ...value, dateFrom: value.dateFrom ?? defaults.dateFrom, dateTo: value.dateTo ?? reportMonthEnd(value.dateFrom ?? defaults.dateFrom) };
}).superRefine((value, context) => {
  if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
    context.addIssue({ code: "custom", path: ["dateTo"], message: "End date must be on or after start date" });
  }
});

export type ReportQuery = z.infer<typeof reportQuerySchema>;

const MANILA_OFFSET = 8 * 60 * 60 * 1_000;
const CLOSED_BACKJOB = new Set(["COMPLETED", "CANCELLED", "REJECTED"]);
const CLOSED_WARRANTY = new Set(["COMPLETED", "CANCELLED", "REJECTED"]);
const CLOSED_CLAIM = new Set(["COMPLETED", "CANCELLED", "REJECTED"]);

function isDatedReport(type: (typeof REPORT_TYPES)[number]) {
  return type === "sales" || type === "collections" || type === "salesperson-sales" || type === "returns-warranty" || type === "stock-movement";
}

export function manilaDateKey(value: Date) {
  return new Date(value.getTime() + MANILA_OFFSET).toISOString().slice(0, 10);
}

export function defaultReportDates(now = new Date()) {
  const today = manilaDateKey(now);
  return { dateFrom: `${today.slice(0, 7)}-01`, dateTo: reportMonthEnd(today) };
}

function locationFilter(actor: AuthContext) {
  return hasAllLocationAccess(actor) ? undefined : { in: [...actor.locationIds] };
}

type ReportLocation = { id: string; code: string; name: string };

async function options(query: ReportQuery, locations: ReportLocation[], effectiveLocations: ReportLocation[]) {
  const scopedLocation = { in: effectiveLocations.map((location) => location.id) };
  const inventoryProductStatus = query.type === "inventory-summary" ? query.productStatus : "ACTIVE";
  const [salespersons, brands] = await Promise.all([
    (query.type !== "sales" && query.type !== "collections" && query.type !== "salesperson-sales") || !effectiveLocations.length ? Promise.resolve([]) : prisma.payment.findMany({
      where: { locationId: scopedLocation, status: "ACTIVE", salespersonId: { not: null }, reviewStatus: "VERIFIED", verifiedAt: { not: null } },
      // Historical attribution, independent of date/source/payment filters or current personnel assignments.
      select: { salespersonId: true, salespersonName: true },
      distinct: ["salespersonId"],
      orderBy: [{ verifiedAt: "desc" }, { id: "desc" }],
    }),
    query.type !== "inventory-summary" || !effectiveLocations.length ? Promise.resolve([]) : prisma.product.findMany({ where: { ...(inventoryProductStatus ? { status: inventoryProductStatus } : {}), brand: { not: null } }, distinct: ["brand"], select: { brand: true }, orderBy: { brand: "asc" } }),
  ]);
  /*
   * One entry per person. A salesperson works at more than one branch and is
   * registered once at each, so a list of Personnel ids repeated the same name
   * three and five times over, and picking one of them showed only the
   * receipts written under that branch's record of them.
   */
  const idsByPerson = new Map<string, string[]>();
  for (const row of salespersons) {
    if (row.salespersonId === null) continue;
    const person = salespersonKey({ salespersonId: row.salespersonId, salesperson: row.salespersonName ?? "Unassigned" });
    idsByPerson.set(person, [...(idsByPerson.get(person) ?? []), row.salespersonId].sort());
  }
  return {
    filters: {
      locations: locations.map((row) => ({ id: row.id, label: `${row.code} - ${row.name}` })),
      // All locations, which is what the report opens on.
      defaultLocationId: query.type === "inventory-summary" ? "all" : null,
      // The lowest id of the person's records stands for all of them, so the
      // same link keeps selecting the same person however the list is read.
      salespersons: [...idsByPerson].map(([label, ids]) => ({ id: ids[0], label }))
        .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)),
      brands: brands.flatMap((row) => row.brand ? [{ id: row.brand, label: row.brand }] : []),
    },
    idsByPerson,
  };
}

function dateRange(query: ReportQuery, defaults: boolean) {
  const fallback = defaultReportDates();
  const dateFrom = query.dateFrom ?? (defaults ? fallback.dateFrom : undefined);
  const dateTo = query.dateTo ?? (defaults ? reportMonthEnd(dateFrom ?? fallback.dateFrom) : undefined);
  return {
    dateFrom: dateFrom ?? null,
    dateTo: dateTo ?? null,
    where: dateFrom || dateTo ? {
      ...(dateFrom ? { gte: manilaDayBoundary(dateFrom) } : {}),
      ...(dateTo ? { lt: manilaDayBoundary(dateTo, true) } : {}),
    } : undefined,
  };
}

function humanize(value: string) {
  return value.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function optionLabel(rows: ReportOption[], id: string | undefined) {
  return rows.find((row) => row.id === id)?.label ?? id ?? "";
}

/**
 * What a sales row was paid by.
 *
 * A direct sale is one receipt, so its own column is the answer. An order
 * release is not: the row carries the whole order's value, which came in across
 * every receipt the customer paid against that order, while `Sale.paymentMethod`
 * names only the receipt the release itself collected -- and names "CASH" when
 * it collected nothing at all, because the release form has no method to send
 * then and the schema fills one in. An order settled entirely by GCash before
 * release therefore read as Cash. The order's own receipts are what the money
 * actually arrived as, so they are what this reports; an order that has
 * collected nothing yet reports none rather than inventing one.
 */
function salePaymentMethods(sale: {
  orderId: string | null;
  paymentMethod: string;
  order: { payments: Array<{ method: string }> } | null;
}) {
  if (!sale.orderId || !sale.order) return [sale.paymentMethod];
  // A Set keeps the first time each method was collected and drops the repeats,
  // so three cash instalments read as Cash rather than Cash, Cash, Cash.
  return [...new Set(sale.order.payments.map((payment) => payment.method))];
}

function selectedFilters(query: ReportQuery, filters: Awaited<ReturnType<typeof options>>["filters"], range: ReturnType<typeof dateRange>) {
  const result: Array<{ label: string; value: string }> = [];
  if (range.dateFrom || range.dateTo) result.push({ label: "Date range", value: `${range.dateFrom ?? "Start"} to ${range.dateTo ?? "Today"}` });
  if (query.type === "collections" || query.type === "salesperson-sales") {
    result.push({ label: "View", value: SALES_VIEW_LABELS[query.view ?? "SALE_DATE"] });
  }
  if (query.locationId) result.push({ label: "Location", value: query.type === "inventory-summary" && query.locationId === "all" ? "All authorized locations" : optionLabel(filters.locations, query.locationId) });
  if (query.salespersonId) result.push({ label: "Salesperson", value: optionLabel(filters.salespersons, query.salespersonId) });
  if (query.source) result.push({ label: "Source", value: humanize(query.source) });
  if (query.paymentMethod) result.push({ label: "Payment method", value: humanizePaymentMethod(query.paymentMethod) });
  if (query.search) result.push({ label: "Product search", value: query.search });
  if (query.brand) result.push({ label: "Brand", value: query.brand });
  if (query.productStatus) result.push({ label: "Product status", value: humanize(query.productStatus) });
  else if (query.type === "inventory-summary") result.push({ label: "Product status", value: "All statuses" });
  // Every product matching the filters, whatever it holds; the figure is what can be sold.
  if (query.type === "inventory-summary") result.push({ label: "Availability", value: "Available stock, reserved and quarantined excluded" });
  if (query.caseType) result.push({ label: "Case type", value: humanize(query.caseType) });
  if (query.status) result.push({ label: "Status", value: humanize(query.status) });
  if (query.resolution) result.push({ label: "Resolution", value: humanize(query.resolution) });
  if (query.entitySearch) result.push({ label: "Entity search", value: query.entitySearch });
  if (query.type === "stock-movement") {
    result.push({ label: "Sold counted on", value: "Posted sales, voided excluded" });
    if (query.movement) result.push({ label: "Movement", value: humanize(query.movement) });
  }
  return result;
}

type InventoryProduct = {
  id: string;
  itemCode: string;
  name: string;
  description: string | null;
  imageKey: string | null;
  brand: string | null;
  status: string;
  reorderLevel: number;
};

/** A product's vehicles, kept in the two columns the stock sheet prints. */
type VehicleColumns = { carModel: string; yearModel: string };

type InventoryBalanceRow = {
  id: string;
  productId: string;
  locationId: string;
  onHand: number;
  reserved: number;
  quarantined: number;
};

/*
 * Every product the filters match, including the ones holding nothing
 * anywhere. The report used to drop a product whose every column read zero,
 * which made it unusable as the stock sheet it is read against: a line that
 * vanishes when it runs out is a line nobody can reorder from, and the branch
 * cannot tell "none left" apart from "never carried".
 */
export function buildInventoryRows(products: InventoryProduct[], locations: ReportLocation[], balances: InventoryBalanceRow[], vehiclesByProduct: Map<string, VehicleColumns> = new Map()): InventoryReportRow[] {
  const byProductLocation = new Map(balances.map((balance) => [`${balance.productId}:${balance.locationId}`, balance]));
  return products.map((product) => {
    const availableByLocation = Object.fromEntries(locations.map((location): [string, number] => {
      const balance = byProductLocation.get(`${product.id}:${location.id}`);
      // Nonpositive balances contribute no available stock to the comparison.
      return [location.id, balance ? Math.max(availableStock(balance), 0) : 0];
    }));
    const vehicles = vehiclesByProduct.get(product.id);
    return {
      id: product.id,
      productId: product.id,
      itemCode: product.itemCode,
      product: product.name,
      description: product.description ?? "",
      carModel: vehicles?.carModel ?? "",
      yearModel: vehicles?.yearModel ?? "",
      // Served by the product image route, which the report grant reaches too.
      imageUrl: product.imageKey ? `/api/products/${product.id}/image` : null,
      brand: product.brand ?? "Unbranded",
      productStatus: product.status,
      available: Object.values(availableByLocation).reduce((sum, quantity) => sum + quantity, 0),
      availableByLocation,
    };
  });
}

/*
 * What the available stock is worth, one figure per location. Priced the way
 * the branch would sell it -- its own branch price where one is set, the
 * product price otherwise -- because that is the rule customer-sales prices a
 * line by, so the valuation and the till cannot disagree.
 *
 * Cost would be the figure accounting wants and is not available: unitCost is
 * only written when stock arrives through Receive from Supplier, so every line
 * from the opening import still reads zero.
 *
 * Summed in centavos. Pesos are two-decimal values and a float sum over
 * thousands of lines leaves dust that shows up in the total.
 */
export function inventoryStockValue(
  rows: InventoryReportRow[],
  locations: ReportLocation[],
  basePrice: Map<string, number>,
  branchPrice: Map<string, number>,
): { byLocation: Map<string, number>; total: number; unpricedLines: number } {
  const byLocation = new Map<string, number>();
  let totalCents = 0;
  let unpricedLines = 0;
  for (const location of locations) {
    let cents = 0;
    for (const row of rows) {
      const quantity = row.availableByLocation[location.id] ?? 0;
      if (quantity <= 0) continue;
      const unit = branchPrice.get(`${row.productId}:${location.id}`) ?? basePrice.get(row.productId) ?? 0;
      if (unit <= 0) {
        unpricedLines += 1;
        continue;
      }
      cents += quantity * unit;
    }
    byLocation.set(location.id, cents / 100);
    totalCents += cents;
  }
  return { byLocation, total: totalCents / 100, unpricedLines };
}

export function unassignedWarrantyQuarantine(receivedQuantity: number, returnedQuantity: number, assignedClaimQuantity: number, releasedRepair: boolean) {
  return releasedRepair ? 0 : Math.max(receivedQuantity - returnedQuantity - assignedClaimQuantity, 0);
}

export function backjobReportDetails(row: {
  items: Array<Pick<BackjobItemDto, "productItemCode" | "productName">>;
  affectedProductItemCode: string | null;
  affectedProductName: string | null;
  legacyProductDescription: string | null;
}) {
  const items = row.items.length ? row.items : [{
    productItemCode: row.affectedProductItemCode,
    productName: row.affectedProductName ?? row.legacyProductDescription ?? "Not recorded",
  }];
  return {
    product: items.map((item) => `${item.productItemCode ? `${item.productItemCode} - ` : ""}${item.productName}`).join("; "),
    // Original item selections are not affected-unit quantities.
    quantity: null,
  };
}

function countBy(values: string[]): ReportBreakdown[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label));
}

function references(...values: Array<string | null>) {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].join(" / ");
}

async function reportContext(actor: AuthContext, rawQuery: unknown) {
  let query = reportQuerySchema.parse(rawQuery);
  // Each report is its own grant, so the role sees only what it was given.
  const capability = reportCapability(query.type);
  if (!capability) throw new AuthorizationError("Unknown report type");
  assertCapability(actor, capability);
  /*
   * Branches only, except for the two reports about stock itself. Sales,
   * Collections, Sales by Salesperson and Returns & Warranty are built from
   * what a branch sold, and a warehouse sells nothing, so the Stock Room sat in
   * each of those branch pickers offering a report that could only ever come
   * back empty. Inventory Summary and Stock Movement keep it: stock is held and
   * moved there, which is exactly what they measure.
   */
  const stockReport = query.type === "stock-movement" || query.type === "inventory-summary";
  const found = await prisma.location.findMany({ where: { id: locationFilter(actor), isActive: true, ...(stockReport ? {} : { type: "BRANCH" as const }) }, select: { id: true, code: true, name: true, type: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  /*
   * Inventory Summary is read across its columns, so their order is part of the
   * report: the Stock Room first, where goods land before a branch holds them,
   * then the branches by code. Every other report takes the list as a picker
   * and keeps the existing name order.
   */
  const locations: ReportLocation[] = query.type === "inventory-summary"
    ? [...found].sort((a, b) => Number(b.type === "WAREHOUSE") - Number(a.type === "WAREHOUSE") || a.code.localeCompare(b.code))
    : found;
  /*
   * Across every location by default, resolved before anything reads the scope.
   * One branch at a time was the old default, but the report is now a column
   * per location read side by side, and opening it on a single branch hides the
   * comparison it exists for.
   */
  if (query.type === "inventory-summary" && !query.locationId) query = { ...query, locationId: "all" };
  const allBranches = query.type === "inventory-summary" && query.locationId === "all";
  if (query.locationId && !allBranches && !locations.some((location) => location.id === query.locationId)) {
    throw new AuthorizationError("Report location is not an active authorized location");
  }
  const effectiveLocations = allBranches || !query.locationId ? locations : locations.filter((location) => location.id === query.locationId);
  const { filters, idsByPerson } = await options(query, locations, effectiveLocations);
  return { query, effectiveLocations, filters, idsByPerson };
}

export async function getReportOptions(actor: AuthContext, rawQuery: unknown) {
  return (await reportContext(actor, rawQuery)).filters;
}

/**
 * What each product fits, fetched once for every product on a page rather than
 * joined onto each line: these queries have no row limit, so a nested include
 * would repeat a product's whole fitment list for every line that sold it.
 *
 * Shared by both sales reports so one part is described identically wherever it
 * appears.
 */
/*
 * The same vehicles as fitmentByProductFor, kept in two columns instead of one
 * sentence, because the stock sheet this report is read against prints CAR
 * MODEL and YEAR MODEL side by side.
 */
async function vehicleColumnsFor(productIds: string[]): Promise<Map<string, VehicleColumns>> {
  const byProduct = new Map<string, VehicleColumns>();
  if (productIds.length === 0) return byProduct;
  const rows = await prisma.productVehicleCompatibility.findMany({
    where: { productId: { in: productIds } },
    select: { productId: true, make: true, model: true, yearsLabel: true, startYear: true, endYear: true },
    orderBy: [{ make: "asc" }, { model: "asc" }, { startYear: "asc" }],
  });
  const parts = new Map<string, { models: string[]; years: string[] }>();
  for (const row of rows) {
    const entry = parts.get(row.productId) ?? { models: [], years: [] };
    const model = [row.make, row.model].filter(Boolean).join(" ").trim();
    if (model && !entry.models.includes(model)) entry.models.push(model);
    const years = vehicleYears(row);
    if (years && !entry.years.includes(years)) entry.years.push(years);
    parts.set(row.productId, entry);
  }
  for (const [productId, entry] of parts) {
    byProduct.set(productId, { carModel: entry.models.join(", "), yearModel: entry.years.join(", ") });
  }
  return byProduct;
}

/** The years as the product screen reads them, from the label or the range. */
function vehicleYears(row: { yearsLabel: string | null; startYear: number | null; endYear: number | null }) {
  if (row.yearsLabel) return row.yearsLabel;
  if (!row.startYear) return "all years";
  if (row.startYear === row.endYear) return String(row.startYear);
  return `${row.startYear}-${row.endYear ?? "present"}`;
}

async function fitmentByProductFor(productIds: string[]): Promise<Map<string, string[]>> {
  const byProduct = new Map<string, string[]>();
  if (productIds.length === 0) return byProduct;
  const rows = await prisma.productVehicleCompatibility.findMany({
    where: { productId: { in: productIds } },
    select: { productId: true, make: true, model: true, yearsLabel: true, startYear: true, endYear: true },
    orderBy: [{ make: "asc" }, { model: "asc" }, { startYear: "asc" }],
  });
  for (const row of rows) {
    // The same reading the product screen shows.
    const years = row.yearsLabel
      ? row.yearsLabel
      : !row.startYear
        ? "all years"
        : row.startYear === row.endYear
          ? String(row.startYear)
          : `${row.startYear}-${row.endYear ?? "present"}`;
    const label = [row.make, row.model].filter(Boolean).join(" ");
    const existing = byProduct.get(row.productId) ?? [];
    existing.push(`${label} ${years}`.trim());
    byProduct.set(row.productId, existing);
  }
  return byProduct;
}

export async function getReport(actor: AuthContext, rawQuery: unknown): Promise<ReportResult> {
  const context = await reportContext(actor, rawQuery);
  const { effectiveLocations, filters, idsByPerson } = context;
  let query = context.query;
  /*
   * A selected salesperson means every record that person was attributed on,
   * not only the branch record the list happened to offer. An older link
   * naming one of their other ids still resolves to the same person.
   */
  const selectedPerson = query.salespersonId
    ? [...idsByPerson.values()].find((ids) => ids.includes(query.salespersonId as string))
    : undefined;
  if (query.salespersonId) {
    if (!selectedPerson) throw new AuthorizationError("Salesperson has no verified sales in the selected report scope");
    query = { ...query, salespersonId: selectedPerson[0] };
  }
  const salespersonFilter = selectedPerson ? { in: selectedPerson } : undefined;
  /*
   * Every record of one person answers to the same id from here on, so rows,
   * totals and the filter all treat them as the one salesperson they are.
   * Grouping still goes by id rather than by the name snapshot on the receipt,
   * which is what keeps a renamed salesperson in one pile.
   */
  const canonicalSalesperson = new Map<string, string>();
  for (const ids of idsByPerson.values()) for (const id of ids) canonicalSalesperson.set(id, ids[0]);
  const personId = (id: string | null) => id === null ? null : canonicalSalesperson.get(id) ?? id;
  const effectiveScope = effectiveLocations.map((location) => ({ id: location.id, label: `${location.code} - ${location.name}` }));
  const scopedLocation = { in: effectiveLocations.map((location) => location.id) };
  const undatedRange = dateRange(query, false);
  const base = { type: query.type, generatedAt: new Date().toISOString(), filters, effectiveScope };

  if (query.type === "sales") {
    const range = dateRange(query, true);
    /*
     * Dated by soldAt, the day the goods changed hands, so a branch that keys a
     * receipt late still books the sale in the month it happened. postedAt is
     * the keying moment and would move it.
     */
    const sales = await prisma.sale.findMany({
      where: {
        locationId: scopedLocation,
        status: "POSTED",
        salespersonId: salespersonFilter,
        /*
         * A direct sale is one receipt and carries its own method. An order
         * release is matched on the order's receipts instead, because that is
         * what the row reports: filtering the Sale's own column would both miss
         * an order paid by GCash whose release collected nothing -- that column
         * was defaulted to CASH -- and offer it under Cash.
         */
        ...(query.paymentMethod
          ? {
              OR: [
                { orderId: null, paymentMethod: query.paymentMethod },
                { order: { payments: { some: { status: "ACTIVE" as const, amount: { gt: 0 }, method: query.paymentMethod } } } },
              ],
            }
          : {}),
        // A release writes a Sale with an orderId; a direct sale has none.
        ...(query.source === "DIRECT_SALE" ? { orderId: null } : {}),
        ...(query.source === "CUSTOMER_ORDER" ? { orderId: { not: null } } : {}),
        soldAt: range.where,
      },
      select: {
        id: true, manualReceiptNumber: true, receiptIssued: true, orderId: true,
        soldAt: true, paymentMethod: true, totalAmount: true, discountAmount: true,
        salespersonId: true, salespersonName: true,
        location: { select: { name: true } },
        customer: { select: { name: true } },
        postedBy: { select: { name: true } },
        accountingReview: { select: { status: true } },
        refunds: { select: { amount: true } },
        lines: { select: { productId: true, productItemCode: true, productName: true, quantity: true, unitPrice: true } },
        /*
         * A sale line records only what was charged, so the price it was cut
         * from comes from the order it was released against. A direct sale has
         * no order and so no recorded list price, and its discount column stays
         * out of the panel.
         */
        order: {
          select: {
            lines: { select: { productItemCode: true, baseUnitPrice: true } },
            /*
             * What the order was actually paid by. Only receipts that collected
             * money: the release of an order already settled writes a zero row,
             * and a zero row has no method to report.
             */
            payments: {
              where: { status: "ACTIVE", amount: { gt: 0 } },
              select: { method: true },
              orderBy: { collectedAt: "asc" },
            },
          },
        },
      },
      orderBy: [{ soldAt: "desc" }, { id: "desc" }],
    });
    const salesFitment = await fitmentByProductFor(
      Array.from(new Set(sales.flatMap((sale) => sale.lines.map((line) => line.productId)))),
    );

    /*
     * Refunds are dated by the day the money went back, whatever month the sale
     * fell in, so a period already reported does not change underneath. They
     * are listed as well as subtracted: a net figure nobody can take apart is a
     * figure nobody can check.
     */
    const refunds = await prisma.refund.findMany({
      /*
       * Only refunds that reverse a sale this report counted. A cancelled or
       * amended order hands back a deposit, and a deposit was never a sale --
       * subtracting it here would take money out of a total it was never in.
       * POSTED_SALE is also the only kind where goods ever left to come back.
       */
      where: { kind: "POSTED_SALE", locationId: scopedLocation, refundedAt: range.where },
      select: {
        id: true, reference: true, amount: true, reason: true, refundedAt: true,
        location: { select: { name: true } },
        customer: { select: { name: true } },
      },
      orderBy: [{ refundedAt: "desc" }, { id: "desc" }],
    });

    const rows = sales.map((sale) => {
      const netAmount = sale.totalAmount.toNumber();
      const discountAmount = sale.discountAmount.toNumber();
      const listPrices = new Map((sale.order?.lines ?? []).map((line) => [line.productItemCode, line.baseUnitPrice.toNumber()]));
      return {
        id: sale.id,
        soldAt: sale.soldAt.toISOString(),
        manualReceiptNumber: sale.manualReceiptNumber,
        receiptIssued: sale.receiptIssued,
        branch: sale.location.name,
        customer: sale.customer?.name ?? "Guest",
        salespersonId: personId(sale.salespersonId),
        salesperson: sale.salespersonName ?? "Not recorded",
        encoder: sale.postedBy.name,
        source: (sale.orderId ? "Order Release" : "Direct Sale") as "Direct Sale" | "Order Release",
        paymentMethods: salePaymentMethods(sale),
        units: sale.lines.reduce((sum, line) => sum + line.quantity, 0),
        grossAmount: netAmount + discountAmount,
        discountAmount,
        netAmount,
        refundedAmount: sale.refunds.reduce((sum, refund) => sum + refund.amount.toNumber(), 0),
        verificationStatus: (sale.accountingReview?.status ?? "UNVERIFIED") as "VERIFIED" | "UNVERIFIED" | "MISMATCH_REPORTED",
        items: sale.lines.map((line) => {
          const unitPrice = line.unitPrice.toNumber();
          const listPrice = listPrices.get(line.productItemCode) ?? 0;
          return {
            itemCode: line.productItemCode,
            name: line.productName,
            quantity: line.quantity,
            listPrice,
            discount: Math.max(Math.round((listPrice - unitPrice) * 100) / 100, 0),
            unitPrice,
            amount: line.quantity * unitPrice,
            fitment: salesFitment.get(line.productId) ?? [],
          };
        }),
      };
    });

    const returns = refunds.map((refund) => ({
      id: refund.id,
      refundedAt: refund.refundedAt.toISOString(),
      reference: refund.reference,
      branch: refund.location?.name ?? "-",
      customer: refund.customer?.name ?? "Guest",
      amount: refund.amount.toNumber(),
      reason: refund.reason,
    }));

    const grossAmount = rows.reduce((sum, row) => sum + row.grossAmount, 0);
    const totalDiscount = rows.reduce((sum, row) => sum + row.discountAmount, 0);
    const totalReturns = returns.reduce((sum, row) => sum + row.amount, 0);
    const netAmount = grossAmount - totalDiscount - totalReturns;

    const branches = new Map<string, SalesReport["branchTotals"][number]>();
    for (const row of rows) {
      const total = branches.get(row.branch) ?? { branch: row.branch, receiptCount: 0, units: 0, netAmount: 0, percentage: 0 };
      total.receiptCount += 1;
      total.units += row.units;
      total.netAmount += row.netAmount;
      branches.set(row.branch, total);
    }
    // Returns belong to the branch that gave the money back.
    for (const row of returns) {
      const total = branches.get(row.branch) ?? { branch: row.branch, receiptCount: 0, units: 0, netAmount: 0, percentage: 0 };
      total.netAmount -= row.amount;
      branches.set(row.branch, total);
    }
    const branchNet = [...branches.values()].reduce((sum, total) => sum + total.netAmount, 0);
    for (const total of branches.values()) total.percentage = branchNet ? (total.netAmount / branchNet) * 100 : 0;

    const unverifiedRows = rows.filter((row) => row.verificationStatus !== "VERIFIED");
    const report: SalesReport = {
      ...base,
      type: "sales",
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      appliedFilters: selectedFilters(query, filters, range),
      unverified: {
        count: unverifiedRows.length,
        amount: unverifiedRows.reduce((sum, row) => sum + row.netAmount, 0),
      },
      rows,
      returns,
      branchTotals: [...branches.values()].sort((a, b) => a.branch.localeCompare(b.branch)),
      grandTotal: {
        receiptCount: rows.length,
        units: rows.reduce((sum, row) => sum + row.units, 0),
        grossAmount,
        totalDiscount,
        totalReturns,
        netAmount,
        averageSale: rows.length ? netAmount / rows.length : 0,
      },
    };
    return report;
  }

  if (query.type === "collections" || query.type === "salesperson-sales") {
    const range = dateRange(query, true);
    const view = query.view ?? "SALE_DATE";
    // Only a confirmed receipt has a verification date, so measuring on that
    // date already restricts the set; the other two views date by issue day.
    const reviewStatusFilter: Prisma.EnumAccountingReviewStatusFilter | undefined =
      view === "VERIFIED_DATE" ? { equals: "VERIFIED" } : view === "UNVERIFIED" ? { not: "VERIFIED" } : undefined;
    // The report reads the payment ledger, so every verified receipt is counted
    // once, on the day it was verified: a downpayment on its own date, the
    // balance settled at release on its own, and a forfeited downpayment on a
    // cancelled order without any release to hide behind.
    const orderKinds = ["ORDER_DOWNPAYMENT", "ORDER_PAYMENT", "ORDER_FINAL"] as const;
    const records = await prisma.payment.findMany({
      where: {
        locationId: scopedLocation,
        status: "ACTIVE",
        salespersonId: salespersonFilter,
        kind: query.source === "DIRECT_SALE" ? "DIRECT_SALE" : query.source === "CUSTOMER_ORDER" ? { in: [...orderKinds] } : undefined,
        method: query.paymentMethod,
        reviewStatus: reviewStatusFilter,
        // The period is measured on the day the receipt was issued by default,
        // so a printed month stops moving while Accounting works through its
        // queue. Accounting can switch it to its own verification dates.
        ...(view === "VERIFIED_DATE" ? { verifiedAt: range.where } : { collectedAt: range.where }),
      },
      select: {
        id: true, kind: true, receiptNumber: true, receiptBooklet: true, amount: true, method: true,
        salespersonId: true, salespersonName: true, verifiedAt: true, collectedAt: true, reviewStatus: true,
        customer: { select: { name: true } }, location: { select: { code: true, name: true } },
        collectedBy: { select: { name: true } },
        sale: { select: { receiptIssued: true, discountAmount: true, lines: { select: { productId: true, productItemCode: true, productName: true, quantity: true, unitPrice: true } } } },
        // For a downpayment or an instalment, which have no sale of their own:
        // what the money is being put towards.
        // baseUnitPrice comes along so a discounted line can say what the
        // branch price was before the discount was given.
        order: { select: { lines: { select: { productId: true, productItemCode: true, productName: true, quantity: true, baseUnitPrice: true, finalUnitPrice: true } } } },
      },
      orderBy: view === "VERIFIED_DATE" ? [{ verifiedAt: "desc" }, { id: "desc" }] : [{ collectedAt: "desc" }, { id: "desc" }],
    });
    // What the branch collected inside the period but Accounting has not
    // confirmed yet, so a printed report never hides its own gap.
    const pendingTotals = await prisma.payment.aggregate({
      where: {
        locationId: scopedLocation,
        status: "ACTIVE",
        salespersonId: salespersonFilter,
        kind: query.source === "DIRECT_SALE" ? "DIRECT_SALE" : query.source === "CUSTOMER_ORDER" ? { in: [...orderKinds] } : undefined,
        method: query.paymentMethod,
        reviewStatus: { not: "VERIFIED" },
        collectedAt: range.where,
      },
      _count: { _all: true },
      _sum: { amount: true },
    });
    const pending = { count: pendingTotals._count._all, amount: pendingTotals._sum.amount?.toNumber() ?? 0 };
    // Money handed back. A refund is not an edit of the receipt that brought the
    // money in — that receipt really was collected, and a period already
    // reported must not change underneath. It is a row of its own, carrying a
    // negative amount on the day the money went back, so every total below
    // subtracts it without any special case. The UNVERIFIED view is a queue of
    // receipts awaiting Accounting, which a refund never joins.
    const refundRecords = view === "UNVERIFIED" ? [] : await prisma.refund.findMany({
      where: {
        locationId: scopedLocation,
        salespersonId: salespersonFilter,
        method: query.paymentMethod,
        refundedAt: range.where,
        ...(query.source === "DIRECT_SALE"
          ? { kind: "POSTED_SALE", orderId: null }
          : query.source === "CUSTOMER_ORDER"
            ? { OR: [{ kind: "CANCELLED_ORDER" }, { kind: "AMENDED_ORDER" }, { kind: "POSTED_SALE", orderId: { not: null } }] }
            : {}),
      },
      select: {
        id: true, reference: true, kind: true, amount: true, method: true, acknowledgementNumber: true,
        orderId: true, refundedAt: true, salespersonId: true, salespersonName: true,
        customer: { select: { name: true } }, location: { select: { code: true, name: true } },
        refundedBy: { select: { name: true } },
        lines: { select: { productId: true, productItemCode: true, productName: true, quantity: true, unitPrice: true } },
      },
      orderBy: [{ refundedAt: "desc" }, { id: "desc" }],
    });

    /*
     * What each product fits, fetched once for every product on the page
     * rather than joined onto each line: this query has no row limit, so a
     * nested include would repeat a product's whole fitment list for every
     * line that sold it.
     */
    const productIds = Array.from(new Set([
      ...records.flatMap((row) => [...(row.sale?.lines ?? []), ...(row.order?.lines ?? [])].map((line) => line.productId)),
      ...refundRecords.flatMap((row) => row.lines.map((line) => line.productId)),
    ]));
    const fitmentByProduct = await fitmentByProductFor(productIds);

    /*
     * What the row is for. A released order is read through its sale lines,
     * which are what actually changed hands; the order's own lines are still
     * consulted for the branch price each line was discounted from, because a
     * sale line records only what was charged.
     */
    function buildItems(row: {
      sale: { lines: Array<{ productId: string; productItemCode: string; productName: string; quantity: number; unitPrice: Prisma.Decimal }> } | null;
      order: { lines: Array<{ productId: string; productItemCode: string; productName: string; quantity: number; baseUnitPrice: Prisma.Decimal; finalUnitPrice: Prisma.Decimal }> } | null;
    }) {
      const listPrices = new Map((row.order?.lines ?? []).map((line) => [line.productItemCode, line.baseUnitPrice.toNumber()]));
      const lines = row.sale?.lines ?? row.order?.lines ?? [];
      return lines.map((line) => {
        const unitPrice = "unitPrice" in line ? line.unitPrice.toNumber() : line.finalUnitPrice.toNumber();
        const listPrice = listPrices.get(line.productItemCode) ?? 0;
        return {
          itemCode: line.productItemCode,
          name: line.productName,
          quantity: line.quantity,
          listPrice,
          // A line charged at or above its list price was not discounted.
          discount: Math.max(Math.round((listPrice - unitPrice) * 100) / 100, 0),
          unitPrice,
          amount: line.quantity * unitPrice,
          fitment: fitmentByProduct.get(line.productId) ?? [],
        };
      });
    }

    const sourceLabels = {
      DIRECT_SALE: "Direct Sale",
      ORDER_DOWNPAYMENT: "Order Downpayment",
      ORDER_PAYMENT: "Order Payment",
      ORDER_FINAL: "Order Release",
    } as const;
    const paymentRows = records.map((row) => ({
      id: row.id,
      soldAt: row.collectedAt.toISOString(),
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      manualReceiptNumber: row.receiptBooklet ? `${row.receiptBooklet}-${row.receiptNumber}` : row.receiptNumber,
      // A release against an order already paid in full writes no receipt, so
      // the number above is the order's reference and must not read as one.
      receiptIssued: row.sale?.receiptIssued ?? true,
      branch: `${row.location.code} - ${row.location.name}`,
      customer: row.customer?.name ?? "Guest",
      salespersonId: personId(row.salespersonId),
      salesperson: row.salespersonName ?? "Unassigned",
      encoder: row.collectedBy.name,
      source: sourceLabels[row.kind],
      paymentMethod: row.method,
      // Units and discounts belong to the goods, which change hands once, on the
      // receipt that completes the sale. A downpayment moves money, not stock.
      units: row.sale?.lines.reduce((sum, line) => sum + line.quantity, 0) ?? 0,
      discountAmount: row.sale?.discountAmount.toNumber() ?? 0,
      totalAmount: row.amount.toNumber(),
      verificationStatus: row.reviewStatus,
      items: buildItems(row),
      itemsPending: !row.sale && Boolean(row.order),
    }));

    const refundRows = refundRecords.map((row) => ({
      id: row.id,
      soldAt: row.refundedAt.toISOString(),
      verifiedAt: row.refundedAt.toISOString(),
      manualReceiptNumber: row.acknowledgementNumber,
      receiptIssued: true,
      branch: `${row.location.code} - ${row.location.name}`,
      customer: row.customer?.name ?? "Guest",
      salespersonId: personId(row.salespersonId),
      salesperson: row.salespersonName ?? "Unassigned",
      encoder: row.refundedBy.name,
      source: row.kind === "POSTED_SALE" ? ("Sale Refund" as const) : ("Order Refund" as const),
      paymentMethod: row.method,
      // Negative, so a returned unit cancels the unit the sale counted.
      units: -row.lines.reduce((sum, line) => sum + line.quantity, 0),
      discountAmount: 0,
      totalAmount: -row.amount.toNumber(),
      verificationStatus: "VERIFIED" as const,
      // Negative like the row itself: these units came back.
      items: row.lines.map((line) => ({
        itemCode: line.productItemCode,
        name: line.productName,
        quantity: -line.quantity,
        listPrice: 0,
        discount: 0,
        unitPrice: line.unitPrice.toNumber(),
        amount: -(line.quantity * line.unitPrice.toNumber()),
        fitment: fitmentByProduct.get(line.productId) ?? [],
      })),
      itemsPending: false,
    }));

    // With nothing refunded the list is exactly what the database ordered,
    // ties included; re-sorting here would shuffle equal timestamps, because
    // JavaScript does not break them the way the database collation does.
    // Merging only happens when there is something to merge, and the sort is
    // stable, so payment rows keep their relative order within a date.
    const rows = refundRows.length === 0
      ? paymentRows
      : [...paymentRows, ...refundRows].sort((a, b) =>
          view === "VERIFIED_DATE"
            ? (b.verifiedAt ?? "").localeCompare(a.verifiedAt ?? "")
            : b.soldAt.localeCompare(a.soldAt),
        );
    const grandAmount = rows.reduce((sum, row) => sum + row.totalAmount, 0);
    const totals = new Map<string, { branch: string; transactionCount: number; units: number; totalAmount: number; percentage: number }>();
    for (const row of rows) {
      const total = totals.get(row.branch) ?? { branch: row.branch, transactionCount: 0, units: 0, totalAmount: 0, percentage: 0 };
      total.transactionCount += 1;
      total.units += row.units;
      total.totalAmount += row.totalAmount;
      totals.set(row.branch, total);
    }
    for (const total of totals.values()) total.percentage = grandAmount ? (total.totalAmount / grandAmount) * 100 : 0;
    const salesReport: CollectionsReport = {
      ...base, type: "collections", dateFrom: range.dateFrom, dateTo: range.dateTo, view, pending,
      verifiedTotal: {
        transactionCount: rows.filter((row) => row.verificationStatus === "VERIFIED").length,
        totalAmount: rows.filter((row) => row.verificationStatus === "VERIFIED").reduce((sum, row) => sum + row.totalAmount, 0),
      },
      unverifiedTotal: {
        transactionCount: rows.filter((row) => row.verificationStatus !== "VERIFIED").length,
        totalAmount: rows.filter((row) => row.verificationStatus !== "VERIFIED").reduce((sum, row) => sum + row.totalAmount, 0),
      },
      appliedFilters: selectedFilters(query, filters, range), rows,
      branchTotals: [...totals.values()].sort((a, b) => a.branch.localeCompare(b.branch)),
      grandTotal: {
        transactionCount: rows.length,
        units: rows.reduce((sum, row) => sum + row.units, 0),
        totalDiscount: rows.reduce((sum, row) => sum + row.discountAmount, 0),
        averageSale: rows.length ? grandAmount / rows.length : 0,
        totalAmount: grandAmount,
      },
    };
    if (query.type === "collections") return salesReport;

    const salespersonTotals = new Map<string | null, SalespersonSalesReport["salespersonTotals"][number]>();
    // Rows are newest verification first, with sale ID breaking ties; keep that first snapshot label.
    for (const row of rows) {
      const total = salespersonTotals.get(row.salespersonId) ?? {
        salespersonId: row.salespersonId,
        salesperson: row.salespersonId === null ? "Not recorded (legacy)" : row.salesperson,
        transactionCount: 0, units: 0, totalDiscount: 0, averageSale: 0, totalAmount: 0, percentage: 0,
      };
      total.transactionCount += 1;
      total.units += row.units;
      total.totalDiscount += row.discountAmount;
      total.totalAmount += row.totalAmount;
      salespersonTotals.set(row.salespersonId, total);
    }
    for (const total of salespersonTotals.values()) {
      total.averageSale = total.totalAmount / total.transactionCount;
      total.percentage = grandAmount ? (total.totalAmount / grandAmount) * 100 : 0;
    }
    return {
      ...salesReport, type: "salesperson-sales",
      salespersonTotals: [...salespersonTotals.values()].sort((a, b) => a.salesperson.localeCompare(b.salesperson) || (a.salespersonId ?? "").localeCompare(b.salespersonId ?? "")),
    };
  }

  if (query.type === "inventory-summary") {
    const productWhere: Prisma.ProductWhereInput = {
      ...(query.search ? { OR: [{ itemCode: { contains: query.search, mode: "insensitive" } }, { name: { contains: query.search, mode: "insensitive" } }] } : {}),
      brand: query.brand,
      status: query.productStatus,
    };
    const products = effectiveLocations.length ? await prisma.product.findMany({
      where: productWhere,
      select: { id: true, itemCode: true, name: true, description: true, imageKey: true, brand: true, status: true, reorderLevel: true, price: true },
      orderBy: { itemCode: "asc" },
    }) : [];
    const [balances, vehiclesByProduct, branchPrices] = await Promise.all([
      products.length ? prisma.inventoryBalance.findMany({
        where: { locationId: scopedLocation, productId: { in: products.map((product) => product.id) } },
        select: { id: true, productId: true, locationId: true, onHand: true, reserved: true, quarantined: true },
      }) : Promise.resolve([]),
      vehicleColumnsFor(products.map((product) => product.id)),
      /*
       * Read in one query for the whole page rather than included per product:
       * a branch price is the exception, not the rule, so the map is short.
       */
      products.length ? prisma.productBranchPrice.findMany({
        where: { locationId: scopedLocation, productId: { in: products.map((product) => product.id) } },
        select: { productId: true, locationId: true, price: true },
      }) : Promise.resolve([]),
    ]);
    const rows = buildInventoryRows(products, effectiveLocations, balances, vehiclesByProduct);
    const stockValue = inventoryStockValue(
      rows,
      effectiveLocations,
      // Rounded to whole centavos here so the sum stays integer arithmetic.
      new Map(products.map((product) => [product.id, product.price ? Math.round(product.price.toNumber() * 100) : 0])),
      new Map(branchPrices.map((entry) => [`${entry.productId}:${entry.locationId}`, Math.round(entry.price.toNumber() * 100)])),
    );
    return {
      ...base, type: "inventory-summary", dateFrom: null, dateTo: null, appliedFilters: selectedFilters(query, filters, undatedRange),
      locations: effectiveLocations.map((location) => ({ id: location.id, code: location.code, name: location.name })),
      rows,
      branchTotals: effectiveLocations.map((location) => ({
        locationId: location.id,
        available: rows.reduce((sum, row) => sum + row.availableByLocation[location.id], 0),
        value: stockValue.byLocation.get(location.id) ?? 0,
      })),
      totals: {
        productCount: rows.length,
        locationCount: effectiveLocations.length,
        available: rows.reduce((sum, row) => sum + row.available, 0),
        value: stockValue.total,
        unpricedLines: stockValue.unpricedLines,
      },
    };
  }

  if (query.type === "stock-movement") {
    const movementRange = dateRange(query, true);
    // Pace is measured against the days actually covered by the filter.
    const periodDays = movementRange.dateFrom && movementRange.dateTo
      ? Math.max(1, Math.round((manilaDayBoundary(movementRange.dateTo, true).getTime() - manilaDayBoundary(movementRange.dateFrom).getTime()) / 86_400_000))
      : 30;
    const productWhere: Prisma.ProductWhereInput = {
      ...(query.search ? { OR: [{ itemCode: { contains: query.search, mode: "insensitive" } }, { name: { contains: query.search, mode: "insensitive" } }] } : {}),
      brand: query.brand,
    };
    const products = effectiveLocations.length ? await prisma.product.findMany({
      where: productWhere,
      select: { id: true, itemCode: true, name: true, brand: true },
      orderBy: { itemCode: "asc" },
    }) : [];
    const productIds = products.map((product) => product.id);
    const [balances, soldLines] = await Promise.all([
      productIds.length ? prisma.inventoryBalance.findMany({
        where: { locationId: scopedLocation, productId: { in: productIds } },
        select: { id: true, productId: true, locationId: true, onHand: true, reserved: true, quarantined: true },
      }) : Promise.resolve([]),
      // Stock that physically left the shelf, verified or not. A voided sale put
      // its units back, so it is excluded: this has to match a physical count.
      productIds.length ? prisma.saleLine.findMany({
        where: {
          productId: { in: productIds },
          sale: { status: "POSTED", locationId: scopedLocation, postedAt: movementRange.where },
        },
        select: { productId: true, quantity: true, unitPrice: true, sale: { select: { locationId: true, postedAt: true } } },
      }) : Promise.resolve([]),
    ]);

    const soldByKey = new Map<string, { units: number; amount: number; lastSoldAt: Date }>();
    for (const line of soldLines) {
      const key = `${line.sale.locationId}|${line.productId}`;
      const current = soldByKey.get(key);
      const amount = line.quantity * line.unitPrice.toNumber();
      if (!current) soldByKey.set(key, { units: line.quantity, amount, lastSoldAt: line.sale.postedAt });
      else {
        current.units += line.quantity;
        current.amount += amount;
        if (line.sale.postedAt > current.lastSoldAt) current.lastSoldAt = line.sale.postedAt;
      }
    }

    const balanceByKey = new Map(balances.map((balance) => [`${balance.locationId}|${balance.productId}`, balance]));
    const rows: StockMovementReport["rows"] = [];
    for (const location of effectiveLocations) {
      for (const product of products) {
        const key = `${location.id}|${product.id}`;
        const balance = balanceByKey.get(key);
        const sold = soldByKey.get(key);
        // A product this branch has never stocked and never sold is not a
        // finding, it is noise on a count sheet.
        if (!balance && !sold) continue;
        const onHand = balance?.onHand ?? 0;
        const reserved = balance?.reserved ?? 0;
        const quarantined = balance?.quarantined ?? 0;
        const available = availableStock({ onHand, reserved, quarantined });
        const soldUnits = sold?.units ?? 0;
        rows.push({
          id: key,
          productId: product.id,
          locationId: location.id,
          itemCode: product.itemCode,
          product: product.name,
          brand: product.brand ?? "No brand",
          branch: `${location.code} - ${location.name}`,
          onHand,
          reserved,
          quarantined,
          available,
          soldUnits,
          soldAmount: sold?.amount ?? 0,
          lastSoldAt: sold?.lastSoldAt.toISOString() ?? null,
          daysPerSale: daysPerSale(soldUnits, periodDays),
          grade: stockMovementGrade(soldUnits, periodDays),
        });
      }
    }
    const filtered = query.movement ? rows.filter((row) => row.grade === query.movement) : rows;
    // Slowest first: the dead stock a monthly review is looking for is on top.
    filtered.sort((left, right) => left.soldUnits - right.soldUnits || right.available - left.available || left.itemCode.localeCompare(right.itemCode) || left.branch.localeCompare(right.branch));
    return {
      ...base, type: "stock-movement", dateFrom: movementRange.dateFrom, dateTo: movementRange.dateTo,
      appliedFilters: selectedFilters(query, filters, movementRange), rows: filtered, periodDays,
      totals: {
        productCount: new Set(filtered.map((row) => row.productId)).size,
        locationCount: new Set(filtered.map((row) => row.locationId)).size,
        onHand: filtered.reduce((sum, row) => sum + row.onHand, 0),
        available: filtered.reduce((sum, row) => sum + row.available, 0),
        soldUnits: filtered.reduce((sum, row) => sum + row.soldUnits, 0),
        soldAmount: filtered.reduce((sum, row) => sum + row.soldAmount, 0),
        noMovementCount: filtered.filter((row) => row.grade === "NO_MOVEMENT").length,
        slowCount: filtered.filter((row) => row.grade === "SLOW").length,
        fastCount: filtered.filter((row) => row.grade === "FAST").length,
      },
    };
  }

  const range = dateRange(query, true);
  const scope = { locationId: scopedLocation, createdAt: range.where };
  const [backjobs, warranties, claims] = await Promise.all([
    query.caseType && query.caseType !== "BACKJOB" ? Promise.resolve([]) : prisma.backjob.findMany({
      where: scope,
      select: {
        id: true, createdAt: true, reference: true, locationCode: true, locationName: true, customerName: true, affectedProductItemCode: true,
        affectedProductName: true, legacyProductDescription: true, status: true, coverage: true, originalSaleReference: true, originalReceiptNumber: true,
        items: { select: { productItemCode: true, productName: true }, orderBy: { position: "asc" } },
        installerName: true, scheduledFor: true, chargeableAmount: true, originalSale: { select: { salespersonName: true } },
      },
    }),
    query.caseType && query.caseType !== "CUSTOMER_WARRANTY" ? Promise.resolve([]) : prisma.customerWarranty.findMany({
      where: scope,
      select: {
        id: true, createdAt: true, reference: true, locationCode: true, locationName: true, customerName: true, productName: true, productItemCode: true,
        claimQuantity: true, receivedQuantity: true, returnedQuantity: true, status: true, resolution: true, saleReference: true, receiptNumber: true,
        targetDate: true, replacementItemCode: true, replacementProductName: true, sale: { select: { salespersonName: true } },
        supplierClaims: { select: { reference: true, lines: { select: { quarantinedQuantity: true } } }, orderBy: { createdAt: "asc" } },
      },
    }),
    query.caseType && query.caseType !== "SUPPLIER_CLAIM" ? Promise.resolve([]) : prisma.supplierClaim.findMany({
      where: scope,
      select: {
        id: true, createdAt: true, reference: true, locationCode: true, locationName: true, supplierName: true, status: true, targetDate: true,
        sourceReceipt: { select: { reference: true } }, customerWarranty: { select: { reference: true, saleReference: true, receiptNumber: true, sale: { select: { salespersonName: true } } } },
        lines: { select: { productName: true, productItemCode: true, claimedQuantity: true, openQuarantinedQuantity: true } },
        settlements: { select: { type: true, amount: true } },
      },
    }),
  ]);
  const now = new Date();
  const candidates = [
    ...backjobs.map((row) => ({
      id: row.id, recordType: "Backjob" as const, caseDate: row.createdAt.toISOString(), reference: row.reference,
      originalReference: references(row.originalSaleReference, row.originalReceiptNumber), branch: `${row.locationCode} - ${row.locationName}`, party: row.customerName,
      ...backjobReportDetails(row), assignedPersonnel: row.installerName ?? "Unassigned",
      salesperson: row.originalSale?.salespersonName ?? "Unassigned", status: row.status,
      resolution: row.coverage === "PENDING" ? "Unresolved" : row.coverage, targetDate: row.scheduledFor?.toISOString() ?? null,
      overdue: Boolean(row.scheduledFor && row.scheduledFor < now && !CLOSED_BACKJOB.has(row.status)), linkedCase: "",
      unresolvedQuarantinedQuantity: 0, backjobChargeAmount: row.coverage === "CHARGEABLE" ? row.chargeableAmount.toNumber() : null, supplierRefundAmount: 0, supplierCreditAmount: 0,
    })),
    ...warranties.map((row) => {
      const assignedClaimQuantity = row.supplierClaims.reduce((claimSum, claim) => claimSum + claim.lines.reduce((lineSum, line) => lineSum + line.quarantinedQuantity, 0), 0);
      const releasedRepair = row.resolution === "REPAIR" && ["RELEASED", "COMPLETED"].includes(row.status);
      return {
        id: row.id, recordType: "Customer Warranty" as const, caseDate: row.createdAt.toISOString(), reference: row.reference,
        originalReference: references(row.saleReference, row.receiptNumber), branch: `${row.locationCode} - ${row.locationName}`, party: row.customerName,
        product: `${row.productItemCode} - ${row.productName}${row.replacementProductName ? ` -> ${row.replacementItemCode ?? ""} ${row.replacementProductName}` : ""}`,
        quantity: row.claimQuantity, assignedPersonnel: "Not recorded", salesperson: row.sale?.salespersonName ?? "Unassigned",
        status: row.status, resolution: row.resolution ?? "Unresolved", targetDate: row.targetDate?.toISOString() ?? null,
        overdue: Boolean(row.targetDate && row.targetDate < now && !CLOSED_WARRANTY.has(row.status)),
        linkedCase: row.supplierClaims.map((claim) => claim.reference).join(", "),
        unresolvedQuarantinedQuantity: unassignedWarrantyQuarantine(row.receivedQuantity, row.returnedQuantity, assignedClaimQuantity, releasedRepair),
        backjobChargeAmount: null, supplierRefundAmount: 0, supplierCreditAmount: 0,
      };
    }),
    ...claims.map((row) => {
      const resolutions = [...new Set(row.settlements.map((settlement) => settlement.type))];
      return {
        id: row.id, recordType: "Supplier Claim" as const, caseDate: row.createdAt.toISOString(), reference: row.reference,
        originalReference: references(row.sourceReceipt?.reference ?? row.customerWarranty?.saleReference ?? null, row.customerWarranty?.receiptNumber ?? null), branch: `${row.locationCode} - ${row.locationName}`, party: row.supplierName,
        product: row.lines.map((line) => `${line.productItemCode} - ${line.productName}`).join(", "),
        quantity: row.lines.reduce((sum, line) => sum + line.claimedQuantity, 0), assignedPersonnel: "Not recorded",
        salesperson: row.customerWarranty?.sale?.salespersonName ?? "Not applicable", status: row.status,
        resolution: resolutions.length ? resolutions.join(", ") : "Unresolved", targetDate: row.targetDate?.toISOString() ?? null,
        overdue: Boolean(row.targetDate && row.targetDate < now && !CLOSED_CLAIM.has(row.status)), linkedCase: row.customerWarranty?.reference ?? "",
        unresolvedQuarantinedQuantity: row.lines.reduce((sum, line) => sum + line.openQuarantinedQuantity, 0),
        backjobChargeAmount: null,
        supplierRefundAmount: row.settlements.filter((settlement) => settlement.type === "REFUND").reduce((sum, settlement) => sum + settlement.amount.toNumber(), 0),
        supplierCreditAmount: row.settlements.filter((settlement) => settlement.type === "CREDIT").reduce((sum, settlement) => sum + settlement.amount.toNumber(), 0),
      };
    }),
  ];
  const needle = query.entitySearch?.toLocaleLowerCase();
  const rows = candidates.filter((row) => {
    if (query.status && row.status !== query.status) return false;
    if (query.resolution && !row.resolution.split(", ").includes(query.resolution)) return false;
    if (needle && ![row.party, row.product, row.salesperson, row.assignedPersonnel].some((value) => value.toLocaleLowerCase().includes(needle))) return false;
    return true;
  }).sort((a, b) => b.caseDate.localeCompare(a.caseDate));
  const open = rows.filter((row) => !["COMPLETED", "CANCELLED", "REJECTED"].includes(row.status)).length;
  return {
    ...base, type: "returns-warranty", dateFrom: range.dateFrom, dateTo: range.dateTo,
    appliedFilters: selectedFilters(query, filters, range), rows,
    totals: {
      total: rows.length, open, completed: rows.filter((row) => row.status === "COMPLETED").length,
      overdue: rows.filter((row) => row.overdue).length,
      unresolvedQuarantinedQuantity: rows.reduce((sum, row) => sum + row.unresolvedQuarantinedQuantity, 0),
      backjobChargeAmount: rows.reduce((sum, row) => sum + (row.backjobChargeAmount ?? 0), 0),
      supplierRefundAmount: rows.reduce((sum, row) => sum + row.supplierRefundAmount, 0),
      supplierCreditAmount: rows.reduce((sum, row) => sum + row.supplierCreditAmount, 0),
      byType: countBy(rows.map((row) => row.recordType)), byStatus: countBy(rows.map((row) => row.status)),
      byBranch: countBy(rows.map((row) => row.branch)), byResolution: countBy(rows.flatMap((row) => row.resolution.split(", "))),
    },
  };
}

export function queryFromSearchParams(searchParams: URLSearchParams): ReportQuery {
  const raw: Record<string, string | string[]> = {};
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    if (values.length > 1) raw[key] = values;
    else if (values[0] !== undefined) raw[key] = values[0];
  }
  return reportQuerySchema.parse(raw);
}
