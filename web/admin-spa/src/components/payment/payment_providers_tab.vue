<template>
  <div class="space-y-3">
    <div class="admin-toolbar">
      <div class="admin-actions">
        <button
          :class="BTN_SECONDARY"
          :disabled="providersLoading"
          type="button"
          @click="loadProviders"
        >
          <i
            :class="[
              'mr-1',
              providersLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
            ]"
          />刷新
        </button>
        <button :class="BTN_PRIMARY" type="button" @click="openProviderModal()">
          <i class="i-lucide-plus mr-1" />新建渠道
        </button>
      </div>
    </div>
    <VirtualTable
      class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700"
      fill-height
      mobile-fill
      :row-key="(p) => p.id"
      :rows="providers"
    >
      <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
        <thead class="bg-gray-100 dark:bg-gray-700">
          <tr>
            <th :class="TH">名称</th>
            <th :class="TH">渠道</th>
            <th :class="TH">支付方式</th>
            <th :class="TH">状态</th>
            <th :class="[TH, 'text-right']">操作</th>
          </tr>
        </thead>
        <tbody
          v-if="!providers.length"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr>
            <td :class="TD_EMPTY" colspan="5">暂无渠道</td>
          </tr>
        </tbody>
        <VirtualTableRows
          v-slot="{ row: p }"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr :key="p.id" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td :class="TD">{{ p.name }}</td>
            <td :class="TD">{{ providerLabel(p.providerKey) }}</td>
            <td :class="TD">
              <span
                v-for="t in p.supportedTypes"
                :key="t"
                class="mr-1 inline-flex rounded bg-blue-100 px-1.5 py-0.5 text-sm text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                >{{ paymentTypeLabel(t) }}</span
              >
            </td>
            <td :class="TD">
              <span
                :class="[
                  'inline-flex rounded-full px-2 py-0.5 text-sm',
                  p.enabled ? BADGE_ON : BADGE_OFF
                ]"
              >
                {{ p.enabled ? '启用' : '停用' }}
              </span>
            </td>
            <td :class="[TD, 'text-right']">
              <button :class="LINK" type="button" @click="openProviderModal(p)">编辑</button>
              <button
                :class="[LINK, 'text-red-500']"
                type="button"
                @click="confirmDeleteProvider(p)"
              >
                删除
              </button>
            </td>
          </tr>
        </VirtualTableRows>
      </table>
    </VirtualTable>

    <AppDialog
      v-model="providerModal"
      icon="i-lucide-plug"
      size="lg"
      :title="providerForm.id ? '编辑渠道' : '新建渠道'"
    >
      <div class="space-y-3">
        <div>
          <label :class="LABEL">渠道类型</label>
          <CustomDropdown
            v-model="providerForm.providerKey"
            accent="blue"
            :disabled="!!providerForm.id"
            icon="i-lucide-plug"
            :options="PROVIDER_KEY_OPTIONS"
            placeholder="选择渠道类型"
          />
        </div>
        <div>
          <label :class="LABEL">实例名称</label>
          <input v-model="providerForm.name" :class="INPUT" type="text" />
        </div>
        <div>
          <div class="mb-1 flex items-center justify-between">
            <label class="text-sm font-medium text-gray-700 dark:text-gray-300"
              >配置 {{ providerForm.id ? '（留空则不修改）' : '' }}</label
            >
            <div
              class="inline-flex overflow-hidden rounded-lg border border-gray-300 dark:border-gray-600"
            >
              <button
                :class="[
                  'px-3 py-1 text-sm transition-colors',
                  configMode === 'fields'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white text-gray-600 hover:bg-gray-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                ]"
                type="button"
                @click="switchConfigMode('fields')"
              >
                字段
              </button>
              <button
                :class="[
                  'px-3 py-1 text-sm transition-colors',
                  configMode === 'json'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white text-gray-600 hover:bg-gray-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                ]"
                type="button"
                @click="switchConfigMode('json')"
              >
                JSON
              </button>
            </div>
          </div>
          <div v-if="configMode === 'fields'" class="space-y-2">
            <div v-for="f in configFields" :key="f.key">
              <label class="mb-0.5 block text-sm text-gray-500 dark:text-gray-400">{{
                f.label
              }}</label>
              <textarea
                v-if="f.type === 'textarea'"
                v-model="configForm[f.key]"
                :class="[INPUT]"
                rows="3"
              />
              <div v-else-if="f.type === 'password'" class="relative">
                <input
                  v-model="configForm[f.key]"
                  autocomplete="off"
                  :class="[INPUT, 'pr-10']"
                  :type="secretVisible[f.key] ? 'text' : 'password'"
                />
                <button
                  :aria-label="secretVisible[f.key] ? '隐藏密钥' : '显示密钥'"
                  class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  :title="secretVisible[f.key] ? '隐藏' : '显示'"
                  type="button"
                  @click="secretVisible[f.key] = !secretVisible[f.key]"
                >
                  <i :class="secretVisible[f.key] ? 'i-lucide-eye-off' : 'i-lucide-eye'" />
                </button>
              </div>
              <input
                v-else
                v-model="configForm[f.key]"
                autocomplete="off"
                :class="INPUT"
                type="text"
              />
            </div>
            <p v-if="!configFields.length" class="text-sm text-gray-400">
              该渠道类型暂无字段模板，请切换到 JSON 模式
            </p>
          </div>
          <textarea
            v-else
            v-model="providerForm.configText"
            :class="[INPUT]"
            :placeholder="configHint(providerForm.providerKey)"
            rows="6"
          />
        </div>
        <div>
          <label :class="LABEL">支持的支付方式</label>
          <div class="flex flex-wrap gap-3">
            <label
              v-for="t in SUPPORTED_TYPES"
              :key="t"
              class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
            >
              <input
                v-model="providerForm.supportedTypes"
                :class="CHECKBOX"
                type="checkbox"
                :value="t"
              />{{ paymentTypeLabel(t) }}
            </label>
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2">
          <div>
            <label :class="LABEL">排序</label>
            <input v-model.number="providerForm.sortOrder" :class="INPUT" type="number" />
          </div>
          <div>
            <label :class="LABEL">单笔下限</label>
            <input v-model.number="providerForm.singleMin" :class="INPUT" type="number" />
          </div>
          <div>
            <label :class="LABEL">单笔上限</label>
            <input v-model.number="providerForm.singleMax" :class="INPUT" type="number" />
          </div>
        </div>
        <div class="flex gap-3 sm:gap-4">
          <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            <input v-model="providerForm.enabled" :class="CHECKBOX" type="checkbox" />启用
          </label>
          <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            <input
              v-model="providerForm.refundEnabled"
              :class="CHECKBOX"
              :disabled="!refundSupported"
              type="checkbox"
            />支持退款
            <span v-if="!refundSupported" class="text-sm text-gray-400 dark:text-gray-500"
              >（该渠道未实现退款）</span
            >
          </label>
        </div>
      </div>
      <template #footer>
        <DialogSaveActions
          class="w-full"
          :disabled="loadingProviderDetail"
          :loading="savingProvider"
          @cancel="providerModal = false"
          @save="saveProvider"
        />
      </template>
    </AppDialog>

    <ConfirmModal
      :cancel-text="confirmModalConfig.cancelText"
      :confirm-text="confirmModalConfig.confirmText"
      :message="confirmModalConfig.message"
      :show="showConfirmModal"
      :title="confirmModalConfig.title"
      :type="confirmModalConfig.type"
      @cancel="handleCancelModal"
      @confirm="handleConfirmModal"
    />
  </div>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import AppDialog from '@/components/common/app_dialog.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  createPaymentProviderApi,
  deletePaymentProviderApi,
  getPaymentProviderApi,
  getPaymentProvidersApi,
  updatePaymentProviderApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import { useConfirmModal } from '@/libs/use_confirm'
