# CottKart ONDC Connector: connector-side task plan

**Status:** v1.5, 2026-12-16. All tasks of phases 0 to 3 (§11) are built and tested against a **fake** CottKart. Not tested against the real CottKart, which has no v2 API yet, or the real Workbench.
**Where the code differs from this plan, the code and these documents are right:** [COTTKART_ONDC_INTEGRATION_API.md](COTTKART_ONDC_INTEGRATION_API.md) (v2, for the CottKart team; replaces §3 and §4) and [DEPLOY.md](DEPLOY.md) (replaces §15).

**What differs from §1 to §10:**
- A1 gives the number `gstin`, not `gstin_present`. Lists are `{ data, total }`. All times are unix seconds. `X-Tenant-Key` is the tenant slug.
- Serviceability can also be `pan_india`. Shops that close after midnight can't be listed.
- W10 can carry `complaint_id`, `ondc_issue_id` or `return_request_id`, so two refunds of the same amount aren't mixed up.
- Migrations are numbered by date of work, not as M1 to M17: see `database/migrations/`.
- A certification request never reaches a live order, complaint or CottKart (`src/middleware/ondcGuard.js`). The tests are in `tests/certFencing.test.js`.
- An invoice that never comes doesn't hold back a cancel or a return to the shop. A full sync that would take over 30% off sale stops.

**Still open:**
- ONDC codes for CottKart's cancel reasons: only 002 and 998 are mapped. ONDC's reason-code sheet is needed.
- Items with GST 0% are refused, because CottKart uses 0 for "never filled in". Fresh produce needs a way to say "really 0%".
- The /recon fields for amounts that don't match are not checked against ONDC's RSF 2.0 document.
- May a return and a complaint refund the same order at the same time? Until both refunds are reported, the settlement counts only the larger one.
- A second payout for the same order is refused and raises an alert.
- Q14: may a buyer cancel after pickup? Now refused with 50001.
**Phase 0 code:** see [PHASE_0_CODE_PLAN.md](PHASE_0_CODE_PLAN.md).
**Changes in v1.4:** matched to the tested Phase 0 code: status names (§5), M1, M2, M13, M14, `/trigger` (§10.1). Added G46–G52 and Q14.
**Changes in v1.3:** checked against both live databases. Added G41–G45; Q10 answered; corrected GST, FSSAI, webhook, reconciliation and test-traffic details.
**Changes in v1.2:** re-checked against the code and the ONDC contract. Corrected: confirm flow (§6.2), error codes, incremental catalog, courier states, returns, test-order handling. Added: G31–G40, P0-8 to P0-10, P1-10, P3-6.
**Scope:** Everything the **connector app** (`ondc-connector`) must build or change to run live RET10 (grocery) orders for CottKart vendors. CottKart-side work appears only as the contract the connector depends on (§3, §4).
**Sources checked:**
- the connector code (`server.js`, `src/**`)
- the live connector DB (`ondc_connector_db`)
- the live CottKart DB (`cottkart`, 123 tables)
- `docs/COTTKART_ONDC_INTEGRATION_API.md` (v1 spec, superseded by §3–§4)
- the ONDC Retail API contract v1.2.0
- the plan doc "CottKart × ONDC integration plan"

---

## 0. Ground rules

1. **QA-approved baseline.** `ondc.controller.js` at tag `ondc-qa-approved-2026-12` is certified. Before touching protocol code:
   - Check the diff with `git diff ondc-qa-approved-2026-12 -- src/controllers/ondc.controller.js`.
   - Restore with `git checkout ondc-qa-approved-2026-12 -- src/controllers/ondc.controller.js`.

   Change payload *sources* (real data in place of placeholders), not payload *shape*.
2. **Certification behaviour stays, but fenced.** Every simulator (auto status sequences, auto-approve returns, IGM auto-resolve, blind recon accord) runs **only** when `isCertificationContext(ctx)` (`src/services/ondc/workflowPolicy.js:8`) is true. Live orders take the real path.
3. **CottKart owns business truth.** CottKart owns price, stock, order acceptance, shipping, refunds and payouts. The connector translates and keeps a working copy.
4. **Browse from local, buy from live.** `/search` is served from the connector DB. `/select`, `/init` and `/confirm` call CottKart live.
5. **Who calls whom.**
   - A buyer action means the connector calls CottKart (sync, ≤5 s).
   - A CottKart change means CottKart sends a webhook.
   - Scheduled pulls are only a safety net.
6. **Everything idempotent.** The connector repeats calls with the same key. CottKart webhooks carry `event_id` and are deduped.
7. **No sensitive copies.** Never store bank accounts, PAN images, KYC documents or commission rates. Keep only the flags the validator needs.

---

## 1. Verified current state (what the audit found)

### 1.1 What works and stays
- ONDC transport: signing, `sendCallback` with 3 retries (`src/services/ondc/order.service.js:196`), registry/subscribe, the request logging middleware, `ondc_transactions` (~670k rows).
- Every certified flow shape: search/select/init/confirm/status/track/cancel/update/IGM 1.0+2.0/recon.
- Tenant auth for `/api/v1/*` via `x-api-key` (`src/middleware/tenant.js`).
- Settlement engine and audit log (`src/services/settlement.service.js`, `settlement_audit_log`).

### 1.2 Gaps found (each maps to a task in §11)

