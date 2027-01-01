<template>
  <div class="tab-content" :class="{ 'is-embedded': embedded }">
    <div class="glass-strong rounded-2xl p-3 shadow-xl sm:rounded-2xl sm:p-4">
      <div v-if="!apiKey" class="recharge-key-required">
        <i class="i-lucide-key" />
        <p>充值需要完整的 API Key，分享链接只用于查询统计。</p>
        <router-link class="btn btn-primary" :to="{ name: 'ApiStatsQuery', query: route.query }"
          >返回查询输入 API Key</router-link
        >
      </div>
      <RechargePanel
        v-else
        :key="apiKey"
        :api-id="apiId ?? ''"
        :api-key="apiKey"
        :api-key-name="statsData?.name || ''"
        @busy-change="forwardBusy"
        @completed="loadStatsWithApiId"
      />
    </div>
  </div>
</template>

<script setup>
import { useRoute } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useApiStatsStore } from '@/stores/api_stats'
import RechargePanel from '@/components/recharge/recharge_panel.vue'

defineProps({ embedded: { type: Boolean, default: false } })
const emit = defineEmits(['busy-change'])
const forwardBusy = (busy) => emit('busy-change', busy)
const route = useRoute()
const apiStatsStore = useApiStatsStore()
const { apiKey, apiId, statsData } = storeToRefs(apiStatsStore)
const { loadStatsWithApiId } = apiStatsStore
</script>

<style scoped>
.recharge-key-required {
  display: grid;
  justify-items: center;
  gap: 12px;
  padding: 24px 8px;
  font-size: var(--base-font-size, 14px);
  text-align: center;
  color: var(--text-secondary);
}
</style>