import {
  BADGE_OFF,
  BADGE_ON,
  BTN_PRIMARY,
  BTN_SECONDARY,
  CHECKBOX,
  CONFIG_FIELDS,
  INPUT,
  LABEL,
  LINK,
  PROVIDER_KEY_OPTIONS,
  REFUND_SUPPORTED,
  SUPPORTED_TYPES,
  TD,
  TD_EMPTY,
  TH,
  configHint,
  paymentTypeLabel,
  providerLabel
} from './payment_constants'

const props = defineProps({
  active: { type: Boolean, default: false }
})

const {
  showConfirmModal,
  confirmModalConfig,
  showConfirm,
  handleConfirmModal,
  handleCancelModal
} = useConfirmModal({ confirmText: '确认删除', cancelText: '取消', type: 'danger' })

const providers = ref([])
const providersLoading = ref(false)
const providerModal = ref(false)
const providerForm = ref({})
const loadingProviderDetail = ref(false)
const savingProvider = ref(false)
const secretVisible = reactive({})
const configMode = ref('fields')
const configForm = ref({})

const configFields = computed(() => CONFIG_FIELDS[providerForm.value.providerKey] || [])
const refundSupported = computed(() => REFUND_SUPPORTED.has(providerForm.value.providerKey))

watch(
  () => providerForm.value.providerKey,
  (key) => {
    if (key && !REFUND_SUPPORTED.has(key)) providerForm.value.refundEnabled = false
  }
)

