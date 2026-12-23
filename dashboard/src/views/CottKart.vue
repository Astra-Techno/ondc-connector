<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { get, post } from '@/utils/api'
import { useToast } from '@/stores/toast'
import { RefreshCw, AlertCircle, RotateCcw } from 'lucide-vue-next'

const toast = useToast()
const loading = ref(true)
const error = ref(null)
const link = ref(null)
const busy = ref(null)
let timer = null

const health = {
  ok:             ['Connected', 'bg-green-100 text-green-700'],
  unreachable:    ['Not reachable', 'bg-red-100 text-red-700'],
  not_configured: ['Not connected', 'bg-gray-100 text-gray-500'],
}

const statusBadge = {
  success:    'bg-green-100 text-green-700',
  received:   'bg-yellow-100 text-yellow-700',
  pending:    'bg-yellow-100 text-yellow-700',
  processing: 'bg-blue-100 text-blue-700',
  failed:     'bg-orange-100 text-orange-700',
  dead:       'bg-red-100 text-red-700',
}

// One shape for both tables
const queues = computed(() => [
  {
    key: 'events', title: 'Webhooks from CottKart', empty: 'All webhooks are handled', counts: link.value.inbox.counts,
    rows: link.value.inbox.events.map(e => ({ ...e, what: e.event, about: e.entity_id ? `${e.entity_type} ${e.entity_id}` : '—' })),
  },
  {
    key: 'outbox', title: 'Calls to CottKart', empty: 'No calls are waiting', counts: link.value.outbox.counts,
    rows: link.value.outbox.jobs.map(j => ({ ...j, what: j.kind.replace('_', ' '), about: j.ondc_ref })),
  },
])

async function fetchLink() {
  loading.value = true
  const { data, error: err } = await get('/dashboard/cottkart')
  error.value = err
  if (data) link.value = data
  loading.value = false
}

async function send(url, id, done) {
  busy.value = id
  const { error: err } = await post(url)
  if (err) toast.error(err)
  else toast.success(done)
  busy.value = null
  fetchLink()
}

