<script setup>
import { ref, onMounted, computed } from 'vue'
import { get, post, put, del } from '@/utils/api'
import { useToast } from '@/stores/toast'
import {
  Download, RefreshCw, AlertCircle, CreditCard, CheckCircle, Clock, XCircle,
  Database, Trash2, ChevronRight, X, FileText, AlertTriangle, Search,
  Play, RotateCcw, Ban, Eye, MessageSquare, ArrowLeftRight, Shield,
  Loader2,
} from 'lucide-vue-next'

const toast   = useToast()
const loading = ref(true)
const error   = ref(null)
const stats   = ref(null)
const settlements = ref([])
const total   = ref(0)
const page    = ref(1)
const filters = ref({ status: '', vendor_id: '', from: '', to: '' })
const processing = ref(null)
const seeding = ref(false)
const tab     = ref('list') // 'list' | 'vendor' | 'recon' | 'audit'

// Detail drawer
const detail       = ref(null)
const detailOpen   = ref(false)
const detailLoading = ref(false)

// Reconciliation
const reconList    = ref([])
const reconLoading = ref(false)
const reconFilter  = ref('')

// Investigation dialog
const investigateTarget = ref(null)
const investigateAction = ref('investigate')
const investigateNotes  = ref('')
const investigating     = ref(false)

// Audit log
const auditLog     = ref([])
const auditLoading = ref(false)

// ─── Status styling ──────────────────────────────────────────────────
const statusClass = {
  pending:    'bg-yellow-100 text-yellow-700',
  processing: 'bg-blue-100 text-blue-700',
  completed:  'bg-green-100 text-green-700',
  failed:     'bg-red-100 text-red-700',
}

const reconStatusClass = {
  matched:         'bg-green-100 text-green-700',
  pending:         'bg-gray-100 text-gray-600',
  underpaid:       'bg-red-100 text-red-700',
  overpaid:        'bg-orange-100 text-orange-700',
  missing:         'bg-red-100 text-red-700',
  refund_adjusted: 'bg-purple-100 text-purple-700',
}

const investigationClass = {
  none:          'bg-gray-100 text-gray-500',
  investigating: 'bg-yellow-100 text-yellow-700',
  resolved:      'bg-green-100 text-green-700',
  reopened:      'bg-orange-100 text-orange-700',
}

// ─── Computed ────────────────────────────────────────────────────────
const isAllDemo = computed(() => stats.value && stats.value.demo_count > 0 && stats.value.total_count === stats.value.demo_count)
const hasDemo   = computed(() => stats.value && stats.value.demo_count > 0)

const vendorSummary = computed(() => {
  const map = {}
  for (const s of settlements.value) {
    const name = s.vendor_name || 'Unknown Vendor'
    if (!map[name]) map[name] = { vendor_name: name, total_amount: 0, total_commission: 0, total_net: 0, count: 0, pending: 0, completed: 0 }
    map[name].total_amount += toPaise(s.amount)
    map[name].total_commission += toPaise(s.commission)
    map[name].total_net += toPaise(s.net_amount)
    map[name].count++
    if (s.status === 'pending') map[name].pending++
    if (s.status === 'completed') map[name].completed++
  }
  return Object.values(map).map(v => ({ ...v, total_amount: v.total_amount / 100, total_commission: v.total_commission / 100, total_net: v.total_net / 100 }))
})

const filteredRecon = computed(() => {
  if (!reconFilter.value) return reconList.value
  return reconList.value.filter(r => r.recon_status === reconFilter.value)
})

