# Phase 0 code plan

**Status:** done. On 2026-12-16 this code and phases 1 to 3 were put into the app together, uncommitted. Don't apply the patches again; they are kept as an explanation.
**Belongs to:** [CONNECTOR_TASK_PLAN.md](CONNECTOR_TASK_PLAN.md) §11, Phase 0.
**Full code:** one patch file per task in [phase0-patches/](phase0-patches/). This document explains each one: the functions, the steps, the tests, the risk and how to undo it.

---

## 1. Summary

| Order | Task | What it fixes | Patch | Lines |
|---|---|---|---|---|
| 1 | P0-9 | Public debug and registration routes; second payout path | [01-P0-9](phase0-patches/01-P0-9.patch) | +62 −128 |
| 2 | P0-6 | Database changes that run once, in order | [02-P0-6](phase0-patches/02-P0-6.patch) | +476 −547 |
| 3 | P0-5 | Knowing whether the buyer app said ACK, NACK or nothing | [03-P0-5](phase0-patches/03-P0-5.patch) | +90 −17 |
| 4 | P0-8 | Checking who sent each request | [04-P0-8](phase0-patches/04-P0-8.patch) | +202 −58 |
| 5 | P0-4 | Test behaviour only for test buyer apps | [05-P0-4](phase0-patches/05-P0-4.patch) | +114 −30 |
| 6 | P0-10 | Orders always go to the right vendor | [06-P0-10](phase0-patches/06-P0-10.patch) | +173 −62 |
| 7 | P0-3 | One list of order statuses, forward only | [07-P0-3](phase0-patches/07-P0-3.patch) | +147 −25 |
| 8 | P0-1 | Orders survive a restart | [08-P0-1](phase0-patches/08-P0-1.patch) | +304 −220 |
| 9 | P0-2 | Cancel works correctly | [09-P0-2](phase0-patches/09-P0-2.patch) | +115 −39 |
| 10 | P0-7 | Fake CottKart for tests; Workbench replay script | [10-P0-7](phase0-patches/10-P0-7.patch) | +253 |

Apply them in this order. Each one builds on the ones before it.

### What was checked
| Check | Result |
|---|---|
| Patches apply to an exact copy of the current app folder, and can be undone | Yes, all 10 |
| `npm test` with a test database | 79 tests: **69 pass, 9 fail, 1 skipped** |
| The 9 failures | Not caused by this work: the same 9 fail today (see §5) |
| Workbench flows played through the QA-approved code and the new code | 78 callbacks compared, **1 differs**, on purpose (below). All ACK/NACK replies are the same |
| Empty database built from the migration files | Identical to the live schema |
| Migrations run on a copy of the live orders | All 229 marked as test orders |

**The one difference:** `/status` on a delivered order that has a return. The old code told the buyer app the delivery was `Pending`. The new code says `Order-delivered`.

### Not checked yet
- A real Workbench or Pramaan run with the new code.
- The `/trigger/*` flows in the replay (merchant cancel, return reject, status sequence). They need a manual Workbench run.
- The signed registry lookup against the real ONDC registry (P0-8).
- The dashboard build after the two small screen changes.
- Anything on the VPS.

---

## 2. Before starting

1. **Commit the existing test files.** `tests/controllerWorkflows.test.js`, `tests/igm2Workflow.test.js`, `tests/statusProducers.test.js` and `tests/fixtures/` are not in git yet. Patches 05 and 08 change two of them.
2. **Work on a branch** (`phase-0`), one commit per patch.
3. **Create an empty local database** for tests. Its name must contain `test`; the tests empty it.
4. For each patch:

```bash
git apply docs/phase0-patches/01-P0-9.patch
TEST_DB_NAME=ondc_test DB_HOST=127.0.0.1 DB_USER=root npm test
git diff ondc-qa-approved-2026-12 -- src/controllers/ondc.controller.js
```

**Undo one task:** `git apply -R docs/phase0-patches/<file>` (latest first), or `git revert` its commit.
**Undo everything in the certified file:** `git checkout ondc-qa-approved-2026-12 -- src/controllers/ondc.controller.js`. Do this only together with the other files from the same tag, because the new code calls new functions.