| # | Gap | Where | Task |
|---|---|---|---|
| G1 | Order state lives only in memory (`confirmedOrderCache`, `cancelledOrders`, `issueCache`, igm2 `sessions`, `logisticsOrderCache`). A restart breaks status, cancel, update, triggers and IGM. | `ondc.controller.js:52-63`, `igm2Workflow.js:20`, `logistics.controller.js:22` | P0-1 |
| G2 | `/cancel` decides NACK from the cache only. A failed CottKart cancel still sends `on_cancel`. The DB error path sends no `on_cancel`. `on_cancel` always says `PAID`. The LSP order is not cancelled. | `:1823-1870` | P0-2 |
| G3 | No canonical status vocabulary. The DB holds `confirmed`, `Cancelled` and raw CottKart strings. `handleStatus` can emit `"confirmed"` as the ONDC state. | `:1739-1793`, `:2759`, `orderSync.job.js:8` | P0-3 |
| G4 | `on_confirm` is sent even if `pushOrder` fails, with no retry. orderSync skips orders without a `cottkart_order_id`, so they are orphaned. | `:1280-1290`, `orderSync.job.js:35` | P1-6 |
| G5 | `buildCatalog` ships placeholders: FSSAI `12345678901234`, nutrition text, fake variant measures `500/1000/250…`, a shared `V1` parent, category `Snacks, Dry Fruits, Nuts`, Chennai GPS fallback, fixed 09–21 hours, 10 km radius, consumer care `9999999999`, and **a GCR test item priced above MRP in every catalog**. | `:564-825` | P1-3 |
| G6 | `buildCatalog` reads columns that don't exist (`products.measure_value/measure_unit/nutritional_info/additives_info/ingredients_info/is_veg`, `vendors.fssai_license_no/street/description`). | `:564` | P1-1 |
| G7 | Quote: delivery charge fixed at 30, packing 25, 18% delivery tax. (Item tax of 0 is correct: prices include GST, Q10.) | `services/ondc/order.service.js:29,104,120,132` | P1-5 |
| G8 | `/init` reads `vendor.gst_number`/`pan_number`, but the columns are `gstin`/`pan`. Settlement bank details are hardcoded `CottKart Pvt Ltd/1234567890/ICIC0001234`. | `services/ondc/order.service.js:201,229` | P1-5 |
| G9 | Catalog sync: page 1 only (limit 200), partial upsert, products removed in CottKart are never deactivated, no vendor pull job. | `catalogSync.job.js:6-110` | P1-2 |
| G10 | `syncCatalog`/`syncVendors` push endpoints exist but are unused and untested against the live schema. | `catalog.controller.js`, `vendor.controller.js` | P1-2 (retire) |
| G11 | No inbound CottKart webhook receiver and no HMAC. Outbound tenant webhooks send the raw secret as `X-Webhook-Secret`, and fetch ignores its `timeout` option. | `order.controller.js:529` | P1-7 |
| G12 | Returns auto-approve on live orders: no CottKart call, no DB write. | `:2402-2429` | P2-1 |
| G13 | IGM auto-resolves with a fake `refund_amount 200`. ESCALATED auto-resolves after 3 s. Nothing reaches CottKart. | `:3734,3814`, `igm2Workflow.js:112` | P2-2 |
| G14 | `/recon` always accords (`01`, `true`). It writes no DB row and posts with no retry. | `:4357` | P2-3 |
| G15 | `/trigger/*` (11 routes) are unauthenticated and live at the root. | `server.js:362-372` | P0-4 |
| G16 | The `ONDC_ON_NETWORK_LOGISTICS=true` branch sends simulated Pending/Packed/Agent-assigned and is **not** gated by certification context. | `:1358-1406` | P0-4 |
| G17 | `sendCallback` status update matches on `transaction_id + action`, so it overwrites every row for that action. | `services/ondc/order.service.js:288,306` | P0-5 |
| G18 | `saveONDCOrder` swallows errors, and on a duplicate updates only status. | `order.controller.js:418-523` | P0-1 |
| G19 | Single global `CLOUDKART_API_URL`/`KEY`. No retry or backoff in the client. Unused functions (`createOrder`, `updateOrderStatus`, `getCategories`). | `src/services/cloudkart/*` | P1-4 |
| G20 | Schema drift: `database/migration.sql` and `src/config/migrate.js` don't match the live DB (live `sync_logs` has both old and new columns; live `ondc_orders.status` is `varchar(50)`). | `database/` | P0-6 |
| G21 | `.env.production.example` still says `DB_NAME=ondc_connector`. `ONDC_CONNECTOR_DEV_GUIDE.md` is out of date. | — | P3-4 |
| G22 | Dead code: `services/ondc/catalog.service.js#pushCatalog`, `utils/ondcMapper.js`. | — | P3-4 |
| G23 | IGM 2.0 is a timer-driven simulator for **every** BAP, not only certification ones. OPEN → PROCESSING, then **NEED-MORE-INFO auto-sent after 2 s**. INFO_PROVIDED → **RESOLUTION_PROPOSED auto-sent after 2 s** (NO-ACTION + REFUND options). A rejection resets to NO-ACTION, an escalation forces REFUND. Sessions (incl. a `processed` Set) live only in memory. The support/GRO phone falls back to a hardcoded `9059304940`. | `igm2Workflow.js:88,246,255,264,273,212` | P2-2 |
| G24 | Dashboard `PUT /api/v1/igm/:id` changes `issue_grievances.status/resolution` in the DB only. **No `on_issue` reaches the buyer**, so the DB and the network disagree. | `igm.controller.js:271` | P2-2 |
| G25 | IGM refund `on_update` (`buildIgmOrderUpdate`): reason `003` is fixed; REPLACEMENT builds a Liquidated return with value 0 but no replacement shipment. | `igmOrderUpdate.js:31,21` | P2-2 |
| G26 | Return `on_update` builder (trigger loop): a missing stored return fulfillment falls back to a placeholder image, reason `001`, Bengaluru address; payment is always `PAID`; fixed 2 s steps. The same loop is the only code that emits Return_Approved/Picked/Delivered. | `ondc.controller.js:2538-2650` | P2-1 |
| G27 | RTO fulfillment builder falls back to `9999999999`, `buyer@example.com` and Bengaluru GPS if the order's delivery fulfillment lacks start/end. | `ondc.controller.js:2661-2738` | P2-1 (use persisted order) |
| G28 | On-network logistics (if ever enabled): picks the **first** LSP provider/item with no price or TAT comparison; weight is a fake 500 g/unit with 10×10×10 cm dimensions; GPS/pincode fallback `12.914082,77.638980`/`560001`; billing fallback; `on_track` URL not relayed; all LSP errors swallowed; state is in memory only. | `lsp.service.js:73-135,176`, `logistics.controller.js:87,312` | §12 (deferred) |
| G29 | N.O. log push (`pushTxnLog`): failures are only logged; analytics URL and token default to **preprod**; `testAnalyticsPush` sends a fake Pramaan transaction, which must not hit prod analytics. | `logPublisher.service.js:5,269` | P3-2, go-live |
| G30 | IGM dashboard: `GET /api/v1/igm/diag` exposes the table schema; `maskPhone` is applied to `complainant_name` (garbles names). | `igm.routes.js:9`, `igm.controller.js:94` | P3-4 |
| G31 | **Inbound ONDC requests are never authenticated.** `verifyAuthHeader` exists but nothing calls it, so anyone can POST `/confirm`, `/cancel` or `/issue`. It also returns `true` when the registry lookup fails or the key isn't found. Certification mode is chosen by `bap_id`, which a caller can fake. | `crypto.js:50,85,88`, `server.js:346-359` | P0-8 |
| G32 | **Public debug routes.** `GET /debug/logs` returns the last 150 log lines, `GET /debug/workbench` returns full payloads, `DELETE /debug/workbench` clears the log. None has auth. | `server.js:116-156` | P0-9 |
| G33 | **Public tenant registration.** `POST /api/v1/tenant/register` creates an *active* tenant and returns an API key to anyone. | `tenant.routes.js:6`, `tenant.controller.js:12` | P0-9 |
| G34 | **Wrong vendor on multi-vendor orders.** If the provider id isn't found, the code silently uses the first active vendor. It also matches the provider id against three columns including the connector's own `id`, so CottKart vendor 5 can match connector row 5. | `ondc.controller.js:512-529`, `:1023`, `order.controller.js:428-437` | P0-10 |
| G35 | **Vendors could be paid twice.** The connector has its own Cashfree payout from `vendors.bank_account`, while CottKart pays vendors through `vendor_payouts`. It is off unless `LIVE_PAYOUTS_ENABLED=true`. | `settlement.service.js:48`, `settlement.controller.js:162` | P0-9 |
| G36 | The merchant is told about the order before the buyer app has accepted `on_confirm`. The contract forbids this ("Rules for order confirmation", 3–4). | `ondc.controller.js:1280` | P1-6 |
| G37 | `sendCallback` treats any HTTP 200 as success. A NACK in the body is returned but not flagged, and most callers ignore it. | `services/ondc/order.service.js:277-294` | P0-5 |
| G38 | A repeated `/confirm` after a restart sets an existing order back to `confirmed`, even if it was delivered or cancelled. | `order.controller.js:457,492` | P0-1 |
| G39 | Incremental catalog: `mode=start/stop` and `start_time/end_time` are ignored, the whole catalog is sent instead of the changes, and an empty one is sent when nothing changed. `sendOnSearch` tries once and writes no `ondc_transactions` row. | `ondc.controller.js:849,913-945` | P1-10 |
| G40 | `/info`, `/support` and `/rating` answer with made-up fallbacks (GST `29AABCT1332L1Z1`, PAN, bank account, phone). `/info` and `/recon` are missing from `ONDC_PATHS`, so they are not logged. `/catalog_rejection` is only written to the log file. | `ondc.controller.js:3218-3317`, `server.js:268,375` | P1-9, P1-3 |
| G41 | **`orderSync` fails on every run.** Its query filters on `ondc_orders.bap_id`, which doesn't exist in the live table (MySQL error 1054). No CottKart status has ever been synced by it. | `orderSync.job.js:36` | P0-1 (M1 adds the column), then replaced in P1-9 |
| G42 | **`staging-automation.ondc.org` is not recognised as certification traffic.** It placed 14 of the 229 test orders. With fencing on, its orders would be treated as live. | `workflowPolicy.js:8` | P0-4 |
| G43 | **Registry crawler searches fill the log table.** 665,377 of 670,029 rows (99%) are `/search` calls from `*.gcr.ondc.org`; the table is 553 MB. It has no index on `transaction_id` or `message_id`, so every callback's status update scans all of it. | `server.js:285-304`, `services/ondc/order.service.js:288` | P0-5 |
| G44 | `/select` ignores `is_active`, so a product that was switched off can still be quoted. | `services/ondc/order.service.js:66` | P0-10 |
| G45 | CottKart's `hsn_master` still has the old GST slabs: 185 HSN codes at 12% and 24 at 28%. Filling `tax_rate` from it would put wrong tax on products. `tax_rules` is empty. | CottKart DB | C1, Q7 |
| G46 | **`orderSync` loses the order details.** It runs `JSON.parse` on columns that MySQL already returns as objects, so every stored field came out empty. `buildCatalog` has the same mistake for `products.images`, so real images would be lost. | `orderSync.job.js:62-85`, `ondc.controller.js:596` | P0-1 (orderSync), P1-3 (images) |
| G47 | **Test orders were pushed to CottKart.** `/confirm` called `pushOrder` for Workbench orders too. | `ondc.controller.js:1280` | P0-4 |
| G48 | `orderSync` never set `delivered_at`, so the settlement job would never find a delivered order. That job also did not skip test orders. | `orderSync.job.js:54`, `settlement.service.js:41` | P0-3, P0-1 |
| G49 | The registry lookup in `verifyAuthHeader` uses an old, unsigned address, which answered 403 from this machine. ONDC now expects a signed `/v2.0/lookup`. The exact fields are not confirmed yet. | `crypto.js:50` | P0-8 (test in log mode first) |
| G50 | `/on_subscribe` picks the key by checking for `prod.registry` in the URL. `preprod.registry` contains that text too, so preprod would get the production key unless the key is set by hand. | `server.js:181` | P3-4 (before any new subscription) |
| G51 | Nine complaint tests fail on the QA-approved code. The tests are out of date, not the code. | `tests/igm2Workflow.test.js`, `tests/controllerWorkflows.test.js` | P2-2 |
| G52 | **Buyer details in complaints are sent to ONDC's log service.** `scrubPII` only cleans `message.order`, not `message.issue` (name, phone, email of the person complaining). | `logPublisher.service.js:40-61` | P2-2, or earlier if you agree |

### 1.3 Live data snapshot
- **Connector DB:**
  - Tenants: 1 (CottKart, id 1).
  - Vendors: 1 (V001).
  - Products: 2 (test, inactive).
  - Orders: 229, all `confirmed`, all with an empty `cottkart_order_id`. All are tests: 215 from Workbench, 14 from `staging-automation.ondc.org`.
  - Settlements: 9, all demo rows (`DEMO-*`). Complaints: 56.
  - Outside test buyer apps already reach us: `preprod-buyer-ondc.instastack.io` sent 174 `/select` calls (last on 2026-12-13). `gcr.ondc.org` has been searching since 2026-12-08.
