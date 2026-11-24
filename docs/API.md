<!-- generated-by: gsd-doc-writer -->
# API

## Current status

The application exposes Better Auth handlers, authenticated reads, capability-delegated User, Role, and Branch Maintenance, durable inventory/sales workflows, notifications, and first-login credential setup. These APIs use PostgreSQL through Prisma.

All endpoints use same-origin cookie sessions. Public email/password sign-up is disabled.

## Authentication

Better Auth is mounted at `/api/auth/[...all]` using the public `auth` instance from `lib/server/auth.ts`. That instance has **no Admin plugin**: it provides sign-in, sign-out, and session endpoints only, and public sign-up is refused (`emailAndPassword.disableSignUp`) before any database mutation. A separate server-only Better Auth instance exists in `lib/server/internal-user-auth.ts`; it is deliberately **unmounted** — it exposes only the guarded `createUser`/`setUserPassword` Admin-plugin primitives to trusted server services and can never be reached over HTTP. Regression tests prove that public sign-up and every generic Better Auth admin operation remain unroutable through the public catch-all (`tests/integration/auth-admin-surface.test.ts`).

Protected endpoints reload the active User, `RoleDefinition.isOwner`, permissions, and active `UserLocation` assignments. Owner receives the complete catalog. `locations:all` or owner grants every active operational location; otherwise at least one assignment is required and resources are filtered to those IDs. `User.role`, `User.locationId`, and `RoleDefinition.scope` are compatibility storage only. Endpoints return:

```json
{
  "error": {
    "code": "UNAUTHENTICATED",
    "message": "Authentication required"
  }
}
```

- `401` for a missing session or inactive/missing user.
- `403` for an authenticated user whose persisted role/location assignment does not hold the required capability.
- `400` for invalid query parameters.
- `500` with a generic message for unexpected failures.

## Capability matrix

Authorization uses the compile-time catalog in `lib/contracts/roles.ts`, evaluated against the reloaded User, RoleDefinition, and UserLocation assignments. Permissions are action-specific. Each module has a view grant and independent create/update/delete or workflow grants. An action grant implies only the views needed to perform it; a view grant never authorizes a mutation, and one mutation grant never authorizes a sibling action. For example, `products:create` makes Products visible and permits `POST /api/products`, but it does not permit `PATCH` or `DELETE`.

| Seeded role | Main action grants |
| --- | --- |
| Owner Admin | Full current capability catalog and all-location access |
| Stock Staff | Product and SR inventory views, supplier receiving, transfer create/edit/delete/finalize/dispatch/investigate; no final transfer resolution |
| Branch Staff | Customer CRUD, customer-order create/reserve/payment/release/unpaid cancel, direct sales, own-branch correction requests, mismatch response/evidence, assigned-branch transfer receipt/discrepancy |
| Accounting Staff | Business-wide sales/receipt views, review, confirm-correct resolution, evidence, and report export; no stock-changing void-and-replace |

The complete list and Role Maintenance labels are generated from `CAPABILITY_CATALOG`. All action permissions, including administration, are independently assignable. `locations:all` grants location reach only. The owner role remains immutable and nonassignable. Restricted users with no active operational assignment fail closed.

## Endpoints

