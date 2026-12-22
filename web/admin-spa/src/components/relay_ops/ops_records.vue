<template>
  <section class="ops-pane">
    <div class="ops-bar">
      <div class="ops-controls">
        <select v-model="type" aria-label="记录类别">
          <option value="incidents">全部异常</option>
          <option value="billing">计费巡检</option>
          <option value="unmetered">输出后未计量失败</option>
          <option value="health">健康告警</option>
          <option value="request">失败和慢请求</option>
          <option value="samples">近期请求</option>
        </select>
        <select v-model="range" aria-label="记录时间">
          <option value="">30 天内</option>
          <option v-for="(t, k) in windows" :key="k" :value="k">{{ t }}</option>
        </select>
        <form class="ops-controls" @submit.prevent="submit">
          <input
            v-model.trim="query"
            aria-label="搜索记录"
            placeholder="请求或响应 ID、模型、错误码"
            type="search"
          />
          <button type="submit">查询</button><button type="button" @click="clear">重置</button>
        </form>
      </div>
      <span v-if="activeScope" class="ops-muted">当前筛选 {{ activeScope }}</span>
      <span v-else class="ops-muted">仅保留诊断字段，按数量和时间滚动</span>
    </div>
    <p v-if="error" class="ops-warn" role="alert">{{ error }}</p>
    <div class="ops-scroll">
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>分类 / 结果</th>
            <th>模型</th>
            <th>账户 / 入口</th>
            <th>诊断</th>
            <th>HTTP / 中转</th>
            <th>端到端首字 / 总耗时</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in data.rows" :key="i">
            <td>{{ when(row.at) }}</td>
            <td
              :class="
                row.recovered || (!row.category && row.outcome === 'ok') ? 'ops-good' : 'ops-bad'
              "
            >
              {{ resultLabel(row) }}
            </td>
            <td>{{ row.model }}</td>
            <td>
              {{ name(row) }}<small>{{ row.route }}</small>
            </td>
            <td class="ops-wrap">
              {{ row.reason }}<small>{{ row.code || row.terminal }}</small>
              <small v-if="tierChange(row)" class="ops-warn-text">{{ tierChange(row) }}</small>
            </td>
            <td>
              {{ row.transport === 'ws' ? 'WS' : row.status || '—' }} /
              {{ row.forwarded === false ? '未转发' : row.relayStatus || row.status || '—' }}
            </td>
            <td>
              {{ duration(row.firstTokenMs) }} / {{ duration(row.durationMs) }}
              <small v-if="row.timings?.afterBodyFirstTokenMs != null">
                解析后 {{ duration(row.timings.afterBodyFirstTokenMs) }}
              </small>
            </td>
            <td><button @click="current = row">详情</button></td>
          </tr>
        </tbody>
      </table>
      <div v-if="!data.rows.length" class="ops-empty">
        {{ loading ? '加载中' : '当前范围暂无记录' }}
      </div>
    </div>
    <AppPagination
      :current-page="page"
      :page-size="50"
      :page-sizes="[50]"
      :total="data.total"
      @current-change="(v) => (page = v)"
    />
    <AppDialog
      :model-value="!!current"
      size="lg"
      title="请求诊断"
      @update:model-value="current = null"
    >
      <div v-if="current" class="ops ops-dialog">
        <b>{{ current.reason }}</b>
        <dl class="ops-fields">
          <dt>记录时间</dt>
          <dd>{{ when(current.at) }}</dd>
          <dt>请求 ID</dt>
          <dd>{{ current.requestId || '—' }}</dd>
          <template v-for="[title, id] in upstreamIds(current)" :key="title">
            <dt>{{ title }}</dt>
            <dd>{{ id }}</dd>
          </template>
          <dt>平台与账户</dt>
          <dd>{{ current.platform || '—' }} · {{ name(current) }}</dd>
          <dt>入口与选择依据</dt>
          <dd>{{ current.route || '—' }} · {{ current.selection || '未记录' }}</dd>
          <dt>模型链路</dt>
          <dd>
            {{ [current.requested, current.mapped, current.model].filter(Boolean).join(' → ') }}
          </dd>
          <dt>协议终态</dt>
          <dd>{{ current.terminal || '—' }} {{ current.code }}</dd>
          <template v-if="current.forwarded != null">
            <dt>上游统计</dt>
            <dd>
              {{
                current.eligible
                  ? '计入上游成功率'
                  : current.forwarded
                    ? '不计入上游成功率'
                    : '本地拒绝，未转发'
              }}
              <span v-if="current.broken"> · 流内失败</span>
              <span v-if="current.disconnected"> · 客户端已断开</span>
              <span v-if="current.interrupted"> · 客户端主动中断</span>
            </dd>
          </template>
          <dt>费用</dt>
          <dd>
            {{ current.source === 'ultrafast-unpriced' ? '待核实，未扣款' : money(current.cost) }}
            {{ current.source }}
            <span v-if="current.tokenCountEstimate"> · 按可见内容估算</span>
            <span v-else-if="current.unmeteredFailure"> · 未计量，未扣费</span>
          </dd>
          <template
            v-if="
              current.requestedServiceTier || current.upstreamServiceTier || current.serviceTier
            "
          >
            <template v-if="Object.hasOwn(current, 'requestedServiceTier')">
              <dt>请求档位</dt>
              <dd>{{ formatServiceTier(current.requestedServiceTier) || '未指定' }}</dd>
              <dt>上游回报</dt>
              <dd>
                {{ formatServiceTier(current.upstreamServiceTier) || '未回报' }}
                <span v-if="tierChangeLabel(current)" class="ops-warn-text">
                  · {{ tierChangeLabel(current) }}</span
                >
              </dd>
              <dt>计费档位</dt>
              <dd>{{ formatServiceTier(current.serviceTier) || '—' }}</dd>
            </template>
            <template v-else
              ><dt>历史档位</dt>
              <dd>{{ formatServiceTier(current.serviceTier) }}</dd></template
            >
          </template>
          <template v-if="current.category === 'billing'"
            ><dt>价表 / 实际成本</dt>
            <dd>{{ money(current.baseCost) }} / {{ money(current.realCost) }}</dd></template
          >
          <template v-if="current.category === 'health'"
            ><dt>最近 5 分钟</dt>
            <dd>
              {{ current.total }} 次 · 客户完成 {{ percent(current.success) }} · 端到端首字 P95
              {{ duration(current.firstP95) }}
            </dd>
            <template v-if="current.upstream != null">
              <dt v-if="current.broken != null">流内失败</dt>
              <dd v-if="current.broken != null">
                {{ current.broken }} 次，其中输出后未计量 {{ current.unmeteredFailures }} 次
              </dd>
              <dt>上游成功率</dt>
              <dd>
                {{ percent(current.upstreamSuccess) }} · 有效 {{ current.upstream }} 次 · 下限
                {{ current.minSuccess }}%
              </dd>
              <dt>{{ Object.hasOwn(current, 'afterBodyP95') ? '解析后首字' : '历史首字' }}</dt>
              <dd>
                <span v-if="current.afterBodyP95 != null"
                  >P95 {{ duration(current.afterBodyP95) }} ·
                </span>
                超过 {{ duration(current.firstLimit) }} 的请求 {{ current.firstOver }} /
                {{ current.firstChecked }}
              </dd>
            </template></template
          >
          <template v-if="current.timings">
            <dt>上游尝试</dt>
            <dd>{{ current.timings.upstreamAttempts ?? '—' }}</dd>
            <dt>端到端首字</dt>
            <dd>{{ duration(current.firstTokenMs) }}</dd>
            <template v-for="field in timingFields" :key="field.key"
              ><dt :title="field.description">{{ field.label }}</dt>
              <dd>{{ duration(current.timings[field.key]) }}</dd></template
            >
          </template>
          <template v-if="current.requestId && !current.hasDetail">
            <dt>请求明细</dt>
            <dd>{{ current.forwarded === false ? '准入阶段未生成明细' : '未采集或已过期' }}</dd>
          </template>
        </dl>
      </div>
      <template #footer>
        <button class="ops-button" :disabled="!current?.keyId" @click="$emit('simulate', current)">
          模拟当前路由
        </button>
        <button class="ops-button" :disabled="!current?.hasDetail" @click="openDetail">
          查请求明细
        </button>
      </template>
    </AppDialog>
    <RequestDetailModal :request-id="detailId" :show="!!detailId" @close="detailId = ''" />
  </section>
