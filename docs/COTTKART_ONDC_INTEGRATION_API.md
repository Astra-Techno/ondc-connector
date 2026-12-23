# CottKart ↔ ONDC Connector API, version 2

For the developers of the CottKart site. It describes what the connector sends and accepts today, and replaces version 1 completely.

**How it works.** ONDC is a shopping network: buyer apps sell, seller apps deliver. The connector is the seller app for CottKart's vendors. It speaks ONDC to the buyer apps and the API below to you.

- **A calls** (connector → CottKart): read vendors, products and stock.
- **B calls** (connector → CottKart): quotes, orders, cancels, returns, complaints, settlements.
- **W webhooks** (CottKart → connector): you report every change.

You decide prices, stock, delivery, refunds and vendor payouts. The buyer app collects the buyer's money. The connector never pays anyone.

| Term | Meaning |
|---|---|
| base URL | Where your API lives, e.g. `https://www.cottkart.com/api/ondc/v1`. All A and B paths start there |
| tenant key | Name of your account in the connector, e.g. `cottkart` |
| API key, secret | Agreed once, not by e-mail. One secret signs both directions |
| `ondc_order_id` | The buyer app's order id, text |
| on hold | The stock is reserved; the vendor can't see the order yet |
| RTO | Return to origin: the parcel goes back to the seller because it could not be delivered |

---

## 1. Rules for every call

**Format.** JSON in UTF-8. Money is in rupees, as a number with at most 2 decimals (`249.5`). Your ids may be numbers or text in your answers. The connector always sends them as text, so compare them as text.

**Times are unix seconds** (`1797400800`), in both directions. The connector also accepts ISO text with a time zone. Two fields are plain dates, `YYYY-MM-DD`: `fssai_valid_to` and `holidays`.

**Booleans** are `true` and `false`. `1` and `0` also work in vendor and product data, but not in `serviceable`, `accepted` and `matched`.

### 1.1 Headers of A and B calls

| Header | Content |
|---|---|
| `Content-Type` | `application/json` |
| `X-API-Key` | your API key |
| `X-Request-Id` | a UUID, new for every attempt, for your logs. **Not** an idempotency key |
| `X-Timestamp` | unix seconds when the call was made |
| `X-Signature` | HMAC-SHA256 as 64 hex characters, **without** a prefix |

The signed text has four parts joined by dots:

```
<X-Timestamp>.<METHOD>.<path with query string>.<raw body>
```

- The path is the whole one, with `/api/ondc/v1`, exactly as received. Don't decode it or sort the query.
- A GET has no body, so its text ends with a dot.
- Use the raw bytes of the body, before the JSON is parsed.

**Worked examples.** The secret is `example-secret`, the time `1797400800`.

```
GET text:   1797400800.GET./api/ondc/v1/vendors?updated_since=1797397200&page=1&per_page=200.
signature:  fc2645c3c4bbc456388e4f1839f8076b9c1d1905ddff56b110c6f327844d704f

POST text:  1797400800.POST./api/ondc/v1/orders/5001/release.{"ondc_order_id":"O-1001"}
signature:  d0e132f41675c43bde9ac75a9260d4f30dcffdf6b6f53e2c147cc95bc862d6e3
```

```php
$time = $_SERVER['HTTP_X_TIMESTAMP'] ?? '';
$text = $time . '.' . $_SERVER['REQUEST_METHOD'] . '.' . $_SERVER['REQUEST_URI'] . '.' . file_get_contents('php://input');
$ok = hash_equals(hash_hmac('sha256', $text, $secret), $_SERVER['HTTP_X_SIGNATURE'] ?? '')
   && abs(time() - (int) $time) <= 300;
```

Refuse a wrong key, a wrong signature or an old timestamp with 401.

### 1.2 Errors

Use a fitting HTTP status and this body:

```json
{ "error": { "code": "OUT_OF_STOCK", "message": "Only 2 left", "details": {} } }
```

| Your code | In | What the connector does |
|---|---|---|
| `OUT_OF_STOCK` | B1 | tells the buyer app 40002, quantity not available |
| `NOT_FOUND` | B1 | 30004, item not found |
| `NOT_SERVICEABLE` | B1 | 30009, no delivery there |
| `NOT_FOUND` | A2, A4 | suspends the vendor, removes the product |
| any other code, no such body, or no answer | B1 to B5, while a buyer app waits | 31001, internal error. The buyer app may try again |
| any | A lists | the run fails and starts again later from the same point |
| any | queued B calls | see §1.3 |

A business "no" is not an error. Answer it with status 200 and the field named in the call: `serviceable: false`, `status: "rejected"`, `accepted: false`.

### 1.3 Time limits and repeats