| Method | Path | Data source | Authorization |
| --- | --- | --- | --- |
| `GET`, `POST` | `/api/auth/[...all]` | Better Auth + PostgreSQL | Endpoint-specific; public sign-up disabled; generic admin operations unroutable |
| `GET` | `/api/health` | PostgreSQL readiness query + applied-migration comparison | Public; `200 {"status":"ok"}` when the database answers and every migration in the image has been applied, `503 {"status":"schema-behind"}` when any is outstanding, `503 {"status":"unavailable"}` when the database does not answer. Only counts are returned, never migration names. `migrations.checked` is false when the image has no readable migration folder |
| `GET` | `/api/dashboard?salesPeriod=today&salesBranchId=<branchId>` | Prisma sales/orders/inventory/accounting plus persisted notifications | `dashboard:view`; sales filters need all-branch access (owner or `locations:all`) |
| `GET`, `PATCH` | `/api/notifications` | Prisma Notification inbox | `notifications:view` / `notifications:mark-read` |
| `GET` | `/api/notifications/stream` | Prisma Notification catch-up + PostgreSQL `LISTEN/NOTIFY` wake-ups | `notifications:view`; authenticated server-sent events |
| `GET` | `/api/notifications/push-public-key` | Environment VAPID public key | `notifications:push` |
| `POST`, `DELETE` | `/api/notifications/push-subscription` | Prisma PushSubscription | `notifications:push`; current user only |
| `POST` | `/api/notifications/:notificationId/read` | Prisma Notification read timestamp | `notifications:mark-read` |
| `POST` | `/api/offline/activations` | Prisma OfflineDeviceActivation | `offline-sales:activate-device` plus target-location access |
| `GET` | `/api/offline/snapshot?deviceId=<id>` | Prisma InventoryBalance/Product | `offline-sales:snapshot`; assigned Branch scope only |
| `POST` | `/api/offline/sync` | Prisma OfflineSyncOperation/OfflineSaleSubmission/Sale | `offline-sales:sync`; assigned Branch scope only |
| `GET` | `/api/system/health` | PostgreSQL size catalogue + host and process metrics | `system:monitor`; database and per-table sizes, storage volume usage, memory and CPU load |
| `GET` | `/api/system/logs?level=&search=&page=&pageSize=` | Prisma SystemLog | `system:monitor`; what the application recorded going wrong, filterable by level and searchable across message, route and stack |
| `GET`, `POST` | `/api/system/backup` | pg_dump into the persistent volume | `system:backup`; `POST` takes a backup, `GET` lists them, `GET ?file=` streams one back. Restoring is deliberately not offered: it replaces every row and belongs in a terminal |
| `POST` | `/api/accounting/receipts/:saleId/photos`, `/api/accounting/payments/:paymentId/photos` | Receipt evidence store plus Prisma ReceiptPhoto | `sales:evidence:upload` plus location access. Multipart `photos` (one or more). Adds a receipt's second to fifth photos after its first, which must already be attached (`409 PRIMARY_REQUIRED`); five in all (`400 TOO_MANY_PHOTOS`); refused once the receipt is verified or resolved, and for a payment that settles a sale (its photos are the sale's) |
| `POST` | `/api/stock-receipts/:receiptId/receipt-photos` | Receipt evidence store plus Prisma ReceiptPhoto | `inventory-receiving:create` plus the receipt's location. Multipart `photos`, up to five per supplier receipt, at any time after posting. Served at `/api/receipt-photos/:photoId` to `stock-receipts:view` or `inventory-receiving:create` at that location, and removable by `inventory-receiving:create` there |
| `POST` | `/api/stock-transfers/:transferId/receipt-photos` | Receipt evidence store plus Prisma ReceiptPhoto | `stock-transfers:dispatch` plus source access. Multipart `photos`, up to five per transfer, only while `IN_TRANSIT`. `POST .../dispatch` also takes an optional `receiptNumber`, stored as `dispatchReceiptNumber` and returned on every serialized transfer alongside `dispatchedAt` and `deliveredAt`. `deliveredAt` is `receivedAt` where set and the discrepancy's `reportedAt` otherwise, because a short delivery never reaches `confirmReceipt` and so never gets a `receivedAt`, though the goods did arrive and were counted |
| `GET` / `DELETE` | `/api/receipt-photos/:photoId` | Receipt evidence store plus Prisma ReceiptPhoto | GET serves the image: `sales:evidence:view` and the receipt's branch, or for a transfer `stock-transfers:view` and its source or destination. DELETE removes one extra: `sales:evidence:delete` while the receipt is unverified and unreviewed, or for a transfer `stock-transfers:dispatch` on the source while `IN_TRANSIT`. Sales, payments, order payment history and transfers return these as `extraPhotoUrls` / `receiptPhotoUrls` |
| `GET` / `POST` | `/api/system/cleanup` | Filesystem (receipt photos, product images, backups) plus Prisma SystemLog/Session/Verification/AuditLog | `GET` needs `system:monitor` and returns each task with the count and bytes it would clear. `POST { "tasks": [...] }` needs `system:cleanup`; tasks are `orphan-receipt-photos`, `orphan-product-images` (upload keys no row references, older than 24 hours), `old-backups` (all but the newest two), `old-system-logs` (older than 30 days) and `expired-sessions`. Targets are re-read on the server when each task runs; the run writes a `System Cleanup` audit entry and returns `{ results, freedBytes }` |
| `DELETE` | `/api/accounting/receipts/:saleId` | Prisma Sale and its dependents | `sales:delete-voided` plus location access; VOIDED sales only, refused while a refund, warranty, backjob or replacement sale points at it. Frees the receipt number so the branch can encode it again |
| `POST` | `/api/accounting/receipts/:saleId/correct-verify` | Prisma Sale/SaleLine/Payment/InventoryBalance | `sales:void-replace` **and** `sales:verify` **and** `sales:evidence:view`, Accounting scope, plus location access. Accounting correcting a wrongly keyed sale against the paper in hand: the sale is rewritten in place, keeps its receipt number and booklet, moves stock by the difference, restates its ledger row, and comes out VERIFIED without going back to the branch. Requires a reported mismatch and an attached receipt photo; refused when a refund, warranty or backjob already stands on the sale, or when the receipt number is changed |
| `POST` | `/api/accounting/receipts/:saleId/void` | Prisma Sale/SaleLine/Payment/InventoryBalance/AuditLog | `sales:void-verified`, plus location access. Voids a VERIFIED, POSTED direct sale: JSON `{ "note": string }` (required), returns every line to branch stock with reversal movements, sets the sale VOIDED, voids its Payment row so the sales reports stop counting it on its sale date, records `resolutionAction: VOIDED` and the note on the review, notifies the branch, and writes a `Verified Sale Voided` audit entry. `409` for an unverified or already voided sale, a released order's sale, or one a refund, warranty or backjob stands on |
| `GET` | `/api/audit?category=&search=&dateFrom=&dateTo=&page=&pageSize=` | Merged read-only activity: AuditLog rows (sign-in, failed sign-in, sign-out, master-data changes, order payments, posted direct sales, customer order releases and amendments, salesperson changes, refunds, sale receipt verdicts, branch mismatch answers, and requests for a missing payment receipt photo) plus derived events from inventory movements, supplier receipts, sales and their line items, sale corrections, accounting reviews and receipt photos, customer orders, stock transfer steps, discrepancies, investigations and resolutions, backjobs, warranties and supplier claims. Entries carry optional `items` and `facts` for a details view | `audit:view` |
| `GET`, `POST` | `/api/customers` | Prisma Customer | `customers:view` / `customers:create` |
| `GET`, `PATCH`, `DELETE` | `/api/customers/:id` | Prisma Customer, sales, and customer orders | `customers:view` / `customers:update` / `customers:deactivate` |
| `POST` | `/api/customers/:id/status` | Prisma Customer status; body `{ status: "ACTIVE" \| "INACTIVE" }` activates or deactivates | `customers:deactivate` |
| `GET` | `/api/customers/search?q=<text>` | Up to 50 active customers whose name contains `q`, ordered by name; `{ id, name, type }` only | `customer-orders:create`, `customer-orders:release`, `sales:post`, or `customers:view` |
| `GET` | `/api/customer-orders/options?locationId=<branchId>&includeUnavailable=<boolean>` | Accessible branches, eligible Salespersons, and selected-branch products | `customer-orders:create` or `sales:post`; target-location access applies when `locationId` is present |
| `GET`, `POST` | `/api/customer-orders` | Prisma CustomerOrder/Customer/InventoryBalance | `customer-orders:view` / `customer-orders:create`; `format=pdf` uses `customer-orders:view` on the same authorized query |
| `GET` | `/api/customer-orders/:orderId` | Single persisted customer order with lines and release/payment summary | `customer-orders:view`; Branch Staff restricted to assigned branch |
| `POST` | `/api/customer-orders/:orderId/:action` | Prisma CustomerOrder/Sale/InventoryMovement/Refund | Exact `customer-orders:reserve`, `:record-payment`, `:release`, `:cancel`, or `:update` for the `lines` action; paid cancellation also requires `:cancel-paid` |
| `GET`, `POST` | `/api/sales` | Prisma Sale/SaleLine/InventoryMovement | `sales:view` / `sales:post` plus effective location access; `format=pdf` uses `sales:view` on the same authorized query |
| `GET` | `/api/sales?source=direct\|all&salesPeriod=&salesBranchId=` | Prisma Sale/SaleLine with uncapped Sale aggregates | `sales:view` plus effective location access; posted direct sales only (`orderId IS NULL`), excluding voided sales and Customer Order releases |. Optional `salesPeriod` (`today`, `last7Days`, `monthToDate`) and `salesBranchId` carry the dashboard's own filter so a metric card opens the sales behind the figure; both need all-branch access (owner or `locations:all`) and are measured on `postedAt` through the dashboard's window helper, and the response echoes `appliedFilter` so the page can say what it narrowed to. `source=all` additionally lists the sales written when a Customer Order is released, which is what the dashboard's Sales card totals and therefore what the All Sales tab it links to shows; `source=direct` keeps the narrower list
| `PATCH` | `/api/sales/:saleId/salesperson` | Prisma Sale/Payment/SaleSalespersonEvent/AuditLog | `sales:salesperson:update` plus effective location access; posted sales only |
| `POST`, `PATCH` | `/api/sales/:saleId/correction-request` | Prisma SaleCorrectionRequest/Sale/InventoryMovement/Notification | `sales:correction:request` submits an assigned-branch direct-sale request without changing stock; `sales:void-replace` keeps the sale or atomically voids it and reverses its original deduction |
| `GET` | `/api/accounting/receipts?page=1&pageSize=10&reviewStatus=all&saleStatus=all` | Prisma Sale/SaleLine/SaleAccountingReview/Location | `sales:verify:view`; server-side filters, pagination, and missing-evidence summary |
| `POST` | `/api/accounting/receipts/:saleId/review` | Prisma SaleAccountingReview/Notification | Both `sales:verify` and `sales:evidence:view`; uploaded receipt evidence is required before either verification or mismatch reporting |
| `POST` | `/api/accounting/receipts/:saleId/resolve` | Prisma Sale/SaleLine/SaleAccountingReview/InventoryMovement/Notification | `sales:resolve` for confirm-correct; `sales:void-replace` for stock-changing replacement |
| `POST`, `GET`, `DELETE` | `/api/accounting/receipts/:saleId/photo` | Private receipt-evidence storage + Prisma review/notifications | `sales:evidence:upload` / `sales:evidence:view` / `sales:evidence:delete`; effective sale-location scope; DELETE requires the displayed photo version and an unreviewed posted sale without a Branch Finding or pending correction |
| `GET` | `/api/accounting/payments?page=1&pageSize=10&reviewStatus=all` | Prisma Payment/CustomerOrder/Location | `sales:verify:view`; the pre-sale receipt queue (order downpayments and later order payments), location-scoped, with the same pagination and summary counts as the sale queue |
| `POST` | `/api/accounting/payments/:paymentId/review` | Prisma Payment/Notification | Both `sales:verify` and `sales:evidence:view`; the receipt photo is required before verifying or reporting a mismatch |
| `POST` | `/api/accounting/payments/:paymentId/branch-response` | Prisma Payment/Notification | `sales:mismatch:respond`; required before a mismatch can be resolved |
| `POST` | `/api/accounting/payments/:paymentId/resolve` | Prisma Payment/CustomerOrder | `sales:resolve` to confirm as recorded; `sales:void-replace` to void, which returns the amount to the order balance |
| `POST`, `GET`, `DELETE` | `/api/accounting/payments/:paymentId/photo` | Private receipt-evidence storage + Prisma Payment/Notification | `sales:evidence:upload` / `sales:evidence:view` / `sales:evidence:delete`; a sale-linked ledger row is rejected because its photo belongs to the sale |
| `POST` | `/api/accounting/payments/:paymentId/notify-evidence` | Prisma Payment/Notification | `sales:verify`; asks the branch and the all-branch administrators for a payment receipt photo that is missing, once per receipt, recording the moment on `Payment.evidencePendingNotifiedAt` and changing nothing else |
| `DELETE` | `/api/accounting/payments/:paymentId` | Prisma Payment/ManualReceipt/CustomerOrder | `payments:delete-voided` plus location access; VOIDED pre-sale receipts only, refused for a receipt that settles a sale. Frees the receipt number in both places that hold it -- the `ManualReceipt` registry and the order's unique `downpaymentReceiptNumber` -- so the branch can record it again under the number printed on the paper. Moves no money: voiding already returned the amount to the order balance |
| `POST` | `/api/accounting/receipts/:saleId/evidence-pending` | Prisma SaleAccountingReview/Notification | `sales:evidence:upload`; records and notifies a pending upload once without changing the sale |
| `GET` | `/api/reports` | Prisma sales/branch-availability/movement/returns datasets | The grant named after the requested `type`, such as `reports:stock-movement`; every dataset is restricted to effective locations, and `format=pdf` needs nothing more than that same grant |
| `GET` | `/api/reports/options` | Authorized report locations and dependent filter options only | The grant named after the requested `type`; same report-specific query validation and effective scope, without fetching report rows or totals |
| `GET`, `POST` | `/api/products` | Prisma Product/InventoryBalance | `products:view` / `products:create` |
| `PATCH`, `DELETE` | `/api/products/:productId` | Prisma Product | `products:update` / `products:delete` |
| `GET`, `POST`, `DELETE` | `/api/products/:productId/image` | Prisma Product + private persistent image storage | `products:view` / `products:image:update` |
| `GET` | `/api/inventory` | Prisma Product/InventoryBalance/Location | `inventory:view`; `format=pdf` uses `inventory:view` on the same authorized query |
| `GET` | `/api/inventory/availability` | Prisma Product/InventoryBalance/Location | `inventory-availability:view`; active scoped locations only |
| `POST` | `/api/inventory/:balanceId/adjustment` | Prisma InventoryBalance/InventoryMovement/Notification | `inventory:adjust`; non-owner actors remain location-scoped |
| `GET` | `/api/inventory/movements` | Prisma InventoryMovement | `inventory-movements:view` |
| `GET`, `POST` | `/api/stock-transfers?page=1&pageSize=10` | Prisma transfer ledger | `stock-transfers:view` / `stock-transfers:create`; server-paginated list. `POST` takes an optional `sourceId`, which must be one of the actor's assigned locations and cannot equal the destination; a single-location actor may omit it. `GET` also accepts `status`, `sourceId`, `destinationId`, and a `reference` substring, and returns transfers where the actor holds either end |
| `POST` | `/api/stock-transfers/:id/:action` | Prisma transfer/inventory transaction | Matching `stock-transfers:update/delete/finalize/dispatch/cancel/receive/report-discrepancy/investigate/resolve` plus scope/state policy |
| `POST` | `/api/accounting/receipts/:saleId/branch-response` | Prisma Accounting review | Assigned Branch Staff for an unresolved own-branch mismatch |
| `GET`, `POST` | `/api/stock-receipts` | Prisma supplier-receipt/inventory transaction | `stock-receipts:view` / `inventory-receiving:create`; the destination must be one of the actor's assigned operational locations |
| `GET`, `POST` | `/api/users` | Prisma User + UserLocation | `users:view` / `users:create`; effective locations apply |
| `GET`, `POST` | `/api/roles` | Prisma RoleDefinition | `roles:view` / `roles:create` |
| `GET`, `PATCH` | `/api/roles/:roleId` | Prisma RoleDefinition | `roles:view` / `roles:update`; owner immutable |
| `GET`, `POST` | `/api/branches` | Prisma Location (`BRANCH`) | `branches:view` / `branches:create`; creation also requires all-location reach |
| `PATCH` | `/api/branches/:branchId` | Prisma Location (`BRANCH`) | `branches:update`; effective locations apply; code immutable |
| `GET`, `POST` | `/api/suppliers` | Prisma Supplier | `suppliers:view` / `suppliers:create`; global master data |
| `PATCH` | `/api/suppliers/:supplierId` | Prisma Supplier | `suppliers:update` |
| `POST` | `/api/suppliers/:supplierId/status` | Prisma Supplier | `suppliers:deactivate`; explicit `ACTIVE` or `INACTIVE` |
| `GET`, `POST` | `/api/personnel` | Prisma Personnel/Location | `personnel:view` / `personnel:create`; effective branch locations apply |
| `PATCH` | `/api/personnel/:personnelId` | Prisma Personnel/Location | `personnel:update`; current and destination branch scope apply |
| `POST` | `/api/personnel/:personnelId/status` | Prisma Personnel | `personnel:deactivate`; explicit `ACTIVE` or `INACTIVE` |
| `GET`, `POST` | `/api/backjobs` | Prisma Backjob aggregate | `backjobs:view` / `backjobs:create`; effective location scope |
| `GET` | `/api/backjobs/:backjobId` | Prisma Backjob detail/items/events/parts | `backjobs:view`; effective location scope |
| `DELETE` | `/api/backjobs/:backjobId` | Locked draft aggregate deletion | `backjobs:delete`; effective location scope; `{ version }`; rejects stock, financial, attachment, schedule, or work evidence |
| `POST` | `/api/backjobs/:backjobId/:action` | Prisma Backjob/action/event/inventory transaction | Exact schedule/update/parts/complete capability for the action; effective location and state/version rules |
| `GET`, `POST` | `/api/customer-warranties` | Prisma CustomerWarranty aggregate + private intake evidence | `customer-warranties:view` / `customer-warranties:create`; effective location scope |
| `GET` | `/api/customer-warranties/:warrantyId` | Prisma CustomerWarranty detail/events/actions | `customer-warranties:view`; effective location scope |
| `POST` | `/api/customer-warranties/:warrantyId/:action` | Prisma CustomerWarranty/action/event/inventory transaction | Exact receive/approve/release/complete capability for the action; effective location and state/version rules |
| `GET`, `POST` | `/api/supplier-claims` | Prisma SupplierClaim aggregate | `supplier-claims:view` / `supplier-claims:create`; effective location scope |
| `GET` | `/api/supplier-claims/:claimId` | Prisma SupplierClaim detail/evidence/actions/settlements | `supplier-claims:view`; effective location scope |
| `POST` | `/api/supplier-claims/:claimId/:action` | Prisma SupplierClaim/action/inventory transaction | Exact manage/return/repair/receive/write-off/close capability for the action; effective location and state/version rules |
| `POST` | `/api/supplier-claims/:claimId/settlements` | Prisma SupplierClaimSettlement/Action/Line | `supplier-claims:record-monetary-resolution`; explicit resolved missing quantities, no inventory or GL posting |
| `PATCH` | `/api/users/:userId` | Prisma User + UserLocation | `users:update`; effective locations apply |
| `POST` | `/api/users/:userId/status` | Prisma User | `users:set-status`; effective locations apply |
| `POST` | `/api/users/:userId/password` | Better Auth internal + Prisma User | `users:reset-password`; effective locations apply |
| `GET`, `POST` | `/api/credential-setup` | Better Auth + Prisma User | Any authenticated active role |