</template>
<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import AppPagination from '@/components/common/app_pagination.vue'
import RequestDetailModal from '@/components/admin/request_detail_modal.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import { relayOpsApi as api } from '@/libs/http_apis'
import { duration, percent, money, when, windows, unwrap, label } from './helpers'
import {
  formatServiceTier,
  upstreamIds,
  tierChange,
  tierChangeLabel,
  timingFields
} from '@/libs/relay_observation'
const props = defineProps({
  scope: { type: Object, required: true },
  accounts: { type: Array, required: true },
  refreshId: { type: Number, required: true }
})
defineEmits(['simulate'])
const filters = ref({ ...props.scope }),
  type = ref(props.scope.range ? 'samples' : 'incidents'),
  range = ref(props.scope.range ?? '')
const query = ref(''),
  search = ref(''),
  current = ref(null),
  detailId = ref(''),
  page = ref(1),
  loading = ref(false),
  error = ref('')
const data = ref({ rows: [], total: 0 })
const name = (row) =>
  props.accounts.find((a) => a.id === row.account && a.type === row.platform)?.name ||
  row.account ||
  '—'
const activeScope = computed(() =>
  filters.value.account
    ? name(filters.value)
    : filters.value.model || filters.value.platform || filters.value.route
)
const resultLabel = (row) => {
  if (row.recovered) return '已恢复'
  if (row.unmeteredFailure) return '未计量失败'
  if (row.interrupted) return '已中断'
  return label[row.category ?? row.outcome]
}
const openDetail = () => {
  detailId.value = current.value.requestId
  current.value = null
}
let seq = 0
const load = async () => {
  const run = ++seq
  error.value = ''
  loading.value = true
  try {
    const result = await unwrap(
      api.records({
        ...filters.value,
        range: range.value,
        search: search.value,
        page: page.value,
        kind: type.value === 'samples' ? 'samples' : 'incidents',
        category: ['billing', 'request', 'health', 'unmetered'].includes(type.value) ? type.value : ''
      })
    )
    if (run === seq) data.value = result
  } catch (e) {
    if (run === seq) {
      error.value = e.message
      data.value = { rows: [], total: 0 }
    }
  } finally {
    if (run === seq) loading.value = false
  }
}
const submit = () => {
  search.value = query.value
  page.value = 1
  load()
}
const clear = () => {
  filters.value = {}
  query.value = ''
  range.value = ''
  submit()
}
watch([type, range], () => {
  if (page.value !== 1) page.value = 1
  else load()
})
watch([page, () => props.refreshId], load, { immediate: true })
onBeforeUnmount(() => seq++)
</script>