| Calls | Limit | Repeats |
|---|---|---|
| A | 30 s | 3 tries in all on a 5xx or no answer, after 1 s and 2 s. None on a 4xx |
| B while a buyer app waits: B1, B2, B4, B5 by the buyer, B3 for a status question | 5 s | none; the buyer app may ask again |
| B from the queue: B2a, B5 by the system, B6, B7, B8, B9 | 5 s | 10 tries in about 13 hours: after 30 s, 1, 2, 5, 10, 30 min, 1, 4 and 8 h |

In the queue a **4xx means "no" and ends the tries at once** (only 429 is tried again). So use 4xx only when a repeat can't help, and 5xx for everything temporary.

Aim for under 2 s on B calls. After 5 s the buyer sees a failure, even if you finish later.

### 1.4 Idempotency

Every B call can arrive twice, for example when your answer got lost. A repeat must not do the work again, and must give **the same answer as the first time**.

| Call | Key |
|---|---|
| B2 | `ondc_order_id` |
| B2a, full B5 | the order in the path; a step that is done answers "done" again |
| B5 for a part | the order + `ondc_cancel_id` |
| B6 | the order + `ondc_return_id` (a return id is only unique within its order) |
| B7 | `ondc_issue_id` |
| B8 | the complaint + `ondc_action_id` |
| B9 | `ondc_order_id` + `recon_id` |

---

## 2. A calls: vendors, products, stock

### 2.1 Lists (A1, A3, A6)

Query: `page` (from 1), `per_page` (200) and, on incremental runs, `updated_since`: rows whose `updated_at` is at or after it.

```json
{ "data": [], "page": 1, "total": 650 }
```

- `data` is required. `total` is the number of rows over **all** pages of this query.
- The connector reads pages until it has `total` different ids. Without `total` it reads until an empty page.
- Sort by something that doesn't change, such as the id. The run fails when a page only repeats earlier rows, or when fewer rows come than `total`.
- A full run **switches off everything you leave out**. If the list is empty or has no `total`, it switches nothing off and fails instead.
- A failed run starts again from the same `updated_since`, so nothing is lost.
- `updated_at` must move on **every** change, stock included. Older data never overwrites newer.

| Job | Incremental | Full |
|---|---|---|
| A1 vendors | every 30 min | the first run, and daily at 02:00 |
| A3 products | at :05 and :35 | the first run, and daily at 02:00, together with A7 |
| A6 stock | every 15 min | the first run |

### A1 `GET /vendors`

Full runs add `ondc_opt_in=1`: return only vendors that take part. Incremental runs send no filter, so **a vendor that opts out must be in that list**, with `ondc_opt_in: false`.

We also ask for `?page=1&per_page=1`, at most once a minute, to see whether you are up.

```json
{ "data": [ {
  "id": 12, "store_name": "Green Farm", "status": "active",
  "kyc_status": "verified", "pan_verified": true, "bank_verified": true, "gstin": "33ABCDE1234F1Z5",
  "ondc_opt_in": true, "ondc_terms_accepted_at": 1796083200,
  "fssai_number": "10020042000001", "fssai_valid_to": "2028-03-31", "fssai_doc_verified": true,
  "address": { "line1": "1 Test Street", "line2": "", "locality": "T Nagar", "city": "Chennai", "state": "Tamil Nadu", "pincode": "600017" },
  "gps": { "lat": 13.0418, "lng": 80.2341 },
  "phone": "9000000001", "email": "store@example.com",
  "support": { "name": "Support", "phone": "9000000002", "email": "support@example.com" },
  "store_hours": [ { "day": "mon", "open": "09:00", "close": "21:00" } ],
  "holidays": [ "2027-01-26" ],
  "serviceability": { "type": "pincode", "radius_km": null, "pincodes": [ "600001", "600017" ] },
  "prep_time_minutes": 60, "logo_url": "https://img.example/store.png", "updated_at": 1797400000
} ], "page": 1, "total": 56 }
```

"Needed" means: without it the vendor and all its products stay off ONDC.

| Field | Needed | Meaning |
|---|---|---|
| `id` | yes | your vendor id |
| `store_name` | yes | name shown to buyers |
| `status` | yes | only `active` sells. `pending` waits; every other word suspends |
| `kyc_status` | yes | must be `verified` |
| `pan_verified`, `bank_verified`, `fssai_doc_verified` | yes | must be true |
| `gstin` | yes | **the GST number itself**, 15 characters, not true/false. The PAN is read from it |
| `ondc_opt_in`, `ondc_terms_accepted_at` | yes | the vendor agreed, and when. A vendor that never opted in is not stored |
| `fssai_number`, `fssai_valid_to` | yes | 14 digits, not expired |
| `address` | yes | `line1`, `city`, `state` and a 6-digit `pincode`. `line2` and `locality` are optional |
| `gps` | yes | a place in India |
| `phone`, `email` | no | shop contact. If empty, the `support` ones are used |
| `support` | yes | `phone` and `email` for buyers; `name` is optional |
| `store_hours` | yes | one entry per opening time. `day`: `mon` to `sun`, or 1 to 7 with Monday = 1. Times `HH:MM`, 24 hours, `close` after `open`. A shop that closes after midnight can't be listed: let it close at 23:59 |
| `holidays` | no | days the shop is closed |
| `serviceability` | yes | where the vendor delivers: `{"type":"pan_india"}` for all of India, `{"type":"radius","radius_km":10}`, or `{"type":"pincode","pincodes":["600001"]}` |
| `prep_time_minutes` | yes | 0 to 1440, time to pack. Added to your delivery time in B1 |
| `logo_url` | no | https |
| `updated_at` | yes | last change |

