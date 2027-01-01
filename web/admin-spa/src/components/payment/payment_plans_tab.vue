<template>
  <div class="space-y-3">
    <div class="admin-toolbar">
      <div class="admin-actions">
        <button :class="BTN_SECONDARY" :disabled="plansLoading" type="button" @click="loadPlans">
          <i
            :class="[
              'mr-1',
              plansLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
            ]"
          />刷新
        </button>
        <button :class="BTN_PRIMARY" type="button" @click="openPlanModal()">
          <i class="i-lucide-plus mr-1" />新建商品
        </button>
      </div>
    </div>
    <VirtualTable
      class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700"
      fill-height
      mobile-fill
      :row-key="(p) => p.id"
      :rows="plans"
    >
      <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
        <thead class="bg-gray-100 dark:bg-gray-700">
          <tr>
            <th :class="TH">名称</th>
            <th :class="[TH, 'text-right']">额度</th>
            <th :class="[TH, 'text-right']">价格</th>
            <th :class="[TH, 'text-right']">排序</th>
            <th :class="TH">状态</th>
            <th :class="[TH, 'text-right']">操作</th>
          </tr>
        </thead>
        <tbody
          v-if="!plans.length"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr>
            <td :class="TD_EMPTY" colspan="6">暂无商品</td>
          </tr>
        </tbody>
        <VirtualTableRows
          v-slot="{ row: p }"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr :key="p.id" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td :class="TD">{{ p.name }}</td>
            <td :class="[TD, 'text-right text-green-600 dark:text-green-400']">
              ${{ p.quotaAmount }}
            </td>
            <td :class="[TD, 'text-right']">{{ p.price }} {{ p.currency }}</td>
            <td :class="[TD, 'text-right']">{{ p.sortOrder }}</td>
            <td :class="TD">
              <span
                :class="[
                  'inline-flex rounded-full px-2 py-0.5 text-sm',
                  p.enabled ? BADGE_ON : BADGE_OFF
                ]"
              >
                {{ p.enabled ? '上架' : '下架' }}
              </span>
            </td>
            <td :class="[TD, 'text-right']">
              <button :class="LINK" type="button" @click="openPlanModal(p)">编辑</button>
              <button :class="[LINK, 'text-red-500']" type="button" @click="confirmDeletePlan(p)">
                删除
              </button>
            </td>
          </tr>
        </VirtualTableRows>
      </table>
    </VirtualTable>

    <AppDialog
      v-model="planModal"
      icon="i-lucide-box"
      size="md"
      :title="planForm.id ? '编辑商品' : '新建商品'"
    >
      <div class="space-y-3">
        <div>
          <label :class="LABEL">名称</label>
          <input v-model="planForm.name" :class="INPUT" type="text" />
        </div>
        <div>
          <label :class="LABEL">额度（USD）</label>
          <input v-model.number="planForm.quotaAmount" :class="INPUT" min="0" type="number" />
        </div>
        <div>
          <label :class="LABEL">价格</label>
          <input
            v-model.number="planForm.price"
            :class="INPUT"
            min="0"
            step="0.01"
            type="number"
          />
        </div>
        <div>
          <label :class="LABEL">货币</label>
          <CustomDropdown
            v-model="planForm.currency"
            accent="blue"
            icon="i-lucide-coins"
            :options="CURRENCY_OPTIONS"
            placeholder="选择货币"
          />
        </div>
        <div>
          <label :class="LABEL">排序</label>
          <input v-model.number="planForm.sortOrder" :class="INPUT" type="number" />
        </div>
        <div>
          <label :class="LABEL">描述</label>
          <input v-model="planForm.description" :class="INPUT" type="text" />
        </div>
        <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <input v-model="planForm.enabled" :class="CHECKBOX" type="checkbox" />上架
        </label>
      </div>
      <template #footer>
        <DialogSaveActions
          class="w-full"
          :loading="savingPlan"
          @cancel="planModal = false"
          @save="savePlan"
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
import { ref, watch } from 'vue'
import AppDialog from '@/components/common/app_dialog.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  createPaymentPlanApi,
  deletePaymentPlanApi,
  getPaymentPlansAdminApi,
  updatePaymentPlanApi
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
  CURRENCY_OPTIONS,
  INPUT,
  LABEL,
  LINK,
  TD,
  TD_EMPTY,
  TH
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

const plans = ref([])
const plansLoading = ref(false)
const planModal = ref(false)
const planForm = ref({})
const savingPlan = ref(false)

const loadPlans = async () => {
  plansLoading.value = true
  try {
    const res = await getPaymentPlansAdminApi()
    if (isOk(res)) plans.value = res.data || []
  } finally {
    plansLoading.value = false
  }
}

const openPlanModal = (p) => {
  planForm.value = p
    ? { ...p }
    : {
        name: '',
        quotaAmount: 0,
        price: 0,
        currency: 'CNY',
        sortOrder: 0,
        description: '',
        enabled: true
      }
  planModal.value = true
}

const savePlan = async (closeAfter = false) => {
  const { id, ...data } = planForm.value
  savingPlan.value = true
  const res = id ? await updatePaymentPlanApi(id, data) : await createPaymentPlanApi(data)
  savingPlan.value = false
  if (!isOk(res)) return showToast(msgOf(res, '保存失败'), 'error')
  showToast('已保存', 'success')
  if (!id) planForm.value.id = res.data.id
  if (closeAfter) planModal.value = false
  loadPlans()
}

const confirmDeletePlan = async (item) => {
  const ok = await showConfirm(
    '删除充值商品',
    `确定删除商品「${item.name}」吗？此操作不可恢复。`,
    '确认删除',
    '取消',
    'danger'
  )
  if (!ok) return
  const res = await deletePaymentPlanApi(item.id)
  if (!isOk(res)) return showToast(msgOf(res, '删除失败'), 'error')
  showToast('已删除', 'success')
  loadPlans()
}

watch(
  () => props.active,
  (isActive) => {
    if (isActive) loadPlans()
  },
  { immediate: true }
)
</script>