### New settings (`.env`)
| Name | Default | Meaning |
|---|---|---|
| `ADMIN_TOKEN` | not set | Password for operator routes, sent as header `x-admin-token`. Not set = those routes answer 404. |
| `ENABLE_CERT_TRIGGERS` | off | `true` opens `/trigger/*` for a Workbench run. Also needs `ADMIN_TOKEN`. |
| `ONDC_SIGNATURE_MODE` | `log` | `off`, `log` (check and only warn) or `enforce` (reject). |
| `ONDC_REGISTRY_LOOKUP_URL` | from `ONDC_ENV` | Only needed if ONDC moves the lookup address. |
| `ONDC_CERT_BAP_IDS` | Workbench, Pramaan, staging-automation | Buyer apps that get test behaviour. Empty = none. |

Can be removed: `LIVE_PAYOUTS_ENABLED`, `CASHFREE_*`.

---

## 3. The tasks

### P0-9: close public routes, remove the payout

| Function or route | File | Change |
|---|---|---|
| `requireAdmin(req, res, next)` | `src/middleware/adminToken.js` | **New** |
| `GET /health/analytics`, `GET /debug/logs`, `GET` and `DELETE /debug/workbench` | `server.js` | Add `requireAdmin` |
| `POST /api/v1/tenant/register` | `src/routes/tenant.routes.js` | Add `requireAdmin` |
| `start()` | `server.js` | Not called when `NODE_ENV=test`, so tests can load the app |
| `getCashfreeToken`, `processPayoutViaCashfree` | `src/services/settlement.service.js` | **Remove** |
| `processSettlement`, route `POST /:id/process` | `settlement.controller.js`, `settlement.routes.js` | **Remove** |
| `getSettlementById` | `settlement.controller.js` | No longer returns the bank account and IFSC |
| `handleRealProcess`, "Pay Out" button | `dashboard/src/views/Settlements.vue` | **Remove** |

**Steps**
1. Add `requireAdmin`.
2. Put it on the five routes.
3. Remove the payout code and its button. CottKart is the only payer.

```js
const requireAdmin = (req, res, next) => {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(404).json({ error: 'Route not found' });
  if (!crypto.timingSafeEqual(sha(req.get('x-admin-token') || ''), sha(expected))) {
    return res.status(401).json({ error: 'Admin token required' });
  }
  next();
};
```

**Tests:** `tests/adminRoutes.test.js` (404 without a token set, 401 with a wrong one, no payout code left).
**Risk to certified flows:** none. Anyone who opens `/debug/workbench` in a browser today must send the header instead.

---

### P0-6: database changes that run once

| Function | File | Change |
|---|---|---|
| `runMigrations(dir)` | `src/config/migrations.js` | **New** |
| `runMigrations` (old), `addColumnIfMissing` | `server.js` | **Remove** |
| `backfillCityCodes()` | `server.js` | Kept from the old function |
| `start()` | `server.js` | Stops if a migration fails |
| `connectDB()` | `src/config/database.js` | Now waits until MySQL answers |
| — | `database/migrations/000_baseline.sql` | **New**: the live schema |
| — | `src/config/migrate.js`, `database/migration.sql` | **Delete** (out of date) |

**Steps**
1. Save the live schema as `000_baseline.sql`.
2. `runMigrations` takes a database lock, reads the `schema_migrations` table, runs each new `NNN_*.sql` file in name order, and records it.
3. A file that stopped halfway runs again from the top. "Already exists" errors are skipped and logged; any other error stops the start.
4. Use it in `start()`.

On the live database the baseline changes nothing, because every table in it already exists.

**Tests:** `tests/migrations.test.js` (empty database, second run does nothing, half-failed file recovers).
**Risk to certified flows:** none in the payloads. New risk: the app refuses to start on a failed migration. That is on purpose, because new code on an old schema would lose orders.
**Two files are deleted.** They need your OK when this is applied.

---

### P0-5: know what the buyer app answered

| Function | File | Change |
|---|---|---|
| `sendCallback(...)` | `src/services/ondc/order.service.js` | Returns the answer plus `{ acked, nackCode, httpStatus }`; updates only its own log row |
| `logAnswer` (inside it) | same | **New**: writes the answer by row id |
| `isRegistryCrawler(ctx)` | `server.js` | **New** |
| `logInboundToDB` | `server.js` | Skips the ONDC registry crawler |

