<script setup>
import { ref, computed } from 'vue'
import { get, put } from '@/utils/api'
import { useToast } from '@/stores/toast'

const FIELDS = [
  { key: 'GRO_PHONE', label: 'Grievance officer phone', type: 'tel', help: 'Sent with complaints. Without it new live complaints are refused.' },
  { key: 'GRO_EMAIL', label: 'Grievance officer email', type: 'email', help: 'Sent with complaints. Without it new live complaints are refused.' },
  { key: 'ALERT_WEBHOOK_URL', label: 'Alert webhook URL', type: 'password', clearable: true, help: 'Slack or Google Chat address. Optional: without it alerts only go to the error log.' },
  { key: 'ONDC_SIGNATURE_MODE', label: 'ONDC signature check', options: [['', 'Not set (only warn)'], ['log', 'log: only warn'], ['enforce', 'enforce: refuse bad signatures'], ['off', 'off: no check']], help: 'Use enforce before the first real order. ONDC requests with a bad signature are then refused.' },
  { key: 'ADMIN_TOKEN', label: 'Admin token', type: 'password', help: 'At least 20 characters. From then on this section needs the new one.' },
]

const toast = useToast()
const token = ref('') // only in memory: it opens the operator routes too
const saved = ref(null) // { key: { value, is_set } }
const form = ref({})
const clear = ref(false)
const busy = ref(false)
const error = ref(null)
const headers = () => ({ 'X-Admin-Token': token.value.trim() })

function show(settings) {
  saved.value = Object.fromEntries(settings.map((s) => [s.key, s]))
  form.value = Object.fromEntries(FIELDS.map(({ key }) => [key, saved.value[key].value ?? '']))
  clear.value = false
}

// Only what was changed. Secrets are never shown, so an empty one means "keep".
const changes = computed(() => {
  const changed = FIELDS.filter(({ key }) => saved.value && form.value[key].trim() !== (saved.value[key].value ?? ''))
  return { ...Object.fromEntries(changed.map(({ key }) => [key, form.value[key].trim()])), ...(clear.value ? { ALERT_WEBHOOK_URL: '' } : {}) }
})

const tenants = ref([])

async function open() {
  busy.value = true
  const { data, error: err } = await get('/config', undefined, { headers: headers() })
  error.value = err
  if (data) {
    show(data)
    tenants.value = (await get('/config/tenants', undefined, { headers: headers() })).data || []
  }
  busy.value = false
}

async function switchLive(tenant) {
  const on = !tenant.ondc_live
  if (on && !confirm(`Show ${tenant.name}'s products to live ONDC buyer apps and take real orders?`)) return
  busy.value = true
  const { data, error: err } = await put(`/config/tenants/${tenant.id}`, { ondc_live: on }, { headers: headers() })
  error.value = err
  if (data) {
    tenant.ondc_live = data.ondc_live
    toast.success(`${tenant.name} is ${on ? 'live on' : 'off'} ONDC`)
  }
  busy.value = false
}

async function save() {
  busy.value = true
  const sent = changes.value
  const { data, error: err } = await put('/config', sent, { headers: headers() })
  error.value = err
  if (data) {
    if (sent.ADMIN_TOKEN) token.value = sent.ADMIN_TOKEN
    show(data)
    toast.success('Settings saved')
  }
  busy.value = false
}

const input = 'w-full rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 focus:border-blue-500 focus:outline-none disabled:bg-gray-50'
const button = 'rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60'
</script>

<template>
  <div class="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100 space-y-4">
    <h2 class="font-semibold text-gray-800">App Settings</h2>
    <p v-if="error" role="alert" class="rounded-lg bg-red-50 p-3 text-sm text-red-700">{{ error }}</p>

    <form v-if="!saved" class="space-y-3" @submit.prevent="open">
      <label for="admin-token" class="block text-sm text-gray-600">These settings apply to all tenants. Enter the admin token to see and change them.</label>
      <div class="flex gap-3">
        <input id="admin-token" v-model="token" type="password" autocomplete="off" required :class="input" />
        <button :disabled="busy" :class="button">Open</button>
      </div>
      <p class="text-xs text-gray-500">It is in the database: table <code>app_config</code>, row <code>ADMIN_TOKEN</code>.</p>
    </form>

    <form v-else class="space-y-4" @submit.prevent="save">
      <div v-for="f in FIELDS" :key="f.key" class="space-y-1">
        <label :for="f.key" class="block text-sm font-medium text-gray-700">{{ f.label }}</label>
        <select v-if="f.options" :id="f.key" v-model="form[f.key]" :aria-describedby="`${f.key}-help`" :class="input">
          <option v-for="[value, text] in f.options" :key="value" :value="value">{{ text }}</option>
        </select>
        <input v-else :id="f.key" v-model="form[f.key]" :type="f.type" autocomplete="new-password" :aria-describedby="`${f.key}-help`"
          :disabled="f.clearable && clear" :placeholder="f.type === 'password' ? (saved[f.key].is_set ? 'Set. Leave empty to keep it' : 'Not set') : ''" :class="input" />
        <label v-if="f.clearable && saved[f.key].is_set" class="flex items-center gap-2 text-sm text-gray-600">
          <input v-model="clear" type="checkbox" @change="form[f.key] = ''" /> Remove it
        </label>
        <p :id="`${f.key}-help`" class="text-xs text-gray-500">{{ f.help }}</p>
      </div>
      <p class="text-sm text-gray-600">Encryption key: {{ saved.APP_ENC_KEY.is_set ? 'set' : 'not set' }}. It can't be changed here, because CottKart's stored key and bank details could then no longer be read.</p>
      <button :disabled="busy || !Object.keys(changes).length" :class="button">Save</button>
    </form>

    <div v-if="saved" class="space-y-2 border-t border-gray-100 pt-4">
      <h3 class="text-sm font-semibold text-gray-800">Live on ONDC</h3>
      <p class="text-xs text-gray-500">Off: the store syncs with CottKart, but buyer apps don't see its products and new orders are refused. Orders already placed and certification tests still work.</p>
      <div v-for="t in tenants" :key="t.id" class="flex items-center justify-between rounded-lg border border-gray-100 px-3 py-2">
        <span class="text-sm text-gray-700">{{ t.name }} <span class="text-xs text-gray-400">({{ t.slug }}{{ t.status === 'active' ? '' : `, ${t.status}` }})</span></span>
        <button type="button" role="switch" :aria-checked="t.ondc_live" :aria-label="`${t.name} live on ONDC`" :disabled="busy" @click="switchLive(t)"
          :class="['rounded-full px-3 py-1 text-xs font-semibold disabled:opacity-60', t.ondc_live ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600']">
          {{ t.ondc_live ? 'On' : 'Off' }}
        </button>
      </div>
      <p v-if="!tenants.length" class="text-sm text-gray-500">No tenants yet.</p>
    </div>
  </div>
</template>