A search in one city finds a vendor by its pincode: 6… Chennai, 56 to 58… Bengaluru, 4… Mumbai, 11… Delhi, 70… Kolkata, 50… Hyderabad, 38… Ahmedabad. Vendors elsewhere are found only by searches over all cities.

### A2 `GET /vendors/{id}`

One vendor object as in A1, **not** inside `data`. Called after W4, and when a product names a vendor we don't know. A 404 with `NOT_FOUND` suspends the vendor.

### A3 `GET /products`

Full runs: all products that are not deleted. Incremental runs add `include_deleted=1`: then deleted products must be in the list too, with `deleted_at`.

```json
{ "data": [ {
  "id": 812, "vendor_id": 12, "name": "Forest Honey", "short_desc": "Raw honey", "long_desc": "Raw forest honey in a glass jar",
  "category_id": 7, "ondc_category": "Foodgrains", "brand": "Green Farm", "hsn_code": "0409", "gst_rate": 5,
  "price": 250, "mrp": 299, "sale_price": null, "sale_from": null, "sale_to": null,
  "stock": 14, "net_quantity": { "value": 500, "unit": "gram" },
  "images": [ "https://img.example/honey.webp" ],
  "is_veg": true, "is_returnable": true, "return_window_days": 7, "is_cancellable": true, "cod_available": true, "time_to_ship_minutes": 1440,
  "food": { "manufacturer_name": "Green Foods", "manufacturer_address": "2 Test Road, Chennai 600001", "country_of_origin": "IND",
    "ingredients": "Honey", "nutritional_info": "Energy(KCal)-(per 100g) 304", "additives_info": "None", "shelf_life": "12 months", "best_before": null },
  "variants": [ { "id": 3301, "sku": "HON-500", "attributes": { "weight": "500 g" }, "price": 250, "mrp": 299, "stock": 14, "weight_grams": 500, "images": [] } ],
  "status": "active", "approval_status": "approved", "deleted_at": null, "updated_at": 1797400000
} ], "page": 1, "total": 650 }
```

| Field | Needed | Meaning |
|---|---|---|
| `id`, `vendor_id`, `name` | yes | |
| `short_desc`, `long_desc` | no | the name is used if empty |
| `category_id` | yes | must be in A7 with the domain `RET10` |
| `ondc_category` | yes | ONDC's name, e.g. `Foodgrains` |
| `brand` | no | |
| `hsn_code` | yes | 4 to 8 digits |
| `gst_rate` | yes | percent, above 0. 12 and 28 are refused, they ended in September 2025 |
| `price` | yes | what the buyer pays, GST included |
| `mrp` | yes | not below `price` |
| `sale_price`, `sale_from`, `sale_to` | no | the price between these times. Not used for variants: put the current price in the variant |
| `stock` | yes | pieces that can be sold. Below 0 counts as 0 |
| `net_quantity` | yes | `value` and `unit`: g, kg, ml, l, piece, unit, dozen or tonne, in the usual spellings. "jar" or "pack" doesn't work |
| `images` | yes | https links, the main one first |
| `is_veg` | yes | |
| `is_returnable`, `return_window_days` | yes | the days are needed when it is returnable |
| `is_cancellable`, `cod_available` | yes | missing means no |
| `time_to_ship_minutes` | yes | from order to handover |
| `food.country_of_origin` | yes | `IND`, `India` or another 3-letter code |
| `food.manufacturer_name`, `manufacturer_address`, `ingredients`, `nutritional_info`, and `shelf_life` or `best_before` | yes, except for "Fruits and Vegetables" | what the law wants on the pack |
| `food.additives_info` | no | |
| `variants` | no | see below |
| `status`, `approval_status` | yes | sells only when `active` and `approved` |
| `deleted_at` | yes | null, or when it was deleted |
| `updated_at` | yes | last change |

**Variants.** Each one is its own item on ONDC. Its `id` must be unique over all products. `price`, `mrp` and `stock` are its own. Give its size as "500 g" in `attributes.weight` or `attributes.volume`; that wins over `net_quantity`. A variant you leave out is switched off.

