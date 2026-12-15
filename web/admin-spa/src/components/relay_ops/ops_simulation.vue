<template>
  <section class="ops-pane">
    <form class="ops-controls" @submit.prevent="simulate">
      <label
        >Key
        <input
          v-model="keyword"
          aria-label="搜索 Key 名称"
          placeholder="按名称搜索"
          type="search"
        />
      </label>
      <select v-model="form.keyId" aria-label="选择 API Key" required>
        <option value="">选择 Key</option>
        <option v-for="item in keys" :key="item.id" :value="item.id">
          {{ item.name }} · {{ item.id.slice(0, 8) }}
        </option>
      </select>
      <select v-model="form.format" aria-label="协议">
        <option value="openai-responses">OpenAI Responses</option>
        <option value="openai-chat">OpenAI Chat</option>
        <option value="claude-messages">Claude Messages</option>
        <option value="gemini-generate">Gemini Generate</option>
      </select>
      <select v-model="form.routeCode" aria-label="调用入口">
        <option value="">按 Key 默认入口</option>
        <option v-for="item in routes" :key="item.code" :value="item.code">
          {{ item.name }} · {{ item.code }}
        </option>
      </select>
      <select v-if="openAI" v-model="form.serviceTier" aria-label="服务档位">
        <option value="">未指定档位</option>
        <option v-for="tier in tiers" :key="tier" :value="tier">
          {{ tier === 'fast' ? 'Fast（Priority 别名）' : formatServiceTier(tier) }}
        </option>
      </select>
      <select v-if="!form.routeCode" v-model="form.provider" aria-label="原有绑定平台">
        <option value="">协议默认平台</option>
        <option v-for="(v, k) in providers" :key="k" :value="k">{{ v.label }}</option>
      </select>
      <input
        v-model.trim="form.model"
        aria-label="模拟模型"
        list="ops-models"
        maxlength="200"
        placeholder="模型名或入口别名"
        required
      />
      <datalist id="ops-models"><option v-for="id in models" :key="id" :value="id" /></datalist>
      <button class="ops-primary" :disabled="busy || !form.keyId || !form.model">
        <i class="i-lucide-route" />{{ busy ? '正在检查' : '模拟路由' }}
      </button>
    </form>
    <p class="ops-muted">
      按当前入口、权限与账户快照估算。不会发起推理、扣费、绑定会话或占用并发。会话黏性、临时限流、客户端和授权状态以真实请求为准。
    </p>
    <p v-if="error" class="ops-warn" role="alert">{{ error }}</p>
    <div v-if="result" class="ops-trace">
      <ol>
        <li v-for="step in result.steps" :key="step.name">
          <i
            :class="
              step.state === 'blocked'
                ? 'i-lucide-circle-x ops-bad'
                : step.state === 'unknown'
                  ? 'i-lucide-circle-help ops-warn-text'
                  : 'i-lucide-circle-check ops-good'
            "
          />
          <b>{{ step.name }}</b
          ><span>{{ step.detail }}</span>
        </li>
      </ol>
      <div class="ops-callout">
        <small>{{ result.keyName }} · {{ result.route || '入口检查' }}</small>
        <strong>{{
          result.chosen?.name || (result.state === 'unknown' ? '等待实际复检' : '当前无法转发')
        }}</strong>
        <span v-if="result.pricing"
          >标准价每百万 Token · 输入 {{ money(result.pricing.input) }} · 输出
          {{ money(result.pricing.output) }}</span
        >
        <span v-if="result.counts"
          >候选 {{ result.counts.total }} · 可用 {{ result.counts.ready }} · 待复检
          {{ result.counts.unknown }} · 排除 {{ result.counts.blocked }}</span
        >
      </div>
    </div>
    <div class="ops-scroll">
      <table>
        <thead>
          <tr>
            <th>账户</th>
            <th>类型</th>
            <th>目标模型</th>
            <th>优先级</th>
            <th>剩余并发</th>
            <th>状态</th>
            <th>依据</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in result?.candidates" :key="item.platform + item.id">
            <td>{{ item.name }}</td>
            <td>{{ item.platform }}</td>
            <td>{{ item.model }}</td>
            <td>{{ item.priority }}</td>
            <td>{{ item.availableSlots ?? '—' }}</td>
            <td
              :class="
                item.state === 'ready'
                  ? 'ops-good'
                  : item.state === 'blocked'
                    ? 'ops-bad'
                    : 'ops-warn-text'
              "
            >
              {{ label[item.state] }}
            </td>
            <td>{{ item.reason }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="!result?.candidates.length" class="ops-empty">
        {{
          busy
            ? '正在检查本地快照'
            : result
              ? '没有可展示的候选账户'
              : '选择 Key 和协议，输入模型名即可查看预计路径。'
        }}
      </div>
    </div>
  </section>
</template>
<script setup>
import { computed, reactive, ref, onBeforeUnmount, watch } from 'vue'
import { getApiKeysWithParamsApi, getRelayRoutesApi, relayOpsApi as api } from '@/libs/http_apis'
import { formatServiceTier } from '@/libs/relay_observation'
import { money, label, unwrap } from './helpers'
const props = defineProps({prefill: {type: Object,required:true}, refreshId: {type: Number,required:true}})
const original = props.prefill
const tiers = ['auto', 'default', 'priority', 'fast', 'flex', 'ultrafast']
const requestedTier = Object.hasOwn(original, 'requestedServiceTier')
  ? original.requestedServiceTier
  : original.serviceTier
const keyword = ref(''),
  keys = ref([]),
  routes = ref([]),
  providers = ref({}),
  busy = ref(false),
  error = ref(''),
  result = ref(null)
const form = reactive({
  keyId: original.keyId ?? '',
  format: original.format || 'openai-responses',
  routeCode: original.route === '默认' ? '' : (original.route ?? ''),
  provider: '',
  serviceTier: tiers.includes(requestedTier) ? requestedTier : '',
  model: original.requested || original.model || ''
})
const openAI = computed(() => ['openai-responses', 'openai-chat'].includes(form.format))
const models = computed(() =>
  Object.keys(routes.value.find((x) => x.code === form.routeCode)?.modelMapping ?? {})
)
let timer,
  seq = 0,
  request = 0
const searchKeys = async (run) => {
  try {
    const params = new URLSearchParams({
      page: '1',
      pageSize: '30',
      search: keyword.value,
      searchMode: 'name'
    })
    const data = await unwrap(getApiKeysWithParamsApi(params.toString()))
    if (run !== seq) return
    const list = data.items.map(({ id, name }) => ({ id, name }))
    if (form.keyId && !list.some((row) => row.id === form.keyId))
      list.unshift(
        keys.value.find((row) => row.id === form.keyId) ?? { id: form.keyId, name: '历史 Key' }
      )
    keys.value = list
  } catch (e) {
    if (run === seq) error.value = e.message
  }
}
const loadRoutes = async () => {
  try {
    const response = await unwrap(getRelayRoutesApi())
    routes.value = response.routes
    providers.value = response.providers
  } catch (e) {
    error.value = e.message
  }
}
const simulate = async () => {
  const run = ++request
  busy.value = true
  error.value = ''
  result.value = null
  try {
    const value = await unwrap(
      api.simulate({
        ...form,
        serviceTier: openAI.value ? form.serviceTier : '',
        provider: form.routeCode ? '' : form.provider
      })
    )
    if (run === request) result.value = value
  } catch (e) {
    if (run === request) error.value = e.message
  } finally {
    if (run === request) busy.value = false
  }
}
watch(form, () => {
  request++
  busy.value = false
  result.value = null
})
watch(keyword, () => {
  clearTimeout(timer)
  const run = ++seq
  timer = setTimeout(() => searchKeys(run), 220)
})
watch(
  () => props.refreshId,
  () => {
    loadRoutes()
    searchKeys(++seq)
    if (result.value) simulate()
  },
  { immediate: true }
)
onBeforeUnmount(() => {
  clearTimeout(timer)
  seq++
  request++
})
</script>