- **CottKart DB:**
  - Products: 652 (646 live), of which 327 have variants. HSN is filled for 1, and `tax_rate=0` for 647. Prices are set as GST-inclusive (`prices_are_tax_inclusive=1`).
  - Live food products: 362. All have a price, an MRP that is not below it, an image and stock. **None has an HSN code.**
  - Vendors: 79 (69 active, 56 with live products), none with GPS.
  - Eligibility: 10 food vendors pass `scripts/vendor-eligibility.js`. **That script is looser than the validator in §8.2:** it accepts PAN *or* GSTIN, and an FSSAI document without the number. Only 2 vendors have the FSSAI number filled in, none has GPS, and 1 product has an HSN code. **Today no product would pass the full validator**, so the CottKart data work (C1, C2) decides the launch date.
- **CottKart already has pieces we can reuse:**
  - An outbound webhook outbox (`outbound_webhook_deliveries`: event_id, attempts, next_attempt_at, status) plus settings `outbound_webhook_url`, `outbound_webhook_secret`, `outbound_webhooks_enabled` and `outbound_webhook_timeout_seconds`. The outbox is empty, webhooks are **switched off**, and no URL or secret is set.
  - FSSAI checking by API: built, but **off**. The provider is set to Surepass in test mode, with no credentials. The database has no FSSAI expiry date column.
  - `shipments` and `shipment_events` (with `idempotency_key`).
  - `return_requests`, `invoices` and `vendor_payouts`.

---

## 2. Target flow (summary)

```
ONDC buyer app ──/search──▶ connector ──(local DB)──▶ on_search
ONDC buyer app ──/select,/init──▶ connector ──POST /quote──▶ CottKart ──▶ on_select / on_init
ONDC buyer app ──/confirm──▶ connector ──POST /orders (hold)──▶ CottKart ──▶ ACK ──▶ on_confirm
        buyer app ACKs on_confirm ──▶ connector ──POST /orders/{id}/release──▶ CottKart ──▶ vendor sees the order
CottKart (status, shipment, return, complaint, payout, stock, product, vendor change)
        ──webhook──▶ connector ──▶ on_status / on_update / on_cancel / catalog_inc on_search / on_issue / on_recon
Safety net: incremental catalog every 30 min, full nightly, stock every 15 min, open orders hourly
```

---

## 3. API contract v2: connector → CottKart

**CottKart-side tasks this depends on** (from the plan doc): **C1** data fields, **C2** readiness check and vendor screens, **C3** read APIs (A1–A7), **C4** order APIs (B1–B8), **C5** webhooks (W1–W12), **C6** settlement (B9, W11).

**Certification traffic never reaches CottKart.** Workbench and Pramaan orders use the local test data only: no B-call, no outbox row, no sweep.

Base: `{COTTKART_BASE}/api/ondc/v1`. Every request carries:
- `X-API-Key: <per-tenant key>`
- `X-Request-Id: <uuid>`
- `X-Timestamp`
- `X-Signature: hex(hmac_sha256(secret, timestamp + "." + method + "." + path + "." + rawBody))`, on every request (empty body for GET)

JSON throughout. Error shape: `{ "error": { "code": "OUT_OF_STOCK", "message": "...", "details": {...} } }`.

### 3.1 Catalog and vendors (read; used by sync jobs)

| # | Method + path | Called by | Params | Returns (key fields) | Notes |
|---|---|---|---|---|---|
| A1 | `GET /vendors` | vendor sync | `updated_since`, `page`, `per_page≤200`, `ondc_opt_in=1` | `id, store_name, slug, status, kyc_status, ondc_opt_in, ondc_terms_accepted_at, gstin_present, pan_verified, bank_verified, fssai_number, fssai_valid_to, fssai_doc_verified, address{line1,line2,locality,city,state,pincode}, gps{lat,lng}, phone, email, support{name,phone,email}, store_hours[{day,open,close}], holidays[], serviceability{type:'radius'/'pincode', radius_km, pincodes[]}, prep_time_minutes, logo_url, updated_at` | Flags only, never raw bank or PAN. `gps` is new on the CottKart side (C-task). |
| A2 | `GET /vendors/{id}` | webhook `vendor.updated`, dashboard | — | same as A1 | |
| A3 | `GET /products` | catalog sync | `updated_since`, `vendor_id`, `page`, `per_page≤200`, `include_deleted=1` | `id, vendor_id, name, short_desc, long_desc, category_id, category_path, ondc_category, brand, hsn_code, gst_rate, price, mrp, sale_price, sale_from, sale_to, stock, unit, net_quantity{value,unit}, images[] (absolute URLs), is_veg, is_returnable, return_window_days, is_cancellable, cod_available, time_to_ship_minutes, food{manufacturer_name, manufacturer_address, country_of_origin, ingredients, nutritional_info, additives_info, allergens, shelf_life, best_before}, variants[{id, sku, attributes{weight,pack_type,volume}, price, mrp, stock, weight_grams, images[]}], status, approval_status, deleted_at, updated_at` | `images` must be absolute (CottKart stores `uploads/products/*.webp`). Full pulls return only ONDC-ready products. Pulls with `updated_since` must **also** return products that stopped being ready (deleted, unapproved, opted out), otherwise the connector can't remove them. |
| A4 | `GET /products/{id}` | webhook `product.updated` | — | same as A3 | |
| A5 | `GET /products/{id}/readiness` | dashboard "why not listed" | — | `{ready:bool, missing:[...]}` | Optional. The connector validator is authoritative. |
| A6 | `GET /stock` | stock sync | `updated_since`, `vendor_id`, `page` | `[{product_id, variant_id, stock, updated_at}]` | Lightweight. |
| A7 | `GET /categories/ondc-map` | nightly | — | `[{category_id, path, ondc_domain:'RET10', ondc_category:'Foodgrains'...}]` | The mapping is owned in CottKart admin. |

### 3.2 Buying (live, ≤5 s, idempotent)

| # | Method + path | Called at | Request | Response | Failure → ONDC |
|---|---|---|---|---|---|
| B1 | `POST /quote` | `/select`, `/init` | `{ondc_transaction_id, vendor_id, items[{product_id, variant_id, qty}], delivery{pincode, gps}, payment_type:'prepaid'/'cod'}` | `{items[{product_id, variant_id, available_qty, unit_price, mrp, tax_rate, tax_amount}], delivery_charge, packing_charge, delivery_tax, convenience_fee, serviceable:bool, eta_minutes, total, quote_id, valid_until}` | `serviceable:false` → error `30009`. Qty short → `40002`, with `error.message` as a JSON list of item ids. Price changed since `/select` → `40008` at `/init`. Timeout → error `31001`, not a fake quote. |
| B2 | `POST /orders` | `/confirm`, **before the ACK** | `{ondc_order_id (idempotency key), ondc_transaction_id, bap_id, quote_id, vendor_id, items[], quote_total, billing{}, shipping{name, phone, email, address, pincode, gps}, payment{type, status, amount, bap_txn_id, collected_by:'BAP'}, fees{finder_fee_pct, finder_fee_amount}, created_at}` | `{cottkart_order_id, order_number, status:'on_hold'\|'rejected', reject_reason, hold_expires_at}` | Creates the order **on hold**: stock reserved, vendor **not** notified, no invoice, no courier. Same `ondc_order_id` returns the existing order. `rejected` → NACK **31002**. Timeout → NACK **31001** (the buyer app retries). An unreleased hold expires by itself. |
| B2a | `POST /orders/{id}/release` | the buyer app ACKed `on_confirm` | `{ondc_order_id}` | `{status:'confirmed'}` | Vendor is notified; invoice and courier may start. Safe to repeat. On failure → outbox, retried until it succeeds or the hold expires. |
| B3 | `GET /orders/{cottkart_order_id}` | `/status` (fallback), open-orders sweep | — | `{status, shipment{status, awb, courier, tracking_url, eta, events[]}, items[], invoice_url, cancel{by, reason_code}, updated_at}` | |
| B4 | `GET /orders/{id}/tracking` | `/track` | — | `{tracking_url, status, gps?, updated_at}` | |
| B5 | `POST /orders/{id}/cancel` | `/cancel` (buyer), `/update` part-cancel | `{ondc_cancel_reason_code, items?[{product_id, variant_id, qty}], requested_by:'buyer'/'system'}` | `{accepted:bool, refund_amount, reason?}` | `accepted:false` → NACK **50001** (cancellation not possible). Timeout → NACK **31001**. No `on_cancel` in either case. |
| B6 | `POST /orders/{id}/returns` | `/update` return request | `{ondc_return_id, items[{product_id, variant_id, qty, reason_code, images[]}]}` | `{return_request_id, status:'pending'}` | The decision comes later via webhook `return.status_changed`. |
| B7 | `POST /complaints` | `/issue` (live) | `{ondc_issue_id, ondc_order_id, cottkart_order_id, category, sub_category, description, images[], complainant{name, phone, email}, expected_response_by, expected_resolution_by}` | `{complaint_id, status:'open'}` | Resolution arrives via webhook `complaint.updated`. |
| B8 | `POST /complaints/{id}/messages` | `/issue` follow-up, info provided by buyer | `{message, images[]}` | `{ok}` | |
| B9 | `POST /settlements` | `/recon` received, `on_recon` received | `{ondc_order_id, recon_id, bap_amount, finder_fee, withholding, tds, tcs, settlement_ref, settlement_date}` | `{matched:bool, cottkart_amount, diff, payout_status}` | The connector answers `on_recon` with the real accord, not a blind accord. |