Products that miss something are stored but not offered. The connector's dashboard shows why.

### A4 `GET /products/{id}`

One product object, **not** inside `data`. Called after a W2 that has only an id. A 404 with `NOT_FOUND` removes the product.

### A5 `GET /products/{id}/readiness`

Reserved. The connector doesn't call it today, so you don't have to build it.

### A6 `GET /stock`

```json
{ "data": [
  { "product_id": 812, "variant_id": null, "stock": 14, "updated_at": 1797400000 },
  { "product_id": 812, "variant_id": 3301, "stock": 14, "updated_at": 1797400000 }
], "page": 1, "total": 2 }
```

One row per product and one per variant. `stock` must be a number. Rows we don't know are skipped.

### A7 `GET /categories/ondc-map`

```json
{ "data": [ { "category_id": 7, "path": "Food > Honey", "ondc_domain": "RET10", "ondc_category": "Foodgrains" } ] }
```

No pages, always the whole list. A category that is missing is switched off. Its products leave ONDC when they are checked again. An empty list is an error and changes nothing.

---

## 3. B calls: orders

```
buyer app /select, /init → B1   quote (twice; nothing is reserved)
buyer app /confirm       → B2   order on hold, stock reserved
buyer app accepts        → B2a  release, now the vendor sees it
you                      → W5 and W7 status, W12 invoice
```

### B1 `POST /quote`

Price, stock and delivery for a cart of one vendor. Reserve nothing.

```json
{ "ondc_transaction_id": "T-77", "vendor_id": "12",
  "items": [ { "product_id": "812", "variant_id": "3301", "qty": 2 } ],
  "delivery": { "pincode": "600001", "gps": "13.0827,80.2707" },
  "payment_type": "prepaid" }
```

`variant_id` is null for a product without variants. `pincode` and `gps` can be null. `payment_type` is `prepaid` or `cod`.

```json
{ "quote_id": "Q-9001", "serviceable": true, "eta_minutes": 2880, "valid_until": 1797401700,
  "items": [ { "product_id": 812, "variant_id": 3301, "available_qty": 2, "unit_price": 250 } ],
  "delivery_charge": 40, "delivery_tax": 0, "packing_charge": 10, "convenience_fee": 0, "total": 550 }
```

| Field | Required | Meaning |
|---|---|---|
| `serviceable` | yes | with `false`, nothing else is needed |
| `eta_minutes` | yes | above 0, from handover to delivery. The vendor's `prep_time_minutes` is added |
| `items[].available_qty` | yes | for **every** item asked: how many you can sell |
| `items[].unit_price` | yes | for one piece, GST included |
| `delivery_charge`, `delivery_tax`, `packing_charge`, `convenience_fee` | yes | 0 is fine, missing is not |
| `total` | yes | exactly the sum of `unit_price × qty` and the four charges. One paisa off and the quote fails |
| `valid_until` | yes | end of the quote |
| `quote_id` | yes | comes back in B2 |

Other fields, such as `mrp`, `tax_rate` and `tax_amount`, are ignored. GST is inside the price and is not added.

| Your answer | The buyer app gets |
|---|---|
| `serviceable: false` | 30009 |
| `available_qty` below `qty` | 40002 with the items that are short |
| another unit price or total at /init than at /select | 40008, quote changed. Keep prices and charges stable within a transaction |
| breaks a rule of the table above | 31001 |

### B2 `POST /orders`

Reserve the stock and keep the order **on hold**: don't show it to the vendor yet. The buyer app waits for your answer.

```json
{ "ondc_order_id": "O-1001", "ondc_transaction_id": "T-77", "bap_id": "buyer-app.example.com", "quote_id": "Q-9001", "vendor_id": "12",
  "items": [ { "product_id": "812", "variant_id": "3301", "qty": 2 } ], "quote_total": 550,
  "billing": { "name": "Test Buyer", "phone": "9000000003", "email": "buyer@example.com",
    "address": { "name": "Flat 1", "locality": "Egmore", "city": "Chennai", "state": "Tamil Nadu", "country": "IND", "area_code": "600001" } },
  "shipping": { "name": "Test Buyer", "phone": "9000000003", "email": "buyer@example.com",
    "address": { "name": "Flat 1", "locality": "Egmore", "city": "Chennai", "state": "Tamil Nadu", "country": "IND", "area_code": "600001" },
    "pincode": "600001", "gps": "13.0827,80.2707" },
  "payment": { "type": "prepaid", "status": "PAID", "amount": 550, "bap_txn_id": "PAY-5", "collected_by": "BAP" },
  "fees": { "finder_fee_pct": 3, "finder_fee_amount": 16.5 }, "created_at": 1797400800 }
```

