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

/** Manila is UTC+8 all year, so a local wall clock reads eight hours back. */
function manila(day: string, time: string) {
  const [hour, minute] = time.split(":").map(Number);
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date, hour - 8, minute));
}

describe("the audit trail date filter", () => {
  it("returns the Manila day asked for, and only entries dated inside it", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "audit-dates" });
      const branch = fixture.locations.branches.QC;
      const owner: AuthContext = authContextFor(fixture.users.admin, branch);
      const { getAuditTrail } = await import("../../lib/server/services/audit");

      const logged = async (action: string, occurredAt: Date) => {
        await prisma.auditLog.create({
          data: {
            occurredAt,
            category: "Access",
            action,
            actorId: fixture.users.admin.id,
            actorLabel: fixture.users.admin.name,
            reference: action,
            locationLabel: branch.name,
            details: action,
          },
        });
      };

      /*
       * The three moments a UTC cut gets wrong. Midnight to 23:59.999 of the
       * typed day with a Z on the end is 08:00 Manila to 08:00 the next
       * morning, so the first of these was dropped and the third was let in.
       */
      await logged("Just after midnight", manila("2026-03-10", "00:30"));
      await logged("Mid afternoon", manila("2026-03-10", "15:00"));
      await logged("Next day before dawn", manila("2026-03-11", "02:00"));

      const onTheTenth = await getAuditTrail(owner, {
        dateFrom: "2026-03-10",
        dateTo: "2026-03-10",
        pageSize: 100,
      });
      const actions = onTheTenth.data.map((row) => row.action);
      expect(actions).toContain("Just after midnight");
      expect(actions).toContain("Mid afternoon");
      expect(actions).not.toContain("Next day before dawn");

      // The whole day, both edges included, and nothing from the next one.
      const eleventh = await getAuditTrail(owner, {
        dateFrom: "2026-03-11",
        dateTo: "2026-03-11",
        pageSize: 100,
      });
      expect(eleventh.data.map((row) => row.action)).toEqual(["Next day before dawn"]);
    });
  }, 60_000);

  it("does not drag in an order's other entries because one of its dates matched", async () => {
    await withDisposableDatabase(async ({ prisma }) => {
      const fixture = await createAuthFixture(prisma, { namespace: "audit-spill" });
      const branch = fixture.locations.branches.QC;
      const owner: AuthContext = authContextFor(fixture.users.admin, branch);

      const product = await prisma.product.create({
        data: { itemCode: "AUD-DATE-1", name: "Roof rack", price: 1000, status: "ACTIVE" },
      });
      await prisma.inventoryBalance.create({
        data: { locationId: branch.id, productId: product.id, onHand: 20, unitCost: 100 },
      });

      const { createCustomerOrder, releaseCustomerOrder } = await import("../../lib/server/services/customer-sales");
      const { getAuditTrail } = await import("../../lib/server/services/audit");

      const order = await createCustomerOrder(owner, {
        customer: { name: "Booked Early Released Late" },
        type: "RESERVATION_WITH_DP",
        locationId: branch.id,
        salespersonId: fixture.salespersons.QC.id,
        downpaymentAmount: 500,
        downpaymentReceiptNumber: "AUD-DATE-DP",
        lines: [{ productId: product.id, quantity: 2 }],
      });
      await releaseCustomerOrder(owner, order.id, {
        finalReceiptNumber: "AUD-DATE-REL",
        paymentMethod: "CASH",
        amountPaid: 1500,
      });

      // The audit entries carry the stored reference, not the screen's order no.
      const { reference } = await prisma.customerOrder.findUniqueOrThrow({
        where: { id: order.id },
        select: { reference: true },
      });

      // Booked one week, handed over the next: two entries on two days.
      const bookedOn = manila("2026-04-02", "10:00");
      const releasedOn = manila("2026-04-09", "10:00");
      await prisma.customerOrder.update({
        where: { id: order.id },
        data: { createdAt: bookedOn, releasedAt: releasedOn },
      });

      const releaseDay = await getAuditTrail(owner, {
        dateFrom: "2026-04-09",
        dateTo: "2026-04-09",
        pageSize: 100,
      });
      const onRelease = releaseDay.data.filter((row) => row.reference === reference);
      /*
       * The order is read for its release date, and it carries a booking date
       * too. Writing that booking out here is what put an entry from a week
       * earlier -- in production, from the month before -- under a filter set
       * to a single day.
       */
      expect(onRelease.map((row) => row.action)).toEqual(["Order Released"]);

      const bookingDay = await getAuditTrail(owner, {
        dateFrom: "2026-04-02",
        dateTo: "2026-04-02",
        pageSize: 100,
      });
      const onBooking = bookingDay.data.filter((row) => row.reference === reference);
      expect(onBooking).toHaveLength(1);
      expect(onBooking[0].action).toContain("Booked");

      // Asked for both days, both entries come back.
      const bothDays = await getAuditTrail(owner, {
        dateFrom: "2026-04-02",
        dateTo: "2026-04-09",
        pageSize: 100,
      });
      expect(bothDays.data.filter((row) => row.reference === reference)).toHaveLength(2);
    });
  }, 60_000);
});

afterEach(async () => {
  const { prisma } = await import("../../lib/server/prisma");
  await prisma.$disconnect();
});

afterAll(async () => {
  const { prisma } = await import("../../lib/server/prisma");
  await prisma.$disconnect();
});