**Steps**
1. Keep the `insertId` of the log row and update by that id. Before, one answer overwrote every row of the same action.
2. A NACK inside an HTTP 200 is logged as `failed`, with its code.
3. Return the three new fields. Old callers still work, because the old fields are still there.
4. Add the index:

```sql
ALTER TABLE ondc_transactions ADD INDEX idx_txn_transaction_id (transaction_id);
```

| Buyer app's answer | `acked` | `nackCode` | `httpStatus` |
|---|---|---|---|
| ACK | true | null | 200 |
| NACK | false | the code | 200 |
| HTTP error | false | null | 4xx / 5xx |
| No answer | false | null | null |

**Tests:** `tests/sendCallback.test.js`.
**Risk to certified flows:** none. What is sent does not change.
**By hand, after a backup:** delete the ~665,000 old crawler rows. Do it before the first start with this code, so the index builds quickly:

```sql
DELETE FROM ondc_transactions WHERE action = 'search' AND bap_id LIKE '%gcr.ondc.org' LIMIT 50000;  -- repeat until 0 rows
```

---

### P0-8: check who sent each request

| Function | File | Change |
|---|---|---|
| `fetchSigningKey(subscriberId, ukId)` | `src/utils/crypto.js` | **New**: signed registry lookup, cached 6 h (60 s when not found) |
| `verifyAuthHeader(authHeader, rawBody, expectedSubscriber)` | same | **Rewrite**: returns `{ ok, reason, unavailable }`. Never "allow" on failure |
| `verifyOndcSignature(req, res, next)` | `src/middleware/ondcSignature.js` | **New** |
| `nack(res, context, error, httpStatus = 200)` | `src/utils/response.js` | New last parameter |
| `express.json({ verify })` | `server.js` | Keeps the raw bytes in `req.rawBody` |

**Steps**
1. Keep the raw body. The signature covers the exact bytes.
2. Read the header; check the times; check that the signer is the `bap_id` in the message (or `bpp_id` for logistics callbacks).
3. Get the key from the registry and check the signature.
4. Put the middleware in front of every ONDC path, before the loggers.

| Result | `log` mode | `enforce` mode |
|---|---|---|
| Good | continue | continue |
| Bad or missing | warn, continue | HTTP 401, NACK `30016` |
| Registry unreachable | warn, continue | NACK `31001` |

**Tests:** `tests/inboundSignature.test.js` (11 cases).
**Risk to certified flows:** none in `log` mode. `enforce` would block everything if the registry lookup is wrong, so:
1. Deploy with `log`.
2. Run Workbench and read the log for "would be rejected".
3. Fix the lookup if needed. **Its request and answer fields are not confirmed yet.** From this machine the old lookup address answered 403.
4. Switch to `enforce` only after several clean days.

Until then, anyone can still pretend to be Workbench. They get test behaviour only, and their orders never reach CottKart.

---

### P0-4: test behaviour only for test buyer apps

| Function | File | Change |
|---|---|---|
| `isCertificationContext(context)` | `src/services/ondc/workflowPolicy.js` | Uses one list from `ONDC_CERT_BAP_IDS`; now includes `staging-automation.ondc.org` |
| `app.use('/trigger', …)` | `server.js` | **New** gate |
| `buildCatalog(…, forCertification)` | `ondc.controller.js` | New 4th parameter: the overpriced test item only for certification |
| `handleSearch` | same | Two timed extra pushes only for certification |
| `handleConfirm` | same | Certification orders are no longer pushed to CottKart; logistics simulator only for certification |
| `handleUpdate` | same | Live return: sends `Return_Initiated`, then waits |
| `handleIssue`, `handleIssueStatus` | same | Live complaint: sends `PROCESSING`, then waits |
| `handleRecon` | same | Live: no automatic agreement on money |
| `createIgm2Workflow({ …, isAuto })`, `defer` | `igm2Workflow.js` | Timed steps only when `isAuto` says so |
| `testAnalyticsPush()` at startup | `server.js` | **Remove** |

**Steps**
1. Make the list of test buyer apps one setting.
2. Add `isCertificationContext` at each place above.
3. Close `/trigger/*` unless it is switched on.