| Field | Meaning |
|---|---|
| `ondc_order_id` | **the key**: the same id again is the same order |
| `ondc_transaction_id`, `bap_id` | the buyer app's session, and which buyer app it is |
| `quote_total`, `payment.amount` | what the buyer pays in all |
| `billing`, `shipping.address` | as the buyer app sent them; parts can be missing |
| `payment.collected_by` | always `BAP`: the buyer app has the money and settles later (B9). For `cod`, agree with us before go-live who hands over the cash |
| `fees` | what the buyer app keeps |

```json
{ "cottkart_order_id": "5001", "order_number": "CK-5001", "status": "on_hold", "hold_expires_at": 1797402600 }
```

| Your answer | What happens |
|---|---|
| `status` `on_hold` or `confirmed`, with `cottkart_order_id` | accepted |
| `status: "rejected"` with `reject_reason`, e.g. `OUT_OF_STOCK` | refused at the buyer app (31002) and closed |
| an error, or no answer in 5 s | 31001. The buyer app sends /confirm again, and you get the same B2 again |

- **Keep the hold for 30 minutes or more.** We offer the confirmation for 10 minutes.
- **A hold must end by itself** at `hold_expires_at`. If your answer got lost and the buyer app never repeats, nobody tells you to free the stock.

### B2a `POST /orders/{cottkart_order_id}/release`

The buyer app accepted: show the order to the vendor.

```json
{ "ondc_order_id": "O-1001" }
```

Answer `{ "status": "confirmed" }`, or a later status if it is further already. Two answers are special:

- `cancelled`: the hold was gone. We cancel at the buyer app with code 998.
- `on_hold`: counts as "not done", so we ask again.

After the hold has expired we don't repeat. If the release fails for good, we cancel with 998 and you get a B5.

### B3 `GET /orders/{cottkart_order_id}`

The safety net for lost webhooks. Called when a buyer app asks for the status and our data is older than 10 minutes, every hour for open orders that were silent for 2 hours, and to find a missing invoice.

```json
{ "status": "confirmed",
  "shipment": { "status": "in_transit", "awb": "AWB123", "tracking_url": "https://track.example/AWB123" },
  "invoice_url": "https://www.cottkart.com/invoices/5001.pdf", "cancel": null, "updated_at": 1797405000 }
```

- `status` is required, a word of §5. `shipment` is null before there is one.
- Order or shipment, the one that is further counts.
- For a cancelled order: `"cancel": { "by": "buyer", "reason_code": "001" }`. `by` is `buyer`, `vendor`, `admin` or `system`; reasons as in W6.

### B4 `GET /orders/{cottkart_order_id}/tracking`

Called when the buyer app asks where the parcel is.

```json
{ "tracking_url": "https://track.example/AWB123", "gps": { "lat": 13.05, "lng": 80.25 }, "updated_at": 1797405000 }
```

`gps` (also `"13.05,80.25"`) and `updated_at` are optional. Before there is a link, answer **200 with `"tracking_url": null`**: the buyer app then hears "no tracking" (40005). A 404 would be an internal error (31001).

### B5 `POST /orders/{cottkart_order_id}/cancel`

The whole order, or with `items` only those pieces:

```json
{ "ondc_cancel_reason_code": "001", "requested_by": "buyer" }
```
```json
{ "ondc_cancel_reason_code": "001", "requested_by": "buyer", "ondc_cancel_id": "C-1",
  "items": [ { "product_id": "812", "variant_id": "3301", "qty": 1 } ] }
```

`ondc_cancel_id` tells a repeat from a second cancel. Send it back in W6.

```json
{ "accepted": true, "refund_amount": 550 }
```
```json
{ "accepted": false, "reason": "ALREADY_SHIPPED" }
```

`accepted` must be `true` again for something that is cancelled already. `refund_amount` is for your own records: we work out the new total from the quote.

| `requested_by` | When | If you don't accept |
|---|---|---|
| `buyer` | the buyer app waits. A whole order until pickup, a part until packing starts | 50001, the order stays as it is |
| `system` | code 998: the order was never confirmed. Any other code: the buyer app refused a part cancel, so the whole order ends | it is only written to our log |

### B6 `POST /orders/{cottkart_order_id}/returns`

The buyer wants to send something back. We have checked that it is delivered, returnable, in time and not too many. One call per item.

```json
{ "ondc_return_id": "R-1", "items": [ { "product_id": "812", "variant_id": "3301", "qty": 1, "reason_code": "003", "images": [ "https://img.example/broken.jpg" ] } ] }
```

`reason_code` is ONDC's 3-digit return reason. Answer:

```json
{ "return_request_id": "881", "status": "pending" }
```

`return_request_id` is required. Then report each step with W8. With status 409 or 422 you refuse, and the buyer is told the return was rejected.

### B7 `POST /complaints`