## Customer orders, sales, and Accounting

`GET /api/sales?source=direct` returns `{ data, summary }`: `data` contains the latest 200 posted direct sales in the actor's effective locations; `summary` contains uncapped all-time `totalSales`, `totalAmount` (after discounts), `totalDiscounts`, and `totalAmountPaid` for that same scope. Customer Order releases (`orderId` present) and voided sales are excluded from both. The list and aggregates share a repeatable-read snapshot. These are recorded sale/payment amounts, not a returns-adjusted net revenue calculation. Empty scopes return an empty list and zero metrics. Plain `GET /api/sales` retains its existing `{ data }` response and includes posted Customer Order releases.

The Customer Orders area presents Direct Sales first and defaults to it only with `sales:view`; otherwise it selects Customer Orders with `customer-orders:view`, or renders no data tab without either capability. Explicit `?view=orders` and `?view=sales` links select the permitted tab and survive reload/back navigation. Order creation and order-specific back links target `?view=orders`. Direct Sales summary cards use the uncapped server metrics; search and client pagination cover only the recent 200-row list. Loading/error summary states do not display fabricated zero totals.

New Direct Sales and Customer Orders require `salespersonId`. The selected Personnel must be active, typed `SALESPERSON` or `BOTH`, with an active home branch. The shared options endpoint and offline snapshots return eligible Salespersons across all active branches for `locations:all` actors (and owners), or across the scoped actor's authorized personnel locations. Personnel need not belong to the transaction branch. The selected transaction branch remains independently authorized; this workflow lookup does not grant Personnel Maintenance access. Posting, offline sync, order reassignment, and release revalidate the current actor's personnel scope. Response shapes are unchanged. Transactions store immutable Salesperson name and home-branch snapshots separately from transaction location and authenticated creator/poster identities.

`PATCH /api/customer-orders/:orderId` changes only the Salesperson on a non-completed/non-cancelled order for an actor with `customer-orders:create` or `customer-orders:release`. A changed assignment appends an immutable event containing complete previous/new Personnel name and branch snapshots, actor, and occurrence time; selecting the current Salesperson is a no-op. Release revalidates current eligibility and copies the order's stored snapshot into the posted Sale. Legacy orders without attribution must select a valid Salesperson before release. Void-and-replace preserves the original Sale attribution snapshot.

A customer carries a `type` of `INDIVIDUAL`, `COMPANY`, `GOVERNMENT`, or `RELIGIOUS_ORGANIZATION`, because not every customer is a person. It is optional on `POST /api/customers` and on the inline customer of a sale or order payload, where an omitted type records `INDIVIDUAL`; an undefined value is rejected with `INVALID_INPUT`. `PATCH /api/customers/:id` writes the type only when the body states one, so a partial update never demotes a `COMPANY` back to `INDIVIDUAL`. `GET /api/customers` and `GET /api/customers/search` both return it, and POS and Customer Order pickers label each row `name - type` so a person and the company of the same name are told apart. There is still exactly one `name` field: a company has no surname to split off, and the type decides what that field is called on screen.

`GET /api/customers/search` is what the POS and Customer Order customer pickers read, as the cashier types. The options endpoint used to carry the customer list with the sale options, capped at 200 rows ordered by name; the branch keyed more than 200 customers in its first month, so everyone past the cut was absent from the picker with nothing on screen saying the list was short. The search answers with at most 50 matches, takes the same capabilities the sale workflows already need, and the options response no longer carries `customers` at all.

`POST /api/customer-orders` creates or reuses a customer, snapshots product price and required Salesperson attribution, validates active products, and creates one order in a serializable transaction. Branch Staff may create only for their persisted branch; Admin must select an active branch. The options endpoint returns accessible branches, eligible Salespersons, and only products with positive available stock (`onHand - reserved - quarantined`) by default. POS uses this same workflow-authorized response without requiring maintenance capabilities. `includeUnavailable=true` also returns active products without available branch stock for waiting-stock creation. Reservation orders increment `reserved` without decrementing `onHand`, and are refused unless every unit is available. Waiting-stock orders reserve whatever is available per line at creation (recorded on `CustomerOrderLine.reservedQuantity`) and wait for the rest; one whose every line is available is created `RESERVED`. The body accepts an optional `discountAmount` taken off the whole order (no more than the subtotal; `totalAmount` is net of it), and a downpayment may not exceed that total.

`POST /api/customer-orders/:orderId/lines` amends an order that has not been released, under `customer-orders:update`. It takes the complete set of lines, so adding, removing and requantifying are one call. The serializable transaction moves each reservation by the difference rather than releasing and retaking it, and never touches `onHand`: the goods have not moved. Lines carry the branch price. A discount is one `discountAmount` off the whole order, the way a POS sale records one, and `totalAmount` is stored net of it; omitting the field keeps whatever discount the order already had, and a figure above the line subtotal is refused with `INVALID_DISCOUNT`. Releasing the order copies it to `Sale.discountAmount`, so the receipt and the sales reports say what was taken off. If the new total falls below what the customer has already paid, the excess is handed back as an `AMENDED_ORDER` refund and the call requires an `acknowledgementNumber` and a `note`, failing with `REFUND_DETAILS_REQUIRED` without them. If the total rises instead, the difference becomes balance owed and no refund is written.

`POST /api/customer-orders/:orderId/cancel` takes a `settlement` of `FORFEITED` (the default, and the behaviour of every earlier caller) or `REFUNDED`. `REFUNDED` additionally requires `customer-orders:refund`, a `refundAmount` no greater than the order's collected and not-yet-refunded total, an `acknowledgementNumber`, and a `note`; it writes a `CANCELLED_ORDER` refund inside the same serializable transaction. A cancellable order has never released goods, so this is money only. `GET /api/customer-orders/:orderId/payments` returns every active receipt on the order with the collected, refunded and refundable totals, which is what the cancellation dialog shows. Each receipt carries its `saleId` (set only on the receipt that settles a release) and a version-pinned `receiptPhotoUrl` (or `null`): a receipt settling a sale points at that sale's `/api/accounting/receipts/:saleId/photo`, any other at `/api/accounting/payments/:paymentId/photo`, and both still require `sales:evidence:view`. The order details page lists them in its Receipts card.

`GET /api/sales/:saleId/refund` returns what a posted sale can still give back: amount paid, already refunded, still refundable, and the returnable quantity per line with earlier returns subtracted. `POST` the same path records the refund under `sales:refund`. `scope` is `FULL` (everything still owed, which covers a goodwill refund with nothing returned) or `PARTIAL` with `lines`, each line carrying a `disposition` of `RESELLABLE` or `QUARANTINED`. A partial refund is worth the lines' share of the sale total, so a discounted sale gives back less than sticker price. Returning more than a line has left is `QUANTITY_EXCEEDED`; exceeding what was paid is `AMOUNT_EXCEEDED`. `stockLocationId` lands the goods at a branch other than the selling one and is refused for anyone without `locations:all`; the sales reduction always stays with the branch that recorded the money.

`POST /api/inventory/:balanceId/quarantine-release` returns quarantined units to sellable stock under `inventory:quarantine-release`. It decrements `quarantined` and leaves `onHand` alone, because the units never left the branch, and writes a `QUARANTINE_RELEASE` movement. Releasing more than is held is `QUANTITY_EXCEEDED`.

`POST /api/customer-orders/:orderId/reserve` works on a `WAITING_STOCK` order. Admin may reserve any branch order and Branch Staff only their assigned branch. The serializable transaction holds, for each line still short, as much as `onHand - reserved - quarantined` allows, adds it to the line's `reservedQuantity`, and moves the order to `RESERVED` once every line is held in full; otherwise it stays `WAITING_STOCK` (reported as "Partially reserved"). It is refused with `409 INSUFFICIENT_STOCK` only when nothing at all could be held. Cancelling gives back exactly each line's `reservedQuantity`; editing lines keeps what is still needed, hands back the rest, and tops up what it can; release requires `RESERVED` and leaves every line at zero.

`POST /api/customer-orders/:orderId/release` takes the exact remaining balance as `amountPaid`. Release decrements `onHand`, decrements `reserved`, creates a posted `Sale`, creates `CUSTOMER_ORDER_RELEASE` inventory movements, and marks the order completed in one transaction.

Whether a receipt is required follows the money. A release that collects a balance needs `finalReceiptNumber`, registers it globally, and creates an unverified Accounting review, as it always did; omitting it is refused with `RECEIPT_REQUIRED`. An order already paid in full collects nothing, so it issues no receipt: passing one is refused with `RECEIPT_NOT_EXPECTED`. That release still hands over the goods and still writes the `Sale`, because stock moved and the warranty starts, but the sale carries `receiptIssued: false` and takes the order reference as its `manualReceiptNumber`; nothing is added to the `ManualReceipt` registry, and the Accounting review is created `VERIFIED` because there is no paper to compare against — that money was verified on the receipts that brought it in. The `ORDER_FINAL` ledger row is still written, at zero and verified, so the goods are counted once in the sales reports. `CustomerOrder.finalReceiptNumber` stays null.

