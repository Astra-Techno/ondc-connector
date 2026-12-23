# ONDC Connector: developer guide

The connector is the ONDC seller app for CottKart, a shop with many vendors. Buyer apps talk ONDC to it; it talks to CottKart over the API in [docs/COTTKART_ONDC_INTEGRATION_API.md](docs/COTTKART_ONDC_INTEGRATION_API.md).

Stack: Node.js + Express, MySQL 8, Vue 3 dashboard (`dashboard/`), pm2, nginx. No queue server: waiting work is kept in MySQL tables.

| Read | For |
|---|---|
| [docs/DEPLOY.md](docs/DEPLOY.md) | going live, first sync, going back, load numbers |
| [.env.production.example](.env.production.example) | every setting the code reads |
| [docs/CONNECTOR_TASK_PLAN.md](docs/CONNECTOR_TASK_PLAN.md) | why it is built this way |
| `docs/ONDC_CONTRACT.md` | ONDC's rules. 1 MB: search in it |

## The rule that matters most

ONDC's QA approved the messages of the certification flows (tag `ondc-qa-approved-2026-12`). **They must stay the same, message for message.** The replay below checks that.

So there are two paths. `isCertificationContext` (`src/services/ondc/workflowPolicy.js`) picks by buyer app:

- **Certification** (`ONDC_CERT_BAP_IDS`, and no real buyer app): simulated answers from `src/controllers/ondc.controller.js`.
- **Live** (everyone else): real data from CottKart, in `src/services/ondc/live*.js`. A missing value is an error, never a sample value.

## Where things are

| Path | What |
|---|---|
| `server.js` | routes, `/on_subscribe`, `/health`, start |
| `src/controllers/ondc.controller.js` | all ONDC actions, and the message builders both paths share |
| `src/services/ondc/liveHandlers.js` | live confirm, status, cancel, track, support |
| `src/services/ondc/liveQuote.js`, `liveOrder.js` | quote; order from hold to release |
| `src/services/ondc/orderEvents.js` | **the place where a live order changes**; it stores the change and the message the buyer app gets |
| `src/services/ondc/statusMap.js` | the only order statuses, and which step may follow which |
| `src/services/ondc/liveReturns.js`, `livePartCancel.js`, `liveIgm.js`, `recon.js` | returns, part cancels, complaints, settlement messages |
| `src/services/ondc/liveCatalog.js`, `catalogValidator.js` | what is offered, and why not |
| `src/services/cottkart/client.js` | signed calls to CottKart (A and B) |
| `src/services/cottkart/inbox.js`, `handlers/` | CottKart's webhooks (W): stored first, handled later |
| `src/services/cottkart/outbox.js` | calls to CottKart that must arrive, with retries |
| `src/services/cottkart/catalogStore.js` | the only writer of synced vendors, products and stock |
| `src/jobs/` | schedules; `index.js` lists them all |
| `database/migrations/` | the database. Add a file with the next number; never change one that ran |
| `database/manual/` | scripts a person runs, see DEPLOY.md |

## Run it locally

```bash
npm install && (cd dashboard && npm install)
cp .env.production.example .env          # then set DB_*, NODE_ENV=development (APP_ENC_KEY and ADMIN_TOKEN: table app_config)
node -r dotenv/config server.js          # http://localhost:4000, makes the tables itself
cd dashboard && npm run dev              # http://localhost:3000
```

Create the empty database first. Register a tenant with `POST /api/v1/tenant/register` and the header `x-admin-token`; the answer has the API key for the dashboard.

## Test

```bash
export TEST_DB_NAME=ondc_test DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=root
npm test                                                  # the test database is emptied; its name must have "test" in it
node scripts/replay-workbench-flows.js . after.json       # plays the certification flows
node scripts/replay-workbench-flows.js --compare before.json after.json   # must say 0 differences
node scripts/load-check.js                                # speed, and no lost webhooks
```

Make `before.json` with the same script before your change. Tests use a fake CottKart (`tests/fixtures/fakeCottkart.js`) and never the network.

## Rules for changes

- Change an order's status only through `moveOrder` or `changeOrder` in `orderEvents.js`, which use `updateOrderStatus()`.
- Save before you answer. If saving fails, refuse (NACK), so the other side sends it again.
- Every webhook, call and job can arrive twice. Handle the second one without harm.
- Money is counted in paise (`src/utils/money.js`).
- Every query names the `tenant_id`.
- Log ids, never buyer data, keys or message bodies.
- A new CottKart event: one `onEvent(...)` in `src/services/cottkart/handlers/`. A new call that must arrive: `registerOutbox` and `enqueue`.