```json
{ "ondc_issue_id": "I-1", "ondc_order_id": "O-1001", "cottkart_order_id": "5001",
  "category": "ITEM", "sub_category": "ITM02", "description": "Jar is broken\nThe lid was open", "images": [ "https://img.example/jar.jpg" ],
  "complainant": { "name": "Test Buyer", "phone": "9000000003", "email": "buyer@example.com" },
  "expected_response_by": 1797408000, "expected_resolution_by": 1797487200 }
```

Answer `{ "complaint_id": "C-31" }`; it is required. The last two fields are the time limits: 2 hours for a first W9, 24 hours for a solution. The category codes are ONDC's. The complainant and the texts can be incomplete.

### B8 `POST /complaints/{complaint_id}/messages`

What the buyer did or said next.

```json
{ "action": "RESOLUTION_ACCEPTED", "ondc_action_id": "A-5", "message": "RESOLUTION_ACCEPTED REFUND 250.00", "images": [] }
```

| `action` | Meaning | What you do |
|---|---|---|
| `INFO_PROVIDED` | the answer to your question | go on |
| `RESOLUTION_ACCEPTED` | the buyer chose a solution; `message` names it and its amount | carry it out |
| `RESOLUTION_REJECTED` | none of them is good | offer something else (W9) |
| `ESCALATED` | the grievance officer must look at it | answer with W9 |
| `CLOSED` | finished | close it |

`message` is for people; let your code act on `action`. Any 2xx answer is fine.

### B9 `POST /settlements`

What a buyer app says it pays for an order. One call per order.

```json
{ "ondc_order_id": "O-1001", "recon_id": "RC-1", "bap_amount": 533.5, "finder_fee": 16.5,
  "withholding": null, "tds": 0.55, "tcs": 2.75, "settlement_ref": "UTR99", "settlement_date": 1797500000 }
```

Null means the buyer app did not say. Answer:

```json
{ "matched": true, "cottkart_amount": 533.5 }
```

Both are required. `cottkart_amount` is what **you** expect for this order. `matched` is your decision, and we pass it on to the buyer app. We work out the difference ourselves. Other fields are ignored.

---

## 4. Webhooks: CottKart → connector

```
POST https://<connector>/webhooks/cottkart
```

| Header | Content |
|---|---|
| `Content-Type` | `application/json` |
| `X-Tenant-Key` | your tenant key |
| `X-CottKart-Timestamp` | unix seconds **when you send it**, at most 300 s off |
| `X-CottKart-Signature` | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>`, with the same secret |

Two differences from the A and B calls: this signature **has** the `sha256=` prefix, and its text has no method or path. With the secret `example-secret`:

```
text:    1797400800.{"event_id":"evt_1","event":"stock.changed","occurred_at":1797400800,"entity_updated_at":1797400798,"data":{"product_id":812,"variant_id":3301,"stock":14}}
header:  X-CottKart-Signature: sha256=943321b1bb8688b6e9efd3674962f67d540dfb4754a75f2832db2d96a9231869
```

### 4.1 Body

| Field | Required | Meaning |
|---|---|---|
| `event_id` | yes | text, up to 100 characters, unique per event. **The same id on every resend** |
| `event` | yes | a name from §4.4 |
| `data` | yes | an object |
| `entity_updated_at` | yes | when the thing itself changed. It decides the order of events. Missing or in the future counts as now |
| `occurred_at` | yes | when the event was made. Used if `entity_updated_at` is missing |

At most 1 MB. Ids in `data` may be numbers or text.

### 4.2 Answers

| Status | Meaning | What you do |
|---|---|---|
| 200 `{"received":true}` | stored | done |
| 200 `{"duplicate":true}` | we had it already | done |
| 400 | `event_id`, `event` or `data` is wrong | fix it, don't resend |
| 401 | unknown tenant key, wrong signature or old timestamp | check the settings and your clock |
| 413 | too large | don't resend |
| 429 | more than 3,000 in a minute | resend later |
| 5xx, or no answer in 10 s | not stored | resend |

Write events to a table in the same database transaction as the change, and send them from there. Resend for at least 24 hours, with growing pauses. **Make a new timestamp and signature for each resend**; `event_id` and body stay the same.

200 means "stored", not "worked". An event with a mistake in it, such as an unknown status, appears in the connector's dashboard and raises an alert.

### 4.3 Order of events

We usually handle an event within 5 seconds. Events of one thing are handled one after the other, sorted by `entity_updated_at`. All order, shipment, invoice and refund events of an order belong together through `cottkart_order_id`, so **put it in every one of them**.

Late stock, product and vendor events are skipped. An event that can't be handled yet, for example because we don't know the order, is tried again after 1, 5, 15, 60 and 360 minutes. Later events of the same thing wait for it.

### 4.4 Events

Each example is the `data` object.

**W1 `stock.changed`**: on every stock change, also through orders on your own site.

```json
{ "product_id": 812, "variant_id": 3301, "stock": 14 }
```

`stock` is the new number, not the difference. Leave out `variant_id` for a product without variants.

**W2 `product.updated`**: a product is new, changed, approved, rejected or paused. Send the whole A3 object, or only the id and we fetch it (A4).

```json
{ "product_id": 812 }
```

**W3 `product.deleted`**

```json
{ "product_id": 812 }
```

**W4 `vendor.updated`**: any change of a vendor, also opt-in, KYC, hours and holidays. We fetch the rest (A2).

```json
{ "vendor_id": 12 }
```

**W5 `order.status_changed`**

```json
{ "cottkart_order_id": "5001", "ondc_order_id": "O-1001", "status": "ready_to_ship", "reason": null }
```

The words are in §5. `cancelled` is ignored here: send W6. `failed` is refused: a failed delivery is a W7.

**W6 `order.cancelled`**: every cancel, whole or part, whoever asked, also after a B5.

```json
{ "cottkart_order_id": "5001", "ondc_order_id": "O-1001", "cancelled_by": "vendor", "reason": "out_of_stock" }
```
```json
{ "cottkart_order_id": "5001", "ondc_order_id": "O-1001", "cancelled_by": "buyer", "reason": "001", "ondc_cancel_id": "C-1",
  "items": [ { "product_id": 812, "variant_id": 3301, "qty": 1 } ] }
