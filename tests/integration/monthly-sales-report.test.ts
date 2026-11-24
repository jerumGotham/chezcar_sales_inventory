import type { AuthContext } from "@/lib/server/authorization";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { withDisposableDatabase } from "../helpers/database";
import { authContextFor, createAuthFixture } from "../helpers/factories";

const testEnvironment = vi.hoisted(() => {
  process.env.DATABASE_URL = "postgresql://postgres:postgres@localhost:55435/chezcar_test_01_13?schema=public";
  return {};
});
void testEnvironment;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/server/prisma", async () => import("../../lib/server/prisma"));

function actor(user: Parameters<typeof authContextFor>[0], location: Parameters<typeof authContextFor>[1]): AuthContext {
  return authContextFor(user, location);
}

describe("the monthly sales report", () => {
  it("counts what left the premises, not what was collected, and nets off returns", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "msr" });
      const branch = fixture.locations.branches.QC;
      const owner = actor(fixture.users.admin, branch);

      const product = await prisma.product.create({
        data: { itemCode: "MSR-1", name: "Winch", price: 1000, status: "ACTIVE" },
      });
      const returned = await prisma.product.create({
        data: { itemCode: "MSR-2", name: "Snorkel", price: 1000, status: "ACTIVE" },
      });
      for (const item of [product, returned]) {
        await prisma.inventoryBalance.create({
          data: { locationId: branch.id, productId: item.id, onHand: 100, unitCost: 100 },
        });
      }

      const { createDirectSale, createCustomerOrder, releaseCustomerOrder } =
        await import("../../lib/server/services/customer-sales");
      const { refundPostedSale } = await import("../../lib/server/services/refunds");
      const reports = await import("../../lib/server/services/reports");

      // Sold and gone: the whole of this belongs to the month.
      await createDirectSale(owner, {
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        manualReceiptNumber: "MSR-DS-1",
        paymentMethod: "CASH",
        amountPaid: 2000,
        lines: [{ productId: product.id, quantity: 2 }],
      });

      /*
       * Money in, goods still in the warehouse. A deposit is owed back until
       * the order is handed over, so it is not a sale and must not appear.
       */
      await createCustomerOrder(owner, {
        customer: { name: "Still Waiting" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        downpaymentAmount: 500,
        downpaymentReceiptNumber: "MSR-DP-HELD",
        lines: [{ productId: product.id, quantity: 1 }],
      });

      // Paid in two parts and released: one sale, at its full value.
      const released = await createCustomerOrder(owner, {
        customer: { name: "Collected In Full" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        downpaymentAmount: 400,
        downpaymentReceiptNumber: "MSR-DP-1",
        lines: [{ productId: product.id, quantity: 3 }],
      });
      await releaseCustomerOrder(owner, released.id, {
        finalReceiptNumber: "MSR-REL-1",
        paymentMethod: "CASH",
        amountPaid: 2600,
      });

      // Sold, then one unit came back.
      const refundable = await createDirectSale(owner, {
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        manualReceiptNumber: "MSR-RET-1",
        paymentMethod: "CASH",
        amountPaid: 4000,
        lines: [{ productId: returned.id, quantity: 4 }],
      });
      await refundPostedSale(owner, refundable.id, {
        scope: "PARTIAL",
        acknowledgementNumber: "ACK-MSR-1",
        reason: "Customer returned one unit",
        refundMethod: "CASH",
        disposition: "RESELLABLE",
        lines: [{ productId: returned.id, quantity: 1, disposition: "RESELLABLE" }],
      });

      const today = new Date();
      const range = {
        dateFrom: new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10),
        dateTo: new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().slice(0, 10),
      };

      const msr = await reports.getReport(owner, { type: "sales", ...range });
      if (msr.type !== "sales") throw new Error("Expected the monthly sales report");

      const receipts = msr.rows.map((row) => row.manualReceiptNumber).sort();
      // The two direct sales and the release. The deposit on the order still in
      // the warehouse is money received, not a sale, and is not here.
      expect(receipts).toEqual(["MSR-DS-1", "MSR-REL-1", "MSR-RET-1"]);
      expect(receipts).not.toContain("MSR-DP-HELD");
      expect(receipts).not.toContain("MSR-DP-1");

      // The released order counts once, at the whole 3,000 it was worth, not at
      // the 2,600 collected on the day it went out.
      const release = msr.rows.find((row) => row.manualReceiptNumber === "MSR-REL-1");
      expect(release?.source).toBe("Order Release");
      expect(release?.netAmount).toBe(3000);
      expect(release?.units).toBe(3);

      // 2,000 + 3,000 + 4,000 sold, less the 1,000 handed back.
      expect(msr.grandTotal.receiptCount).toBe(3);
      expect(msr.grandTotal.units).toBe(9);
      expect(msr.grandTotal.grossAmount).toBe(9000);
      expect(msr.grandTotal.totalReturns).toBe(1000);
      expect(msr.grandTotal.netAmount).toBe(8000);

      // Listed as well as subtracted: gross minus returns has to be checkable
      // by whoever receives the page.
      expect(msr.returns).toHaveLength(1);
      expect(msr.returns[0]).toMatchObject({ amount: 1000, reason: "Customer returned one unit" });

      /*
       * The same period read as collections is a different figure, and that is
       * the point of keeping the two reports apart: every receipt of money,
       * including the deposit on goods nobody has received.
       */
      const collections = await reports.getReport(owner, { type: "collections", ...range });
      if (collections.type !== "collections") throw new Error("Expected the collections report");
      const collected = collections.rows.map((row) => row.manualReceiptNumber).sort();
      expect(collected).toContain("MSR-DP-HELD");
      expect(collected.length).toBeGreaterThan(msr.rows.length);
    });
  }, 120_000);

  it("reports what the money actually came in as, not what the release receipt says", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "msrpm" });
      const branch = fixture.locations.branches.QC;
      const owner = actor(fixture.users.admin, branch);

      const product = await prisma.product.create({
        data: { itemCode: "PM-1", name: "Light bar", price: 1000, status: "ACTIVE" },
      });
      await prisma.inventoryBalance.create({
        data: { locationId: branch.id, productId: product.id, onHand: 100, unitCost: 100 },
      });

      const { createDirectSale, createCustomerOrder, recordCustomerOrderPayment, releaseCustomerOrder, releaseOrderSchema } =
        await import("../../lib/server/services/customer-sales");
      const reports = await import("../../lib/server/services/reports");

      // One receipt, one method: the sale's own column is the answer.
      await createDirectSale(owner, {
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        manualReceiptNumber: "PM-DS-GCASH",
        paymentMethod: "GCASH",
        amountPaid: 1000,
        lines: [{ productId: product.id, quantity: 1 }],
      });

      /*
       * Settled in full before the goods went out, every peso by GCash. The
       * release collects nothing, so the form sends no method and the schema
       * defaults the Sale's own column to CASH -- which is why that column
       * cannot be what the report prints.
       */
      const settled = await createCustomerOrder(owner, {
        customer: { name: "Paid Ahead By GCash" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        downpaymentAmount: 400,
        downpaymentReceiptNumber: "PM-DP-GCASH",
        downpaymentMethod: "GCASH",
        lines: [{ productId: product.id, quantity: 2 }],
      });
      await recordCustomerOrderPayment(owner, settled.id, {
        amount: 1600,
        reference: "PM-BAL-GCASH",
        method: "GCASH",
      });
      // Through the schema the route parses with, so the defaulted CASH this
      // test is about is the real one and not something the test invented.
      await releaseCustomerOrder(owner, settled.id, releaseOrderSchema.parse({ amountPaid: 0 }));

      // Cash down, GCash balance at release: the row carries the whole order,
      // so it has to carry both methods.
      const mixed = await createCustomerOrder(owner, {
        customer: { name: "Part Cash Part GCash" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        downpaymentAmount: 500,
        downpaymentReceiptNumber: "PM-DP-CASH",
        downpaymentMethod: "CASH",
        lines: [{ productId: product.id, quantity: 3 }],
      });
      await releaseCustomerOrder(owner, mixed.id, {
        finalReceiptNumber: "PM-REL-GCASH",
        paymentMethod: "GCASH",
        amountPaid: 2500,
      });

      const today = new Date();
      const range = {
        dateFrom: new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10),
        dateTo: new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().slice(0, 10),
      };
      const byReceipt = async (query: Record<string, string>) => {
        const report = await reports.getReport(owner, { type: "sales", ...range, ...query });
        if (report.type !== "sales") throw new Error("Expected the monthly sales report");
        return new Map(report.rows.map((row) => [row.manualReceiptNumber, row]));
      };

      const rows = await byReceipt({});
      expect(rows.get("PM-DS-GCASH")?.paymentMethods).toEqual(["GCASH"]);
      // The sale row itself still says CASH; the report no longer repeats it.
      const settledSale = await prisma.sale.findFirst({ where: { orderId: settled.id } });
      expect(settledSale?.paymentMethod).toBe("CASH");
      expect(settledSale?.receiptIssued).toBe(false);
      expect(rows.get(settledSale!.manualReceiptNumber)?.paymentMethods).toEqual(["GCASH"]);
      // In the order the money was collected, so the deposit is named first.
      expect(rows.get("PM-REL-GCASH")?.paymentMethods).toEqual(["CASH", "GCASH"]);

      /*
       * The filter has to follow the column. Offering the GCash-settled release
       * under Cash -- and hiding it under GCash -- is the same defect read from
       * the other side.
       */
      const gcash = await byReceipt({ paymentMethod: "GCASH" });
      expect([...gcash.keys()].sort()).toEqual([settledSale!.manualReceiptNumber, "PM-DS-GCASH", "PM-REL-GCASH"].sort());

      const cash = await byReceipt({ paymentMethod: "CASH" });
      expect([...cash.keys()]).toEqual(["PM-REL-GCASH"]);
      expect([...cash.keys()]).not.toContain(settledSale!.manualReceiptNumber);
    });
  }, 120_000);
});

afterEach(async () => {
  const { prisma } = await import("../../lib/server/prisma");
  await prisma.$disconnect();
});

afterAll(async () => {
  const { prisma } = await import("../../lib/server/prisma");
  await prisma.$disconnect();
});
