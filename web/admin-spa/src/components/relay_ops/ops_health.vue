<template>
  <section class="ops-pane">
    <div class="ops-bar">
      <div class="ops-controls">
        <div aria-label="时间范围" class="ops-segment">
          <button
            v-for="(text, id) in windows"
            :key="id"
            :aria-pressed="range === id"
            @click="range = id"
          >
            {{ text }}
          </button>
        </div>
        <select v-model="group" aria-label="分组方式">
          <option v-for="(text, id) in dimension" :key="id" :value="id">按{{ text }}</option>
        </select>
        <input
          v-model.trim="search"
          aria-label="筛选统计"
          :placeholder="'筛选' + dimension[group]"
          type="search"
        />
      </div>
      <div class="ops-controls">
        <span class="ops-muted">{{ loading ? '更新中' : when(data.at) }}</span>
        <label><input v-model="auto" type="checkbox" />30 秒刷新</label>
        <button @click="showCapacity = true">
          可用账户 {{ available }} / {{ accounts.length }}
        </button>
      </div>
    </div>
    <p v-if="error" class="ops-warn" role="alert">{{ error }}</p>
    <p
      v-if="data.lastFailure || data.overflow || data.groupCount > data.rows.length"
      class="ops-warn"
    >
      <span v-if="data.lastFailure">上次监控写入或巡检异常 {{ when(data.lastFailure) }}。</span>
      <span v-if="data.overflow">{{ data.overflow }} 次请求仅进入合并统计。</span>
      <span v-if="data.groupCount > data.rows.length"
        >展示请求量最高的 {{ data.rows.length }} 组。</span
      >
    </p>
    <div class="ops-stats">
      <div v-for="item in stats" :key="item[0]">
        <span>{{ item[0] }}</span
        ><strong>{{ item[1] }}</strong>
      </div>
    </div>
    <div class="ops-chart">
      <div class="ops-bar">
        <b>请求分布</b>
        <span class="ops-muted"
          >{{ data.step === 3600000 ? '每小时' : '每分钟' }} ·
          {{ when(data.timeline?.[0]?.at) }}</span
        >
        <div class="ops-controls">
          <span class="ops-good">● 完成</span><span class="ops-bad">● 异常 / 未确认</span>
        </div>
      </div>
      <div v-if="total.total" aria-label="按时间排列的请求分布" class="ops-bars">
        <div
          v-for="bucket in data.timeline"
          :key="bucket.at"
          :title="
            when(bucket.at) +
            ' · ' +
            bucket.total +
            ' 次 · 完成 ' +
            bucket.ok +
            ' 次 · 首字 P95 ' +
            duration(bucket.firstP95)
          "
        >
          <i :style="{ height: ((bucket.total - bucket.ok) * 100) / peak + '%' }" /><i
            :style="{ height: (bucket.ok * 100) / peak + '%' }"
          />
        </div>
      </div>
      <div v-else class="ops-quiet">等待当前时段的请求</div>
    </div>
    <div class="ops-scroll">
      <table>
        <thead>
          <tr>
            <th>{{ dimension[group] }}</th>
            <th>状态</th>
            <th>请求</th>
            <th>HTTP 成功</th>
            <th>协议完成</th>
            <th>首字 P50 / P95</th>
            <th>总耗时 P95</th>
            <th>输出 t/s</th>
            <th>限流</th>
            <th>流中断</th>
            <th>断开</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in rows" :key="index">
            <td>
              <b>{{ title(row) }}</b>
            </td>
            <td>
              <span :class="status(row)[0]">{{ status(row)[1] }}</span>
            </td>
            <td>{{ row.total }}</td>
            <td>{{ percent(row.httpSuccess) }}</td>
            <td>{{ percent(row.success) }}</td>
            <td>{{ duration(row.firstP50) }} / {{ duration(row.firstP95) }}</td>
            <td>{{ duration(row.durationP95) }}</td>
            <td>{{ row.tps ?? '—' }}</td>
            <td>{{ row.limited }}</td>
            <td>{{ row.broken }} · {{ percent(row.interruption) }}</td>
            <td>{{ row.cancelled }}</td>
            <td>
              <button
                :disabled="!row[group] || row[group].includes('超过统计上限')"
                @click="inspect(row)"
              >
                看请求
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="!rows.length" class="ops-empty">
        {{
          loading
            ? '正在加载统计'
            : search
              ? '没有匹配的记录'
              : '暂无流量。统计从本次升级后开始累积。'
        }}
      </div>
    </div>
    <div class="ops-foot">
      当前时间桶包含进行中的时段。分位数按直方图估算，输出速度仅统计有首字和用量的完整流。未确认
      {{ total.unconfirmed ?? 0 }} 次。
    </div>
    <AppDialog v-model="showCapacity" size="xl" title="账户容量快照">
      <div class="ops ops-dialog">
        <p class="ops-muted">
          可用账户按本地状态判断。剩余并发
          {{ remaining }}，仅统计已配置并发上限且可读取占用的可用账户。
        </p>
        <div class="ops-scroll">
          <table>
            <thead>
              <tr>
                <th>账户</th>
                <th>平台</th>
                <th>状态</th>
                <th>剩余并发</th>
                <th>依据</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in accounts" :key="item.type + item.id">
                <td>{{ item.name }}</td>
                <td>{{ item.type }}</td>
                <td>{{ label[item.state] }}</td>
                <td>{{ item.slots ?? '—' }}</td>
                <td>{{ item.reason }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </AppDialog>
  </section>
</template>
<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { relayOpsApi as api } from '@/libs/http_apis'
import AppDialog from '@/components/common/app_dialog.vue'
import { unwrap, windows, dimension, duration, percent, when, label } from './helpers'
const props = defineProps({accounts: {type: Array,required:true}, settings: {type: Object,required:true}, refreshId: {type: Number,required:true}})
const emit = defineEmits(['inspect'])
const group = ref('model'),
  range = ref('1h'),
  data = ref({ rows: [] }),
  loading = ref(false),
  auto = ref(true),
  error = ref(''),
  search = ref(''),
  showCapacity = ref(false)
let seq = 0
const load = async () => {
  const run = ++seq
  loading.value = true
  try {
    const next = await unwrap(api.health({ group: group.value, range: range.value }))
    if (seq === run) {
      data.value = next
      error.value = ''
    }
  } catch (e) {
    if (seq === run) error.value = e.message
  } finally {
    if (seq === run) loading.value = false
  }
}
watch(
  [range, group],
  () => {
    search.value = ''
    data.value = { rows: [] }
    load()
  },
  { immediate: true }
)
watch(() => props.refreshId, load)
const timer = setInterval(() => {
  if (auto.value && !document.hidden && !loading.value) load()
}, 30000)
onBeforeUnmount(() => {
  clearInterval(timer)
  seq++
})
const available = computed(() => props.accounts.filter((x) => x.state === 'ready').length)
const remaining = computed(() => {
  const values = props.accounts.filter((x) => x.state === 'ready' && x.slots !== null)
  return values.length ? values.reduce((sum, x) => sum + x.slots, 0) : '—'
})
const total = computed(() => data.value.total ?? {})
const peak = computed(() => Math.max(1, ...(data.value.timeline ?? []).map((row) => row.total)))
const title = (row) =>
  group.value === 'account'
    ? (props.accounts.find((a) => a.type === row.platform && a.id === row.account)?.name ??
        row.account) ||
      '未选号'
    : row[group.value] || '未分配'
const rows = computed(() =>
  data.value.rows.filter((row) => title(row).toLowerCase().includes(search.value.toLowerCase()))
)
const stats = computed(() => [
  ['请求次数', total.value.total ?? 0],
  ['协议完成率', percent(total.value.success)],
  ['首字 P95', duration(total.value.firstP95)],
  ['流内失败', total.value.broken ?? 0],
  ['限流', total.value.limited ?? 0],
  ['客户端断开', total.value.cancelled ?? 0]
])
const status = (row) => {
  if (row.total < (props.settings.minRequests ?? 10)) return ['ops-muted', '样本较少']
  if (row.success < (props.settings.minSuccess ?? 95)) return ['ops-bad', '异常']
  if (row.firstP95 > (props.settings.firstP95 ?? 15000)) return ['ops-warn-text', '较慢']
  return ['ops-good', '正常']
}
const inspect = (row) =>
  emit('inspect', {
    [group.value]: row[group.value],
    range: range.value,
    ...(group.value === 'account' ? { platform: row.platform } : {})
  })
</script>