// ─── Formatting ──────────────────────────────────────────────────────
const toPaise = v => Math.round(Number(v || 0) * 100)
function fmtCurrency(v) {
  if (v === null) return '—' // not known yet
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v || 0)
}
function fmtDate(d) {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}
function fmtDateTime(d) {
  if (!d) return '—'
  return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
function isDemoRecord(s) { return s?.ondc_order_id?.startsWith('DEMO-') }

// ─── API calls ───────────────────────────────────────────────────────
async function fetchStats() {
  const { data } = await get('/settlements/stats')
  if (data) stats.value = data
}

async function fetchSettlements() {
  loading.value = true; error.value = null
  const params = { page: page.value, per_page: 50, ...filters.value }
  Object.keys(params).forEach(k => !params[k] && delete params[k])
  const { data, error: err } = await get('/settlements', params)
  if (err) error.value = err
  else { settlements.value = data.settlements || []; total.value = data.total || 0 }
  loading.value = false
}

async function openDetail(s) {
  detailOpen.value = true; detailLoading.value = true; detail.value = null
  const { data } = await get(`/settlements/${s.id}`)
  detail.value = data; detailLoading.value = false
}

async function fetchRecon() {
  reconLoading.value = true
  const { data } = await get('/settlements/reconciliation')
  reconList.value = data || []; reconLoading.value = false
}

async function fetchAuditLog() {
  auditLoading.value = true
  const { data } = await get('/settlements/audit-log', { limit: 200 })
  auditLog.value = data || []; auditLoading.value = false
}

// ─── Actions ─────────────────────────────────────────────────────────
async function handleSimulatePayout(id) {
  if (!confirm('This will simulate a payout for this DEMO settlement. No real money will be transferred. Continue?')) return
  processing.value = id
  const { data, error: err } = await post(`/settlements/${id}/simulate-payout`)
  if (err) toast.error(err)
  else { toast.success(`Simulated payout complete — ${data.utr}`); await refresh() }
  processing.value = null
  if (detailOpen.value && detail.value?.id === id) openDetail({ id })
}

async function handleSimulateFailure(id) {
  if (!confirm('Simulate a payout failure for this DEMO settlement?')) return
  processing.value = id
  const { error: err } = await post(`/settlements/${id}/simulate-failure`)
  if (err) toast.error(err)
  else { toast.success('Simulated failure recorded'); await refresh() }
  processing.value = null
  if (detailOpen.value && detail.value?.id === id) openDetail({ id })
}

async function handleSimulateRetry(id) {
  processing.value = id
  const { error: err } = await post(`/settlements/${id}/simulate-retry`)
  if (err) toast.error(err)
  else { toast.success('Settlement reset for retry'); await refresh() }
  processing.value = null
  if (detailOpen.value && detail.value?.id === id) openDetail({ id })
}

async function seedDemo() {
  if (!confirm('Insert demo settlement data with reconciliation scenarios?')) return
  seeding.value = true
  const { data, error: err } = await post('/settlements/demo/seed')
  if (err) toast.error(err)
  else { toast.success(`${data.count} demo settlements seeded`); await refresh() }
  seeding.value = false
}

async function cleanDemo() {
  if (!confirm('Remove all DEMO- prefixed settlements, reconciliation, and audit logs?')) return
  const { data, error: err } = await del('/settlements/demo/clean')
  if (err) toast.error(err)
  else { toast.success(`${data.removed} demo settlements removed`); await refresh() }
}

async function downloadReport() {
  const params = new URLSearchParams()
  if (filters.value.from) params.set('from', filters.value.from)
  if (filters.value.to) params.set('to', filters.value.to)
  const apiKey = localStorage.getItem('ondc_api_key')
  fetch(`/api/v1/settlements/report?${params}`, { headers: { 'X-API-Key': apiKey } })
    .then(r => r.blob()).then(blob => {
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = 'settlements.csv'; document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url)
    })
}

function openInvestigation(r) {
  investigateTarget.value = r; investigateAction.value = 'investigate'; investigateNotes.value = ''
}

async function submitInvestigation() {
  if (!investigateTarget.value) return
  investigating.value = true
  const { error: err } = await put(`/settlements/reconciliation/${investigateTarget.value.id}`, {
    action: investigateAction.value, notes: investigateNotes.value,
  })
  if (err) toast.error(err)
  else { toast.success(`Action '${investigateAction.value}' recorded`); await fetchRecon(); investigateTarget.value = null }
  investigating.value = false
}

async function refresh() {
  await Promise.all([fetchStats(), fetchSettlements(), fetchRecon(), fetchAuditLog()])
}

function applyFilters() { page.value = 1; fetchSettlements() }

function switchTab(t) {
  tab.value = t
  if (t === 'recon' && !reconList.value.length) fetchRecon()
  if (t === 'audit' && !auditLog.value.length) fetchAuditLog()
}

onMounted(async () => {
  await Promise.all([fetchStats(), fetchSettlements()])
})
</script>