**Client rules (P1-4):**
- Axios instance per tenant.
- Timeout 5 s for B*, 30 s for A*.
- A* calls and the outbox: retry with backoff on 5xx and network errors, never on 4xx. B1, B2 and B5 run while the buyer app waits, so they get **one attempt within 5 s**; the buyer app does the retrying.
- Log every call (method, path, status, ms, request id) to the app log, without personal data. Sync runs also get a `sync_logs` row.
- Map errors to ONDC codes in one place.

---

## 4. Webhooks: CottKart → connector

### 4.1 Receiver
- **Endpoint:** `POST /webhooks/cottkart` on the connector, at the root and outside `/api/v1` rate limiting, with its own limiter.
- **Raw body is required for the HMAC.** `express.json()` is global (`server.js:63`) and would consume the body first, so a route-level `express.raw` won't work. Use its `verify` hook to keep `req.rawBody`. ONDC signature checks (P0-8) need the same thing.
- **Headers:**
  - `X-CottKart-Event`
  - `X-CottKart-Event-Id`
  - `X-CottKart-Timestamp`
  - `X-CottKart-Signature: sha256=hex(hmac(secret, timestamp + "." + rawBody))`
  - `X-Tenant-Key`, which maps to the tenant
- **Checks, in order:**
  1. Tenant exists.
  2. Signature matches (timing-safe compare).
  3. `|now − timestamp| ≤ 300 s`.
  4. `event_id` not already stored for this tenant (dedupe), otherwise return `200 {duplicate:true}`.
- **Processing:**
  - Insert the event into `cottkart_events` with status `received`, then return `200` **immediately**.
  - A worker processes events in `updated_at` order per entity. Stale events (entity `updated_at` < stored) are marked `skipped_stale` for stock, product and vendor events. Order, shipment and return events are never dropped on time alone; the forward-only rule in §5 decides.
  - On failure: `failed` with retry 5× (1 m, 5 m, 15 m, 1 h, 6 h), then `dead` plus an alert.
- **CottKart side:** reuse `outbound_webhook_deliveries` and the `outbound_webhook_*` settings as the outbox. The settings need a second target or per-event routing (C-task).

### 4.2 Envelope
```json
{ "event_id": "evt_01J...", "event": "order.status_changed", "occurred_at": "2026-12-15T10:00:00Z",
  "tenant": "cottkart", "data": { ... }, "entity_updated_at": "2026-12-15T09:59:58Z" }
```

### 4.3 Events

| # | Event | `data` | Connector action | ONDC callback |
|---|---|---|---|---|
| W1 | `stock.changed` | `{product_id, variant_id, stock}` | Update `products/product_variants.stock`. If it crosses 0 in either direction, queue an incremental push. | `on_search` (catalog_inc) for that item; batched 1–30 min (§8.4) |
| W2 | `product.updated` | `{product_id}` or full A3 object | Fetch A4 if only the id came, upsert, run the validator, queue an incremental push. | `on_search` inc |
| W3 | `product.deleted` | `{product_id}` | `is_active=0`, push inc with qty 0 / disabled. | `on_search` inc |
| W4 | `vendor.updated` | `{vendor_id}` | Fetch A2, upsert, re-validate the vendor and all its items. A suspended vendor drops its whole catalog. | `on_search` inc for item changes, or provider/location `disable`. **New vendors and variant-group changes only go out in the next full catalog**: the contract excludes them from incremental. |
| W5 | `order.status_changed` | `{cottkart_order_id, ondc_order_id, status, previous_status, reason?}` | Map through §5, persist, emit. Cancellations use W6 only. If W5 and W7 report the same step, only the first sends a callback. | `on_status` (unsolicited) |
| W6 | `order.cancelled` | `{cottkart_order_id, ondc_order_id, cancelled_by:'vendor'/'admin'/'courier', reason, items?}` | Map the reason to an ONDC seller reason code. Full cancel, or part cancel **only while the fulfillment is `Pending`** (contract, Scenario 1). | `on_cancel` (full) / `on_update` (part) |
| W7 | `shipment.event` | `{cottkart_order_id, shipment_id, status, awb, courier, tracking_url, eta, event_time, gps?}` | Map through §5. Store the tracking url and AWB. | `on_status` (Agent-assigned, Order-picked-up, Out-for-delivery, Order-delivered, RTO-*) |
| W8 | `return.status_changed` | `{return_request_id, ondc_return_id, status, refund_amount, reason?}` | Map through §5 (returns). | `on_update` (Return_Approved, Return_Rejected, Return_Picked, Return_Delivered, Liquidated + refund quote) |
| W9 | `complaint.updated` | `{complaint_id, ondc_issue_id, status:'processing'/'need_more_info'/'resolution_proposed'/'resolved', info_request?, options?[{code:'REFUND'/'NO-ACTION', amount}], resolution?{action, amount}, message}` | Update `issue_grievances`, call `igm2Workflow.resume()` (P2-2). `need_more_info` → NEED-MORE-INFO; `resolution_proposed` → RESOLUTION_PROPOSED with **CottKart's** options and amounts; `resolved` → RESOLVED. | `on_issue` (IGM 2.0) / `on_issue_status` |
| W10 | `refund.processed` | `{cottkart_order_id, ondc_order_id, amount, utr, reason}` | Record against the order. Used by settlement and IGM close. | `on_update` (payment/refund) if pending |
| W11 | `settlement.paid` | `{vendor_id, payout_id, orders[{ondc_order_id, amount}], utr, paid_at}` | Update `settlements.status/utr`, link `settlement_reconciliation`. | feeds `/recon` / `on_recon` |
| W12 | `invoice.ready` | `{cottkart_order_id, invoice_url}` | Store it. Attach to the next `on_status` (`documents[]`). | `on_status` documents |

### 4.4 Outbound tenant webhooks (existing `webhooks` table)
Keep them for tenant notifications, but fix them:
- An HMAC `X-Signature` header replaces the plaintext secret.
- `AbortSignal.timeout(10000)`.
- Retry through the `webhook_logs.attempts` column.
- Emit all five declared events (`order.confirmed`, `order.cancelled`, `order.returned`, `payment.received`, `igm.raised`); only the first fires today.

Low priority (P3). CottKart gets data through B-calls, not through these.

---

## 5. Canonical status mapping (single module: `src/services/ondc/statusMap.js`)

Stored `ondc_orders.status` uses **these internal values only**: `confirmed, packed, agent_assigned, shipped, in_transit, out_for_delivery, delivery_failed, delivered, cancelled, rto_initiated, rto_delivered, rto_disposed`. `confirmed` and `shipped` are kept because the dashboard and existing rows already use them. `created` is added in P1-6, together with the hold step.

**Returns have their own status per return** (`ondc_returns`, M15). One order can have several returns while the order itself stays `delivered`.

CottKart ships by courier between cities, so the contract's **intercity (P2H2P)** states apply, not only the hyperlocal ones.

| CottKart source | Internal | ONDC order.state | ONDC fulfillment.state | Callback |
|---|---|---|---|---|
| `POST /orders` → on_hold, then released | `created` | Created | Pending | `on_confirm` |
| order `confirmed` / `payment-confirmed` / `processing` / `awaiting_fulfillment_assignment` | `confirmed` | Accepted | Pending | `on_status` |
| order `ready_to_ship` / shipment `ready_to_ship` | `packed` | In-progress | Packed | `on_status` |
| shipment created with AWB / `pending` + awb | `agent_assigned` | In-progress | Agent-assigned | `on_status` |
| shipment `picked_up` | `shipped` | In-progress | Order-picked-up | `on_status` (invoice in `documents` is **required from here on**) |
| shipment `in_transit` | `in_transit` | In-progress | In-transit | `on_status` |
| shipment `out_for_delivery` | `out_for_delivery` | In-progress | Out-for-delivery | `on_status` |
| order `delivered` / shipment `delivered` | `delivered` | Completed | Order-delivered | `on_status` (+ `delivered_at`) |
| order `cancelled` / `vendor_rejected` (before ship) | `cancelled` | Cancelled | Cancelled | `on_cancel` with seller reason code |
| shipment `failed` | `delivery_failed` | In-progress | Delivery-failed | `on_status`. The courier may try again, so this is **not** an RTO and can go back to `out_for_delivery`. |
| shipment `returned` (after ship) | `rto_initiated` then `rto_delivered` | Cancelled | RTO-Initiated, RTO-Delivered (F-RTO) | `on_cancel` (RTO flow, reason 013 as in the certified code). The contract is inconsistent on the order state at RTO-Initiated (state table vs the part-return rules); keep the certified behaviour. |
| return_requests `pending` | `return_initiated` | Completed | Return_Initiated | `on_update` |
| `vendor_approved` / `admin_approved` | `return_approved` | Completed | Return_Approved | `on_update` |
| `vendor_rejected` / `admin_rejected` | `return_rejected` | Completed | Return_Rejected | `on_update` |
| return shipment `picked_up` | `return_picked` | Completed | Return_Picked | `on_update` |
| `refund_processed` | `return_delivered` (or `liquidated` if no pickup) | Completed | Return_Delivered / Liquidated | `on_update` + refund quote |

Reason codes: map CottKart reasons to the official ONDC reason-code sheet linked in the contract (seller-side cancel and RTO codes; **998** = the buyer app rejected or never acknowledged `on_confirm`). Keep the table in `statusMap.js` next to the state map.