function formatDate(d) {
  if (!d) return '—'
  return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

onMounted(() => {
  fetchLink()
  timer = setInterval(fetchLink, 30000)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div class="p-6 space-y-5">
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-3">
        <h1 class="text-xl font-bold text-gray-900">CottKart</h1>
        <span v-if="link" :class="['rounded-full px-2.5 py-0.5 text-sm font-medium', health[link.status][1]]">
          {{ health[link.status][0] }}<template v-if="link.code"> ({{ link.code }})</template>
        </span>
      </div>
      <div class="flex gap-2">
        <button @click="fetchLink" :disabled="loading" aria-label="Refresh" class="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50">
          <RefreshCw class="h-4 w-4" :class="{ 'animate-spin': loading }" />
        </button>
        <button
          v-if="link && link.status !== 'not_configured'"
          @click="send('/dashboard/cottkart/sync', 'sync', 'Sync started, the result appears here when it is done')"
          :disabled="busy === 'sync'"
          class="rounded-lg bg-green-700 px-4 py-2 text-sm font-semibold text-white hover:bg-green-800 disabled:opacity-60"
        >
          Sync vendors &amp; products
        </button>
      </div>
    </div>

    <div v-if="error" class="flex items-center gap-3 rounded-lg bg-red-50 p-4 text-sm text-red-700">
      <AlertCircle class="h-5 w-5 shrink-0" /> {{ error }}
    </div>

    <div v-if="!link && loading" class="space-y-4">
      <div v-for="i in 3" :key="i" class="h-32 animate-pulse rounded-xl bg-gray-200" />
    </div>

    <template v-if="link">
      <!-- Last sync runs -->
      <div class="rounded-xl bg-white p-5 shadow-sm ring-1 ring-gray-100">
        <div class="mb-3 flex items-center justify-between">
          <h2 class="font-semibold text-gray-800">Last sync runs</h2>
          <RouterLink to="/sync-logs" class="text-sm text-green-700 hover:underline">All runs</RouterLink>
        </div>
        <p v-if="!link.syncs.length" class="text-sm text-gray-400">No sync has run yet</p>
        <div v-for="s in link.syncs" :key="s.id" class="border-t border-gray-50 py-2 text-sm first:border-0">
          <div class="flex flex-wrap items-center gap-3">
            <span class="w-20 font-medium capitalize text-gray-800">{{ s.sync_type }}</span>
            <span :class="['rounded-full px-2 py-0.5 text-xs font-medium capitalize', statusBadge[s.status]]">{{ s.status === 'pending' ? 'running' : s.status }}</span>
            <span class="text-gray-500">{{ formatDate(s.started_at) }} · {{ s.records_synced ?? 0 }} saved, {{ s.records_failed ?? 0 }} failed</span>
            <span class="text-gray-400">Last success: {{ formatDate(s.last_success_at) }}</span>
          </div>
          <p v-if="s.error_message" class="mt-1 break-all text-xs text-red-600">{{ s.error_message }}</p>
        </div>
      </div>

      <!-- Inbox and outbox -->
      <div v-for="queue in queues" :key="queue.key" class="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-gray-100">
        <div class="flex flex-wrap items-center gap-2 border-b border-gray-100 px-5 py-4">
          <h2 class="mr-2 font-semibold text-gray-800">{{ queue.title }}</h2>
          <span v-for="(n, status) in queue.counts" :key="status" :class="['rounded-full px-2 py-0.5 text-xs font-medium', statusBadge[status]]">{{ n }} {{ status }}</span>
        </div>
        <p v-if="!queue.rows.length" class="px-5 py-8 text-center text-sm text-gray-400">{{ queue.empty }}</p>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-gray-50 text-xs text-gray-500">
              <tr>
                <th class="px-5 py-3 text-left font-medium">What</th>
                <th class="px-5 py-3 text-left font-medium">About</th>
                <th class="px-5 py-3 text-left font-medium">Status</th>
                <th class="px-5 py-3 text-right font-medium">Tries</th>
                <th class="px-5 py-3 text-left font-medium">Since</th>
                <th class="px-5 py-3 text-left font-medium">Last error</th>
                <th class="px-5 py-3 text-left font-medium">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-50">
              <tr v-for="row in queue.rows" :key="row.id">
                <td class="px-5 py-3 font-medium text-gray-800">{{ row.what }}</td>
                <td class="break-all px-5 py-3 font-mono text-xs text-gray-600">{{ row.about }}</td>
                <td class="px-5 py-3"><span :class="['rounded-full px-2 py-0.5 text-xs font-medium', statusBadge[row.status]]">{{ row.status }}</span></td>
                <td class="px-5 py-3 text-right text-gray-600">{{ row.attempts }}</td>
                <td class="whitespace-nowrap px-5 py-3 text-gray-500">{{ formatDate(row.created_at) }}</td>
                <td class="max-w-xs break-words px-5 py-3 text-xs text-red-600">{{ row.last_error || '—' }}</td>
                <td class="px-5 py-3 text-xs text-gray-500">
                  <template v-if="row.status === 'dead'">
                    <span v-if="row.final">{{ row.final }}</span>
                    <button
                      v-else
                      @click="send(`/dashboard/cottkart/${queue.key}/${row.id}/retry`, `${queue.key}${row.id}`, 'Queued again')"
                      :disabled="busy === `${queue.key}${row.id}`"
                      class="flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1 text-gray-600 hover:border-green-400 hover:text-green-600 disabled:opacity-50"
                    >
                      <RotateCcw class="h-3 w-3" /> Retry
                    </button>
                  </template>
                  <span v-else-if="row.next_attempt_at && row.status !== 'processing'">Next try {{ formatDate(row.next_attempt_at) }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <p class="text-xs text-gray-400">At most 100 of each are listed, given-up ones first.</p>
    </template>
  </div>
</template>
