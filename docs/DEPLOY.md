# Deploying the ONDC connector

Server: nginx → pm2 (`ondc-connector`, port 4000) → MySQL. The code is in `/var/www/ondc-connector`.

## 1. Before the first start of this version

1. **Back up** the database and `.env`, and keep both off the server:
   ```bash
   mysqldump --single-transaction ondc_connector_db | gzip > ~/ondc-$(date +%F-%H%M).sql.gz
   cp .env ~/env-$(date +%F-%H%M)
   ```
2. **Delete the crawler searches** with `database/manual/delete_crawler_searches.sql`. Repeat until it says 0 rows. Migration 001 then builds its index much faster.
3. **Complete `.env`** from `.env.production.example`. Lines marked `[live]` and `[security]` are needed before the first real order:
   - New: `ONDC_CITY_CODE`, `SUPPORT_*`, `INFO_*`.
   - `APP_ENC_KEY`, `ADMIN_TOKEN`, `GRO_PHONE`, `GRO_EMAIL`, `ALERT_WEBHOOK_URL` and `ONDC_SIGNATURE_MODE` are in the table `app_config`: see section 2.
   - No longer read: `REDIS_*`, `JWT_SECRET`, `CLOUDKART_*`, `CASHFREE_*`.
4. **New ONDC keys.** The keys that stood in `.env.production.example` are in the git history and must not be used any more. Make new ones, register them at ONDC, then change them in **both** places: `.env` and the tenant's row in `tenant_ondc_config` (`signing_private_key` and its neighbours). With the old key in one of them, buyer apps refuse our signatures.
5. **Update nginx by hand**: `deploy.sh` doesn't copy `nginx.conf`. The new file passes on `/webhooks/cottkart`, `/info`, `/recon`, `/catalog_rejection`, `/on_info` and `/on_recon`. Without it CottKart's webhooks end at the dashboard page and are lost. Check with `nginx -t`.
   `/debug`, `/trigger` and `/health/analytics` are left out on purpose. Call them on the server, at `http://127.0.0.1:4000`, with the header `x-admin-token`.
   Set `ONDC_ANALYTICS_URL` to the production address too: without it the logs go to ONDC's pre-production service.
6. **Check for double settlements.** This must give 0 rows, or migration 006 fails and the server doesn't start:
   ```sql
   SELECT tenant_id, ondc_order_id, COUNT(*) FROM settlements GROUP BY 1, 2 HAVING COUNT(*) > 1;
   ```
7. **Tell owners of tenant webhooks** (table `webhooks`): the header `X-Webhook-Secret` is gone. They now get `X-Timestamp` and `X-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>` with their secret. They must switch at the same moment.

## 2. Deploy

```bash
cd /var/www/ondc-connector && bash deploy.sh
pm2 logs ondc-connector --lines 50
curl -s http://127.0.0.1:4000/health
```

Migrations (`database/migrations/*.sql`) run by themselves at each start, once each. A second process waits for the first. If one fails, the server stops and pm2 starts it again and again: look in the log for `migration <name>`.

**Settings in the database.** The first start makes the table `app_config` and fills in `APP_ENC_KEY` and `ADMIN_TOKEN` with random values. Read the admin token once:

```sql
SELECT config_value FROM app_config WHERE config_key = 'ADMIN_TOKEN';
```

With it, fill in the others on the dashboard: **Settings → App Settings**. They are in use at once. SQL works too, but then restart, because the table is read at each start:

```sql
UPDATE app_config SET config_value = '<phone>' WHERE config_key = 'GRO_PHONE';
UPDATE app_config SET config_value = '<email>' WHERE config_key = 'GRO_EMAIL';
UPDATE app_config SET config_value = '<address>' WHERE config_key = 'ALERT_WEBHOOK_URL';  -- optional
UPDATE app_config SET config_value = 'log' WHERE config_key = 'ONDC_SIGNATURE_MODE';      -- empty = log
```

- A filled-in row wins over `.env`. An empty row counts as not set.
- **Never change `APP_ENC_KEY`** once CottKart's settings are stored: they could not be read any more.
- `APP_ENC_KEY` is in the same database as what it encrypts, so anyone with a database backup can read CottKart's key and secret. Protect backups like passwords. To separate them, put the key in `.env` and empty the row.

## 3. Connect CottKart

```bash
read -rs COTTKART_API_KEY; read -rs COTTKART_SECRET; export COTTKART_API_KEY COTTKART_SECRET
export COTTKART_BASE_URL=https://www.cottkart.com/api/ondc/v1
export SETTLEMENT_BANK_JSON='{"beneficiary_name":"","account_no":"","ifsc":"","bank_name":"","branch_name":""}'
node -r dotenv/config scripts/set-cottkart-config.js <tenant slug>
```