```

| Field | Required | Meaning |
|---|---|---|
| `cancelled_by` | yes | `buyer`, `vendor`, `admin` or `system` |
| `reason` | yes | `out_of_stock`, `item_unavailable` and `stock_unavailable` become ONDC code 002, `hold_expired` becomes 998. Any other word is sent as 002. For a part cancel by the buyer: the code from B5 |
| `items` | for a part | `qty` is the number of pieces cancelled. Possible until packing starts. All pieces = the whole order |
| `ondc_cancel_id` | for a part by the buyer | the id from B5 |

A cancel after pickup becomes an RTO. A delivered order can't be cancelled; that is a return.

**W7 `shipment.event`**

```json
{ "cottkart_order_id": "5001", "ondc_order_id": "O-1001", "status": "picked_up", "awb": "AWB123", "tracking_url": "https://track.example/AWB123" }
```

- `status`: `pending` or `created` (with an `awb`: a courier is assigned), `picked_up`, `in_transit`, `out_for_delivery`, `delivery_failed`, `delivered`, `returned`, `rto_delivered`, `rto_disposed`.
- **An RTO needs two events.** First `returned`, when the parcel turns around. Then `rto_delivered` when the seller has it, or `rto_disposed` when it was destroyed. Without the second one the order never ends.
- `tracking_url`: http(s), up to 500 characters.
- `cancelled` is ignored, because you may book another courier.
- The courier's name, event time, position and shipment id are not used.

**W8 `return.status_changed`**

```json
{ "return_request_id": "881", "ondc_return_id": "R-1", "ondc_order_id": "O-1001", "status": "picked_up", "refund_amount": 250, "reason": null }
```

| `status` | The buyer is told |
|---|---|
| `vendor_approved`, `admin_approved` | approved |
| `vendor_rejected`, `admin_rejected` | rejected |
| `picked_up` | picked up, with the refund |
| `refund_processed` after a pickup | the goods are back |
| `refund_processed` without a pickup | refunded, the buyer keeps the goods |

**`refund_amount` is required from `picked_up` on**, or at `refund_processed` when there is no pickup. It must be above 0 and not more than those pieces cost. The buyer app pays it out, so a later change is ignored.

**W9 `complaint.updated`**

```json
{ "complaint_id": "C-31", "ondc_issue_id": "I-1", "status": "processing" }
```
```json
{ "complaint_id": "C-31", "ondc_issue_id": "I-1", "status": "need_more_info", "info_request": "Please send a photo of the lid" }
```
```json
{ "complaint_id": "C-31", "ondc_issue_id": "I-1", "status": "resolution_proposed", "message": "Sorry for the broken jar",
  "options": [ { "code": "REFUND", "amount": 250, "reason_code": "002" }, { "code": "NO-ACTION" } ] }
```
```json
{ "complaint_id": "C-31", "ondc_issue_id": "I-1", "status": "resolved", "message": "Refund agreed",
  "resolution": { "code": "REFUND", "amount": 250, "reason_code": "002" } }