**Tests:** in `tests/controllerWorkflows.test.js`: live order, return, complaint (1.0 and 2.0) and recon send nothing automatic.
**Risk to certified flows:** low; the replay shows no difference. For a Workbench run, set `ENABLE_CERT_TRIGGERS=true` and send `x-admin-token` on trigger calls.
**Important:** until Phase 2, live returns, complaints and recon only write a warning in the log. **A person must watch it.** This is one more reason not to open to the public before Phase 2.

---

### P0-10: the right vendor, the right item

| Function | File | Change |
|---|---|---|
| `fetchVendorForOrder(tenantId, providerId, anyActive = false)` | `ondc.controller.js` | Exact match only. "First active vendor" only for certification |
| `quoteForOrder(context, tenantId, order, { requireStock })` | same | **New**: vendor and quote, or an error to send |
| `buildQuote(items, tenantId, vendorId = null)` | `services/ondc/order.service.js` | With a vendor: only that vendor's active items. Also returns `unknownItems` |
| `handleSelect`, `handleInit`, `handleConfirm` | `ondc.controller.js` | Use `quoteForOrder` |

**Steps**
1. Match the provider id exactly as the catalog publishes it.
2. Put the checks in one function and call it from all three handlers.

```js
const vendor = await fetchVendorForOrder(tenantId, order.provider?.id);
if (vendor?.status !== 'active') return { vendor, error: makeError(SELLER.PROVIDER_NOT_FOUND) };   // 30001
const result = await buildQuote(items, tenantId, vendor.id);
if (!items.length || result.unknownItems.length) return itemError(SELLER.ITEM_NOT_FOUND, …);       // 30004
if (requireStock && result.outOfStockItems.length) return itemError(SELLER.ITEM_QTY_UNAVAILABLE, …); // 40002
```

**Tests:** `tests/vendorLookup.test.js` (two shops where one's CottKart id equals the other's row id; unknown, suspended, switched off, sold out).
**Risk to certified flows:** none; certification skips these checks.
**Note:** the two products in the database (P001, P002) are inactive. A live buyer app that selects them now gets `30004`.

---

### P0-3: one list of statuses

| Function | File | Change |
|---|---|---|
| `STATUS`, `toStatus(value)`, `canMove(from, to)` | `src/services/ondc/statusMap.js` | **New** |
| `updateOrderStatus(orderId, status, { source, detail, tenantId })` | `services/ondc/order.service.js` | **Rewrite**: locks the row, checks `canMove`, sets the time, writes one event. Returns `{ found, changed, from, to }` |
| `updateOrderStatus` (dashboard route) | `order.controller.js` | 404 if not found, 409 if the move is not allowed |
| status callers in `handleConfirm`, `triggerMerchantCancel`, `triggerMerchantReturnUpdate` | `ondc.controller.js` | Pass a `source` |
| `updateStatuses` | `dashboard/src/views/Orders.vue` | `returned` removed: a return has its own status |

Stored values: `confirmed → packed → agent_assigned → shipped → in_transit → out_for_delivery ⇄ delivery_failed → delivered`, plus `cancelled`, `rto_initiated → rto_delivered / rto_disposed`.

Rules in `canMove`: only forward, steps may be skipped. Cancel only before pickup. After pickup it is an RTO.

```sql
CREATE TABLE IF NOT EXISTS ondc_order_events (
  id INT NOT NULL AUTO_INCREMENT, ondc_order_id VARCHAR(255) NOT NULL,
  from_status VARCHAR(50) NOT NULL, to_status VARCHAR(50) NOT NULL,
  source VARCHAR(20) NOT NULL, detail VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id), KEY idx_order (ondc_order_id));
```

**Tests:** `tests/statusMap.test.js`.
**Risk to certified flows:** none in the replay.
**Side effect to know:** `delivered_at` is now filled in. The nightly settlement job needs it, so settlements for live orders will start to appear. P0-1 makes that job skip test orders, so **put P0-3 and P0-1 on the server together**.

---

### P0-1: orders survive a restart