The tenant needs an active row in `tenant_ondc_config`. Fill in all five bank fields: buyer apps pay to this account, and without it /init is refused. The values are stored encrypted. The tenant slug is also the `X-Tenant-Key` of CottKart's webhooks; CottKart 2.1 sends it as `X-Client-Code` (its `ondc_client_code` setting, by default the first part of its host name: `cottkart`), so the slug must match. The base URL ends in `/api/ondc/v1`. A store speaks CottKart API 2.1 (`tenant_ondc_config.cottkart_contract`, the default); `2` is only for the test fake.

**First sync.** The first run of each job is a full one: vendors within 30 minutes, then products, then stock. To start now, use the sync button on the dashboard's CottKart page. Then check:

```sql
SELECT sync_type, status, records_synced, records_failed, error_message, metadata FROM sync_logs ORDER BY id DESC LIMIT 10;
SELECT validation_status, COUNT(*) FROM vendors  WHERE external_updated_at IS NOT NULL GROUP BY 1;
SELECT validation_status, COUNT(*) FROM products WHERE external_updated_at IS NOT NULL GROUP BY 1;
SELECT business_name, validation_errors FROM vendors WHERE validation_status = 'excluded';
```

- `metadata.mode` is `full` and `status` is `success`.
- The counts match CottKart's.
- `excluded` items stay off ONDC; `validation_errors` says why.
- `/health` shows `cottkart: ok` and both backlogs near 0.

**Going live.** Every store starts off for ONDC (`tenants.ondc_live = 0`): it syncs with CottKart and gets webhooks, but live buyer apps don't see its products and new orders are refused. Certification runs are not affected. When the checks above and the CottKart tests pass, switch the store on in the dashboard: Settings → App Settings → Live on ONDC.

## 4. Afterwards

1. Set `ONDC_SIGNATURE_MODE` to `enforce` in `app_config` and restart, **before the first real order**. With `log`, anyone can send requests in the name of a buyer app. Use `log` first, for the certification run and a few days of searches, until the log has no false alarms. `ONDC_GATEWAY_ID` (optional) also checks the gateway's signature on /search.
2. When logins with API keys work, run `database/manual/clear_plain_api_keys.sql`. From then on the old code can't log anyone in.
3. Run `database/manual/drop_vendor_bank_columns.sql` after one more backup. CottKart pays the vendors, so we must not keep their bank details.
4. A nightly sync that would take more than 30% of the vendors or products (and more than 10) off sale stops with an error. If that many really left, set `ALLOW_MASS_REMOVAL=true`, restart, use the sync button, and take it out again.
5. Watch the dashboard's CottKart page: failed events and failed calls wait there for a person, who can retry them.

## 5. Going back

The version ONDC's QA approved has the tag `ondc-qa-approved-2026-12`.

```bash
git checkout ondc-qa-approved-2026-12 && npm install --production && pm2 restart ondc-connector
(cd dashboard && npm install && npm run build)
git checkout main   # later, to come forward again; then npm install, build and restart
```

- The old code has not been tested on the migrated database. The safe way is to restore the backup from step 1 as well. That loses every order since, so export them first.
- The old code needs the old `.env` lines. After step 4.2 it needs the backup in any case.
- With open live orders, rather fix forward: the old code doesn't know CottKart's orders.

## 6. More than one server process

pm2 runs one (`instances: 1`), and that is enough for today's load (§8). Jobs, webhooks and orders are safe with several, because each is claimed in the database. These things are kept per process:

- certification orders and complaints: run certification with one process
- rate limits: they apply per process
- which alerts were sent: you get an alert once per process

## 7. What is kept, and for how long

| What | Kept |
|---|---|
| `ondc_transactions` (all ONDC messages, with buyer data) | 90 days, cleaned at 03:00 |
| `ondc_quotes` | 7 days |
| app log, message trace, subscribe log in `logs/` | 14, 7 and 30 days |
| `logs/workbench.log` and pm2's logs | **for ever**: set up `logrotate` or `pm2 install pm2-logrotate` |

## 8. Load

`scripts/load-check.js` measures with CottKart's real size (56 vendors, 650 products) and fails if an event is lost or handled twice. It empties its database, so it only runs when the name has "test" in it:

```bash
TEST_DB_NAME=ondc_test_load DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root node scripts/load-check.js | tail -10
```

Measured on a Windows development laptop, with CottKart and the buyer app faked on the same machine, so network time is not in it:

| What | Result (3 runs) |
|---|---|
| First full sync | vendors 0.2 s, products 2.5 s |
| Live catalog for one /search over all cities: 56 on_search messages built, signed, logged and sent | 0.6 s |
| Size of one on_search (one vendor) | 21 to 69 KB; all together 2.4 MB |
| 1,000 stock webhooks + 100 repeats, 50 at once: received | 1.7 to 1.9 s; slowest single answer 0.18 s |
| The same 1,000: applied | 6.4 to 6.7 s after the first one was sent |
| Lost or handled twice | 0; all 100 repeats recognised |

Half of the products have 3 variants, so this is 1,300 items. The time until applied includes up to 5 seconds of waiting for the next round of the job.