```

- Send `processing` within 2 hours.
- `code` is `REFUND`, with an `amount` above 0 and not above what is left of the item after earlier returns and refunds, or `NO-ACTION`. Nothing else is supported.
- `reason_code` is optional: ONDC's code for why you refund.
- `resolved` is final. Another solution afterwards is refused, unless the buyer escalates.
- Some buyer apps use an older protocol without a choice. There, one option counts as the decision, and several are put to the buyer as a question.

**W10 `refund.processed`**: a refund on your side is done.

```json
{ "cottkart_order_id": "5001", "ondc_order_id": "O-1001", "amount": 250, "utr": "UTR123", "reason": "broken",
  "complaint_id": "C-31", "ondc_issue_id": "I-1", "return_request_id": null }
```

- `amount` is required, above 0. The same order, `utr` and `amount` again is the same refund.
- `complaint_id`, `ondc_issue_id` and `return_request_id` are optional. Send the one the refund is for. Without them, a refund of exactly the amount agreed in a complaint counts for that complaint, so two refunds of the same amount can be mixed up.
- If you name a complaint, first send its W9 `resolved` with the `REFUND`.

**W11 `settlement.paid`**: you paid vendors for ONDC orders.

```json
{ "payout_id": "P-55", "orders": [ { "ondc_order_id": "O-1001", "amount": 500 } ], "utr": "UTR200", "paid_at": 1798000000 }
```

`payout_id` and `orders` are required. An order belongs to one payout: a second `payout_id` for it is refused.

**W12 `invoice.ready`**

```json
{ "cottkart_order_id": "5001", "invoice_url": "https://www.cottkart.com/invoices/5001.pdf" }
```

http(s), up to 500 characters, readable without a login and hard to guess. **Send it before the pickup.** The buyer app hears of the pickup, and of everything after it, only when we have the invoice.

---

## 5. Status words

Capitals, spaces and hyphens don't matter. An order only moves forward; an older status is ignored.

| Your word | The buyer app sees |
|---|---|
| `on_hold` | nothing yet |
| `confirmed`, `payment_confirmed`, `processing`, `awaiting_fulfillment_assignment` | Accepted |
| `ready_to_ship`, `packed` | Packed |
| `agent_assigned` | Agent-assigned |
| `picked_up`, `shipped` | Order-picked-up |
| `in_transit` | In-transit |
| `out_for_delivery` | Out-for-delivery |
| `delivery_failed`, for a shipment also `failed` | Delivery-failed; the courier may try again |
| `delivered` | Order-delivered |
| `cancelled`, `vendor_rejected` | Cancelled |
| `returned`, `rto_initiated` | RTO-Initiated |
| `rto_delivered`, `rto_disposed` | RTO-Delivered, RTO-Disposed |

---

## 6. Checklist for testing your side

**Access**
- [ ] The two examples of §1.1 and the one of §4 give the same signatures in your code
- [ ] A wrong key, a wrong signature and a timestamp of 10 minutes ago give 401
- [ ] A call with a query string passes the signature check

**Lists**
- [ ] A1 and A3 give exactly `total` different ids over all pages
- [ ] `updated_since` returns a product of which only the stock changed
- [ ] A vendor that opts out is in the next incremental A1, with `ondc_opt_in: false`
- [ ] A deleted product is in A3 with `include_deleted=1`, and not without it
- [ ] `gstin` is the number, and times are unix seconds
- [ ] A2 and A4 answer an unknown id with 404 and `NOT_FOUND`

**Orders**
- [ ] B1: `total` is right to the paisa with two items and all four charges
- [ ] B1 twice in a row gives the same prices and charges
- [ ] B1 for a place you don't deliver to gives status 200 and `serviceable: false`
- [ ] B2 twice with one `ondc_order_id`, also at the same moment: one order, stock taken once, the same answer
- [ ] Two B2 for the last piece: one `on_hold`, one `rejected`
- [ ] The vendor sees nothing before B2a. A hold that is never released frees its stock by itself
- [ ] B2a twice: the second one answers `confirmed` too
- [ ] B5 after pickup gives `accepted: false`. A B5 sent twice gives `accepted: true` twice
- [ ] B5 for a part, sent twice with one `ondc_cancel_id`, takes the pieces off once
- [ ] B4 before the parcel is booked gives 200 and `tracking_url: null`
- [ ] B6, B7, B8 and B9 sent twice create one entry each
- [ ] All B calls answer within 2 seconds while the site is busy

**Webhooks**
- [ ] With the connector off, events wait and arrive later, with a new timestamp and the same `event_id`
- [ ] A sale on your own site sends W1
- [ ] An order goes `ready_to_ship`, `picked_up`, `delivered`, and W12 is sent before the pickup
- [ ] A failed delivery sends `delivery_failed`, then `returned`, then `rto_delivered`
- [ ] A vendor's cancel sends W6, not only W5. A part B5 comes back as W6 with its `ondc_cancel_id`
- [ ] A return sends `vendor_approved`, `picked_up` with `refund_amount`, then `refund_processed`
- [ ] A complaint gets `processing` within 2 hours
- [ ] After all tests, the connector's list of failed events is empty
