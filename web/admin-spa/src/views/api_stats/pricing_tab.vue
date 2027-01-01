<template>
  <div class="tab-content pricing-tab">
    <div class="pricing-card glass-strong rounded-2xl p-3 shadow-xl sm:rounded-2xl sm:p-4">
      <ModelPricingSection readonly />
    </div>
  </div>
</template>

<script setup>
import ModelPricingSection from '@/components/settings/model_pricing_section.vue'
</script>

<style scoped>
@media (min-width: 768px) {
  .pricing-tab,
  .pricing-card {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
}
</style>
