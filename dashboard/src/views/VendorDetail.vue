<script setup>
import { ref, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { get, put } from '@/utils/api'
import { useToast } from '@/stores/toast'
import { CITY_CODES } from '@/utils/cityCodes'
import EligibilityBadge from '@/components/EligibilityBadge.vue'
import { ArrowLeft, AlertCircle } from 'lucide-vue-next'

const route = useRoute()
const router = useRouter()
const toast = useToast()
const loading = ref(true)
const error = ref(null)
const vendor = ref(null)
const cityCode = ref('')
const cityChoice = ref('')   // a code from CITY_CODES, or 'other' to type one
const savingCity = ref(false)
const listed = code => CITY_CODES.some(c => c.code === code)
function pickCity() { if (cityChoice.value !== 'other') cityCode.value = cityChoice.value }

async function saveCityCode() {
  savingCity.value = true
  const { data, error: err } = await put(`/vendors/${encodeURIComponent(route.params.id)}/city-code`, { std_city_code: cityCode.value.trim() })
  savingCity.value = false
  if (err) return toast.error(err)
  vendor.value.std_city_code = data.std_city_code
  toast.success('City code saved')
}

async function fetchVendor() {
  loading.value = true
  error.value = null
  const { data, error: err } = await get(`/vendors/${encodeURIComponent(route.params.id)}`)
  if (err) error.value = err
  else {
    vendor.value = data
    cityCode.value = data?.std_city_code || ''
    cityChoice.value = !cityCode.value || listed(cityCode.value) ? cityCode.value : 'other'
  }
  loading.value = false
}

const statusBadge = {
  active:    'bg-green-100 text-green-700',
  pending:   'bg-yellow-100 text-yellow-700',
  suspended: 'bg-red-100 text-red-700',
}

onMounted(fetchVendor)
</script>

<template>
  <div class="p-6 space-y-5 max-w-3xl">
    <button @click="router.push('/vendors')" class="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-700">
      <ArrowLeft class="h-4 w-4" /> Back to Vendors
    </button>

    <div v-if="loading" class="space-y-4">
      <div v-for="i in 2" :key="i" class="h-40 animate-pulse rounded-xl bg-gray-200" />
    </div>

    <div v-else-if="error" class="flex items-center gap-3 rounded-lg bg-red-50 p-4 text-red-700">
      <AlertCircle class="h-5 w-5 shrink-0" /> {{ error }}
    </div>

    <template v-else-if="vendor">
      <div class="flex items-center justify-between">
        <h1 class="text-xl font-bold text-gray-900">{{ vendor.business_name }}</h1>
        <span :class="['rounded-full px-3 py-1 text-sm font-medium capitalize', statusBadge[vendor.status] || 'bg-gray-100 text-gray-500']">
          {{ vendor.status }}
        </span>
      </div>

      <div class="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100 space-y-3">
        <div class="flex items-center gap-3">
          <h2 class="font-semibold text-gray-800">Selling on ONDC</h2>
          <EligibilityBadge :status="vendor.validation_status" />
        </div>
        <ul v-if="vendor.validation_errors?.length" class="list-inside list-disc text-sm text-red-600">
          <li v-for="e in vendor.validation_errors" :key="e">{{ e }}</li>
        </ul>
        <p v-if="vendor.validation_errors?.length" class="text-xs text-gray-500">Correct these in CottKart. They are checked again at the next sync.</p>
        <RouterLink :to="{ path: '/products', query: { vendor: vendor.external_vendor_id, ondc: 'excluded' } }" class="inline-block text-sm text-green-700 hover:underline">
          Excluded products of this vendor
        </RouterLink>
      </div>

      <div class="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100">
        <h2 class="mb-4 font-semibold text-gray-800">Vendor Details</h2>
        <div class="grid gap-4 sm:grid-cols-2 text-sm">
          <div><p class="text-gray-500">Vendor ID</p><p class="font-mono text-xs text-gray-700">{{ vendor.external_vendor_id }}</p></div>
          <div><p class="text-gray-500">GSTIN</p><p class="font-mono text-gray-700">{{ vendor.gstin || '—' }}</p></div>
          <div><p class="text-gray-500">Phone</p><p class="text-gray-700">{{ vendor.phone || '—' }}</p></div>
          <div><p class="text-gray-500">Email</p><p class="text-gray-700">{{ vendor.email || '—' }}</p></div>
          <div><p class="text-gray-500">City</p><p class="text-gray-700">{{ vendor.city || '—' }}</p></div>
          <div><p class="text-gray-500">State</p><p class="text-gray-700">{{ vendor.state || '—' }}</p></div>
        </div>
      </div>

      <form @submit.prevent="saveCityCode" class="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100 space-y-3">
        <h2 class="font-semibold text-gray-800">ONDC city code</h2>
        <p class="text-xs text-gray-500">
          Buyer apps search one city at a time; this vendor only shows up in searches for this city.
          Pincode {{ vendor.pincode || '—' }}. Guessed from the pincode when empty, and guessed again if the pincode changes in CottKart.
        </p>
        <div class="flex flex-wrap gap-2">
          <label for="city-choice" class="sr-only">City</label>
          <select id="city-choice" v-model="cityChoice" @change="pickCity" required
            class="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:border-green-500">
            <option value="" disabled>Choose a city</option>
            <option v-for="c in CITY_CODES" :key="c.code" :value="c.code">{{ c.city }} ({{ c.code }})</option>
            <option value="other">Other: type the code</option>
          </select>
          <template v-if="cityChoice === 'other'">
            <label for="city-code" class="sr-only">ONDC city code</label>
            <input id="city-code" v-model="cityCode" placeholder="std:0427" pattern="std:0\d{2,4}" required
              title="std: followed by the city's STD code, e.g. std:0427"
              class="w-40 rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm outline-none focus:border-green-500 focus:ring-2 focus:ring-green-500/20" />
          </template>
          <button type="submit" :disabled="savingCity || cityCode.trim() === (vendor.std_city_code || '')"
            class="rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50">
            {{ savingCity ? 'Saving…' : 'Save' }}
          </button>
        </div>
        <p v-if="!vendor.std_city_code" class="text-xs text-red-600">No city code: this vendor is left out of every city search.</p>
      </form>
    </template>
  </div>
</template>
