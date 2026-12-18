<script setup>
// validation_status of a vendor or product: may it be sold on ONDC?
defineProps({ status: { type: String, default: null } })

const badge = {
  ok:       ['On ONDC', 'bg-green-100 text-green-700'],
  excluded: ['Excluded', 'bg-red-100 text-red-700'],
}
</script>

<template>
  <span :class="['whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', badge[status]?.[1] || 'bg-gray-100 text-gray-500']">
    {{ badge[status]?.[0] || 'Not checked' }}
  </span>
</template>
