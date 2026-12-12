<template>
  <section class="ops-pane">
    <div class="ops-bar">
      <div class="ops-controls">
        <div class="ops-segment">
          <button
            v-for="(title, id) in views"
            :key="id"
            :aria-pressed="tab === id"
            @click="tab = id"
          >
            {{ title }}
          </button>
        </div>
        <span class="ops-muted"
          >检查 {{ prices?.checked ?? '—' }} 个模型 · {{ when(prices?.at) }}</span
        >
      </div>
      <div class="ops-controls">
        <button @click="tab = 'missing'">缺价 {{ prices?.missing ?? '—' }}</button>
        <button :disabled="busy" @click="runPrices">检查本地价表</button>
      </div>
    </div>
    <p v-if="error" class="ops-warn" role="alert">{{ error }}</p>
    <template v-if="tab === 'checks'">
      <form class="ops-controls" @submit.prevent="configure">
        <select v-model="selected" aria-label="检查账户">
          <option value="">选择需要检查的账户</option>
          <option
            v-for="item in accounts"
            :key="item.type + item.id"
            :value="item.type + ':' + item.id"
          >
            {{ item.name }} · {{ item.type }}
          </option>
        </select>
        <select v-model="interval" aria-label="检查周期">
          <option v-for="n in [1, 6, 12, 24]" :key="n" :value="n">每 {{ n }} 小时</option>
        </select>
        <button class="ops-primary" :disabled="busy || !selected">保存检查计划</button>
      </form>
      <p class="ops-muted">
        定时检查仅获取模型目录。采纳后更新目录快照，保持账户模型权限、映射和内部定价不变。
      </p>
      <div class="ops-scroll">
        <table>
          <thead>
            <tr>
              <th>账户</th>
              <th>周期</th>
              <th>上次检查</th>
              <th>下次检查</th>
              <th>检查结果</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in checks" :key="row.key">
              <td>
                {{ row.name }}<small>{{ row.type }}</small>
              </td>
              <td>{{ row.interval }} 小时</td>
              <td>{{ when(row.last) }}</td>
              <td>{{ when(row.next) }}</td>
              <td :class="row.error ? 'ops-bad' : row.pending ? 'ops-warn-text' : ''">
                {{
                  row.error ||
                  (row.pending ? diffText(row.pending.counts) : row.last ? '已检查' : '等待检查')
                }}
              </td>
              <td>
                <div class="ops-controls">
                  <button :disabled="busy || row.deleted" @click="edit(row)">编辑</button>
                  <button :disabled="busy || !row.pending" @click="review(row)">查看变化</button>
                  <button :disabled="busy || row.deleted" @click="run(row)">立即检查</button>
                  <button :disabled="busy" @click="disable(row)">停用</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!checks.length" class="ops-empty">
          {{ busy ? '加载中' : '尚未启用检查。选择账户和周期后保存。' }}
        </div>
      </div>
    </template>
    <template v-if="tab === 'missing'">
      <p class="ops-muted">价格文件更新时间 {{when(prices?.sourceUpdatedAt)}} · 本次比较发现 {{prices?.changed ?? 0}} 项变更</p>
      <p v-if="prices?.omitted || prices?.missing>prices?.unpriced?.length" class="ops-warn">本次有 {{prices?.omitted ?? 0}} 个型号超出巡检上限，已列出 {{prices?.unpriced?.length}} 个缺价型号。</p>
      <p class="ops-muted">
        仅检查本地已知模型的计价依据。缺价可能导致生成请求被拒绝，可前往系统设置核对完整价格。
      </p>
      <div class="ops-scroll">
        <table>
          <thead>
            <tr>
              <th>模型名称</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in prices?.unpriced" :key="item">
              <td>{{ item }}</td>
              <td class="ops-warn-text">缺少有效单价</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!prices?.unpriced?.length" class="ops-empty">
          {{ prices ? '本次检查未发现缺价模型' : '暂未取得价表，请检查本地价格源' }}
        </p>
      </div>
    </template>
    <template v-if="tab === 'log'">
      <form class="ops-controls" @submit.prevent="searchLog">
        <input
          v-model.trim="search"
          aria-label="搜索变更"
          placeholder="账户、模型或变更内容"
          type="search"
        /><button>查询</button>
      </form>
      <div class="ops-scroll">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>变更对象</th>
              <th>变更内容</th>
              <th>操作人</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in log.rows" :key="i">
              <td>{{ when(row.at) }}</td>
              <td>
                {{ row.name || row.model || row.account || '—' }}<small>{{ row.platform }}</small>
              </td>
              <td>
                {{ row.reason }}<small>{{ diffText(row.counts) }}</small>
              </td>
              <td>{{ row.actor || '系统' }}</td>
              <td><button @click="show(row)">查看详情</button></td>
            </tr>
          </tbody>
        </table>
        <div v-if="!log.rows.length" class="ops-empty">{{ busy ? '加载中' : '暂无变更记录' }}</div>
      </div>
      <AppPagination
        :current-page="page"
        :page-size="50"
        :page-sizes="[50]"
        :total="log.total"
        @current-change="(v) => (page = v)"
      />
    </template>
    <AppDialog v-model="dialog" size="lg" :title="change ? '确认目录变化' : '变更详情'">
      <div class="ops ops-dialog">
        <b>{{ details.name || details.model || details.account }} · {{ details.reason }}</b>
        <p v-if="dialogError" class="ops-warn">{{ dialogError }}</p>
        <p v-if="details.complete === false" class="ops-warn">
          上游目录不完整，不能据此判断下架或覆盖现有目录。
        </p>
        <div v-if="details.category === 'price'" class="ops-scroll">
          <table>
            <thead>
              <tr>
                <th>字段</th>
                <th>修改前</th>
                <th>修改后</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(title, key) in fields" :key="key">
                <td>{{ title }}</td>
                <td>{{ price(details.before, key) }}</td>
                <td>{{ price(details.after, key) }}</td>
              </tr>
              <tr v-for="row in details.changes" :key="row.field">
                <td class="ops-wrap">{{ row.field }}</td>
                <td>{{ rate(row.field, row.before) }}</td>
                <td>{{ rate(row.field, row.after) }}</td>
              </tr>
            </tbody>
          </table>
          <p class="ops-muted">Token 单价按每百万 Token 美元价显示，其他单价以字段所示单位为准。</p>
          <p class="ops-wrap">新增能力 {{details.added?.join('、') || '—'}}</p>
          <p class="ops-wrap">移除能力 {{details.removed?.join('、') || '—'}}</p>
        </div>
        <template v-else>
          <section v-for="(title, k) in categories" :key="k">
            <b>{{ title }} · {{ details[k]?.length ?? 0 }}</b>
            <p class="ops-wrap">{{ details[k]?.join('、') || '—' }}</p>
          </section>
          <p v-if="!change" class="ops-muted">历史变动每类最多列出 40 个模型。</p>
        </template>
      </div>
      <template v-if="change" #footer>
        <button class="ops-button" :disabled="busy" @click="decide('ignore')">忽略本次变化</button>
        <button
          class="ops-button ops-primary"
          :disabled="busy || !details.complete"
          @click="decide('accept')"
        >
          确认采纳目录
        </button>
      </template>
    </AppDialog>
  </section>