`POST /api/customer-orders/:orderId/cancel` releases reserved stock. Branch Staff may cancel own-branch no-DP orders. DP cancellation is Admin-only and requires a note.

`POST /api/customer-orders/:orderId/payment` accepts `{ amount, reference? }` for an active order. Branch Staff are limited to their assigned branch; Admin may record any branch payment. The positive amount cannot exceed the remaining balance. A supplied reference must be unique within the branch receipt ledger. The transaction atomically adds to `downpaymentAmount`, subtracts from `remainingBalance`, and retains the first supplied payment reference as the order's downpayment receipt. A no-DP reservation becomes a DP reservation after its first payment; later payments accumulate without releasing the order.

`POST /api/sales` posts direct branch sales with branch-scoped receipt identity, an optional `discountAmount` not exceeding the subtotal, deducts available branch stock immediately, creates `DIRECT_SALE` inventory movements, and creates an unverified Accounting review row. Branch Staff use their persisted branch; Admin must supply an active `locationId`. The POS shows the branch, customer, receipt, payment, lines, totals, evidence filename, and irreversible-posting warning in a confirmation dialog before sending the request. `GET /api/accounting/receipts` returns the full all-status queue within the actor's effective locations; Accounting/Admin see all locations and Branch Staff remain restricted to assigned branches. It accepts `page`, `pageSize` (5-50), `search` (receipt/booklet/reference/customer/branch), `reviewStatus`, `saleStatus`, `locationId`, `dateFrom`, `dateTo`, and deep-link `saleId` filters. The default Accounting UI lists all sale and review statuses, while its actionable summary cards count only posted sales. Voided rows remain queryable for audit but display `VOIDED`, have no actionable evidence state, and are excluded from active sales APIs, dashboard review counts, and reports. A mismatch row includes the validated persisted `reportedComparison`, allowing reviewers to see exact reported quantities, prices, and calculated total without relying on notes. Admin and Accounting Staff can verify or report an unverified receipt mismatch. A mismatch notifies active Branch Staff assigned to the sale branch. Branch must respond with either `ORIGINAL_ENCODING_CORRECT` or `RECEIPT_CORRECTION_NEEDED`; correction responses require a replacement receipt number. Final resolution is blocked until that response exists. Admin or Accounting may Confirm Correct after the first response, while only Admin may Void and Replace after the second response using the branch-confirmed receipt number. A replacement sale starts `UNVERIFIED` and requires its own receipt evidence before verification.

The current Branch Finding UI adds `WRONG_RECEIPT_PHOTO` and `SALE_ENCODED_INCORRECT` while retaining `ORIGINAL_ENCODING_CORRECT` and `RECEIPT_CORRECTION_NEEDED` for existing records and the legacy correction path. A wrong-photo response requires a newly uploaded image whose evidence key and upload time match the current review; the upload clears any stale Branch response, and submitting the finding reopens the review as `UNVERIFIED` without changing the Sale or inventory. An incorrectly encoded sale remains posted and deducted until a `sales:void-replace` actor submits resolution action `VOIDED`; that serializable transaction marks the original Sale `VOIDED`, restores every original line through `SALE_CORRECTION_REVERSAL` movements, records the resolver, and creates no replacement Sale.

`POST /api/sales` accepts an optional `soldAt` calendar day (`YYYY-MM-DD`) for a receipt the branch is encoding late. It cannot be in the future and cannot be more than `MAX_BACKDATED_SALE_DAYS` (365) days back; an impossible day such as `2026-02-31` is rejected rather than rolled over. The value is stored on `Sale.soldAt` and copied to the sale's `Payment.collectedAt`, which is what the Sales and Sales by Salesperson reports read, so a late entry counts on the day the goods changed hands rather than the day it was typed in. Omitting it keeps the current time, and `Sale.postedAt` continues to record the encoding moment separately.

`PATCH /api/sales/:saleId/salesperson` re-credits a posted sale that named the wrong salesperson. It requires `sales:salesperson:update`, location access to the selling branch, a `POSTED` sale, and an active salesperson inside the caller's authorized locations. Money, receipt identity, lines, and inventory movements are untouched: only the salesperson snapshot changes, on both the sale and its payment ledger row, so the salesperson report follows in the same transaction. The previous name is kept in `SaleSalespersonEvent` together with the actor, the time, and an optional reason, and the change is written to the audit trail. A voided sale is refused.

`POST /api/sales/:saleId/correction-request` is separate from Accounting receipt mismatch reporting. Authorized Branch Staff may report an accidental, duplicate, incorrect, nonexistent, or other direct-sale submission in an assigned branch without uploading receipt evidence. The request records reason, note, actor, and time, notifies Admin, leaves the sale `POSTED`, and creates no inventory movement. Only one request may be pending per sale, and Accounting review is blocked while it remains pending. `PATCH` requires the stock-changing `sales:void-replace` grant, the exact pending `correctionRequestId`, and a resolution note. `KEEP_SALE` resolves the request without changing sale or stock. `VOID_SALE` is accepted only for accidental, duplicate, or nonexistent sales; it atomically marks the sale `VOIDED`, restores every original line through `SALE_CORRECTION_REVERSAL` movements, records the resolver and time, and notifies the requester/poster. Wrong-information and other reports for real sales must remain posted and continue through receipt verification and void-and-replace. This workflow applies only to direct sales; completed Customer Order releases continue to use their dedicated workflow.

Uploading receipt evidence stores the private handwritten receipt image for manual Accounting review. The verification screen shows the system sale beside the uploaded photo; receipt OCR has been removed and no automatic text extraction or verification is performed. Upload now locks the Sale in a serializable transaction, rechecks location access and `POSTED` status, and conditionally matches the previous photo key, review time, and Branch response time. The final conditional write requires exact `UNVERIFIED` state for an ordinary upload and exact unresolved `MISMATCH_REPORTED` state plus `sales:mismatch:respond` for a Branch Finding replacement. This prevents a stale upload from overwriting concurrently replaced, reviewed, or deleted evidence. Failed upload transactions clean up the new file only after confirming that no review references it; replaced files are removed only after commit. Upload notification failures are logged without reporting the committed upload as failed; notification delivery rechecks the exact key and unverified posted state under the Sale lock.

Receipt photo removal has two distinct UI actions. POS and Receipt Verification offer **Remove selected photo** for an unsaved file; it clears the File/preview and native file input, permits selecting the same file again, and makes no server request. POS only shows an unsaved selection. Receipt Verification also shows the persisted photo and offers a destructive **Delete receipt photo** confirmation to `sales:evidence:delete` holders. That existing independent action grant is reused; upload permission alone does not authorize deletion. A Branch Finding replacement already uploaded while submission is awaiting retry is not treated as an unsaved removable file.

### Payment ledger

Every receipt the business issues for money received is one `Payment` row: `ORDER_DOWNPAYMENT` and `ORDER_PAYMENT` before a sale exists, `ORDER_FINAL` for the balance settled at release, and `DIRECT_SALE` for a POS sale. A receipt number is mandatory on all four and is still registered in the manual-receipt registry, so it cannot be reused.

A row linked to a sale (`ORDER_FINAL`, `DIRECT_SALE`) inherits that sale's accounting review and never appears in the payment queue; the same piece of paper is never reviewed twice. Voiding a sale voids its ledger row, and a void-and-replace moves the money onto the replacement sale's row.

`POST /api/customer-orders/:orderId/payment` now requires `reference` (the receipt number) and accepts `method`. `POST /api/customer-orders` accepts `downpaymentMethod` alongside the existing downpayment fields.

Resolving a payment mismatch as `VOIDED` restores the amount to an open order's balance and repoints its `downpaymentReceiptNumber` at the oldest remaining active payment. A completed order's payment cannot be voided; correct the sale instead. A cancelled order keeps its payments, because forfeited money was never returned to the customer.

Sale/receipt DTOs include `receiptPhotoVersion` (null without evidence), an opaque SHA-256 token derived from the unique private photo key. `receiptPhotoUrl` includes this token as `version`; authenticated `GET /api/accounting/receipts/:saleId/photo?version=<token>` returns `409 STALE_EVIDENCE` rather than serving another image if it changed, or `404` when the evidence/file is missing. Unversioned authenticated GET remains available. Image responses remain `Cache-Control: private, no-store`.

`DELETE /api/accounting/receipts/:saleId/photo` requires JSON `{ "version": "<receiptPhotoVersion>" }`. The confirmation captures the sale ID and displayed version, not whatever a background refetch later returns. The server reloads active session/role/location grants, requires `sales:evidence:delete`, and enforces effective sale-location access (not uploader identity). In a serializable transaction it locks Sale then SaleAccountingReview, requires `Sale.status = POSTED`, review `status = UNVERIFIED`, null `reviewedAt`, `verifiedAt`, `resolvedAt`, `branchResponse`, and `branchRespondedAt`, no pending SaleCorrectionRequest, and an exact current photo-version match. The conditional update repeats status/key/review/Branch Finding/correction guards. Verified, mismatched, resolved, voided, and Branch-Finding-reopened evidence cannot be deleted through this endpoint. Missing/malformed version is `400 INVALID_INPUT`; stale/missing photo is `409 STALE_EVIDENCE`; forbidden scope/grant is `403`; prohibited state/pending correction/concurrent transaction is `409`. Success is `{ "data": { "deleted": true } }`; repeating a completed delete with its old token returns a conflict.

Deletion clears only image metadata, legacy OCR metadata, and evidence upload/pending/reminder timestamps; it changes no sale, inventory, or review outcome. The same transaction creates a persisted warning for the actor, existing branch recipients (poster plus active assigned mismatch responders), and scoped Accounting/owner recipients, deduplicated by user ID. Notification text records the deleting actor ID and receipt reference, and uses the existing SALE deep link, cursor/SSE and push pipeline. These notifications are an operational record, not a new immutable evidence audit ledger; prior notifications/review history are not erased. Only after commit is the detached private file removed, best-effort; cleanup errors are logged and may leave a private orphan file, never an API-visible attachment. Review still requires both `sales:verify` and `sales:evidence:view` and a currently attached photo before either verification or mismatch reporting. Deleting evidence therefore restores the missing-evidence requirement and reminder eligibility. No schema/role changes or migration are required. This photo-removal revision is source-only: no tests, build, lint, typecheck, browser checks, generation, migration execution, or server restart were run.

`GET /api/dashboard` returns live location-scoped summary metrics for sales, open orders, low/out stock, Accounting queue counts, and notification preview. Owner Admin may filter only the dashboard's sales totals, transaction count, trend, and branch-performance data with `salesPeriod=today|last7Days|monthToDate` and an optional active `salesBranchId`; other dashboard metrics remain unfiltered, and non-owner filtered requests are rejected. Sales periods use Asia/Manila boundaries. The Admin sales trend is hourly for `today` and daily for the longer ranges. Reports are a separate four-report surface described below; Accounting queues and open orders are not report types.