**Rules:**
- Transitions only move forward. A backward event is ignored and logged. Exceptions: `delivery_failed` → `out_for_delivery`, and cancel from any state before pickup. After pickup a cancel becomes an RTO.
- The contract forbids batching order updates: one callback per transition.
- If the buyer app NACKs an `on_status`, record it and alert; the contract expects the order to go back to its previous state.
- One function changes the status: `updateOrderStatus(orderId, status, { source, detail, tenantId })` (existing name, rewritten in P0-3; called `applyOrderTransition` elsewhere in this plan) changes the database and tells the caller if anything changed; the caller sends the callback only then. Every path (webhook, sweep, `/status`, triggers) goes through it.
- Existing rows are all test orders: see M14.

---

## 6. Inbound ONDC endpoints: change list

| Endpoint | Today | Change |
|---|---|---|
| `/search` | Builds the catalog from the DB, RET10 only. `catalog_inc` fires 2 extra pushes on timers. | Serve from validated rows only (§8), one `on_search` per provider. Handle `catalog_inc` properly (§8.4). Timed pushes only in certification context. |
| `/select` | `buildQuote` from local price/stock, fixed charges, random OOS in certification. | Live: B1. Certification: unchanged. Local fallback only if CottKart times out **and** `QUOTE_FALLBACK_LOCAL=true` (default off). |
| `/init` | `buildQuote` + fake GST/PAN/bank. | B1 again (re-validate). Tax ids from vendor `gstin`/`pan` (fix column names). `settlement_details` from tenant config (`tenant_ondc_config` new cols), not hardcoded. Finder fee from the buyer app's `/search` and `/init` payment fields, not a constant 3; above the accepted limit → `41001`. |
| `/confirm` | ACKs first, saves the order, pushes to CottKart (failure ignored), sends `on_confirm`. | Hold → ACK → `on_confirm` → release. Full sequence in §6.2. |
| `/status` | Cache + raw CottKart status. | Unknown order → NACK `30018`. Waiting for the `on_confirm` ACK → current state plus `31003`. Otherwise read from DB `order_state` (§7). If older than 10 min and not terminal → B3 refresh through `applyOrderTransition`. Build the payload from the persisted context. |
| `/track` | B4, swallows errors. | B4. `tracking.status active` only when picked_up or out_for_delivery. Store `tracking_url`. |
| `/cancel` | Cache-only decision, CottKart result ignored. | Decide from DB state + ONDC cancel terms. Call B5 **before the ACK**, 5 s limit. Accepted → ACK and `on_cancel`, payment status from the real payment type (COD = NOT-PAID). Refused → NACK `50001`. Also cancel the LSP order when `ONDC_ON_NETWORK_LOGISTICS`. Wrap with a per-order lock (repeated `/cancel` race). |
| `/update` | Return auto-approved for every order. Part-cancel from cache. | Live return → B6 then `on_update` Return_Initiated. The decision comes from W8. Buyer part-cancel → B5 with items. Auto-approve only in certification. |
| `/issue` | IGM 2.0 → `igm2Workflow` (timer-driven NEED-MORE-INFO and RESOLUTION_PROPOSED for every BAP); 1.0 → auto-chain, refund 200. | Live → B7, `on_issue` PROCESSING with `expected_response_time` / `expected_resolution_time` taken from ONDC's IGM policy (the code sends PT2H / P1D today; **check the current policy per category**), then **wait**: the next steps come from W9 via `igm2Workflow.resume()`. INFO_PROVIDED, RESOLUTION_REJECTED and ESCALATED are forwarded to CottKart with B8 instead of auto-proposing. RESOLUTION_ACCEPTED → RESOLVED with the accepted option. CLOSED → `onClose` (unchanged). Timers only in certification. Persist sessions (§7 M9). |
| `/issue_status` | Memory + 12 s auto-close. | From DB. Auto-close only in certification. |
| `/recon` | Blind accord. | B9 → accord `true` only if `matched`, else `false` with the diff. Persist into `settlement_reconciliation`. Use `sendCallback` (retry, logging), not raw axios. |
| `/on_recon` | ACK only (`handleACK`). | Persist, B9. |
| `/info`, `/support`, `/rating` | Made-up fallbacks (G40). Ratings go to `sync_logs` with type `rating`, which that column's ENUM doesn't allow, so the insert fails silently. | Real values from tenant config; missing config → error, never fake GST, PAN or bank details. Store ratings in `ondc_ratings` (M16). |
| `/catalog_rejection` | Log file only. | Save the reason on the item (`validation_errors`) and show it in the dashboard. |
| `/on_subscribe` | Works. | No change. It logs the decrypted challenge answer; remove that line. |
| `/on_*` (logistics) | Handled by `logistics.controller`. Cache lost on restart. | Persist `logisticsOrderCache` into `logistics_orders` (only if `ONDC_ON_NETWORK_LOGISTICS` is ever enabled; otherwise leave it, see §12). |
| Dashboard `PUT /api/v1/igm/:id` | DB-only status change, no `on_issue`. | Restrict it to `remarks` (internal notes). Complaints are resolved in CottKart (W9). If the admin must resolve from the dashboard, the dashboard calls the same `igm2Workflow.resume()` path. |

### 6.1 Reuse the certified payload builders (don't write new ones)
The live handlers feed **real data** into the builders that already passed QA:

| Live trigger | Reuse | Change |
|---|---|---|
| W8 return states | Extract the payload part of the `triggerMerchantReturnUpdate` loop (`:2596-2640`) into `buildReturnOnUpdate(order, returnFl, state, paymentStatus)`; the trigger and W8 both call it | No placeholder fallback for live: a return without a stored fulfillment (from `/update`) is an error. Payment status from the order. No 2 s steps for live (one event = one callback). |
| W7 RTO | `buildRtoFulfillment` (`:2661`) | Feed the persisted order (M1 `context`, `fulfillment`) so the `9999999999`/Bengaluru fallbacks are never used. |
| W6 part-cancel | `sendPartialCancelOnUpdate` (`:503`) | Take the items and reason code from the event instead of `items[0]`/`001`/`Packed`. |
| W9 / IGM refund close | `buildIgmOrderUpdate` (`igmOrderUpdate.js`) | Refund amount from CottKart (W10). The tax `quote_trail` stays `0.00` (prices include GST, Q10). Disable REPLACEMENT for live until CottKart can ship replacements. |
| W5/W7 status | `buildStatusPayload`, `buildFulfillmentWithLocation` | Unchanged. Real vendor and tracking data. |
| IGM dashboard | `parseIgm2Issue`, `igm.controller` list/detail | Unchanged (read-only views are fine). |

### 6.2 Confirm flow (live orders)
From "Rules for order confirmation" in the contract. The vendor must not receive the order until the buyer app accepts `on_confirm`.

1. `/confirm` arrives → signature check → save the order (`confirm_state='validating'`).
2. Call B2 (hold), one attempt, 5 s.
   - `rejected` → NACK **31002**. The buyer app cancels with 999. Later calls for this order → NACK **30018**.
   - Timeout or error → NACK **31001**. The buyer app retries; B2 is safe to repeat.
   - `on_hold` → ACK.
3. Send `on_confirm` (Created / Pending), `confirm_state='awaiting_ack'`. Until it is answered, `/status`, `/track`, `/cancel` and `/update` return the current state plus **31003**.
4. The buyer app's answer:
   - ACK → `confirm_state='accepted'` and B2a (release). The vendor now sees the order.
   - NACK **23002** → B5 with reason **998**, then tell the buyer app the order is cancelled.
   - NACK **23001**, 5xx or no answer → retry `on_confirm`. Still nothing → cancel with **998** as above.
5. The same `/confirm` again → repeat the stored answer. Never reset the status (G38).

This ACKs *after* validating, while the certified code ACKs first. Certification traffic keeps the old order; re-run the confirm flows in Workbench with the live path before launch.

---

## 7. Database migrations (connector, `ondc_connector_db`)

One new numbered migration file per step in `database/migrations/NNN_*.sql`, plus a tiny runner. Replace the ad-hoc `runMigrations` in `server.js:435-511`. Delete the stale `src/config/migrate.js` and `database/migration.sql`; `000_baseline.sql` replaces them (G20).

