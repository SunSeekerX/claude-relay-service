<template>
  <div class="payment-manage-page admin-list-page flex min-h-0 flex-1 flex-col">
    <!-- Tab 切换 + 全局配置入口 -->
    <SegmentedTabs v-model="activeTab" class="mb-4" :tabs="PAYMENT_TABS" variant="underline">
      <template #extra>
        <button
          class="seg-tabs-extra-btn px-4 py-2 text-sm font-medium transition-colors"
          type="button"
          @click="configModal = true"
        >
          <i class="i-lucide-settings mr-1" />全局配置
        </button>
      </template>
    </SegmentedTabs>

    <PaymentConfigDialog v-model="configModal" />
    <PaymentPlansTab v-show="activeTab === 'plans'" :active="activeTab === 'plans'" />
    <PaymentProvidersTab v-show="activeTab === 'providers'" :active="activeTab === 'providers'" />
    <PaymentOrdersTab v-show="activeTab === 'orders'" :active="activeTab === 'orders'" />
    <PaymentDashboardTab v-show="activeTab === 'dashboard'" :active="activeTab === 'dashboard'" />
  </div>
</template>

<script setup>
import { ref } from 'vue'
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import PaymentConfigDialog from '@/components/payment/payment_config_dialog.vue'
import PaymentDashboardTab from '@/components/payment/payment_dashboard_tab.vue'
import PaymentOrdersTab from '@/components/payment/payment_orders_tab.vue'
import PaymentPlansTab from '@/components/payment/payment_plans_tab.vue'
import PaymentProvidersTab from '@/components/payment/payment_providers_tab.vue'
import { PAYMENT_TABS } from '@/components/payment/payment_constants'

const activeTab = ref('dashboard')
const configModal = ref(false)
</script>