| Function | File | Change |
|---|---|---|
| `loadOrderEntry(orderId, context)` | `ondc.controller.js` | **New**: the order from memory, or rebuilt from the database. Another buyer app's order counts as not found |
| `findOrder(orderId)`, `saveConfirmation(orderId, message)` | `services/ondc/order.service.js` | **New** |
| `saveONDCOrder(tenantId, payload, { vendorId, isTest })` | `order.controller.js` | **Rewrite**: throws on failure, never resets the status |
| `handleConfirm` | `ondc.controller.js` | Repeat → same answer. Not saved → not confirmed. Id used by another order → `31002` |
| `handleStatus`, `handleTrack` | same | Unknown order → `30018` |
| `handleUpdate`, `handleIssue`, all `trigger*` and recon trigger functions | same | Use `loadOrderEntry` |
| `generateDailySettlements` | `src/services/settlement.service.js` | Skips test orders. "Yesterday" now comes from MySQL; the old calculation was one day off on a server set to Indian time |
| `runOrderSync` | `src/jobs/orderSync.job.js` | Fixed: reads the stored fields correctly, skips test orders, uses `updateOrderStatus` |

**Steps**
1. Add the columns and fill them for the old orders (`003_order_state.sql`):

```sql
ALTER TABLE ondc_orders
  ADD COLUMN transaction_id VARCHAR(255) NULL, ADD COLUMN bap_id VARCHAR(255) NULL,
  ADD COLUMN bap_uri VARCHAR(500) NULL, ADD COLUMN is_test TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN on_confirm JSON NULL,
  ADD INDEX idx_orders_transaction (transaction_id),
  ADD INDEX idx_orders_cottkart (cottkart_order_id), ADD INDEX idx_orders_status (status);
```

2. Save the order first, then save our `on_confirm` message, then send it.
3. On `/confirm`: look in the database, then in memory, then claim the order id. Two requests at the same moment make one order.
4. If we stopped between saving and answering, the buyer app's retry finishes the job.
5. Replace each direct read of `confirmedOrderCache` in the handlers with `await loadOrderEntry(...)`.

**Tests:** `tests/persistence.test.js` (restart, repeat, two at once, database down, stopped halfway, another buyer app, no settlement for test orders), `tests/statusProducers.test.js`.
**Risk to certified flows:** medium, because it touches `/confirm` and `/status`. The replay covers both; run Workbench flows 1 and 2 again.
**Not changed:** the order counts and totals on the dashboard still include test orders.
**Still only in memory:** complaint sessions (Phase 2), the logistics cache, and the return state of an order.

---

### P0-2: cancel

| Function | File | Change |
|---|---|---|
| `handleCancel` | `ondc.controller.js` | First part rewritten. The `on_cancel` message itself is the certified one |

**Steps:** everything that can fail now happens **before** the ACK.
1. Load the order. Unknown → NACK `30018`.
2. Not allowed in this state → NACK `50001`.
3. Already cancelled, or another cancel is running → ACK, nothing more.
4. Cancel in CottKart, then in our database. If either fails → NACK `31001`, order unchanged, the buyer app can retry.
5. ACK, stop the courier order if there is one, send one `on_cancel`.
6. Payment status: cash on delivery → `NOT-PAID`, otherwise `PAID`.

**Tests:** `tests/cancel.test.js` (7 cases).
**Risk to certified flows:** medium. Run the buyer-cancel and non-cancellable flows again.

**Decision needed before launch.** Our cancellation terms tell buyers they can cancel after pickup for a 10% fee (`buildCancellationTerms`, `ondc.controller.js:170`). This code refuses a live cancel after pickup, as the status plan says. One of the two must change:
- keep refusing, and change the terms we send (this changes a certified message), or
- accept it and turn it into a return to the seller (RTO) with the fee.

---

### P0-7: fake CottKart and the replay script

| Function | File | Change |
|---|---|---|
| `startFakeCottkart({ apiKey, secret, vendors, products })` | `tests/fixtures/fakeCottkart.js` | **New**: A1–A7, B1–B9 and B2a on a local port; refuses unsigned calls |
| `fake.next(call, answer)` | same | Next answer for one call: an error, a custom body, or a timeout |
| `fake.sendWebhook(url, event, data, over)` | same | Sends a signed CottKart webhook; can also send a repeated, expired or forged one |
| — | `scripts/replay-workbench-flows.js` | **New**: plays the Workbench flows through any version of the app and compares two versions |

```bash
git worktree add ../ondc-qa ondc-qa-approved-2026-12
node scripts/replay-workbench-flows.js ../ondc-qa old.json
node scripts/replay-workbench-flows.js . new.json
node scripts/replay-workbench-flows.js --compare old.json new.json
```