`GET /api/stock-transfers` accepts `page` and `pageSize` (1-100) and returns `{ data, meta }`; `transferId` narrows an authorized notification deep link to one transfer. `status`, `sourceId`, `destinationId` and `reference` filter the list, and four optional `YYYY-MM-DD` dates filter it by date: `dispatchedFrom`/`dispatchedTo` against `dispatchedAt`, and `deliveredFrom`/`deliveredTo` against the delivery date the list shows. Each pair is inclusive of both ends and read as Manila calendar days (`gte` the opening day, `lt` the day after the closing one, via `manilaDayBoundary` in `lib/manila-day.ts`, which the reports share so both cut the day at the same instant); either end may be omitted to leave that side unbounded, and omitting both filters nothing. A date that is not a real calendar day, or a range whose end precedes its start, is refused `400 INVALID_INPUT` rather than silently rolling over. A dispatch range excludes drafts, which have no `dispatchedAt`. `format=pdf` returns the same list as a PDF download (`predator-stock-transfers.pdf`) under the same `stock-transfers:view` capability, carrying every row matching those filters up to 5,000 rather than only the page on screen, and saying so on the sheet when that cap bites. The list and the export build one `where` together, so the sheet cannot be selected differently from the table it copies; the applied filters are named in the preamble with source and destination resolved to branch names rather than ids. `format` must be `json` or `pdf` and may be given once, otherwise `400 INVALID_FORMAT`. The delivery range matches `receivedAt`, or the linked discrepancy's `reportedAt` when `receivedAt` is null, mirroring the serialized `deliveredAt`: a short delivery never reaches `confirmReceipt`, so filtering on `receivedAt` alone would hide transfers the same list displays as delivered. Transfer records use explicit source-or-destination location authorization: an actor assigned to active `SR` may view and manage outbound transfer records for every active destination when the matching action capability is granted, while destination-side actors see only transfers sent to their assigned destinations. Source-side transfer reach does not grant inventory, sales, orders, reports, or other branch data. Stock-transfer actions are `finalize`, `dispatch`, `cancel`, `confirm-receipt`, `report-discrepancy`, `investigate`, and `resolve`. They require the current transfer `version`, lock the transfer row, enforce state transitions, and use serializable transactions. Cancellation is allowed only from `IN_TRANSIT`; it preserves the original dispatch, records actor/reason/time, creates compensating `TRANSFER_CANCELLATION` movements, restores all transit quantities to SR, and ends in `CANCELLED`. Stock Staff normally creates/finalizes/dispatches/cancels SR-to-active-branch documents and investigates discrepancies; Admin may perform those same source-side actions as operational cover. Branch Staff remains destination-scoped for receipt/discrepancy, and Admin performs final discrepancy resolution. Accounting is denied. Transfer responses include `timeline` and `movements` audit arrays only for the Owner Admin. Other roles receive the operational transfer fields without audit history. Only one draft may exist per destination; duplicate draft creation returns `409 DUPLICATE_DRAFT`.

`GET /api/stock-transfers/options` requires create or update capability plus effective access to active canonical `SR`. It returns only active products with positive server-derived availability (`onHand - reserved - quarantined`) and never exposes the complete catalog to destination-only users. Draft create, update, and dispatch revalidate the same quarantine-aware quantity rule. `/stock-transfers/:transferId/print` renders a read-only checklist at every transfer status; printing has no inventory or workflow effect.

Stock-transfer transitions create persisted per-user notifications in the same database transaction as the triggering workflow update. Draft creation does not notify anyone. `FOR_DISPATCH` alerts Stock Staff assigned to `SR`, `IN_TRANSIT` alerts Branch Staff assigned to the destination, exact `RECEIVED` alerts Stock Staff, `DISCREPANCY_REPORTED` alerts Stock Staff, `UNDER_REVIEW` alerts Admin, and `RESOLVED` alerts Admin plus destination Branch Staff. Deleting an undispatched transfer removes any linked notifications created after finalization. Cancelling an in-transit transfer replaces stale linked alerts with a cancellation outcome for Stock Room and destination users.

`GET /api/notifications` returns only the authenticated user's persisted notification rows. `?after=<cursor>` returns rows for that user after the durable monotonic notification cursor, oldest-first, for reconnect and polling catch-up. `GET /api/notifications/stream` opens an authenticated same-origin SSE stream, emits missed rows after `Last-Event-ID` or `?cursor=`, then uses PostgreSQL `LISTEN/NOTIFY` as a wake-up signal while the Notification table remains authoritative. The header consumes the stream and keeps 30-second polling plus focus refetch as correctness fallback. The notification table maps related Stock Transfer, Sale, and Inventory Balance rows to their workflow page and marks an unread row read before navigation; linked Sale rows open the exact receipt record. `PATCH /api/notifications` marks all of that user's unread notifications read. `POST /api/notifications/:notificationId/read` marks one owned notification read. Users cannot read or modify another user's notification rows. `POST /api/notifications/push-subscription` stores the current browser push subscription for the authenticated user when VAPID keys are configured; notification creation schedules best-effort push delivery attempts and records each attempt without marking rows read. Mark-unread, cross-user notification audit, and automatic escalation remain deferred.

Direct sales, stock reservations, and Admin actual-quantity adjustments create durable warning notifications when a branch balance crosses from In Stock to Low Stock, or from Low Stock to Out of Stock. Recipients are active Admin users and active users assigned to that exact branch. The normal notification cursor/SSE/polling pipeline delivers the alert in realtime and avoids repeating alerts while the balance remains in the same threshold state.

Header notification popups track their last displayed cursor per signed-in email so the first unread notification is not treated as an already-seen baseline after login or page remount. Activating an in-app or browser notification popup opens `/notifications`; transaction deep links remain on each row's `Open` action inside that list. A mark-read failure does not block popup navigation.

## Offline branch sales

The offline endpoints remain implemented, but the customer-facing POS queue/banner and Admin navigation are temporarily disabled. Current POS operation is online-only while the offline operating workflow is deferred.

`POST /api/offline/activations` is Admin-only and activates one current offline device ID for one active branch. Activating a new device for the branch revokes the previous active activation. The activation window is 24 hours and is refreshed by an online branch snapshot request.

`GET /api/offline/snapshot?deviceId=<id>` is Branch Staff-only through `sales:post`, requires the caller's persisted assigned branch and a current active device activation, and returns only minimal branch product stock/price fields. It does not return customer profiles, credentials, Admin data, or cross-branch data.

`POST /api/offline/sync` accepts one queued direct-sale command with `{ deviceId, idempotencyKey, occurredAt, operationType: "DIRECT_SALE", payload }`. The branch snapshot includes eligible Salespersons and the queued payload requires `salespersonId`. The server reserves `(deviceId, idempotencyKey)`, rechecks active Branch Staff/device authorization, and snapshots current server Personnel data at acceptance time. A legacy queued payload without Salesperson or a now-inactive/reassigned/ineligible Salesperson becomes `NEEDS_REVIEW`; the system never guesses attribution. Duplicate same-key/same-payload requests return the stored outcome; same-key/different-payload returns `CONFLICT`. Duplicate receipt, insufficient stock, and other 409 sale conflicts are also retained as `NEEDS_REVIEW` instead of creating negative stock. Offline transfer receipt/discrepancy evidence is still deferred.

## Supplier receipts

`POST /api/stock-receipts` accepts `{ reference, supplierId, locationId?, notes?, lines: [{ productId, expectedQuantity, acceptedQuantity, quarantinedQuantity, missingQuantity, unitCost, claimReason?, claimNotes? }] }`. Expected quantity is positive and must equal accepted plus quarantined plus missing; split quantities are nonnegative, product IDs cannot repeat, unit cost is positive, and an affected line requires a claim reason. Every product and the Supplier must be active. Any malformed line rejects the complete request. Any holder of `inventory-receiving:create` can post without Supplier Maintenance access. The destination is the delivery's actual location: the server accepts `locationId` only when it is one of the actor's assigned active operational locations, defaults to that location when the actor has exactly one, and returns `400 LOCATION_REQUIRED` when a multi-location actor omits it. A location outside the actor's assignments returns `403 FORBIDDEN`.

Posting also notifies the receiving location's assigned users plus owner and business-wide accounts; other branches are not told. A single-product delivery links its alert to that product's inventory balance; a mixed delivery links to `/inventory?location=<code>`, which opens that branch's inventory with the location filter already applied.

One serializable transaction resolves the active Supplier, persists its ID and current name snapshot, stores immutable product and split-quantity line snapshots, and creates a draft Supplier Claim for every quarantined or missing exception. Accepted quantity increases `onHand`; quarantined quantity increases both `onHand` and `quarantined`; both update latest unit cost and are represented by one positive `SUPPLIER_RECEIPT` movement per physically received line. A missing-only line changes no balance, unit cost, or movement. Duplicate references return `409 DUPLICATE_REFERENCE`; invalid Supplier/product requests change neither receipt nor inventory. `GET /api/stock-receipts` returns current Supplier identity plus the historical snapshot within the actor's authorized locations.

## Supplier maintenance

Supplier Maintenance is global master data and uses independent `suppliers:view`, `suppliers:create`, `suppliers:update`, and `suppliers:deactivate` capabilities. Supplier names and optional codes are unique after trim/case normalization. Create/update accepts `code?`, `name`, `contactPerson?`, `contactNumber?`, `email?`, `address?`, and `notes?`. The status endpoint deactivates or reactivates without deleting history. Inactive suppliers remain visible in maintenance and historical receipts but are excluded from the narrow active-supplier options loaded by Receive Stocks.

## Returns and warranty

Backjob multi-item/deletion revision (2026-09-08) is source-only and unverified; it requires the authored `20260908200000_backjob_items_and_delete` migration and regenerated Prisma Client, neither executed here. Normal `POST /api/backjobs` now accepts `{ isLegacy: false, saleId, saleLineIds: string[], concern, notes? }`, with 1-100 unique SaleLine IDs from the same posted Sale and its recorded customer; the Sale is share-locked during creation. The old singular request field `saleLineId` is replaced, not accepted as a second input format. Owner-only legacy input is unchanged. List, detail, and mutation records expose ordered `items: BackjobItemDto[]` containing `{ id, originalSaleLineId: string | null, productId: string | null, productItemCode: string | null, productName: string, position: number }`. Existing singular header fields remain first-item compatibility snapshots, not a summary of every item. New UI list/detail/print consumers use `items`; list search matches every selected item's code/name. There is no affected-unit quantity field.

