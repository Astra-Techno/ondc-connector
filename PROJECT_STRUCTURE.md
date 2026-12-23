# ONDC Connector — Project Structure

> Vue 3 + Tailwind CSS dashboard (frontend) + Node.js/Express middleware (backend)
> Connects CottKart (multi-vendor e-commerce) to ONDC network

## Directory Tree

```
ondc-connector/
├── server.js                        # Express server entry (500 lines)
├── package.json                     # Backend dependencies
├── .env                             # Environment config
├── nginx.conf                       # Nginx reverse proxy
├── ecosystem.config.js              # PM2 config
├── deploy.sh                        # Deployment script
│
├── dashboard/                       # Vue 3 Frontend (Vite)
│   ├── vite.config.js               # Vite + proxy config
│   ├── .env.development             # VITE_API_URL (must be empty for proxy)
│   ├── .env.production
│   └── src/
│       ├── main.js                  # App entry
│       ├── App.vue                  # Root component
│       ├── router/index.js          # Vue Router (18 routes)
│       ├── stores/
│       │   ├── auth.js              # Pinia: API key + tenant state
│       │   └── toast.js             # Toast notifications
│       ├── utils/api.js             # Axios instance + interceptors
│       ├── components/
│       │   ├── AppLayout.vue        # Sidebar + main layout
│       │   └── ToastNotification.vue
│       └── views/
│           ├── Login.vue            # Glassy login page
│           ├── Dashboard.vue        # Stats cards
│           ├── Vendors.vue          # Vendor list
│           ├── VendorDetail.vue     # Vendor detail/edit
│           ├── Products.vue         # Product catalog
│           ├── Orders.vue           # Order list
│           ├── OrderDetail.vue      # Order detail
│           ├── Settlements.vue      # Settlement records
│           ├── IGM.vue              # Issues & Grievances
│           ├── IGMDemo.vue          # IGM Workflow Logs (live timeline)
│           ├── Transactions.vue     # ONDC transaction log
│           ├── SyncLogs.vue         # Job logs
│           ├── Webhooks.vue         # Webhook config
│           ├── Settings.vue         # App settings
│           └── Admin.vue            # Admin panel
│
├── src/                             # Backend
│   ├── config/
│   │   ├── database.js              # MySQL pool (mysql2/promise)
│   │   └── migrations.js            # Runs database/migrations at start
│   │
│   ├── controllers/
│   │   ├── ondc.controller.js       # ALL ONDC flows (3900+ lines)
│   │   ├── order.controller.js      # Order persistence
│   │   ├── catalog.controller.js    # Catalog sync
│   │   ├── vendor.controller.js     # Vendor CRUD
│   │   ├── tenant.controller.js     # Multi-tenant setup
│   │   ├── dashboard.controller.js  # Stats, transactions, IGM flows
│   │   ├── settlement.controller.js # Settlement records
│   │   ├── igm.controller.js        # IGM CRUD
│   │   ├── logistics.controller.js  # LSP relay (14KB)
│   │   └── webhook.controller.js    # Webhook dispatch
│   │
│   ├── routes/
│   │   ├── tenant.routes.js         # POST /register, GET /info
│   │   ├── vendor.routes.js         # Vendor sync/CRUD
│   │   ├── catalog.routes.js        # Catalog + inventory sync
│   │   ├── order.routes.js          # Order retrieval
│   │   ├── dashboard.routes.js      # Stats + transactions + IGM flows
│   │   ├── settlement.routes.js     # Settlement history
│   │   ├── igm.routes.js            # Issues endpoints
│   │   └── webhook.routes.js        # Webhook management
│   │
│   ├── services/
│   │   ├── ondc/
│   │   │   ├── order.service.js     # buildQuote, sendCallback, getTenantByBppId
│   │   │   ├── logPublisher.service.js  # Network Observability push
│   │   │   ├── igm2Workflow.js      # IGM 2.0 state machine
│   │   │   ├── igmOrderUpdate.js    # IGM refund logic
│   │   │   └── workflowPolicy.js    # Flow classification
│   │   ├── cottkart/
│   │   │   ├── client.js            # Signed calls to CottKart
│   │   │   ├── inbox.js, handlers/  # Webhooks from CottKart
│   │   │   ├── outbox.js            # Calls that must arrive, with retries
│   │   │   └── catalogStore.js      # Stores vendors, products, stock
│   │   ├── settlement.service.js    # Expected amounts (CottKart pays the vendors)
│   │   └── logistics/
│   │       └── lsp.service.js       # LSP integration (stub)
│   │
│   ├── jobs/
│   │   ├── index.js                 # startAllJobs()
│   │   ├── catalogSync.job.js       # Every 30 min
│   │   ├── vendorSync.job.js        # Every 30 min
│   │   ├── inventorySync.job.js     # Every 15 min
│   │   └── openOrderSweep.job.js    # Hourly
│   │
│   ├── middleware/
│   │   └── tenant.js                # X-API-Key auth + tenant resolution
│   │
│   └── utils/
│       ├── logger.js                # Winston daily-rotate
│       ├── crypto.js                # Ed25519 signing, BLAKE-512
│       ├── ondcErrors.js            # ONDC error codes
│       └── response.js             # ACK/NACK builders
│
├── database/
│   ├── migrations/                  # Run at start, once each
│   └── manual/                      # Run by a person, see docs/DEPLOY.md
│
└── logs/                            # Daily rotated logs
```

## Architecture Overview

```
   ONDC Gateway / BAP
         │
    ┌────▼────┐
    │ server.js│ ← Port 4000
    │ Express  │
    └────┬────┘
         │
    ┌────▼──────────────┐
    │ ondc.controller.js │ ← All ONDC action handlers
    │ (3900+ lines)      │
    └────┬──────────────┘
         │
    ┌────▼────────────────┐
    │ services/            │
    │ ├─ ondc/             │ ← Quote, callbacks, IGM state machine
    │ ├─ cottkart/         │ ← CottKart API integration
    │ └─ logistics/        │ ← LSP relay (future)
    └────┬────────────────┘
         │
    ┌────▼────┐
    │  MySQL  │
    └─────────┘

    Dashboard (Vue 3) ← Port 3000
         │
    ┌────▼──────────┐
    │ /api/v1/*      │ ← Vite proxy → localhost:4000
    │ X-API-Key auth │
    └───────────────┘
```

## Key Patterns

| Pattern | Detail |
|---------|--------|
| **API envelope** | `{ success, message, data: {...} }` — frontend unwraps `.data.data` |
| **Auth** | API key in localStorage → `X-API-Key` header → `resolveTenant` middleware |
| **ONDC routes** | Root-level (`/search`, `/confirm`) — no `/api` prefix |
| **Dashboard routes** | `/api/v1/dashboard/*` — protected by tenant middleware |
| **In-memory caches** | `confirmedOrderCache`, `issueCache`, `cancelledOrders` in ondc.controller.js |
| **Background jobs** | node-cron: vendors and catalog (30m), inventory (15m), open orders (hourly), settlements (daily) |
| **Logging** | Winston daily-rotate + workbench.log for ONDC exchanges |

## Ports

| Service | Port | Notes |
|---------|------|-------|
| Backend (Express) | 4000 | ONDC callbacks + API |
| Frontend (Vite dev) | 3000 | Proxy `/api` → 4000 |
| Production | 80/443 | Nginx → PM2 (4000) |
| MySQL | 3306 | |