| # | Change | Why |
|---|---|---|
| M1 | `ondc_orders` add: `transaction_id`, `bap_id`, `bap_uri`, `is_test tinyint`, `on_confirm json` (the answer we sent). Indexes on `status`, `cottkart_order_id`, `transaction_id`. The order, billing, addresses and context are already in `raw_payload`; the quote is in `on_confirm`; the ONDC states follow from `status`. So no extra columns for those. **Later, with the task that needs them:** `confirm_state`, `last_push_error` (P1-6), `awb`, `tracking_url`, `invoice_url` (P1-7). | G1, G3, G4. The order can be rebuilt after a restart. |
| M2 | `ondc_order_events` (`id, ondc_order_id, from_status, to_status, source, detail, created_at`) | One row per status change. |
| M3 | `cottkart_events` (`id, tenant_id, event_id, event, entity_type, entity_id, entity_updated_at, payload json, status enum('received','processing','done','failed','dead','skipped_stale'), attempts, next_attempt_at, last_error, created_at, processed_at`, UNIQUE `(tenant_id, event_id)`) | Webhook inbox (§4). |
| M4 | `cottkart_outbox` (`id, tenant_id, call enum('release','cancel','return','complaint','settlement'), ondc_ref, payload json, status, attempts, next_attempt_at, last_error, created_at`) | Retry B2a/B5 (998)/B6/B7/B9 when CottKart is down. Not B2: the buyer app retries that. |
| M5 | `product_variants` (`id, tenant_id, product_id, external_variant_id, sku, attributes json, price, mrp, stock, weight_grams, images json, is_active, updated_at`, UNIQUE `(tenant_id, external_variant_id)`) | Real variants in place of the fake `V1` (G5). 327 CottKart products have variants. **ONDC item id:** `P{product_id}` without variants, `P{product_id}-V{variant_id}` with. Every variant is its own ONDC item, and this id is what `/select` and `/confirm` send back. |
| M6 | `products` add: `brand`, `gst_rate decimal(5,2)`, `net_quantity_value`, `net_quantity_unit`, `is_veg tinyint`, `ondc_category varchar(100)`, `food json` (manufacturer, address, origin, ingredients, nutrition, additives, allergens, shelf_life), `external_updated_at datetime`, `validation_status enum('ok','excluded')`, `validation_errors json`, `deleted_at datetime`. | G5, G6, validator. |
| M7 | `vendors` add: `latitude decimal(10,7)`, `longitude decimal(10,7)` (keep `gps` as derived), `address_line1`, `locality`, `fssai_valid_to date`, `fssai_doc_verified tinyint`, `kyc_status`, `ondc_opt_in tinyint`, `ondc_terms_accepted_at`, `support_name/phone/email`, `store_hours json`, `holidays json`, `serviceability json`, `prep_time_minutes int`, `external_updated_at`, `validation_status`, `validation_errors json`. Drop `bank_account` and `bank_ifsc` (rule 7) **only after** P0-9 removes the payout code: `settlement.service.js:56` and `settlement.controller.js:109` still read them. | Validator, real location and hours (G5). |
| M8 | `category_map` (`tenant_id, cottkart_category_id, path, ondc_domain, ondc_category, is_active`) | Replaces the `Snacks, Dry Fruits, Nuts` default. |
| M9 | `issue_grievances` add: `cottkart_complaint_id`, `igm_version`, `session json` (igm2 state), `expected_response_by`, `expected_resolution_by`, `resolution_action`, `refund_amount`. Session serialization: store `{state, status, revision, escalated, infoRequestCount, actions, resolutions, selected, context, issue, processed:[...]}`; don't store `tenant` (reload it by id); `processed` Set ↔ array. | G13, G23: persist IGM sessions. |
| M10 | `settlement_reconciliation` **already has** `ondc_order_id`, `expected_amount`, `received_amount`, `difference`, `recon_status`; reuse them. Add only `recon_id varchar(255)`, `accord tinyint`, `source enum('recon','on_recon','webhook')`. `expected_amount` = CottKart's figure, `received_amount` = the buyer app's. | G14. |
| M11 | `tenant_ondc_config` add: `cottkart_base_url`, `cottkart_api_key_enc`, `cottkart_webhook_secret_enc`, `settlement_bank_json_enc` (encrypted with `APP_ENC_KEY`), `finder_fee_default`. | Per-tenant client (G19), no hardcoded bank (G8). |
| M12 | `api_keys`: add `key_hash` and migrate to hashed lookup (sha256). Keep a `key_prefix` for display. | Hardening. |
| M13 | `ondc_transactions`: index on `transaction_id`. No index on `message_id`: the answer is now saved by row id. Stop storing searches from `*.gcr.ondc.org`. Delete the existing ones after a backup (about 665k rows), then keep 90 days. | G17, G43. |
| M14 | The 229 existing orders are certification traffic: set `is_test=1` and leave the status as it is. **Every job and report on live orders must filter `is_test=0`.** | G3. |
| M15 | `ondc_returns` (`id, tenant_id, ondc_order_id, ondc_return_id, cottkart_return_id, item_id, qty, reason_code, status, fulfillment json, refund_amount, created_at, updated_at`, UNIQUE `(ondc_order_id, ondc_return_id)`) | Several returns per order (G12). |
| M16 | `catalog_subscriptions` (`tenant_id, bap_id, bap_uri, city, transaction_id, context json, mode, last_pushed_at, is_active`) and `ondc_ratings` | Incremental catalog (G39), ratings (G40). |
| M17 | `settlements`: UNIQUE `(tenant_id, ondc_order_id)`. The live table has only a primary key, so `ON DUPLICATE KEY` never fires (`settlement.service.js:28`). | No duplicate settlements. |

---

## 8. Catalog pipeline

### 8.1 Sync (rewrite `catalogSync.job.js`; add `vendorSync.job.js`, rewrite `inventorySync.job.js`)
- **Vendor sync:** A1 with `updated_since=last_success`, paged until empty. Upsert by `(tenant_id, external_vendor_id)` (unique key exists live). Validate.
- **Product sync:** A3 with `updated_since`, `include_deleted=1`, all pages. Upsert products and variants (all fields, not the current 10). Set `deleted_at` / `is_active=0` for deleted or unapproved items. Validate.
- **Nightly full sync:** at 02:00, no `updated_since`. Anything local and not seen gets deactivated.
- **Stock:** A6 every 15 min (safety net; W1 is primary).
- **Logging:** one `sync_logs` row per tenant per run, with `records_synced/failed`, `started_at/completed_at`, `metadata` (pages, excluded count).
- **Locking:** a job lock (`GET_LOCK('catalog_sync_'+tenant)`) so overlapping runs never collide.
- **After sync:** a diff of changed item ids goes to the incremental-push queue.

### 8.2 Catalog validator (`src/services/ondc/catalogValidator.js`)
One function, `validateVendor(v)` / `validateItem(item, vendor)` → `{ok, errors[]}`. It is used at sync time (stored in `validation_status/errors`) **and** inside `buildCatalog`, so nothing invalid ships even if the data is stale.

| Level | Rule |
|---|---|
| Domain | Only categories mapped to `RET10` in `category_map` |
| Vendor tier 1 | status active, KYC verified, PAN verified, GSTIN present (non-GST: pending CA decision, see §14), bank verified (flag), address + 6-digit pincode, lat/lng inside India bounds, support phone + email, `ondc_opt_in` and terms accepted |
| Vendor tier 2 (food) | FSSAI 14 digits, not expired (warn the vendor from 30 days before), FSSAI document verified |
| Vendor ops | store hours present, serviceability present, prep time ≤ 24 h |
| Item | name, ≥1 absolute https image, ONDC category, HSN 4–8 digits, GST rate present and **confirmed**: `0` counts as missing unless the HSN code is really 0% (647 products sit at the default 0). Reject 12% and 28%, which were dropped in September 2025; have the CA correct `hsn_master` first (G45), price > 0, MRP ≥ price, net quantity + unit, stock ≥ 0 |
| Item food (packaged) | manufacturer name and address, country of origin, veg/non-veg, ingredients, nutritional info (if packaged), best-before/shelf life |

Test: `tests/catalogValidator.test.js` with one passing fixture and one per rule failure.

### 8.3 `buildCatalog` changes (diff against the QA tag; shape stays the same)
- Select only `validation_status='ok'` vendors and items, re-checked with the validator.
- Read the real columns from M5–M7. Remove all placeholders listed in G5. **Remove the GCR test item outside certification context.**
- Variants: one parent item group per CottKart product; `parent_item_id` points to a `variant_group` category with the same id in the provider's `categories`; products without variants have no parent; variant group tags from real attributes (Weight / Pack Type / Volume).
- Stock: keep the certified values. The contract defines `99` as the default for an item in stock, and `0` means out of stock. Only `maximum.count` changes, when CottKart has a per-order limit. The real quantity is checked at `/select` (B1).
- Location: real lat/lng, address, timings, holidays, serviceability from the vendor. No Chennai fallback: a vendor without them is excluded by the validator.
- Pagination: no 100-per-vendor cap; send **one `on_search` per provider**, as the contract allows. A buyer app replaces its stored items with what we send, so a cut-off list would delist products.
- Serviceability: type `12` (pan-India) or `11` (pincodes) for courier vendors. Today every vendor is sent as `10` (10 km radius). One type per provider + location + category, and one tag for each category the vendor sells; today only the first item's category gets one.
- Keep the certification-context branch producing today's exact payload so Workbench and Pramaan still pass.

### 8.4 Incremental push (`src/services/ondc/incrementalPush.js`)
- **Who gets it:** only buyer apps that asked. Others must NACK it. `/search` with `catalog_inc`:
  - `mode=start` → save a subscription (M16) and push from then on.
  - `mode=stop` (same `transaction_id`) → end it.
  - `start_time` + `end_time` → one reply with the changes in that window.
- **When:** every 1–30 minutes, to all subscribers at the same time. Use 1 minute for stock reaching 0 and 5 minutes for the rest.
- **What:** the full record of each changed item, or a provider/location being disabled. Never an empty catalog.
- **How:** same `transaction_id` as the subscription, a new `message_id`, header `X-ONDC-Search-Response: inc`. Retry until ACK.
- The changes come from `products.updated_at` against `last_pushed_at`, so no separate queue table is needed.
- Remove the timer-based double push in `/search` for live traffic.

---

## 9. Jobs (final list, `src/jobs/index.js`)