Run this before every later change to the certified file. Expected result today: 1 difference.

**Tests:** `tests/fakeCottkart.test.js`. **Risk to certified flows:** none, test files only.

---

## 4. Putting it on the server

1. Back up `ondc_connector_db` and test that the backup can be restored.
2. Delete the crawler rows (P0-5).
3. Add to `.env`: `ADMIN_TOKEN` (long and random), `ONDC_SIGNATURE_MODE=log`.
4. Run `deploy.sh`. It also rebuilds the dashboard. The app applies the four migration files when it starts.
5. Check: `/health` answers, `/debug/logs` gives 401 without the token, the log shows `migration applied` four times.
6. Set `ENABLE_CERT_TRIGGERS=true`, restart, and run these in Workbench: order, buyer cancel, non-cancellable, out of stock, return, RTO, part cancel, complaints 1.0 and 2.0, incremental catalog. Then switch it off.
7. After several clean days: `ONDC_SIGNATURE_MODE=enforce`.

**Going back:** put the old code back and restart. The new columns and tables can stay; the old code ignores them.

---

## 5. The 9 tests that already fail

All are complaint (IGM 2.0) tests: 2 in `controllerWorkflows.test.js`, 7 in `igm2Workflow.test.js`. They fail on the current, QA-approved code too. They expect an older version of the flow (for example `INFO_REQUESTED`, where the certified code sends `NEED-MORE-INFO`). The tests are wrong, not the code. Update them in P2-2, when the complaint flow gets its live mode.

---

## 6. Phases 1 and 2: functions, but no code yet

The code depends on CottKart APIs that don't exist yet. Writing it now would mean guessing the answers. Once CottKart agrees to the contract in [CONNECTOR_TASK_PLAN.md](CONNECTOR_TASK_PLAN.md) §3–§4, it can be written and tested against the fake CottKart (P0-7) before the real one is ready.

| Task | Add | Change | Remove |
|---|---|---|---|
| P1-1 | migration files for M3–M8, M11, M16 | — | — |
| P1-2 | `syncVendors`, `syncProducts`, `syncStock`, `upsertVendor`, `upsertProduct` | `catalogSync.job.js`, `inventorySync.job.js` | push endpoints `/catalog/sync`, `/vendors/sync` |
| P1-3 | `validateVendor`, `validateItem` in `catalogValidator.js` | `buildCatalog` | placeholder values (G5) |
| P1-4 | `cottkartClient(tenant)` with `call(name, …)`, signing, retry, error map | all callers of `services/cloudkart/*` | unused client functions |
| P1-5 | `quoteFromCottkart` | `quoteForOrder` (live part), `handleInit` | fixed bank, GST and PAN values |
| P1-6 | `holdOrder`, `releaseOrder`, `cancelUnconfirmed`, `outboxWorker` | `handleConfirm` (live path) | `pushOrder` |
| P1-7 | `receiveCottkartWebhook`, `webhookWorker`, `onOrderStatus`, `onOrderCancelled`, `onShipmentEvent`, `onInvoiceReady` | — | — |
| P1-8 | `onStockChanged`, `onProductUpdated`, `onProductDeleted`, `onVendorUpdated` | — | — |
| P1-9 | `openOrderSweep` | `handleStatus`, `handleTrack`, `handleInfo`, `handleSupport`, `handleRating` | `orderSync.job.js` |
| P1-10 | `incrementalPush`, `saveSubscription` | `handleSearch` | — |
| P2-1 | `onReturnStatus`, `buildReturnOnUpdate` | `handleUpdate`, `triggerMerchantReturnUpdate`, `sendPartialCancelOnUpdate` | — |
| P2-2 | `igm2Workflow.resume`, `saveSession`, `loadSession`, `onComplaintUpdated`, `igmSlaWatcher` | `createIgm2Workflow`, `handleIssue`, `scrubPII`, the 9 old tests | — |
| P2-3 | `onSettlementPaid` | `handleRecon`, `/on_recon`, `generateDailySettlements` | — |
| P2-4 | `onRefundProcessed` | complaint close, settlement | — |

The names are proposals. Each task gets the same treatment as Phase 0 (tested code and a patch) before it goes into the app.