const loadProviders = async () => {
  providersLoading.value = true
  try {
    const res = await getPaymentProvidersApi()
    if (isOk(res)) providers.value = res.data || []
  } finally {
    providersLoading.value = false
  }
}

const openProviderModal = async (p) => {
  configMode.value = 'fields'
  configForm.value = {}
  Object.keys(secretVisible).forEach((k) => {
    secretVisible[k] = false
  })
  if (!p) {
    providerForm.value = {
      providerKey: 'epay',
      name: '',
      configText: '',
      supportedTypes: [],
      sortOrder: 0,
      singleMin: 0,
      singleMax: 0,
      enabled: true,
      refundEnabled: false
    }
    providerModal.value = true
    return
  }
  loadingProviderDetail.value = true
  const res = await getPaymentProviderApi(p.id)
  loadingProviderDetail.value = false
  if (!isOk(res) || !res.data) {
    return showToast(msgOf(res, '加载渠道配置失败'), 'error')
  }
  providerForm.value = {
    ...res.data,
    configText: res.data.config ? JSON.stringify(res.data.config, null, 2) : '',
    supportedTypes: [...(res.data.supportedTypes || [])]
  }
  configForm.value = { ...(res.data.config || {}) }
  providerModal.value = true
}

const fieldsToJson = () => {
  let base = {}
  try {
    base = providerForm.value.configText ? JSON.parse(providerForm.value.configText) : {}
  } catch {
    base = {}
  }
  for (const f of configFields.value) {
    const v = configForm.value[f.key]
    if (v !== undefined && v !== '') base[f.key] = v
    else delete base[f.key]
  }
  providerForm.value.configText = Object.keys(base).length ? JSON.stringify(base, null, 2) : ''
}

const switchConfigMode = (mode) => {
  if (mode === configMode.value) return
  if (mode === 'json') {
    fieldsToJson()
  } else {
    let obj = {}
    try {
      obj = providerForm.value.configText ? JSON.parse(providerForm.value.configText) : {}
    } catch {
      return showToast('配置 JSON 格式错误，无法切换到字段模式', 'error')
    }
    configForm.value = { ...obj }
  }
  configMode.value = mode
}

const saveProvider = async (closeAfter = false) => {
  if (configMode.value === 'fields') fieldsToJson()
  const { id, configText, ...rest } = providerForm.value
  const data = { ...rest }
  if (configText && configText.trim()) {
    try {
      data.config = JSON.parse(configText)
    } catch {
      return showToast('配置 JSON 格式错误', 'error')
    }
  }
  savingProvider.value = true
  const res = id ? await updatePaymentProviderApi(id, data) : await createPaymentProviderApi(data)
  savingProvider.value = false
  if (!isOk(res)) return showToast(msgOf(res, '保存失败'), 'error')
  showToast('已保存', 'success')
  if (!id) providerForm.value.id = res.data.id
  if (closeAfter) providerModal.value = false
  loadProviders()
}

const confirmDeleteProvider = async (item) => {
  const ok = await showConfirm(
    '删除支付渠道',
    `确定删除渠道「${item.name}」吗？此操作不可恢复。`,
    '确认删除',
    '取消',
    'danger'
  )
  if (!ok) return
  const res = await deletePaymentProviderApi(item.id)
  if (!isOk(res)) return showToast(msgOf(res, '删除失败'), 'error')
  showToast('已删除', 'success')
  loadProviders()
}

watch(
  () => props.active,
  (isActive) => {
    if (isActive) loadProviders()
  },
  { immediate: true }
)
</script>