<template>
  <div class="p-6 space-y-5">
    <!-- DEMO MODE BANNER -->
    <div v-if="hasDemo" class="flex items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
      <AlertTriangle class="h-5 w-5 text-amber-600 shrink-0" />
      <div>
        <p class="text-sm font-semibold text-amber-800">DEMO MODE — Simulated transactions</p>
        <p class="text-xs text-amber-600">No real payouts or settlements are performed. All demo records are prefixed with DEMO-.</p>
      </div>
    </div>

    <!-- Header -->
    <div class="flex items-center justify-between">
      <h1 class="text-xl font-bold text-gray-900">Settlements</h1>
      <div class="flex gap-2 flex-wrap">
        <button @click="seedDemo" :disabled="seeding" class="flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700 hover:bg-blue-100 disabled:opacity-50">
          <Database class="h-3.5 w-3.5" /> {{ seeding ? 'Seeding…' : 'Seed Demo' }}
        </button>
        <button @click="cleanDemo" class="flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600 hover:bg-red-100">
          <Trash2 class="h-3.5 w-3.5" /> Clean Demo
        </button>
        <button @click="downloadReport" class="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs text-gray-600 hover:bg-gray-50">
          <Download class="h-3.5 w-3.5" /> Export CSV
        </button>
        <button @click="refresh" :disabled="loading" class="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50">
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loading }" /> Refresh
        </button>
      </div>
    </div>

    <!-- Stats cards (Phase 7) -->
    <div v-if="stats" class="grid grid-cols-2 gap-3 lg:grid-cols-4 xl:grid-cols-7">
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-gray-500 mb-1"><CreditCard class="h-3.5 w-3.5" /><span class="text-xs">Total Obligations</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.total_obligations) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-yellow-600 mb-1"><Clock class="h-3.5 w-3.5" /><span class="text-xs">Pending</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.pending_amount) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-blue-600 mb-1"><Loader2 class="h-3.5 w-3.5" /><span class="text-xs">Processing</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.processing_amount) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-green-600 mb-1"><CheckCircle class="h-3.5 w-3.5" /><span class="text-xs">Completed</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.completed_amount) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-red-500 mb-1"><XCircle class="h-3.5 w-3.5" /><span class="text-xs">Failed</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.failed_amount) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-blue-600 mb-1"><CreditCard class="h-3.5 w-3.5" /><span class="text-xs">This Month</span></div>
        <p class="text-lg font-bold text-gray-900">{{ fmtCurrency(stats.this_month) }}</p>
      </div>
      <div class="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div class="flex items-center gap-1.5 text-orange-500 mb-1"><AlertTriangle class="h-3.5 w-3.5" /><span class="text-xs">Recon Mismatches</span></div>
        <p class="text-lg font-bold text-gray-900">{{ stats.recon_mismatches }}</p>
      </div>
    </div>
    <p v-if="hasDemo" class="text-[11px] text-amber-500 -mt-2 flex items-center gap-1"><Database class="h-3 w-3" /> Statistics include {{ stats?.demo_count }} demo record(s)</p>

    <!-- Tab switcher (Phase 4) -->
    <div class="flex gap-1 rounded-lg bg-gray-100 p-1 w-fit">
      <button v-for="t in [{id:'list',label:'Order-wise'},{id:'vendor',label:'Vendor-wise'},{id:'recon',label:'Reconciliation'},{id:'audit',label:'Audit Trail'}]" :key="t.id"
        @click="switchTab(t.id)" :class="['rounded-md px-4 py-1.5 text-sm font-medium transition', tab === t.id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700']">
        {{ t.label }}
      </button>
    </div>

    <!-- Filters -->
    <div v-if="tab === 'list' || tab === 'vendor'" class="flex flex-wrap gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
      <select v-model="filters.status" class="rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700">
        <option value="">All Status</option>
        <option value="pending">Pending</option>
        <option value="processing">Processing</option>
        <option value="completed">Completed</option>
        <option value="failed">Failed</option>
      </select>
      <input v-model="filters.from" type="date" class="rounded-lg border border-gray-200 px-3 py-2 text-sm" />
      <input v-model="filters.to" type="date" class="rounded-lg border border-gray-200 px-3 py-2 text-sm" />
      <button @click="applyFilters" class="rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700">Apply</button>
      <button @click="filters = { status: '', vendor_id: '', from: '', to: '' }; applyFilters()" class="rounded-lg border border-gray-200 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">Clear</button>
    </div>

    <div v-if="error" class="flex items-center gap-3 rounded-lg bg-red-50 p-4 text-red-700">
      <AlertCircle class="h-5 w-5 shrink-0" /> {{ error }}
    </div>

    <!-- ═══════ ORDER-WISE TABLE ═══════ -->
    <div v-if="tab === 'list'" class="rounded-xl bg-white shadow-sm ring-1 ring-gray-100 overflow-hidden">
      <div v-if="loading" class="space-y-3 p-4"><div v-for="i in 5" :key="i" class="h-10 animate-pulse rounded-lg bg-gray-100" /></div>
      <div v-else-if="!settlements.length" class="py-16 text-center text-sm text-gray-400">No settlements found</div>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-gray-50 text-xs text-gray-500">
            <tr>
              <th class="px-4 py-3 text-left font-medium">Order ID</th>
              <th class="px-4 py-3 text-left font-medium">Vendor</th>
              <th class="px-4 py-3 text-right font-medium">Amount</th>
              <th class="px-4 py-3 text-right font-medium">Commission</th>
              <th class="px-4 py-3 text-right font-medium">Net Payout</th>
              <th class="px-4 py-3 text-left font-medium">Status</th>
              <th class="px-4 py-3 text-left font-medium">Date</th>
              <th class="px-4 py-3 text-left font-medium">Action</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-50">
            <tr v-for="s in settlements" :key="s.id" class="hover:bg-gray-50/50 cursor-pointer" @click="openDetail(s)">
              <td class="px-4 py-3 font-mono text-xs text-gray-600">
                {{ s.ondc_order_id }}
                <span v-if="isDemoRecord(s)" class="ml-1 rounded bg-blue-100 px-1 text-[10px] font-semibold text-blue-600">DEMO</span>
              </td>
              <td class="px-4 py-3 text-gray-700">{{ s.vendor_name || '—' }}</td>
              <td class="px-4 py-3 text-right font-medium text-gray-900">{{ fmtCurrency(s.amount) }}</td>
              <td class="px-4 py-3 text-right text-gray-500">{{ fmtCurrency(s.commission) }}</td>
              <td class="px-4 py-3 text-right font-semibold text-green-700">{{ fmtCurrency(s.net_amount) }}</td>
              <td class="px-4 py-3"><span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', statusClass[s.status]]">{{ s.status }}</span></td>
              <td class="px-4 py-3 text-gray-500">{{ fmtDate(s.settlement_date || s.created_at) }}</td>
              <td class="px-4 py-3" @click.stop>
                <!-- Demo settlements: Simulate Payout -->
                <template v-if="isDemoRecord(s)">
                  <button v-if="s.status === 'pending'" @click="handleSimulatePayout(s.id)" :disabled="processing === s.id"
                    class="rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50">
                    <span class="flex items-center gap-1"><Play class="h-3 w-3" /> {{ processing === s.id ? 'Simulating…' : 'Simulate Payout' }}</span>
                  </button>
                  <button v-else-if="s.status === 'failed'" @click="handleSimulateRetry(s.id)" :disabled="processing === s.id"
                    class="rounded-lg bg-yellow-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-yellow-700 disabled:opacity-50">
                    <span class="flex items-center gap-1"><RotateCcw class="h-3 w-3" /> Retry</span>
                  </button>
                  <span v-else-if="s.utr_number" class="font-mono text-xs text-gray-500">{{ s.utr_number }}</span>
                </template>
                <!-- Real settlements -->
                <template v-else>
                  <span v-if="s.utr_number" class="font-mono text-xs text-gray-500">{{ s.utr_number }}</span>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="total > 50" class="flex items-center justify-between border-t border-gray-100 px-4 py-3 text-sm text-gray-500">
        <span>{{ total }} total</span>
        <div class="flex gap-2">
          <button @click="page--; fetchSettlements()" :disabled="page === 1" class="rounded border border-gray-200 px-3 py-1 hover:bg-gray-50 disabled:opacity-40">Prev</button>
          <span class="px-2 py-1">Page {{ page }}</span>
          <button @click="page++; fetchSettlements()" :disabled="page * 50 >= total" class="rounded border border-gray-200 px-3 py-1 hover:bg-gray-50 disabled:opacity-40">Next</button>
        </div>
      </div>
    </div>

    <!-- ═══════ VENDOR-WISE ═══════ -->
    <div v-if="tab === 'vendor'" class="rounded-xl bg-white shadow-sm ring-1 ring-gray-100 overflow-hidden">
      <div v-if="loading" class="space-y-3 p-4"><div v-for="i in 3" :key="i" class="h-10 animate-pulse rounded-lg bg-gray-100" /></div>
      <div v-else-if="!vendorSummary.length" class="py-16 text-center text-sm text-gray-400">No vendor data</div>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-gray-50 text-xs text-gray-500">
            <tr>
              <th class="px-4 py-3 text-left font-medium">Vendor</th>
              <th class="px-4 py-3 text-right font-medium">Orders</th>
              <th class="px-4 py-3 text-right font-medium">Total Amount</th>
              <th class="px-4 py-3 text-right font-medium">Commission</th>
              <th class="px-4 py-3 text-right font-medium">Net Payout</th>
              <th class="px-4 py-3 text-right font-medium">Pending</th>
              <th class="px-4 py-3 text-right font-medium">Completed</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-50">
            <tr v-for="v in vendorSummary" :key="v.vendor_name" class="hover:bg-gray-50/50">
              <td class="px-4 py-3 font-medium text-gray-900">{{ v.vendor_name }}</td>
              <td class="px-4 py-3 text-right text-gray-600">{{ v.count }}</td>
              <td class="px-4 py-3 text-right font-medium text-gray-900">{{ fmtCurrency(v.total_amount) }}</td>
              <td class="px-4 py-3 text-right text-gray-500">{{ fmtCurrency(v.total_commission) }}</td>
              <td class="px-4 py-3 text-right font-semibold text-green-700">{{ fmtCurrency(v.total_net) }}</td>
              <td class="px-4 py-3 text-right"><span class="rounded-full bg-yellow-100 px-2 py-0.5 text-xs text-yellow-700">{{ v.pending }}</span></td>
              <td class="px-4 py-3 text-right"><span class="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700">{{ v.completed }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- ═══════ RECONCILIATION TAB (Phase 4) ═══════ -->
    <div v-if="tab === 'recon'" class="space-y-4">
      <div class="flex gap-2 items-center">
        <select v-model="reconFilter" class="rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700">
          <option value="">All</option>
          <option value="matched">Matched</option>
          <option value="underpaid">Underpaid</option>
          <option value="overpaid">Overpaid</option>
          <option value="missing">Missing</option>
          <option value="refund_adjusted">Refund Adjusted</option>
          <option value="pending">Pending</option>
        </select>
        <button @click="fetchRecon" :disabled="reconLoading" class="rounded-lg border border-gray-200 px-3 py-2 text-xs text-gray-600 hover:bg-gray-50">
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': reconLoading }" />
        </button>
      </div>
      <div class="rounded-xl bg-white shadow-sm ring-1 ring-gray-100 overflow-hidden">
        <div v-if="reconLoading" class="space-y-3 p-4"><div v-for="i in 4" :key="i" class="h-10 animate-pulse rounded-lg bg-gray-100" /></div>
        <div v-else-if="!filteredRecon.length" class="py-16 text-center text-sm text-gray-400">No reconciliation data. Click "Seed Demo" to generate.</div>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-gray-50 text-xs text-gray-500">
              <tr>
                <th class="px-4 py-3 text-left font-medium">Order ID</th>
                <th class="px-4 py-3 text-left font-medium">Vendor</th>
                <th class="px-4 py-3 text-right font-medium">Expected</th>
                <th class="px-4 py-3 text-right font-medium">Received</th>
                <th class="px-4 py-3 text-right font-medium">Difference</th>
                <th class="px-4 py-3 text-left font-medium">Recon Status</th>
                <th class="px-4 py-3 text-left font-medium">Investigation</th>
                <th class="px-4 py-3 text-left font-medium">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-50">
              <tr v-for="r in filteredRecon" :key="r.id" class="hover:bg-gray-50/50">
                <td class="px-4 py-3 font-mono text-xs text-gray-600">
                  {{ r.ondc_order_id }}
                  <span v-if="r.is_demo" class="ml-1 rounded bg-blue-100 px-1 text-[10px] font-semibold text-blue-600">DEMO</span>
                </td>
                <td class="px-4 py-3 text-gray-700">{{ r.vendor_name || '—' }}</td>
                <td class="px-4 py-3 text-right font-medium text-gray-900">{{ fmtCurrency(r.expected_amount) }}</td>
                <td class="px-4 py-3 text-right font-medium" :class="r.expected_amount !== null && r.received_amount != r.expected_amount ? 'text-red-600' : 'text-green-600'">{{ fmtCurrency(r.received_amount) }}</td>
                <td class="px-4 py-3 text-right font-mono text-xs" :class="parseFloat(r.difference) < 0 ? 'text-red-600' : parseFloat(r.difference) > 0 ? 'text-orange-600' : 'text-green-600'">
                  {{ parseFloat(r.difference) > 0 ? '+' : '' }}{{ fmtCurrency(r.difference) }}
                </td>
                <td class="px-4 py-3"><span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', reconStatusClass[r.recon_status]]">{{ r.recon_status?.replace('_',' ') }}</span></td>
                <td class="px-4 py-3"><span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', investigationClass[r.investigation_status]]">{{ r.investigation_status }}</span></td>
                <td class="px-4 py-3">
                  <button v-if="(r.recon_status !== 'matched' && r.recon_status !== 'pending') || r.accord === 0" @click="openInvestigation(r)"
                    class="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50 flex items-center gap-1">
                    <Search class="h-3 w-3" /> Investigate
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ═══════ AUDIT TRAIL TAB (Phase 9) ═══════ -->
    <div v-if="tab === 'audit'" class="space-y-4">
      <button @click="fetchAuditLog" :disabled="auditLoading" class="rounded-lg border border-gray-200 px-3 py-2 text-xs text-gray-600 hover:bg-gray-50 flex items-center gap-1.5">
        <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': auditLoading }" /> Refresh
      </button>
      <div class="rounded-xl bg-white shadow-sm ring-1 ring-gray-100 overflow-hidden">
        <div v-if="auditLoading" class="space-y-3 p-4"><div v-for="i in 5" :key="i" class="h-10 animate-pulse rounded-lg bg-gray-100" /></div>
        <div v-else-if="!auditLog.length" class="py-16 text-center text-sm text-gray-400">No audit events</div>
        <div v-else class="divide-y divide-gray-50 max-h-[600px] overflow-y-auto">
          <div v-for="e in auditLog" :key="e.id" class="flex items-start gap-3 px-4 py-3 hover:bg-gray-50/50">
            <div class="mt-0.5 h-2 w-2 rounded-full shrink-0" :class="e.is_demo ? 'bg-blue-400' : 'bg-green-500'"></div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold text-gray-800">{{ e.event_type?.replace(/_/g, ' ') }}</span>
                <span v-if="e.is_demo" class="rounded bg-blue-100 px-1 text-[10px] font-semibold text-blue-600">DEMO</span>
                <span v-if="e.prev_status" class="text-[10px] text-gray-400">{{ e.prev_status }} → {{ e.new_status }}</span>
              </div>
              <p class="text-xs text-gray-500 mt-0.5">
                <span class="font-mono">{{ e.ondc_order_id }}</span>
                <span class="mx-1">·</span>
                <span>{{ e.operator }}</span>
                <span class="mx-1">·</span>
                <span>{{ fmtDateTime(e.created_at) }}</span>
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ═══════ DETAIL DRAWER (Phase 3) ═══════ -->
    <Teleport to="body">
      <Transition enter-active-class="transition duration-200" enter-from-class="opacity-0" leave-active-class="transition duration-200" leave-to-class="opacity-0">
        <div v-if="detailOpen" class="fixed inset-0 z-40 bg-black/30" @click="detailOpen = false" />
      </Transition>
      <Transition enter-active-class="transition duration-200 ease-out" enter-from-class="translate-x-full" leave-active-class="transition duration-200 ease-in" leave-to-class="translate-x-full">
        <div v-if="detailOpen" class="fixed inset-y-0 right-0 z-50 w-full max-w-lg bg-white shadow-xl overflow-y-auto">
          <div class="sticky top-0 z-10 flex items-center justify-between border-b bg-white px-6 py-4">
            <h2 class="font-semibold text-gray-900">Settlement Detail</h2>
            <button @click="detailOpen = false" class="rounded-lg p-1 hover:bg-gray-100"><X class="h-5 w-5 text-gray-500" /></button>
          </div>

          <div v-if="detailLoading" class="p-6 space-y-4"><div v-for="i in 6" :key="i" class="h-6 animate-pulse rounded bg-gray-100" /></div>
          <div v-else-if="detail" class="p-6 space-y-6">
            <!-- Demo indicator -->
            <div v-if="isDemoRecord(detail)" class="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700">
              <Database class="h-4 w-4" /> This is a simulated demo settlement
            </div>

            <!-- Summary -->
            <div class="grid grid-cols-2 gap-4">
              <div><p class="text-xs text-gray-500">ONDC Order ID</p><p class="font-mono text-sm text-gray-900">{{ detail.ondc_order_id }}</p></div>
              <div><p class="text-xs text-gray-500">Settlement ID</p><p class="font-mono text-sm text-gray-900">{{ detail.settlement_id || '—' }}</p></div>
              <div><p class="text-xs text-gray-500">Vendor</p><p class="text-sm text-gray-900">{{ detail.vendor_name || '—' }}</p></div>
              <div><p class="text-xs text-gray-500">Status</p><span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', statusClass[detail.status]]">{{ detail.status }}</span></div>
            </div>

            <!-- Financial breakdown -->
            <div class="rounded-lg bg-gray-50 p-4 space-y-2">
              <h3 class="text-xs font-semibold text-gray-700 uppercase tracking-wide">Financial Breakdown</h3>
              <div class="flex justify-between text-sm"><span class="text-gray-500">Order Amount</span><span class="font-medium">{{ fmtCurrency(detail.amount) }}</span></div>
              <div v-if="parseFloat(detail.refund_amount)" class="flex justify-between text-sm"><span class="text-gray-500">Refunded (already taken off)</span><span>{{ fmtCurrency(detail.refund_amount) }}</span></div>
              <div class="flex justify-between text-sm"><span class="text-gray-500">Commission (Finder Fee)</span><span class="text-red-600">-{{ fmtCurrency(detail.commission) }}</span></div>
              <div class="border-t border-gray-200 pt-2 flex justify-between text-sm font-semibold"><span>Net Seller Payable</span><span class="text-green-700">{{ fmtCurrency(detail.net_amount) }}</span></div>
              <div v-if="parseFloat(detail.adjustment_amount)" class="flex justify-between text-sm"><span class="text-gray-500">Adjustment after payout</span><span class="text-red-600">{{ fmtCurrency(detail.adjustment_amount) }}</span></div>
              <div v-if="detail.paid_amount !== null" class="flex justify-between text-sm"><span class="text-gray-500">Paid by CottKart</span><span>{{ fmtCurrency(detail.paid_amount) }}</span></div>
              <div v-for="f in detail.refunds" :key="f.id" class="flex justify-between text-xs text-gray-500"><span>Refund: {{ f.reason || '—' }} <span class="font-mono">{{ f.utr }}</span></span><span>{{ fmtCurrency(f.amount) }}</span></div>
            </div>

            <!-- Settlement info -->
            <div class="grid grid-cols-2 gap-4">
              <div><p class="text-xs text-gray-500">Settlement Date</p><p class="text-sm">{{ fmtDate(detail.settlement_date) }}</p></div>
              <div><p class="text-xs text-gray-500">Payout Reference</p><p class="font-mono text-sm">{{ detail.utr_number || '—' }}</p></div>
              <div><p class="text-xs text-gray-500">Currency</p><p class="text-sm">{{ detail.currency }}</p></div>
              <div><p class="text-xs text-gray-500">Payment Collector</p><p class="text-sm">Buyer App (BAP)</p></div>
            </div>

            <!-- Reconciliation -->
            <div v-if="detail.reconciliation" class="rounded-lg border p-4 space-y-2" :class="detail.reconciliation.recon_status === 'matched' ? 'border-green-200 bg-green-50' : 'border-orange-200 bg-orange-50'">
              <h3 class="text-xs font-semibold uppercase tracking-wide" :class="detail.reconciliation.recon_status === 'matched' ? 'text-green-700' : 'text-orange-700'">Reconciliation</h3>
              <div class="flex justify-between text-sm"><span class="text-gray-600">Expected</span><span>{{ fmtCurrency(detail.reconciliation.expected_amount) }}</span></div>
              <div class="flex justify-between text-sm"><span class="text-gray-600">Received</span><span>{{ fmtCurrency(detail.reconciliation.received_amount) }}</span></div>
              <div class="flex justify-between text-sm font-medium"><span>Difference</span><span :class="parseFloat(detail.reconciliation.difference) === 0 ? 'text-green-600' : 'text-red-600'">{{ fmtCurrency(detail.reconciliation.difference) }}</span></div>
              <span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', reconStatusClass[detail.reconciliation.recon_status]]">{{ detail.reconciliation.recon_status?.replace('_',' ') }}</span>
              <p v-if="detail.reconciliation.investigation_notes" class="text-xs text-gray-500 whitespace-pre-wrap mt-2">{{ detail.reconciliation.investigation_notes }}</p>
            </div>

            <!-- Action buttons -->
            <div v-if="isDemoRecord(detail)" class="flex gap-2 flex-wrap">
              <button v-if="detail.status === 'pending'" @click="handleSimulatePayout(detail.id)" :disabled="processing === detail.id"
                class="rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1">
                <Play class="h-3.5 w-3.5" /> Simulate Payout
              </button>
              <button v-if="detail.status === 'pending' || detail.status === 'processing'" @click="handleSimulateFailure(detail.id)"
                class="rounded-lg bg-red-600 px-3 py-2 text-xs font-medium text-white hover:bg-red-700 flex items-center gap-1">
                <Ban class="h-3.5 w-3.5" /> Simulate Failure
              </button>
              <button v-if="detail.status === 'failed'" @click="handleSimulateRetry(detail.id)"
                class="rounded-lg bg-yellow-600 px-3 py-2 text-xs font-medium text-white hover:bg-yellow-700 flex items-center gap-1">
                <RotateCcw class="h-3.5 w-3.5" /> Retry
              </button>
            </div>

            <!-- Audit history -->
            <div v-if="detail.audit_history?.length">
              <h3 class="text-xs font-semibold text-gray-700 uppercase tracking-wide mb-2">Transaction History</h3>
              <div class="space-y-2">
                <div v-for="e in detail.audit_history" :key="e.id" class="flex gap-3 text-xs border-l-2 pl-3 py-1" :class="e.is_demo ? 'border-blue-300' : 'border-green-300'">
                  <div class="flex-1">
                    <span class="font-semibold text-gray-800">{{ e.event_type?.replace(/_/g, ' ') }}</span>
                    <span v-if="e.prev_status" class="text-gray-400 ml-1">{{ e.prev_status }} → {{ e.new_status }}</span>
                    <p class="text-gray-400 mt-0.5">{{ e.operator }} · {{ fmtDateTime(e.created_at) }}</p>
                  </div>
                  <span v-if="e.is_demo" class="shrink-0 rounded bg-blue-100 px-1 text-[10px] text-blue-600 self-start">SIM</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- ═══════ INVESTIGATION DIALOG (Phase 5) ═══════ -->
    <Teleport to="body">
      <Transition enter-active-class="transition duration-200" enter-from-class="opacity-0" leave-active-class="transition duration-200" leave-to-class="opacity-0">
        <div v-if="investigateTarget" class="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div class="w-full max-w-md rounded-xl bg-white p-6 shadow-2xl space-y-4" @click.stop>
            <div class="flex items-center justify-between">
              <h3 class="font-semibold text-gray-900">Discrepancy Investigation</h3>
              <button @click="investigateTarget = null" class="rounded p-1 hover:bg-gray-100"><X class="h-4 w-4" /></button>
            </div>

            <div class="rounded-lg bg-gray-50 p-3 space-y-1 text-sm">
              <div class="flex justify-between"><span class="text-gray-500">Order</span><span class="font-mono">{{ investigateTarget.ondc_order_id }}</span></div>
              <div class="flex justify-between"><span class="text-gray-500">Expected</span><span>{{ fmtCurrency(investigateTarget.expected_amount) }}</span></div>
              <div class="flex justify-between"><span class="text-gray-500">Received</span><span>{{ fmtCurrency(investigateTarget.received_amount) }}</span></div>
              <div class="flex justify-between font-medium"><span>Difference</span><span class="text-red-600">{{ fmtCurrency(investigateTarget.difference) }}</span></div>
              <div class="flex justify-between"><span class="text-gray-500">Current Status</span><span :class="reconStatusClass[investigateTarget.recon_status]" class="rounded-full px-2 py-0.5 text-xs capitalize">{{ investigateTarget.recon_status?.replace('_',' ') }}</span></div>
            </div>

            <div>
              <label class="block text-xs font-medium text-gray-700 mb-1">Action</label>
              <select v-model="investigateAction" class="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm">
                <option value="investigate">Mark for Investigation</option>
                <option value="resolve">Mark Resolved</option>
                <option value="reopen">Reopen Investigation</option>
              </select>
            </div>

            <div>
              <label class="block text-xs font-medium text-gray-700 mb-1">Notes</label>
              <textarea v-model="investigateNotes" rows="3" class="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm" placeholder="Investigation notes…"></textarea>
            </div>

            <div v-if="investigateTarget.is_demo" class="text-[11px] text-blue-600 flex items-center gap-1"><Database class="h-3 w-3" /> Actions are simulated for demo data</div>

            <div class="flex justify-end gap-2">
              <button @click="investigateTarget = null" class="rounded-lg border border-gray-200 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">Cancel</button>
              <button @click="submitInvestigation" :disabled="investigating" class="rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50">
                {{ investigating ? 'Saving…' : 'Submit' }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
