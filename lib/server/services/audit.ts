import "server-only";

import { z } from "zod";

import {
  AUDIT_CATEGORIES,
  type AuditCategory,
  type AuditEntryDto,
  type AuditItemDto,
  type AuditTrailDto,
} from "@/lib/contracts/audit";
import { auditExemptUsers, isAuditExemptLabel } from "@/lib/server/audit-exempt";
import { manilaDayRange } from "@/lib/manila-day";
import { assertCapability, type AuthContext } from "@/lib/server/authorization";
import { prisma } from "@/lib/server/prisma";

// Every source is read with this ceiling so one busy module cannot starve the
// others out of a merged page. The response reports when a ceiling was hit.
const SOURCE_LIMIT = 500;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const auditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  category: z.enum(AUDIT_CATEGORIES).optional(),
  search: z.string().trim().max(200).default(""),
  dateFrom: date.optional(),
  dateTo: date.optional(),
});

export type AuditQuery = z.infer<typeof auditQuerySchema>;

function humanize(value: string) {
  return value
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function money(value: { toNumber: () => number }) {
  return `₱${value.toNumber().toLocaleString("en-PH", { minimumFractionDigits: 2 })}`;
}

function entry(
  id: string,
  occurredAt: Date,
  category: AuditCategory,
  action: string,
  actor: string | null | undefined,
  reference: string,
  location: string,
  details: string,
  extra: { items?: AuditItemDto[]; facts?: Array<{ label: string; value: string }> } = {},
): AuditEntryDto {
  return {
    id,
    occurredAt: occurredAt.toISOString(),
    category,
    action,
    actor: actor ?? "Unknown user",
    reference,
    location,
    details,
    ...(extra.items?.length ? { items: extra.items } : {}),
    ...(extra.facts?.length ? { facts: extra.facts } : {}),
  };
}

/**
 * The window the filter asks for, as Manila calendar days.
 *
 * It used to be cut in UTC -- midnight to 23:59:59.999 of the typed day with a
 * `Z` on the end -- which is 08:00 Manila to 08:00 the next morning. A fifth of
 * the trail is written before 08:00, so "today" dropped everything logged
 * before the shop opened and pulled in the following morning instead.
 */
function occurredAtFilter(query: AuditQuery) {
  return manilaDayRange(query.dateFrom, query.dateTo);
}

/**
 * Whether an entry's own moment is inside the window.
 *
 * A derived source fetches a row when any one of its timestamps is in range --
 * an order is read for its release, a transfer for its receipt -- and then
 * writes an entry for every timestamp that row carries. Those other entries are
 * dated whenever they happened, which is how an order created in October turned
 * up under a filter set to one day in November. Each entry is kept or dropped
 * on its own date, so a source cannot widen the window by being read through a
 * different column.
 */
function withinRange(occurredAt: string, range: ReturnType<typeof occurredAtFilter>) {
  if (!range) return true;
  const at = new Date(occurredAt);
  if (range.gte && at < range.gte) return false;
  if (range.lt && at >= range.lt) return false;
  return true;
}

async function inventoryEntries(range: ReturnType<typeof occurredAtFilter>) {
  const movements = await prisma.inventoryMovement.findMany({
    where: range ? { occurredAt: range } : undefined,
    orderBy: { occurredAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      product: { select: { itemCode: true, name: true } },
      location: { select: { name: true } },
      actor: { select: { name: true } },
    },
  });
  return movements.map((movement) => entry(
    `movement-${movement.id}`,
    movement.occurredAt,
    "Inventory",
    humanize(movement.type),
    movement.actor?.name,
    movement.reference ?? "-",
    movement.location?.name ?? "-",
    `${movement.quantity > 0 ? "+" : ""}${movement.quantity} ${movement.product.itemCode} ${movement.product.name}${movement.remarks ? `. ${movement.remarks}` : ""}`,
    {
      items: [{ name: `${movement.product.itemCode} ${movement.product.name}`, quantity: movement.quantity }],
      facts: [
        { label: "Movement type", value: humanize(movement.type) },
        ...(movement.remarks ? [{ label: "Reason", value: movement.remarks }] : []),
      ],
    },
  ));
}

async function receiptEntries(range: ReturnType<typeof occurredAtFilter>) {
  const receipts = await prisma.stockReceipt.findMany({
    where: range ? { receivedAt: range } : undefined,
    orderBy: { receivedAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      location: { select: { name: true } },
      supplier: { select: { name: true } },
      receivedBy: { select: { name: true } },
    },
  });
  return receipts.map((receipt) => entry(
    `receipt-${receipt.id}`,
    receipt.receivedAt,
    "Inventory",
    "Supplier Receipt Recorded",
    receipt.receivedBy.name,
    receipt.reference,
    receipt.location.name,
    `Received from ${receipt.supplier.name}`,
  ));
}

async function saleEntries(range: ReturnType<typeof occurredAtFilter>) {
  const sales = await prisma.sale.findMany({
    where: range ? { OR: [{ postedAt: range }, { correctedAt: range }] } : undefined,
    orderBy: { postedAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      location: { select: { name: true } },
      customer: { select: { name: true } },
      postedBy: { select: { name: true } },
      correctedBy: { select: { name: true } },
      lines: { select: { productItemCode: true, productName: true, quantity: true, unitPrice: true } },
    },
  });
  const rows: AuditEntryDto[] = [];
  for (const sale of sales) {
    const who = sale.customer?.name ?? "Guest";
    const items = sale.lines.map((line) => ({
      name: `${line.productItemCode} ${line.productName}`,
      quantity: line.quantity,
      amount: money(line.unitPrice),
    }));
    const pieces = sale.lines.reduce((sum, line) => sum + line.quantity, 0);
    const saleFacts = [
      { label: "Customer", value: who },
      { label: "Receipt number", value: sale.manualReceiptNumber },
      { label: "Pieces", value: String(pieces) },
      { label: "Payment method", value: humanize(sale.paymentMethod) },
      { label: "Discount", value: money(sale.discountAmount) },
      { label: "Amount paid", value: money(sale.amountPaid) },
      { label: "Sale total", value: money(sale.totalAmount) },
    ];
    rows.push(entry(
      `sale-posted-${sale.id}`,
      sale.postedAt,
      "Sales",
      sale.orderId ? "Customer Order Sale Posted" : "Direct Sale Posted",
      sale.postedBy.name,
      sale.reference,
      sale.location.name,
      // Read from the sale as it stands. Where it was corrected since, these are
      // not the figures it was posted with, and the entry says so.
      `Receipt ${sale.manualReceiptNumber} for ${who}, ${pieces} ${pieces === 1 ? "piece" : "pieces"}, ${money(sale.totalAmount)}${sale.correctedAt ? " (as it stands now; the sale was corrected later)" : ""}`,
      { items, facts: saleFacts },
    ));
    if (sale.correctedAt) {
      rows.push(entry(
        `sale-corrected-${sale.id}`,
        sale.correctedAt,
        "Sales",
        sale.status === "VOIDED" ? "Sale Voided" : "Sale Corrected",
        sale.correctedBy?.name,
        sale.reference,
        sale.location.name,
        `Receipt ${sale.manualReceiptNumber} for ${who}`,
        { items, facts: saleFacts },
      ));
    }
  }
  return rows;
}

async function correctionEntries(range: ReturnType<typeof occurredAtFilter>) {
  const requests = await prisma.saleCorrectionRequest.findMany({
    where: range ? { OR: [{ requestedAt: range }, { resolvedAt: range }] } : undefined,
    orderBy: { requestedAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      sale: { select: { reference: true, manualReceiptNumber: true, location: { select: { name: true } } } },
      requestedBy: { select: { name: true } },
      resolvedBy: { select: { name: true } },
    },
  });
  const rows: AuditEntryDto[] = [];
  for (const request of requests) {
    rows.push(entry(
      `correction-requested-${request.id}`,
      request.requestedAt,
      "Sales",
      "Sale Correction Requested",
      request.requestedBy.name,
      request.sale.reference,
      request.sale.location.name,
      `${humanize(request.reason)}. ${request.note}`,
    ));
    if (request.resolvedAt) {
      rows.push(entry(
        `correction-resolved-${request.id}`,
        request.resolvedAt,
        "Sales",
        `Sale Correction ${humanize(request.status)}`,
        request.resolvedBy?.name,
        request.sale.reference,
        request.sale.location.name,
        `${request.resolution ? humanize(request.resolution) : "Resolved"}${request.resolutionNote ? `. ${request.resolutionNote}` : ""}`,
      ));
    }
  }
  return rows;
}

async function reviewEntries(range: ReturnType<typeof occurredAtFilter>) {
  const reviews = await prisma.saleAccountingReview.findMany({
    where: range
      ? { OR: [{ reviewedAt: range }, { resolvedAt: range }, { branchRespondedAt: range }] }
      : { OR: [{ reviewedAt: { not: null } }, { resolvedAt: { not: null } }, { branchRespondedAt: { not: null } }] },
    orderBy: { reviewedAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      sale: { select: { reference: true, manualReceiptNumber: true, location: { select: { name: true } } } },
      reviewedBy: { select: { name: true } },
      resolvedBy: { select: { name: true } },
      branchRespondedBy: { select: { name: true } },
    },
  });
  const rows: AuditEntryDto[] = [];
  for (const review of reviews) {
    const place = review.sale.location.name;
    if (review.reviewedAt) {
      rows.push(entry(
        `review-${review.id}`,
        review.reviewedAt,
        "Receipt Verification",
        review.status === "MISMATCH_REPORTED" ? "Mismatch Reported" : "Receipt Verified",
        review.reviewedBy?.name,
        review.sale.reference,
        place,
        `Receipt ${review.sale.manualReceiptNumber}${review.mismatchCategory ? `. ${review.mismatchCategory}` : ""}${review.notes ? `. ${review.notes}` : ""}`,
      ));
    }
    if (review.branchRespondedAt) {
      rows.push(entry(
        `review-response-${review.id}`,
        review.branchRespondedAt,
        "Receipt Verification",
        "Branch Response Submitted",
        review.branchRespondedBy?.name,
        review.sale.reference,
        place,
        `${review.branchResponse ? humanize(review.branchResponse) : "Response"}${review.branchResponseNote ? `. ${review.branchResponseNote}` : ""}`,
      ));
    }
    if (review.resolvedAt) {
      rows.push(entry(
        `review-resolved-${review.id}`,
        review.resolvedAt,
        "Receipt Verification",
        "Mismatch Resolved",
        review.resolvedBy?.name,
        review.sale.reference,
        place,
        `${review.resolutionAction ? humanize(review.resolutionAction) : "Resolved"}${review.resolutionNote ? `. ${review.resolutionNote}` : ""}`,
      ));
    }
  }
  return rows;
}

async function orderEntries(range: ReturnType<typeof occurredAtFilter>) {
  const orders = await prisma.customerOrder.findMany({
    where: range ? { OR: [{ createdAt: range }, { releasedAt: range }, { cancelledAt: range }] } : undefined,
    orderBy: { createdAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      location: { select: { name: true } },
      customer: { select: { name: true } },
      createdBy: { select: { name: true } },
      releasedBy: { select: { name: true } },
      cancelledBy: { select: { name: true } },
      lines: { select: { productItemCode: true, productName: true, quantity: true, finalUnitPrice: true } },
    },
  });
  const rows: AuditEntryDto[] = [];
  for (const order of orders) {
    const items = order.lines.map((line) => ({
      name: `${line.productItemCode} ${line.productName}`,
      quantity: line.quantity,
      amount: money(line.finalUnitPrice),
    }));
    const pieces = order.lines.reduce((sum, line) => sum + line.quantity, 0);
    rows.push(entry(
      `order-created-${order.id}`,
      order.createdAt,
      "Customer Orders",
      `${humanize(order.type)} Booked`,
      order.createdBy.name,
      order.reference,
      order.location.name,
      `${order.customer.name}, ${pieces} ${pieces === 1 ? "piece" : "pieces"}, total ${money(order.totalAmount)}`,
      { items, facts: [
        { label: "Customer", value: order.customer.name },
        { label: "Order type", value: humanize(order.type) },
        { label: "Order total", value: money(order.totalAmount) },
      ] },
    ));
    if (order.releasedAt) {
      rows.push(entry(
        `order-released-${order.id}`,
        order.releasedAt,
        "Customer Orders",
        "Order Released",
        order.releasedBy?.name,
        order.reference,
        order.location.name,
        `${order.customer.name}${order.finalReceiptNumber ? `, receipt ${order.finalReceiptNumber}` : ""}`,
      ));
    }
    if (order.cancelledAt) {
      rows.push(entry(
        `order-cancelled-${order.id}`,
        order.cancelledAt,
        "Customer Orders",
        "Order Cancelled",
        order.cancelledBy?.name,
        order.reference,
        order.location.name,
        `${order.customer.name}${order.cancellationNote ? `. ${order.cancellationNote}` : ""}`,
      ));
    }
  }
  return rows;
}

async function transferEntries(range: ReturnType<typeof occurredAtFilter>) {
  const transfers = await prisma.stockTransfer.findMany({
    where: range
      ? { OR: [{ createdAt: range }, { finalizedAt: range }, { dispatchedAt: range }, { receivedAt: range }, { cancelledAt: range }] }
      : undefined,
    orderBy: { createdAt: "desc" },
    take: SOURCE_LIMIT,
    include: {
      source: { select: { name: true, code: true } },
      destination: { select: { name: true, code: true } },
      createdBy: { select: { name: true } },
      finalizedBy: { select: { name: true } },
      dispatchedBy: { select: { name: true } },
      receivedBy: { select: { name: true } },
      cancelledBy: { select: { name: true } },
      lines: { select: { requestedQuantity: true, dispatchedQuantity: true, product: { select: { itemCode: true, name: true } } } },
    },
  });
  const rows: AuditEntryDto[] = [];
  for (const transfer of transfers) {
    const place = transfer.destination.name;
    const items = transfer.lines.map((line) => ({
      name: `${line.product.itemCode} ${line.product.name}`,
      quantity: line.dispatchedQuantity || line.requestedQuantity,
    }));
    const pieces = items.reduce((sum, item) => sum + (item.quantity ?? 0), 0);
    const steps: Array<[string, Date | null, string | null | undefined]> = [
      ["Transfer Drafted", transfer.createdAt, transfer.createdBy.name],
      ["Transfer Finalized", transfer.finalizedAt, transfer.finalizedBy?.name],
      ["Transfer Dispatched", transfer.dispatchedAt, transfer.dispatchedBy?.name],
      ["Transfer Received", transfer.receivedAt, transfer.receivedBy?.name],
      ["Transfer Cancelled", transfer.cancelledAt, transfer.cancelledBy?.name],
    ];
    for (const [action, at, actor] of steps) {
      if (!at) continue;
      rows.push(entry(
        `transfer-${action.toLowerCase().replaceAll(" ", "-")}-${transfer.id}`,
        at,
        "Stock Transfers",
        action,
        actor,
        transfer.reference,
        place,
        `${pieces} ${pieces === 1 ? "piece" : "pieces"} to ${place}`,
        { items, facts: [
          { label: "From", value: `${transfer.source.name} (${transfer.source.code})` },
          { label: "To", value: `${transfer.destination.name} (${transfer.destination.code})` },
          { label: "Status now", value: humanize(transfer.status) },
        ] },
      ));
    }
  }
  return rows;
}

async function transferCaseEntries(range: ReturnType<typeof occurredAtFilter>) {
  const [discrepancies, investigations, resolutions] = await Promise.all([
    prisma.stockTransferDiscrepancy.findMany({
      where: range ? { reportedAt: range } : undefined,
      orderBy: { reportedAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        reportedBy: { select: { name: true } },
        transfer: { select: { reference: true, source: { select: { name: true, code: true } }, destination: { select: { name: true, code: true } } } },
      },
    }),
    prisma.stockTransferInvestigation.findMany({
      where: range ? { submittedAt: range } : undefined,
      orderBy: { submittedAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        submittedBy: { select: { name: true } },
        transfer: { select: { reference: true, source: { select: { name: true, code: true } }, destination: { select: { name: true, code: true } } } },
      },
    }),
    prisma.stockTransferResolution.findMany({
      where: range ? { postedAt: range } : undefined,
      orderBy: { postedAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        postedBy: { select: { name: true } },
        transfer: { select: { reference: true, source: { select: { name: true, code: true } }, destination: { select: { name: true, code: true } } } },
      },
    }),
  ]);
  return [
    ...discrepancies.map((row) => entry(
      `discrepancy-${row.id}`,
      row.reportedAt,
      "Stock Transfers",
      "Discrepancy Reported",
      row.reportedBy.name,
      row.transfer.reference,
      row.transfer.destination.name,
      "Branch reported a difference between the delivery and the transfer",
      { facts: [
        { label: "From", value: `${row.transfer.source.name} (${row.transfer.source.code})` },
        { label: "To", value: `${row.transfer.destination.name} (${row.transfer.destination.code})` },
      ] },
    )),
    ...investigations.map((row) => entry(
      `investigation-${row.id}`,
      row.submittedAt,
      "Stock Transfers",
      "Discrepancy Investigated",
      row.submittedBy.name,
      row.transfer.reference,
      row.transfer.destination.name,
      "Investigation findings submitted",
      { facts: [
        { label: "From", value: `${row.transfer.source.name} (${row.transfer.source.code})` },
        { label: "To", value: `${row.transfer.destination.name} (${row.transfer.destination.code})` },
      ] },
    )),
    ...resolutions.map((row) => entry(
      `resolution-${row.id}`,
      row.postedAt,
      "Stock Transfers",
      "Discrepancy Resolved",
      row.postedBy.name,
      row.transfer.reference,
      row.transfer.destination.name,
      "Final stock allocation posted",
      { facts: [
        { label: "From", value: `${row.transfer.source.name} (${row.transfer.source.code})` },
        { label: "To", value: `${row.transfer.destination.name} (${row.transfer.destination.code})` },
      ] },
    )),
  ];
}

async function returnEntries(range: ReturnType<typeof occurredAtFilter>) {
  const [backjobs, warranties, claims] = await Promise.all([
    prisma.backjobEvent.findMany({
      where: range ? { occurredAt: range } : undefined,
      orderBy: { occurredAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        actor: { select: { name: true } },
        backjob: { select: { reference: true, locationName: true, customerName: true } },
      },
    }),
    prisma.customerWarrantyEvent.findMany({
      where: range ? { occurredAt: range } : undefined,
      orderBy: { occurredAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        actor: { select: { name: true } },
        warranty: { select: { reference: true, locationName: true, customerName: true } },
      },
    }),
    prisma.supplierClaimAction.findMany({
      where: range ? { createdAt: range } : undefined,
      orderBy: { createdAt: "desc" },
      take: SOURCE_LIMIT,
      include: {
        actor: { select: { name: true } },
        claim: { select: { reference: true, locationName: true, supplierName: true } },
      },
    }),
  ]);
  return [
    ...backjobs.map((event) => entry(
      `backjob-${event.id}`,
      event.occurredAt,
      "Returns & Warranty",
      `Backjob ${humanize(event.type)}`,
      event.actor.name,
      event.backjob.reference,
      event.backjob.locationName,
      `${event.backjob.customerName}${event.toStatus ? `, now ${humanize(event.toStatus)}` : ""}${event.reason ? `. ${event.reason}` : ""}`,
    )),
    ...claims.map((action) => entry(
      `claim-${action.id}`,
      action.createdAt,
      "Returns & Warranty",
      `Supplier Claim ${humanize(action.action)}`,
      action.actor.name,
      action.claim.reference,
      action.claim.locationName,
      `${action.claim.supplierName}, ${humanize(action.fromStatus)} to ${humanize(action.toStatus)}`,
      { facts: [
        { label: "Supplier", value: action.claim.supplierName },
        { label: "Status before", value: humanize(action.fromStatus) },
        { label: "Status after", value: humanize(action.toStatus) },
      ] },
    )),
    ...warranties.map((event) => entry(
      `warranty-${event.id}`,
      event.occurredAt,
      "Returns & Warranty",
      `Warranty ${humanize(event.type)}`,
      event.actor.name,
      event.warranty.reference,
      event.warranty.locationName,
      `${event.warranty.customerName}${event.toStatus ? `, now ${humanize(event.toStatus)}` : ""}`,
    )),
  ];
}

function parseMetadata(raw: string | null): { items?: AuditItemDto[]; facts?: Array<{ label: string; value: string }> } {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { items?: AuditItemDto[]; facts?: Array<{ label: string; value: string }> };
    return { items: parsed.items, facts: parsed.facts };
  } catch {
    return {};
  }
}