`DELETE /api/backjobs/:backjobId` accepts `{ version: positiveInteger }` and returns `200 { data: { id } }`. It requires `backjobs:delete`, implies only `backjobs:view`, and enforces current location scope, a `FOR UPDATE` case lock, and version/evidence checks inside a serializable transaction. Only `DRAFT` is eligible; `PENDING` remains coverage, not workflow status. Issued/returned parts, any recorded usage (even zero), part-linked/reference-linked movements, charges or historical financial links, attachments, scheduling/work/closure evidence, and unknown event history block deletion with 409. Missing records return 404; stale versions/serialization conflicts and restrictive related records return 409. Invalid bodies return 400 and missing capability/location access returns 403. Successful deletion removes draft children and old case-linked notifications, then sends the same active owner recipients a `Backjob deleted` warning with reference/branch only and no `relatedId`, so no Open link points at a deleted record. No deletion event survives the deleted aggregate. See `docs/BACKJOB-ITEMS-AND-DELETE.md` for backfill, cleanup dependencies, and Reports handoff.

`/api/backjobs` and `/api/backjobs/:id/:action` provide location-scoped Backjob creation, scheduling, coverage, parts planning/issue/usage/return, completion, cancellation, and rejection. Parts deduct when issued and return through separate immutable movements. Installer options follow the same actor-based personnel location scope as Salesperson options, independently of the case branch. Scheduling, start, and completion share-lock the assigned Personnel row before validating active `INSTALLER` or `BOTH` eligibility at an active branch within the current actor's personnel scope and retain that lock through workflow commit. Case location authorization is unchanged.

Every recorded Backjob event creates one persisted notification per active Owner Admin and active notification-enabled user assigned to the Backjob branch, including when Admin performs the action. Events are `CREATED` (normal and legacy drafts), `SCHEDULED`, `RESCHEDULED`, `STARTED`, `COVERAGE_SET`, `PARTS_PLANNED`, `PART_ISSUED`, `PART_USAGE_RECORDED`, `PART_RETURNED`, `COMPLETED`, `REJECTED`, and `CANCELLED`. Completion is success, rejection/cancellation are warnings, and other events are informational. Copy contains the case reference, branch code, and step, not customer details or free-text notes. The notification row's Open action links to `/inventory/returns-warranty/:backjobId`, with existing page/API authorization unchanged; notification popups still open the inbox.

Backjob state, event, inventory effects (when applicable), and notification rows commit or roll back together through the shared event writer and notification service. Existing row locks and version checks prevent repeat notifications from a retry of the same versioned action; a new successfully recorded action, including another coverage/plan/usage save, gets its own alert. Draft creation has no request-idempotency key: retrying after a lost successful response can still create a second case and its own creation alert. Reads, printing, unsaved form edits, and failed actions do not notify, and historical events are not backfilled. SSE/cursor replay, polling, per-user read state, and best-effort browser push reuse the existing notification pipeline. No active owner means no recipient; the workflow still succeeds.

`/api/customer-warranties` creates a case linked normally to a verified posted SaleLine. Multipart `photo` is optional: omission or the browser's unnamed zero-byte file placeholder means no photo; a supplied file still requires valid JPEG/PNG/WebP content, 1 byte to 6 MB. Without a photo, `intakePhotoKey`, `intakePhotoType`, and `intakePhotoName` are null. Creation returns `201` regardless of photo presence; an identical retry returns `200`. Creation uses the client UUID plus a stable request fingerprint containing normalized fields, actor, and evidence content hash (or null for no evidence): an identical retry returns the existing case and conflicting reuse, including adding/removing photo content, returns `409 IDEMPOTENCY_CONFLICT`. `GET /api/customer-warranties/:id/evidence` remains authorized and location-scoped and returns `404 NOT_FOUND` when no intake photo exists. The UI Remove action clears only the unsaved selected file and preview; it does not delete stored evidence.

`GET /api/customer-warranties/options` requires `customer-warranties:create` and returns accessible active locations and up to 250 recent posted, Accounting-verified customer sale lines within location scope. Each line already includes `sale.locationId`, receipt/customer labels, and product snapshots. The searchable create selector uses receipt/customer as its primary label with separate affected-product context; search filters these loaded options, not all historical sales. For nonlegacy creation the UI derives multipart `locationId` from the selected line's sale. The API still requires `locationId`, authorizes it, rejects a different sale location with `409 INVALID_LOCATION`, and requires an active location; it does not silently accept or rewrite a mismatched request. The selector/location revision is source-only and unverified.

An owner-only legacy claim means a claim without a linked system Sale/SaleLine, not a separate claim module or an age-based status. It requires manual customer name, product, a reason for the exception, and a claim-specific warranty period with a documented basis; the original sale/receipt reference is optional. The create/detail UI describes this as "Sale not recorded in this system". If a linked sold line has no warranty snapshot, only Owner Admin may likewise establish a claim-specific duration with a documented basis. Cumulative quantity above sold quantity and an equivalent-product replacement require Owner Admin and a reason. Repair/replacement approval requires a future target date. During assessment, `return-to-customer` requires `customer-warranties:release`, positive quantity, and a reason; it returns only unassigned warranty quarantine, decrements on-hand and quarantine through `WARRANTY_RELEASE`, increments `returnedQuantity`, and leaves status unchanged. Reject/cancel checks current unresolved custody rather than historical received quantity. Creation and approval have no inventory effect; `receive-quarantine` ("Confirm item received" in the UI) remains a separate physical inventory action.

Optional-photo deployment prerequisite: apply the authored `20260908180000_optional_warranty_intake_photo` migration and regenerate Prisma Client before using the no-photo path. Neither application nor generation was run in this source-only update. The migration preserves existing photo keys and evidence. See `docs/DATABASE.md`.

`/api/supplier-claims` tracks receipt- or warranty-linked Supplier Claims. Line `unitCost` is positive with at most two decimal places so request replay matches persisted `Decimal(12,2)` values exactly. Identical create/action retries return the stored result; reuse of an idempotency key with a different normalized payload returns `409 IDEMPOTENCY_CONFLICT`. Submission requires a future follow-up target and photo evidence when any line is damage/defect. Action endpoints post supplier return, repair, replacement receipt, repaired release/receipt, and write-off movements. Refund/credit settlement payloads include explicit product quantities and reduce only outstanding missing quantities; they create claim settlement/action audit records but no inventory movement, balance/cost change, or general-ledger entry. Settlement retries are payload-checked. Reject closes unresolved missing quantities but is blocked until quarantined quantities have a physical disposition.

Stock receiving lines now use `{ productId, expectedQuantity, acceptedQuantity, quarantinedQuantity, missingQuantity, unitCost, claimReason?, claimNotes? }`. The three quantities must sum to expected. Accepted stock increases on-hand, quarantined stock increases both on-hand and quarantine, and missing stock creates no inventory. Any exception atomically creates a draft Supplier Claim.

Reports are authorized one at a time. The five grants are `reports:sales`, `reports:salesperson-sales`, `reports:inventory-summary`, `reports:stock-movement`, and `reports:returns-warranty`; a role holding one may both read that report and export its PDF, and may not touch the others. The Reports screen offers only the tabs the role holds and opens on the first of them, the sidebar entry appears when the role holds any one, and an unknown `type` is `400 UNKNOWN_REPORT` rather than a permission failure. The retired `reports:view` and `reports:export` grants are migrated by `20260921170000_per_report_permissions`, which gives every role that could previously see reports all five and drops the two old strings.

`GET /api/reports` accepts exactly `type=sales|salesperson-sales|inventory-summary|stock-movement|returns-warranty` (default `sales`). Retired `inventory-movements` and `low-stock` types, cross-report filters, unknown parameters, and duplicated parameters return `400 INVALID_FILTERS`, including PDF requests. Operational `/api/inventory/movements`, movement records, stock alerts, and dashboard low-stock views are unchanged. Old Reports page links for retired types open clean default Sales filters instead of forwarding obsolete filters.

Supported filters are: Sales and Sales by Salesperson `dateFrom`, `dateTo`, `locationId`, `salespersonId`, `source`, `paymentMethod`; Inventory Summary `locationId`, `search`, `brand`, `productStatus`; Returns & Warranty `dateFrom`, `dateTo`, `locationId`, `caseType`, `status`, `resolution`, `entitySearch`. The former Inventory `stockStatus` filter is rejected; Inventory Summary lists every product matching its filters, including the ones holding no stock anywhere. All options, rows, breakdowns, and totals remain inside effective active-location access. Both sales reports use `verifiedAt`; Returns & Warranty uses creation time as `caseDate`. `dateFrom` defaults to the first day of the current Manila month; omitted `dateTo` defaults to the last day of the supplied/default `dateFrom` month, inclusive through the next Manila midnight (exclusive). Explicit custom end dates are preserved; reversed or impossible dates are rejected. On the Sales report each row carries `paymentMethods: string[]` -- every method the money behind it came in as, in collection order -- in place of the former single `paymentMethod`: a direct sale carries its own method, an order release carries the methods of the order's receipts, and a release that collected nothing carries an empty array. `paymentMethod` as a Sales filter matches a direct sale on its own method and an order release on its order's receipts.

Both sales reports share one authorized `Sale` query: `status=POSTED`, Accounting review `VERIFIED`, verification timestamp in range, and optional attribution ID, source, and payment filters. Omitted location includes all authorized active locations; a supplied ID narrows scope (literal `all` is Inventory-only). `DIRECT_SALE` selects null `orderId`, while `CUSTOMER_ORDER` selects non-null `orderId`; open orders and voided/unverified sales do not contribute. Receipt rows now include `salespersonId: string | null` alongside the stored name snapshot (`Unassigned` when absent) and separate encoder. Existing Sales detail, grand totals, branch totals, and branch percentage calculations remain unchanged.

`SalespersonSalesReport` changes the Sales discriminator to `salesperson-sales`, retains `rows`, `branchTotals`, `grandTotal`, and report metadata, and adds `salespersonTotals: [{ salespersonId: string | null, salesperson, transactionCount, units, totalDiscount, averageSale, totalAmount, percentage }]`. Groups use stable IDs, not names: same-name IDs stay distinct and null IDs form one `Not recorded (legacy)` bucket. Group labels use the newest matching sale snapshot in the applied dataset (verification timestamp descending, sale ID descending); rows retain their own snapshots. Groups sort by label then ID, not revenue/rank. Average sale is group amount divided by transaction count; percentage is group amount divided by filtered grand amount times 100, or zero for a zero grand amount. Overall totals include legacy rows and use the full dataset. UI shows overview metrics, a Salesperson summary with overall footer, and receipt tables per group with units/discount/amount subtotals; no commission, collected-payment, ranking, or Payroll semantics are added.

