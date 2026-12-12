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

describe("the sales list behind the dashboard's Sales card", () => {
  it("names what the money came in as, not the CASH a release defaults to", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "slpm" });
      const branch = fixture.locations.branches.VC;
      const owner = actor(fixture.users.admin, branch);

      const product = await prisma.product.create({
        data: { itemCode: "SLPM-1", name: "Roof rack", price: 1000, status: "ACTIVE" },
      });
      await prisma.inventoryBalance.create({
        data: { locationId: branch.id, productId: product.id, onHand: 100, unitCost: 100 },
      });

      const {
        createDirectSale,
        createCustomerOrder,
        recordCustomerOrderPayment,
        releaseCustomerOrder,
        releaseOrderSchema,
        getDirectSalesOverview,
      } = await import("../../lib/server/services/customer-sales");

      // A direct sale has one receipt and one method, so its own column is
      // still the answer. This has to keep working.
      await createDirectSale(owner, {
        locationId: branch.id,
        salespersonId: fixture.salespersons.VC.id,
        manualReceiptNumber: "SLPM-DS-MAYA",
        paymentMethod: "MAYA",
        amountPaid: 1000,
        lines: [{ productId: product.id, quantity: 1 }],
      });

      /*
       * The reported sale: a GCash deposit, the balance on a Credit Card, and
       * the goods released once nothing was owed. The release collects nothing,
       * so the form sends no method and `releaseOrderSchema` defaults the
       * stored column to CASH -- which is the Cash the dashboard was printing.
       */
      const order = await createCustomerOrder(owner, {
        customer: { name: "Paid Ahead By Card" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.VC.id,
        downpaymentAmount: 2000,
        downpaymentReceiptNumber: "SLPM-DP-GCASH",
        downpaymentMethod: "GCASH",
        lines: [{ productId: product.id, quantity: 10 }],
      });
      await recordCustomerOrderPayment(owner, order.id, {
        amount: 8000,
        reference: "SLPM-BAL-CARD",
        method: "CREDIT_CARD",
      });
      // Parsed through the schema the route uses, so the defaulted CASH this
      // test is about is the real one rather than something the test invented.
      await releaseCustomerOrder(owner, order.id, releaseOrderSchema.parse({ amountPaid: 0 }));

      const released = await prisma.sale.findFirstOrThrow({ where: { orderId: order.id } });
      // The stored column is left exactly as it was: it is not nullable, and
      // Receipt Verification compares it against the paper.
      expect(released.paymentMethod).toBe("CASH");
      expect(released.receiptIssued).toBe(false);

      // "all" is the tab the Sales card opens, so it is the one that has to be
      // right; the releases are only listed there.
      const overview = await getDirectSalesOverview(owner, {}, { includeOrderReleases: true });
      const rows = new Map(overview.data.map((row) => [row.manualReceiptNumber, row]));

      expect(rows.get("SLPM-DS-MAYA")?.paymentMethods).toEqual(["MAYA"]);
      // In the order the money was collected, so the deposit is named first.
      expect(rows.get(released.manualReceiptNumber)?.paymentMethods).toEqual(["GCASH", "CREDIT_CARD"]);
      expect(rows.get(released.manualReceiptNumber)?.paymentMethods).not.toContain("CASH");
    });
  }, 120_000);

  it("claims no method for a release no receipt has collected against", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "slpmc" });
      const branch = fixture.locations.branches.VC;
      const owner = actor(fixture.users.admin, branch);

      const product = await prisma.product.create({
        data: { itemCode: "SLPMC-1", name: "Snorkel", price: 1000, status: "ACTIVE" },
      });
      await prisma.inventoryBalance.create({
        data: { locationId: branch.id, productId: product.id, onHand: 100, unitCost: 100 },
      });

      const { createCustomerOrder, releaseCustomerOrder, getDirectSalesOverview } =
        await import("../../lib/server/services/customer-sales");

      /*
       * Goods out on credit: not one peso has arrived, so there is no method to
       * report. Saying Cash here would claim money the branch never received.
       */
      const order = await createCustomerOrder(owner, {
        customer: { name: "Owes Everything" },
        type: "RESERVATION_NO_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.VC.id,
        downpaymentAmount: 0,
        lines: [{ productId: product.id, quantity: 2 }],
      });
      await releaseCustomerOrder(owner, order.id, { amountPaid: 0, paymentMethod: "CASH" });

      const released = await prisma.sale.findFirstOrThrow({ where: { orderId: order.id } });
      const overview = await getDirectSalesOverview(owner, {}, { includeOrderReleases: true });
      const row = overview.data.find((entry) => entry.manualReceiptNumber === released.manualReceiptNumber);

      expect(row?.paymentMethods).toEqual([]);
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
