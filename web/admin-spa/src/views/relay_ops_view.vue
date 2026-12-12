<template>
  <div class="ops admin-list-page">
    <div class="ops-bar">
      <nav aria-label="服务监控视图" class="ops-tabs">
        <button
          v-for="item in tabs"
          :key="item.id"
          :aria-pressed="tab === item.id"
          @click="open(item.id)"
        >
          <i :class="item.icon" />{{ item.text }}
        </button>
      </nav>
      <div class="ops-controls">
        <button @click="openSettings"><i class="i-lucide-bell" />告警设置</button>
        <button :disabled="refreshing" @click="refresh">
          <i class="i-lucide-refresh-cw" />刷新
        </button>
      </div>
    </div>
    <p v-if="error" class="ops-warn" role="alert">{{ error }}</p>
    <OpsHealth
      v-if="tab === 'health'"
      :accounts="accounts"
      :refresh-id="refreshId"
      :settings="settings"
      @inspect="inspect"
    />
    <OpsRecords
      v-else-if="tab === 'records'"
      :key="recordKey"
      :accounts="accounts"
      :refresh-id="refreshId"
      :scope="scope"
      @simulate="simulate"
    />
    <OpsCatalog v-else-if="tab === 'catalog'" :accounts="accounts" :refresh-id="refreshId" />
    <OpsSimulation v-else :prefill="prefill" :refresh-id="refreshId" />
    <AppDialog v-model="dialog" size="md" title="健康与异常告警">
      <div class="ops-form">
        <p>
          按最近 5
          分钟的模型流量检查。达到最少请求数后，任一指标越界会生成站内告警，恢复时另行提示。
        </p>
        <label
          >最少请求数<input v-model.number="draft.minRequests" max="10000" min="1" type="number"
        /></label>
        <label
          >协议完成率下限（%）<input
            v-model.number="draft.minSuccess"
            max="100"
            min="1"
            type="number"
        /></label>
        <label
          >首字 P95 上限（毫秒）<input
            v-model.number="draft.firstP95"
            max="600000"
            min="100"
            type="number"
        /></label>
        <label><input v-model="draft.webhook" type="checkbox" />同时通知现有 Webhook</label>
        <p class="ops-muted">
          包括模型异常与恢复、计费巡检和目录变更。需在系统设置中开启 Webhook
          的系统错误通知。重复通知沿用现有冷却时间。
        </p>
        <p v-if="saveError" class="ops-warn" role="alert">{{ saveError }}</p>
      </div>
      <template #footer
        ><button class="ops-button" @click="dialog = false">取消</button>
        <button class="ops-button ops-primary" :disabled="saving" @click="save">
          保存设置
        </button></template
      >
    </AppDialog>
  </div>
</template>
<script setup>
import { ref, onMounted } from 'vue'
import { relayOpsApi as api } from '@/libs/http_apis'
import { showToast } from '@/libs/tools'
import AppDialog from '@/components/common/app_dialog.vue'
import OpsHealth from '@/components/relay_ops/ops_health.vue'
import OpsRecords from '@/components/relay_ops/ops_records.vue'
import OpsCatalog from '@/components/relay_ops/ops_catalog.vue'
import OpsSimulation from '@/components/relay_ops/ops_simulation.vue'
import { unwrap } from '@/components/relay_ops/helpers'
import '@/components/relay_ops/relay_ops.css'

const tabs = [
  { id: 'health', icon: 'i-lucide-activity', text: '模型健康' },
  { id: 'records', icon: 'i-lucide-list-filter', text: '请求与异常' },
  { id: 'catalog', icon: 'i-lucide-git-compare', text: '模型变更' },
  { id: 'simulate', icon: 'i-lucide-route', text: '路由模拟' }
]
const tab = ref('health'),
  refreshId = ref(0),
  recordKey = ref(0),
  scope = ref({}),
  prefill = ref({})
const settings = ref({}),
  accounts = ref([]),
  error = ref(''),
  refreshing = ref(false)
const dialog = ref(false),
  draft = ref({}),
  saving = ref(false),
  saveError = ref('')
const open = (id) => {
  scope.value = {}
  prefill.value = {}
  recordKey.value++
  tab.value = id
}
const inspect = (filter) => {
  scope.value = filter
  recordKey.value++
  tab.value = 'records'
}
const simulate = (row) => {
  prefill.value = row
  tab.value = 'simulate'
}
const refresh = async () => {
  if (refreshing.value) return
  refreshing.value = true
  error.value = ''
  refreshId.value++
  try {
    const [inv, opts] = await Promise.allSettled([unwrap(api.inventory()), unwrap(api.settings())])
    if (inv.status === 'fulfilled') accounts.value = inv.value.accounts
    else error.value = inv.reason.message
    if (opts.status === 'fulfilled') settings.value = opts.value
    else error.value = opts.reason.message
  } finally {
    refreshing.value = false
  }
}
const openSettings = async () => {
  try {
    draft.value = { ...(await unwrap(api.settings())) }
    saveError.value = ''
    dialog.value = true
  } catch (e) {
    error.value = e.message
  }
}
const save = async () => {
  saving.value = true
  try {
    settings.value = await unwrap(api.saveSettings(draft.value))
    dialog.value = false
    showToast('告警设置已保存', 'success')
  } catch (e) {
    saveError.value = e.message
  } finally {
    saving.value = false
  }
}
onMounted(refresh)
</script>
