<template><slot v-if="loaded" /></template>
<script setup lang="ts">
import { ref, watch } from 'vue'
const props = defineProps<{ active: boolean; warm?: boolean }>()
const loaded = ref(props.active || Boolean(props.warm))
// Once used or explicitly prewarmed on tab intent, retain the panel and its draft.
watch(() => props.active || Boolean(props.warm), value => { if (value) loaded.value = true })
</script>