| Job | Schedule | Purpose |
|---|---|---|
| `vendorSync` | 30 min incremental, nightly full | §8.1 |
| `catalogSync` | 30 min incremental, 02:00 full | §8.1 |
| `inventorySync` | 15 min | safety net for W1 |
| `webhookWorker` | continuous (every 5 s poll of `cottkart_events`) | §4 |
| `outboxWorker` | every 30 s | retry `cottkart_outbox` |
| `openOrderSweep` | hourly (replaces the 5-min `orderSync`) | B3 for open orders with no event in 2 h. Retries a missing release (`confirm_state='accepted'` but CottKart still on hold). Skips `is_test=1`. **Never creates orders.** |
| `incrementalPush` | 1 min for out-of-stock, 5 min for the rest | §8.4 |
| `igmSlaWatcher` | 5 min | flags complaints near `expected_response_by` / `expected_resolution_by`, and alerts. It never escalates by itself: that is the buyer's action. |
| `generateDailySettlements` | 00:00 (exists) | Use `delivered_at` set via `applyOrderTransition`. Skip orders with an open return window. |
| `txnLogRetention` | daily 03:00 | archive `ondc_transactions` >90 d |

All jobs: DB lock per tenant, one `sync_logs` row, errors logged with a tenant id, never swallowed.

---

## 10. Security and hardening

0. **Check every inbound ONDC signature (P0-8).** Verify `Authorization` against the raw body (and `X-Gateway-Authorization` on `/search`); the `keyId` subscriber must match `context.bap_id`. Cache registry keys. Log-only for a few days, then reject with `30016`. Registry down and key not cached → `31001`, never "allow". Only a *verified* `bap_id` may switch on certification behaviour.

1. **`/trigger/*`:** mount them only when `ENABLE_CERT_TRIGGERS=true` (default **false** in production), and behind the `x-admin-token` header. The paths stay the same, so the Workbench notes still work.
2. **Simulator fencing:** every auto behaviour checks `isCertificationContext`. List to gate:
   - the logistics simulated states (`:1358-1406`)
   - return auto-approve (`:2402-2429`)
   - IGM 1.0 auto-chain and ESCALATED auto-resolve (`:3734`, `:3814`)
   - igm2 timer steps: NEED-MORE-INFO and RESOLUTION_PROPOSED `defer()` calls (`igm2Workflow.js:246,255,264,273`), auto-proposal of options (`:112`)
   - `testAnalyticsPush` (fake Pramaan transaction to N.O., `logPublisher.service.js:269`)
   - dashboard IGM status edit without a callback (`igm.controller.js:271`)
   - blind recon (`:4357`)
   - the issue_status 12 s close (`:4166`)
   - `/search` timed pushes (`:931`)
   - random OOS (`:994`)
   - the GCR item

   One test asserts each is off for a non-certification `bap_id`.
3. **Webhook receiver:** HMAC, timestamp window, event-id dedupe (§4.1).
4. **Outbound to CottKart:** HMAC signature, per-tenant secrets encrypted at rest (M11).
5. **API keys:** hashed (M12). Rate limit per key.
6. **Tenant scoping:** add a `tenant_id` filter to `updateOrderStatus` (`services/ondc/order.service.js:324`) and `/status` lookups. Harmless today (the order id is globally unique), but required for a second tenant.
7. **Secrets:** remove the hardcoded bank details, GST and PAN fallbacks. Fail closed: no tenant config → no `on_init` with settlement details → error.
8. **Logging:** no PII in info logs (phone and address only in `raw_payload`).
9. **Debug routes and registration (P0-9):** remove `/debug/*` in production; `POST /tenant/register` behind an admin token; `/health/analytics` behind the same token (each call sends a fake transaction).
10. **Health:** `GET /health` reports DB, CottKart reachability (cached 60 s), webhook backlog and outbox backlog.

---

## 11. Task list (ordered; each one is a PR)

### Phase 0: make what exists safe (no CottKart dependency)
**The functions, steps, code, tests, risks and undo for each task are in [PHASE_0_CODE_PLAN.md](PHASE_0_CODE_PLAN.md).** The table below is the summary.

**Back up `ondc_connector_db` before the first migration.**
**Build order:** P0-9 → P0-6 → P0-5 → P0-8 → P0-4 → P0-10 → P0-3 → P0-1 → P0-2 → P0-7. P0-9 comes first because those routes are public as soon as the app is. The migration runner (P0-6) comes before every task that adds columns.

| ID | Task | Files | Done when |
|---|---|---|---|
| P0-1 | Persist order state: M1, M2. Write-through on every cache write; cache becomes a read-through over the DB (rebuild from `raw_payload` and `on_confirm` on a miss). Fix `saveONDCOrder` (full upsert, throw on error, a repeat never resets the status). | `ondc.controller.js` (cache helpers only), `order.controller.js:418` | Restart, then `/status`, `/cancel`, `/update` and triggers work for an order confirmed before the restart (test). |
| P0-2 | Cancel fixes: DB-state decision, per-order lock, `on_cancel` on the DB-error path, real payment status, LSP cancel. | `:1823-1870` | `tests/controllerWorkflows.test.js` cases: restart + cancel, COD cancel, double cancel. |
| P0-3 | `statusMap.js` + `applyOrderTransition` + M14 backfill. Route `/status`, orderSync, triggers and merchant cancel through it. | new + `:1708`, `:2742`, `orderSync.job.js` | No raw status reaches ONDC (test the forward-only rule). |
| P0-4 | Fence the simulators and `/trigger/*` (§10.1–2). Make the certification buyer apps one list in config: `workbench.ondc.tech`, `pramaan.ondc.org`, `staging-automation.ondc.org` (G42). | `server.js:362`, controller branches | Test: live `bap_id` produces no auto callbacks. Workbench `bap_id` gives the same behaviour as the tag. |
| P0-5 | `sendCallback` updates its own log row by id, and returns `{acked, nackCode, httpStatus}` so callers can tell ACK, NACK and no answer apart. Includes M13 indexes and G43. | `services/ondc/order.service.js:196-306` | Unit test: two callbacks in one transaction each keep their own answer. |
| P0-6 | Migration runner + numbered files, starting with `000_baseline.sql` from live. Delete `database/migration.sql` and `src/config/migrate.js`. | `database/`, `server.js:435` | Fresh DB from migrations = live schema (diff empty). |
| P0-7 | Fake CottKart server for tests (`tests/fixtures/fakeCottkart.js`): A1–A7, B1–B9, webhook sender. Also `scripts/replay-workbench-flows.js`, which compares two versions of the app. | tests | Used by every P1+ test. |
| P0-8 | Verify inbound signatures (§10.0), keep `req.rawBody`, fix the "allow on failure" paths in `verifyAuthHeader`. | `crypto.js:50`, `server.js:63,268` | Unsigned, tampered and expired requests are rejected. A signed Workbench run passes. |
| P0-9 | Close public routes (§10.9). Remove the connector's Cashfree payout: CottKart is the only payer (G35). | `server.js:87-156`, `tenant.routes.js`, `settlement.service.js:38-91`, `settlement.controller.js:155-175` | Without the token each route returns 401/404. No payout code is left. |
| P0-10 | Vendor lookup by exact provider id only. Unknown provider → `30001`, unknown item → `30004`. No "first active vendor". An item must belong to the provider in the request and be active (G44). | `ondc.controller.js:512,1023`, `order.controller.js:427`, `buildQuote` | Two-vendor test: the order always lands on the right vendor. |

### Phase 1: catalog + orders live (needs CottKart C1–C5)
Function names for Phases 1 and 2 are in [PHASE_0_CODE_PLAN.md](PHASE_0_CODE_PLAN.md) §6. Their code waits until CottKart agrees to §3–§4.

| ID | Task | Depends | Done when |
|---|---|---|---|
| P1-1 | Migrations M3–M8, M11, M16. | P0-6 | — |
| P1-2 | Sync rewrite (vendor, product, variant, stock, deletions, full nightly). Retire the push endpoints `POST /api/v1/catalog/sync` and `/vendors/sync` (or fix them to call the same upsert). | P1-1, A1/A3/A6 | Every vendor and product CottKart marks ready is in the DB with real fields; the rest are listed with reasons. |
| P1-3 | Catalog validator + `buildCatalog` real data + variants + remove placeholders and GCR (live). | P1-2 | Only validated items in `on_search`. Workbench catalog test still passes. |
| P1-4 | CottKart client v2: per-tenant, HMAC, retry, error mapping, `sync_logs`. Remove unused functions. | P1-1 | Unit tests against the fake server. |
| P1-5 | `/select` + `/init` via B1. Real tax ids, settlement details from config, finder fee from BAP tags. | P1-4 | Quote equals the CottKart quote. Timeout gives a proper error. |
| P1-6 | `/confirm` as in §6.2: B2 hold, ACK/NACK, `on_confirm`, B2a release, 998 cancel, `cottkart_outbox` (M4). | P1-4, P0-1, P0-5 | Reject → NACK 31002. Timeout → 31001, and a retry creates no second order. Buyer app NACK → 998 and the vendor never saw it. |
| P1-7 | Webhook receiver + `cottkart_events` (M3) + worker + W5/W6/W7/W12 handlers. | P0-3, M3 | Signed event → one `on_status`. Replay → no second callback. Bad signature → 401. |
| P1-8 | W1–W4 handlers. | P1-3, P1-7 | Stock to 0 in CottKart → local stock updated at once, and picked up by the next push (P1-10). |
| P1-9 | `/status` and `/track` from DB + B3/B4 refresh. `openOrderSweep` replaces `orderSync`. Real data for `/info`, `/support`, `/rating` (G40). | P1-7 | No fallback value from G40 is left in a live response. |
| P1-10 | Incremental catalog with subscriptions (§8.4, M16). | P1-3, P1-8 | start, stop and time-window requests each tested. Nothing sent when nothing changed. |