Inventory Summary is an undated snapshot over every authorized active location, the Stock Room included, excluding in-transit stock. It and Stock Movement are the two reports that read a warehouse, because stock is held and moved there; Sales, Collections, Sales by Salesperson and Returns & Warranty are restricted to `BRANCH` locations and answer `403` for a warehouse. Omitted `locationId` resolves to `all`: the report is a column per location read side by side, so opening on a single branch would hide the comparison it exists for. An actual location ID selects that location on its own. Empty/duplicated parameters are invalid. No eligible location returns empty scope/rows. This same default resolution applies to JSON, options, and PDF. The response carries `locations: [{ id, code, name }]`, the print order of the stock columns -- the Stock Room first, then the branches by code -- and each row carries `description`, `carModel`, `yearModel` and an `imageUrl` (`null` when the product has no photo, which most have not). The photo is served by `GET /api/products/:productId/image`, which accepts `reports:inventory-summary` as well as `products:view` so a report-only role can load it.

Inventory includes all product statuses unless explicitly filtered, and every product matching the filters, including the ones holding nothing anywhere. Each row is `{ id, productId, itemCode, product, description, carModel, yearModel, imageUrl, brand, productStatus, available, availableByLocation }`, grouped once per product (`id = productId`). `availableByLocation` contains every effective location ID with `max(onHand - reserved - quarantined, 0)` or zero for a missing balance, and `available` sums those contributions; a row whose every column reads zero is still listed. Row-level `locationId`, `branch`, and `stockStatus` are removed. `effectiveScope` provides ordered location labels/IDs and `branchTotals: [{ locationId, available, value }]` follows that order. Totals are `productCount` (grouped rows), `locationCount` (locations in scope, even with no matching products), `available` (full filtered sum), `value`, and `unpricedLines`.

`value` is what that available stock is worth, in pesos: each line is priced at the location's own `ProductBranchPrice` where one is set and the product price otherwise, which is the rule a POS line is priced by, so the valuation and the till cannot disagree. `InventoryBalance.unitCost` is deliberately not used -- it is only written when stock arrives through Receive from Supplier, so stock carried over from an opening count still reads zero and a cost valuation would report a fraction of the truth while looking like a real figure. A line holding stock that no price covers is counted at zero and tallied in `unpricedLines`, which the screen and the PDF both state beside the figure. Sums are accumulated in centavos, so the total does not drift over thousands of lines. The screen prints this as a `Stock value by location` block below the product table and the PDF as its own table after the stock sheet, in both cases separate from the quantity columns rather than another column beside them.

JSON contains the full filtered dataset, with no API pagination parameters. UI paginates 25 products and shows product metadata plus Available for one location, or per-location columns plus Total Available for several; all summary/footer totals and PDF rows cover the full set.

`GET /api/reports/options` returns `{ data: { locations, defaultLocationId, salespersons, brands } }` using the same strict report query contract (no `format`). `defaultLocationId` is `"all"` for Inventory Summary; other report types return `null`. The UI sends only draft `type`, `locationId`, and Inventory Summary `productStatus`; it never runs the full report to refresh selectors. Locations remain all eligible authorized locations for that report, while Salesperson options follow the selected location and brand options follow inventory product status. Salesperson options carry one entry per person: a salesperson registered at several branches has one Personnel record per branch, so the lowest of their IDs stands for all of them, selecting it reports every record of them together, and report rows carry that same ID. Unused option lists are empty. Changing location clears the draft Salesperson; changing product status clears draft brand. These changes, other edits, and Reset Filters do not change result rows, totals, URL filters, or PDF parameters until Apply Filters. Switching report tabs opens that report's defaults immediately. Inventory treats an unset location as `all`.

For both sales types, Salesperson options are distinct non-null IDs from posted, verified sale attributions with a non-null verification timestamp in effective scope, independent of date/source/payment filters and current personnel status, role, or home location. Inactive, reassigned, or cross-home personnel remain options only through qualifying scoped history. Labels use the newest qualifying sale snapshot, with sale ID descending breaking timestamp ties, and sort by label then ID; they can differ from a report group's date-filtered label. JSON/PDF reject a selected ID without scoped verified history with `403`; a historical option without sales in the applied period yields empty results. `/options` returns choices without performing that selected-ID membership check. Null attribution has no dedicated filter option. The four UI report controls are compact side-by-side icon/label buttons that wrap on narrow screens; navigation resets to clean report defaults rather than carrying filters between the two sales reports.

Returns & Warranty rows additionally expose `backjobChargeAmount: number | null`, read from persisted `Backjob.chargeableAmount` only when coverage is `CHARGEABLE` (zero is a recorded amount; `null` means not applicable). `totals.backjobChargeAmount` sums those values once per filtered case, independently of `supplierRefundAmount` and `supplierCreditAmount`. UI/PDF labels distinguish recorded Backjob charges from collected payments, verified Sales revenue, and supplier claim tracking; no Sales totals or '% of grand total' calculation changes. Recorded amounts follow the case/status filters, including cancelled/rejected cases if not excluded, rather than implying collectible debt.

Backjob report selection now reads `items` ordered by `position` ascending. The `product` summary includes every stored item code/name, separated by semicolons; case-insensitive `entitySearch` therefore matches later original items as well as the first. Only when `items` is empty does the report use the scalar `affectedProductItemCode`/`affectedProductName` snapshot, with `legacyProductDescription` then "Not recorded" as name fallbacks. It never appends that scalar first item to an existing item list. Each Backjob remains one case row, with case counts/breakdowns and the recorded charge counted once. The row `quantity` contract is `number | null`: always `null`/"Not recorded" for Backjobs because BackjobItem has no affected-unit quantity, and unchanged recorded numbers for Customer Warranties and Supplier Claims. No quantity is inferred from original-line count, sold units, or replacement parts. No Backjob service/contracts or Prisma edits are part of this report update; runtime requires the separately authored BackjobItem table and matching generated Prisma Client.

Absent `format` and exact `format=json` return JSON; exact `format=pdf` additionally requires `reports:export` (the service still requires `reports:view`). Other or duplicated format values return `400 INVALID_FORMAT`. PDFs run the same live authorized query, with private no-store headers, so records may change between viewing and exporting. A4 landscape PDFs use 9-point wrapped detail text, grouped columns, repeated section/table headers, page numbers, and continued oversized rows without truncation. Inventory comparison uses product totals followed by separate fixed-width branch sections (all filtered products, including zero cells), so additional branches add sections rather than overflowing or shrinking columns. Both sales PDFs include a separate branch-subtotal table and emphasized overall total. Sales by Salesperson additionally includes Salesperson subtotals/overall total and grouped receipt sections with individual subtotal footers; its filename is `chezcar-salesperson-sales-report.pdf`. Company text replaces the literal logo placeholder; no image logo is embedded. Accounting Queue and Open Orders are not Reports.

This Reports revision, including Sales by Salesperson, is source-only. No tests/build/lint/typecheck/browser/PDF rendering/verification commands/migrations/generation/restart were performed for this update. Sales by Salesperson requires no new schema or migration; existing pending migrations and the BackjobItem database/client prerequisite remain unresolved. Runtime historical options/grouping, full-dataset performance, PDF layout, and multi-item Backjob behavior remain unverified. See `docs/product/REPORTS-SPEC.md` for detailed semantics.

## List PDF copies

`GET /api/inventory` and `GET /api/inventory/movements` accept `location` as `all`, one active operational location code, or several codes separated by commas (`BL,LU`). Every code is resolved and access-checked on its own, so naming an extra branch widens nothing: a code the caller cannot reach returns `403`. Selecting no branch in the UI sends `all`.

`GET /api/inventory`, `GET /api/sales`, and `GET /api/customer-orders` accept an optional `format` parameter. Absent `format` and exact `format=json` return the existing JSON responses unchanged; exact `format=pdf` returns an A4 landscape PDF copy of the list. Other or duplicated format values return `400 INVALID_FORMAT`. No new capability is introduced: each export runs under the same view capability, the same persisted location scope, and the same live query as its JSON list, with `Content-Disposition: attachment` and private no-store headers.

Each export covers every row matching the supplied filters, not the page shown on screen, bounded by one request cap: 5,000 products for Inventory and 5,000 rows for Sales and Customer Orders. This deliberately exceeds the 200-row recent window that the Direct Sales and Customer Orders screens paginate, so an export can include sales or orders that the screen does not list.

| Endpoint | Filter parameters honored | Filename |
| --- | --- | --- |
| `GET /api/inventory?format=pdf` | `itemCode`, `name`, `category`, `location`, `status`, `balanceId` | `chezcar-inventory-list.pdf` |
| `GET /api/sales?format=pdf` | `search` (reference, receipt number, customer, branch, salesperson) | `chezcar-direct-sales.pdf` |
| `GET /api/customer-orders?format=pdf` | `orderNo`, `customer`, `orderStatus`, `paymentStatus` | `chezcar-customer-orders.pdf` |

Sales exports cover posted direct sales only, excluding Customer Order releases and voided sales, matching `source=direct`. Customer Order `orderStatus` and `paymentStatus` are derived labels (`Reserved`, `Pending`, `For Release`, `Released`, `Cancelled`; `Unpaid`, `Partial`, `Paid`) and are matched after serialization, so they behave exactly as the screen filters do. Each PDF states who generated it, when, the authorized scope, and the applied filters, and ends every table with an exported total. Amounts are recorded sale, order, and stock values, not collected cash or a returns-adjusted revenue calculation. `lib/server/pdf-document.ts` renders the page furniture and tables for both these exports and the Reports PDF.

## Personnel maintenance

Personnel Maintenance stores non-login Salesperson and Installer identities with `{ fullName, locationId, type }`, where type is `SALESPERSON`, `INSTALLER`, or `BOTH`. Each record has exactly one active branch as its current home location. Lists include active and inactive records only from effective locations. Creation and reassignment validate an active branch and actor location scope; reassignment requires access to both the current and destination branch. Deactivation/reactivation preserves identity and audit actors. Direct Sales and Customer Orders use a narrow active Salesperson lookup without granting Personnel Maintenance, and changed Customer Order assignments append immutable previous/new snapshot events. Backjob scheduling, start, and completion hold a `FOR SHARE` Personnel lock while revalidating active `INSTALLER` or `BOTH` eligibility within the acting user's personnel location scope.

## Product list

`POST /api/products` and `PATCH /api/products/:productId` are Admin-only. Active products require a positive current price; inactive products may have null price. `reorderLevel` is stored once on Product and applies to every location. Item code is globally unique; product names are not unique. Item code cannot be changed after the product has inventory balances or receipt/transfer/movement history. Product mutations accept `vehicleCompatibilities`, an array of `{ make, model, startYear, endYear }`; years may be null for an open-ended or unspecified range, and a supplied start year cannot exceed the end year. `DELETE /api/products/:productId` is Admin-only and allowed only for products with no inventory balance rows and no usage/history.