</template>
<script setup>
import { ref, watch, onBeforeUnmount } from 'vue'
import { relayOpsApi as api } from '@/libs/http_apis'
import AppDialog from '@/components/common/app_dialog.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import { showToast } from '@/libs/tools'
import { unwrap, when, money } from './helpers'
const props = defineProps({accounts: {type: Array,required:true}, refreshId: {type: Number,required:true}})
const tab = ref('checks'),
  views = { checks: '账户检查', log: '变更历史', missing: '缺价清单' }
const categories = { added: '新增', removed: '下架', unpriced: '缺价' }
const rate = (field,value) => value == null ? '—' : money(field.includes('token') ? value*1e6 : value)
const fields = {
  input: '输入',
  output: '输出',
  read: '缓存读取',
  write: '缓存写入',
  context: '上下文',
  maxOutput: '最大输出'
}
const price = (row, key) =>
  row?.[key] == null
    ? '—'
    : ['context', 'maxOutput'].includes(key)
      ? row[key]
      : money(row[key] * 1e6)
const selected = ref(''),
  interval = ref(6),
  checks = ref([]),
  prices = ref(null),
  log = ref({ rows: [], total: 0 }),
  busy = ref(false),
  error = ref(''),
  page = ref(1),
  search = ref('')
const dialog = ref(false),
  dialogError = ref(''),
  details = ref({}),
  change = ref(null)
const diffText = (counts) =>
  counts ? '新增 ' + counts[0] + ' · 下架 ' + counts[1] + ' · 缺价 ' + counts[2] : ''
let seq = 0
const load = async () => {
  const run = ++seq
  try {
    const [state, records] = await Promise.all([
      unwrap(api.checks()),
      unwrap(api.records({ kind: 'changes', search: search.value, page: page.value }))
    ])
    if (run !== seq) return
    checks.value = state.checks
    prices.value = state.prices
    log.value = records
    error.value = ''
  } catch (e) {
    if (run === seq) error.value = e.message
  }
}
const perform = async (fn) => {
  if (busy.value) return
  busy.value = true
  error.value = ''
  dialogError.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    if (dialog.value) dialogError.value = e.message
    else error.value = e.message
  } finally {
    busy.value = false
  }
}
const configure = () =>
  perform(async () => {
    const [type, id] = selected.value.split(':')
    await unwrap(api.configure({ type, id, interval: interval.value }))
    showToast('已保存检查计划', 'success')
  })
const edit = (row) => {
  selected.value = row.key
  interval.value = row.interval
}
const disable = (row) =>
  perform(async () => {
    await unwrap(api.configure({ type: row.type, id: row.id, interval: 0 }))
  })
const run = (row) =>
  perform(async () => {
    const result = await unwrap(api.check({ type: row.type, id: row.id }))
    showToast(result.error || '检查完成', result.error ? 'error' : 'success')
  })
const runPrices = () =>
  perform(async () => {
    const result = await unwrap(api.prices())
    showToast(result ? '本地价格检查完成' : '暂无价表', result ? 'success' : 'warning')
  })
const searchLog = () => {
  if (page.value === 1) load()
  else page.value = 1
}
const show = (row) => {
  change.value = null
  details.value = row
  dialogError.value = ''
  dialog.value = true
}
const review = (row) =>
  perform(async () => {
    const params = { type: row.type, id: row.id, changeId: row.pending.id }
    const result = await unwrap(api.pending(params))
    details.value = { ...result, name: row.name, reason: '待确认' }
    change.value = params
    dialog.value = true
  })
const decide = (action) =>
  perform(async () => {
    await unwrap(api.decide({ ...change.value, action }))
    dialog.value = false
    showToast(action === 'accept' ? '已采纳目录' : '已忽略变更', 'success')
  })
watch([page, () => props.refreshId, tab], load, { immediate: true })
onBeforeUnmount(() => seq++)
</script>