async function loggedEntries(range: ReturnType<typeof occurredAtFilter>, category?: AuditCategory) {
  const rows = await prisma.auditLog.findMany({
    where: { ...(range ? { occurredAt: range } : {}), ...(category ? { category } : {}) },
    orderBy: { occurredAt: "desc" },
    take: SOURCE_LIMIT,
    include: { actor: { select: { name: true } } },
  });
  return rows.map((row) => {
    const stored = parseMetadata(row.metadataJson);
    return entry(
      `log-${row.id}`,
      row.occurredAt,
      row.category as AuditCategory,
      row.action,
      row.actor?.name || row.actorLabel || null,
      row.reference,
      row.locationLabel,
      row.details,
      {
        items: stored.items,
        facts: [
          ...(stored.facts ?? []),
          ...(row.ipAddress ? [{ label: "IP address", value: row.ipAddress }] : []),
          ...(row.userAgent ? [{ label: "Device", value: row.userAgent }] : []),
        ],
      },
    );
  });
}

export async function getAuditTrail(
  actor: AuthContext,
  input: unknown = {},
): Promise<AuditTrailDto> {
  assertCapability(actor, "audit:view");
  const query = auditQuerySchema.parse(input);
  const range = occurredAtFilter(query);

  const sources: Array<[AuditCategory, () => Promise<AuditEntryDto[]>]> = [
    ["Access", () => loggedEntries(range, "Access")],
    ["Master Data", () => loggedEntries(range, "Master Data")],
    ["Customer Orders", () => loggedEntries(range, "Customer Orders")],
    ["Inventory", () => inventoryEntries(range)],
    ["Inventory", () => receiptEntries(range)],
    ["Sales", () => saleEntries(range)],
    ["Sales", () => correctionEntries(range)],
    // Posting a sale writes its own entry, with the sale as it was posted. The
    // derived entry above reads the sale as it is now, which a later correction
    // rewrites, so the logged one wins wherever it exists (below).
    ["Sales", () => loggedEntries(range, "Sales")],
    ["Receipt Verification", () => reviewEntries(range)],
    // Receipt photo changes and every payment-receipt review are written to the
    // audit log rather than derived, so that category has to read them too.
    ["Receipt Verification", () => loggedEntries(range, "Receipt Verification")],
    ["Customer Orders", () => orderEntries(range)],
    ["Stock Transfers", () => transferEntries(range)],
    ["Stock Transfers", () => transferCaseEntries(range)],
    ["Returns & Warranty", () => returnEntries(range)],
  ];
  const settled = await Promise.all(sources
    .filter(([category]) => !query.category || category === query.category)
    .map(([, load]) => load()));

  const truncated = settled.some((rows) => rows.length >= SOURCE_LIMIT);
  const needle = query.search.toLowerCase();
  // Derived entries carry only the actor's display name, so exempt accounts are
  // matched by name and email here; this also hides their older logged rows.
  const exempt = await auditExemptUsers();
  const merged = settled.flat();
  // Sales posted since posting began writing its own entry: show that entry,
  // which holds the totals as posted, and drop the derived duplicate that would
  // show whatever a later correction changed them to.
  const loggedPostings = new Set(
    merged
      .filter((row) => row.id.startsWith("log-") && row.action === "Direct Sale Posted")
      .map((row) => row.facts?.find((fact) => fact.label === "Sale")?.value)
      .filter((reference): reference is string => Boolean(reference)),
  );
  const rows = merged
    .filter((row) => !(row.id.startsWith("sale-posted-") && loggedPostings.has(row.reference)))
    .filter((row) => withinRange(row.occurredAt, range))
    .filter((row) => !isAuditExemptLabel(exempt, row.actor))
    .filter((row) => !needle || `${row.action} ${row.actor} ${row.reference} ${row.location} ${row.details}`.toLowerCase().includes(needle))
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
  const page = Math.min(query.page, totalPages);
  return {
    data: rows.slice((page - 1) * query.pageSize, page * query.pageSize),
    meta: { page, pageSize: query.pageSize, total, totalPages, truncated },
    filters: { categories: AUDIT_CATEGORIES },
  };
}