`POST /api/products/:productId/image` accepts multipart field `image` and replaces the current product image after validating JPEG, PNG, or WebP content and a 6 MB maximum. `DELETE` clears the image metadata and best-effort removes the stored file. `GET` serves the image only to authenticated `products:view` holders with private caching. Product list rows expose a cache-busted authenticated `imageUrl`, not the private storage key.

`GET /api/products` accepts:

| Parameter | Type/default | Behavior |
| --- | --- | --- |
| `page` | positive integer, `1` | Requested page, clamped to the final page |
| `pageSize` | integer `1..100`, `10` | Products per page |
| `itemCode` | string, empty | Case-insensitive substring |
| `name` | string, empty | Case-insensitive substring |
| `category` | string, `all` | Exact category or all |
| `brand` | string, `all` | Exact brand or all |
| `vehicleMake` | string, `all` | Exact compatible vehicle make or all |
| `vehicleModel` | string, `all` | Exact compatible vehicle model or all |
| `vehicleYear` | integer `1886..2200`, `all` | Matches compatibility ranges containing the year; null range bounds are open |
| `status` | `all`, `Active`, `Inactive` | Product status |
| `stockStatus` | `all`, `has-stock`, `no-stock`, `inactive-with-stock` | Product balance/status filter |

Response:

```ts
type ProductsResponse = {
  data: Array<{
    id: string;
    imageUrl: string | null;
    itemCode: string;
    name: string;
    category: string;
    brand: string;
    price: number | null;
    reorderLevel: number;
    status: "Active" | "Inactive";
    description?: string;
    vehicleCompatibilities: Array<{
      id: string;
      make: string;
      model: string;
      startYear: number | null;
      endYear: number | null;
    }>;
  }>;
  meta: { page: number; pageSize: number; total: number; totalPages: number };
  filterOptions: {
    categories: string[];
    brands: string[];
    vehicleMakes: string[];
    vehicleModels: string[];
  };
  summary: {
    totalProducts: number;
    activeProducts: number;
    inactiveProducts: number;
    withReorderLevel: number;
  };
};
```

Prices are serialized as JSON numbers for compatibility with the current UI. Transactional APIs should adopt one documented money representation before implementation.

## Inventory list

`GET /api/inventory` accepts the common product parameters plus:

| Parameter | Type/default | Behavior |
| --- | --- | --- |
| `location` | string, `all` | Admin only: `all`, active `SR`, or one active branch Location ID, code, or exact name |
| `status` | `all`, `In Stock`, `Low Stock`, `Out of Stock` | Derived from available stock and reorder level |

Inventory independently requires the named `inventory:view` capability. Accounting Staff is denied with `403`. Branch Staff requests are always scoped to the persisted active branch and Stock Staff requests are always scoped to persisted `SR`; client-supplied locations, including duplicate or reordered values, cannot expand either scope. Admin may request all locations, active `SR`, or one active branch; conflicting duplicate Admin scope values return `400`. Product pagination occurs before balances are loaded, so a product's matching locations are not split across pages.

Status is derived from `available = onHand - reserved - quarantined` as:

- `Out of Stock`: `available <= 0`
- `Low Stock`: `0 < available <= reorderLevel`
- `In Stock`: `available > reorderLevel`

Balance timestamps are ISO 8601 strings.

Inventory balance responses expose `onHand`, `reserved`, `quarantined`, and derived `available = onHand - reserved - quarantined`. Sales, reservations, transfers, offline snapshots, reports, and low-stock status use this same formula. `POST /api/inventory/:balanceId/adjustment` rejects a correction that would make `onHand < reserved + quarantined` with `409 BELOW_ALLOCATED_STOCK`. There is no direct quarantine-edit API.

`GET /api/inventory/movements` accepts `page`, `pageSize`, `product` item code or `all`, `location`, `type`, and `reference`. It applies the same persisted location scope as `/api/inventory`; Admin may see all or one active operational location, Stock Staff remains scoped to `SR`, Branch Staff remains scoped to their persisted branch, and Accounting is denied.

`GET /api/inventory/availability` is the read-only source for the Inventory Availability sheet. It accepts `search`, `product`, `category`, `location`, and derived `status` filters and returns product, location, `onHand`, `reserved`, `available`, and status fields plus scoped product/category/location filter options. Admin sees active branches plus active `SR` and may select one by ID, code, or exact name. Branch Staff is fixed to its persisted active branch, Stock Staff is fixed to active `SR`, and Accounting Staff is denied; caller-supplied locations cannot widen a fixed staff scope. Inactive or non-operational locations and their balances are excluded.

The response `summary` contains user-facing totals for the active authorized location scope: `totalProducts`, `totalUnits`, `needsRestock`, and role-scoped `incomingItems`. This is the total quantity still in transit, not a document count and not sellable stock. For Branch Staff it includes only transfers destined for the persisted branch; Admin sees the selected location scope and Stock Staff sees items in transit to branches.

## User management

User routes require their exact `users:view`, `users:create`, `users:update`, `users:set-status`, or `users:reset-password` capability. List filters are ANDed with effective location access, summary counts use the same actor scope, and inaccessible or `none` filters fail closed for restricted managers. User-form location and role options expose only grants the actor can assign. Delegated managers cannot change their own role/locations/status/password or assign a role whose capabilities or all-location reach exceed theirs. Every failure uses the stable envelope `{ "error": { "code", "message" } }`.

### `GET /api/users`

Query parameters validated with Zod (`lib/contracts/users.ts`):

| Parameter | Type/default | Behavior |
| --- | --- | --- |
| `page` | positive integer, `1` | Requested page; page size is fixed at 10 |
| `search` | string ≤200, optional | Case-insensitive match on name or email |
| `roleId` | RoleDefinition id, optional | Persisted role filter |
| `status` | `ACTIVE`, `INACTIVE`, optional | Account status filter |
| `location` | location code, `none`, optional | Active `SR` or active branch code from Location, or the unassigned filter; unknown/inactive codes return `400 INVALID_LOCATION_FILTER` |

Response:

```ts
type UserListResponseDto = {
  data: Array<{
    id: string;
    name: string;
    email: string;
    roleDefinitionId: string;
    roleName: string;
    status: "ACTIVE" | "INACTIVE";
    isOwner: boolean;
    locations: Array<{ id: string; code: string; name: string; type: "WAREHOUSE" | "BRANCH" }>;
    credentialSetupRequired: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  meta: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    totalStaff: number;
    activeStaff: number;
    inactiveStaff: number;
  };
};
```

The immutable owner Admin row appears in data with `isOwner: true`; summary counts cover non-Admin staff only. Credential hashes, sessions, and Better Auth ban compatibility fields are never serialized.

### `POST /api/users`

Body contains `roleId`, `name`, `email`, `temporaryPassword`, and `locationIds`. Non-owner roles without `locations:all` require at least one active operational location. Roles with `locations:all` accept an empty array.

Duplicate emails return `409 EMAIL_IN_USE` with exactly one user/account left behind. The guarded internal Better Auth primitive first creates an inactive staging credential; the lifecycle service then re-resolves and locks the current role/location assignment, activates the user, arms `credentialSetupRequired`, and returns the safe DTO. Failed finalization removes the staging row when possible, and any cleanup-failure residue remains inactive. The response never contains the temporary password.

### `PATCH /api/users/:userId`

Accepts optional `name`, `email`, `roleId`, and `locationIds`. Supplying `locationIds` replaces assignments atomically after a `FOR UPDATE` row lock; access changes delete all target sessions in the same transaction. Every delegated edit, status change, and password reset locks and re-reads the target user, share-locks the target's current role, and requires both the target's complete active operational location set and current effective capabilities to be subsets of the actor's authority. Owner bypasses these ceilings. Any target whose role grants `locations:all` requires an owner or another all-location manager. User DTOs therefore never expose assignments outside the caller's authority.

## Role maintenance

Role DTOs and create/edit bodies contain no operational scope. `POST` accepts name, description, and permissions. Owner may grant any catalog capability. A delegated role manager may update a role only when both its current permissions and requested permissions are subsets of the manager's effective capabilities, and cannot edit their own assigned role. `PATCH` additionally requires `version`; stale writes return `409 ROLE_VERSION_CONFLICT`. Permission changes revoke assigned sessions. Removing `locations:all` returns `409 LOCATION_ASSIGNMENT_REQUIRED` if an assigned user has no valid explicit location. The `isOwner` role is immutable and nonassignable. No role delete/deactivate endpoint exists.

### `POST /api/users/:userId/status`

Body `{ "status": "ACTIVE" | "INACTIVE" }`. Deactivation sets `User.status = INACTIVE` and deletes all target sessions atomically; reactivation restores sign-in ability. Repeated requests with the same status are idempotent no-ops.

### `POST /api/users/:userId/password`

Body `{ "newPassword": string }`. Runs the guarded internal `setUserPassword` primitive first, then re-arms `credentialSetupRequired` and deletes all target sessions in one transaction. Repeated resets are idempotent. Old cookies stop working immediately; the new temporary password must be shared through an offline channel and is never echoed in any response.

## First-login credential setup

### `GET /api/credential-setup`

Authenticated current-user query gated by active persisted identity only, with no resource capability required. Returns whether `credentialSetupRequired` is armed for the caller, including when a custom role does not grant Dashboard access.

### `POST /api/credential-setup`

Body is a discriminated union:

- `{ "action": "change", "currentPassword", "newPassword", "confirmPassword" }` verifies the current credential through Better Auth's `changePassword` primitive (without its built-in `revokeOtherSessions`, which would replace the initiating cookie), consumes the prompt, keeps the initiating session, and revokes every other session server-side.
- `{ "action": "skip" }` consumes the prompt without claiming the password changed.

The prompt is consumed exactly once per arming; a later Admin password reset re-arms it. Failures use the fixed server-owned copy (`CREDENTIAL_CHANGE_FAILED`) mirrored client-side; submitted values and policy internals are never echoed. Missing, expired, or revoked sessions return `401` with no state change.

## Session revocation semantics

Deactivating an account or changing an active user's role/location deletes all of that user's Better Auth sessions in the same transaction as the access change. Injected-failure integration tests prove both writes roll back together. An old session cookie therefore fails closed immediately after the change.

## Caching and errors

The handlers do not declare a public cache contract or return cache headers. Callers should treat reads as authenticated, user-scoped responses. TanStack Query currently applies a 30-second client `staleTime`.

No OpenAPI document, rate limit, automated contract-test layer beyond the Vitest suites, mutation idempotency standard beyond the documented lifecycle rules, or standardized cross-domain error library exists yet.