### Phase 2: post-order flows (needs CottKart C4–C6)
**These must be finished before public launch.** A live order can be returned or complained about from day one, and without Phase 2 the live path has no handler for that. Phase 1 alone is enough only for a closed pilot on preprod.

| ID | Task | Depends |
|---|---|---|
| P2-1 | Returns: `/update` → B6 (store it in `ondc_returns`, M15). W8 handler → `buildReturnOnUpdate` (§6.1) + refund quote. RTO via `buildRtoFulfillment` from persisted data. Part-cancel → B5, `sendPartialCancelOnUpdate` with event items. | P1-7 |
| P2-2 | IGM live: `/issue` → B7/B8; M9 session persistence (load on a miss, save after each step); a `mode` option in `createIgm2Workflow` (`'cert'` keeps the timers, `'live'` waits); a new `resume(issueId, cottkartEvent)` entry point for W9; resolution options and amounts from CottKart; support/GRO contact from tenant config (not `9059304940`); `buildIgmOrderUpdate` with REPLACEMENT off; dashboard IGM edit limited to remarks (§6); `igmSlaWatcher`. Test: `igm2Workflow.test.js` gains live-mode cases (no timer fires, W9 drives every step, restart mid-flow). | P1-7, P0-1 |
| P2-3 | Settlement: `/recon` and `/on_recon` → B9, M10, M17, real accord. W10/W11 handlers. Daily settlements wait for the return window. | P1-7 |
| P2-4 | Refund events (W10) for cancel, return and complaint, linked into the IGM close and the settlement. | P2-1..3 |

### Phase 3: operations
| ID | Task |
|---|---|
| P3-1 | Dashboard: per-vendor eligibility and validator errors (reuse `scripts/vendor-eligibility.js` logic), product exclusions, webhook inbox / outbox backlog with a retry button, order timeline from `ondc_order_events`, sync log view. |
| P3-2 | Alerts (email or WhatsApp via CottKart settings): dead events, outbox >N, CottKart unreachable 5 min, IGM SLA breach, sync failure, N.O. log push failure rate >5% (G29). |
| P3-3 | Outbound tenant webhooks fixed (§4.4). |
| P3-4 | Cleanup: dead code (G22), unused client functions, remove `GET /api/v1/igm/diag` and fix the name masking (G30), `.env.production.example` (`ondc_connector_db`, new vars), refresh `ONDC_CONNECTOR_DEV_GUIDE.md`, update `docs/COTTKART_ONDC_INTEGRATION_API.md` to v2 (§3–§4). |
| P3-5 | Load check: 650 products across 56 vendors (catalog build time, `on_search` size per provider); a burst of 1,000 stock events. |
| P3-6 | Hashed API keys (M12), `ondc_transactions` 90-day retention (M13), tenant filter on order updates (§10.6), health report (§10.10). |

---

## 12. Logistics decision (connector impact)

- **Live:** CottKart's own couriers (`shipping_partners`: Shiprocket, Shadowfax, Xpressbees, Ekart, India Post, Shift.in). The connector only relays W7 (`shipment.event`) into `on_status`/`on_track`. Keep `ONDC_ON_NETWORK_LOGISTICS=false`.
- **Keep, but don't extend:** the logistics controller and `/on_*` LSP handlers, needed for certification only. If ONDC logistics is enabled later, it is added as another `shipping_partners` entry on the CottKart side. At that point the connector needs (G28):
  1. `logistics_orders` table in place of `logisticsOrderCache`
  2. LSP selection by price and TAT across all `on_search` providers, not the first one
  3. real parcel weight and dimensions from variants (M5 `weight_grams`)
  4. vendor GPS and pincode, no Bengaluru fallback
  5. LSP status mapped through `applyOrderTransition`, `on_track` URL relayed to the buyer
  6. LSP call failures retried and alerted, not swallowed
  7. the simulated Pending/Packed/Agent-assigned states removed (`ondc.controller.js:1363-1391`)
- **Fulfillment type:** `Delivery`, TAT from the vendor's `prep_time_minutes` + B1 `eta_minutes`. Self-pickup is off.

---

## 13. Tests (existing: `tests/controllerWorkflows.test.js`, `igm2Workflow.test.js`, `statusProducers.test.js`)

| Test file | Covers |
|---|---|
| `catalogValidator.test.js` | each rule |
| `statusMap.test.js` | every row of §5, forward-only, failed delivery retried, cancel after pickup → RTO |
| `persistence.test.js` | restart survival (P0-1) |
| `cancel.test.js` | P0-2 cases |
| `certFencing.test.js` | live vs certification `bap_id` (P0-4) |
| `cottkartClient.test.js` | retry, no retry on 4xx, HMAC, error mapping |
| `webhookReceiver.test.js` | signature, timestamp, dedupe, stale skip, retry → dead |
| `confirmFlow.test.js` | hold + release, reject → 31002, timeout → 31001, buyer app NACK → 998, duplicate confirm |
| `inboundSignature.test.js` | valid, missing, tampered, expired, wrong subscriber, registry down |
| `vendorLookup.test.js` | two vendors, id collision, unknown provider |
| `incrementalCatalog.test.js` | start, stop, window, no changes, NACK retry |
| `syncJobs.test.js` | pagination, deletions, variant upsert |
| `returns.test.js`, `igmLive.test.js`, `recon.test.js` | Phase 2 |
| Regression | Workbench flows replayed with the certification `bap_id`, payloads compared with the QA tag output, using `scripts/replay-workbench-flows.js` (P0-7). Run before every change to the certified file |

---

## 14. Open questions (block the listed tasks)

| # | Question | Owner | Blocks |
|---|---|---|---|
| Q1 | Non-GST vendors: allowed on ONDC (intra-state only)? | CA | Validator tier 1 |
| Q2 | Vendor GPS: captured at onboarding, or geocoded from the address (Google API key)? | CottKart | P1-2, validator |
| Q3 | Store hours, holidays, serviceability, prep time: does CottKart have these per vendor? It doesn't today, so they need new fields. | CottKart | P1-3 |
| Q4 | Who collects payment: BAP-collected for prepaid; is COD allowed on ONDC orders? | Business | P1-5, `on_cancel` payment status |
| Q5 | Finder fee accepted range (the BAP sends it; do we reject above X%?) | Business | P1-5 |
| Q6 | Return window and returnable flags per category (CottKart default vs ONDC P7D) | Business | P1-3 |
| Q7 | HSN and GST rate backfill: 651 of 652 products lack HSN, and 647 have `tax_rate=0`. Who fixes it, and by when? | CottKart vendors/admin | Go-live (validator will exclude them) |
| Q8 | Refund execution for ONDC orders: the BAP refunds the buyer, and CottKart deducts it from the vendor payout? | Business | P2-1, P2-3 |
| Q9 | One webhook target or several? CottKart's settings have room for one URL; it is empty and webhooks are off, so ONDC can use it if nothing else is planned. | CottKart | P1-7 |
| Q10 | **Answered from the database:** CottKart prices include GST. So the ONDC item tax line stays `0.00`, as certified, and GST goes on the invoice. B1 returns `tax_amount` for the invoice and refunds only; it is not added to the quote. CA to confirm. | CA | P1-5 |
| Q11 | Where does the FSSAI expiry date come from? We have no expiry data today. CottKart's FSSAI check (Surepass) may return it, but it needs an account and a new column. | CottKart | Validator tier 2 |
| Q12 | Delivery reach per vendor: pan-India, a pincode list, or a radius? | Business | P1-3 |
| Q13 | How long may CottKart hold an unreleased order? Suggested: 30 minutes. | CottKart | P1-6 |
| Q14 | Can a buyer cancel after pickup? Our terms say yes, for a 10% fee (`buildCancellationTerms`). The status rules (§5) say no. One must change. | Business | Launch |

---

## 15. Go-live checklist (connector)

- [ ] P0, P1 **and P2** merged, all tests green, Workbench regression equal to the QA tag
- [ ] `ADMIN_TOKEN` set; `ONDC_SIGNATURE_MODE=enforce`; `ENABLE_CERT_TRIGGERS=false`, `ONDC_ON_NETWORK_LOGISTICS=false`, `QUOTE_FALLBACK_LOCAL=false` in production
- [ ] Tenant config holds the real settlement bank, GST, PAN and CottKart URL, key and secret (encrypted)
- [ ] ≥1 vendor fully validated, with real GPS, hours and FSSAI; its catalog previewed in the Workbench/Pramaan buyer view
- [ ] Webhook round-trip verified from CottKart staging (all W events)
- [ ] One full test order on preprod: confirm, then accepted, packed, shipped, delivered, then settlement; plus one cancel, one return and one complaint
- [ ] Signature checks rejecting (not just logging); `/debug/*` and open registration gone
- [ ] Workbench confirm flow re-run on the live path (§6.2)
- [ ] Test orders marked `is_test=1`; none visible in CottKart
- [ ] Alerts firing to a real inbox
- [ ] Backup and restore tested for `ondc_connector_db`
- [ ] Prod registry subscription with prod keys (`tenant_ondc_config.ondc_env='prod'`)
- [ ] N.O. logging: prod `ONDC_ANALYTICS_URL` and a prod `ONDC_ANALYTICS_TOKEN` (subscriber matches, not expired: check `getTokenDiagnostics`); `testAnalyticsPush` off in prod
- [ ] `SUPPORT_PHONE`, `SUPPORT_EMAIL`, `GRO_PHONE`, `GRO_EMAIL` set to the real grievance officer (no `9059304940` fallback)
