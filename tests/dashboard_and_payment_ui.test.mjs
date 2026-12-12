import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as dashboardRange from '../web/admin-spa/src/libs/dashboard_date_range.js'
import { isOk } from '../web/admin-spa/src/libs/http_envelope.js'
import {
  calculateInclusiveDaysBetween,
  resolveDashboardQueryContext
} from '../web/admin-spa/src/libs/dashboard_date_range.js'
import {
  buildDateRangePreset,
  buildInclusiveMinuteDateRangePreset,
  localDateTimeInputToISOString,
  localDateTimeInputToEndOfMinuteISOString,
  DEFAULT_DATE_RANGE_PRESETS,
  SIMPLE_DATE_RANGE_PRESETS,
  toStoreDateTime
} from '../web/admin-spa/src/libs/time.js'
import { buildPaymentOrderQueryParams } from '../web/admin-spa/src/libs/payment_order_query.js'
import { parseOrderTimeRange } from '../src/modules/payment/payment_order_repository.js'

const loadAdminDep = createRequire(path.resolve('web/admin-spa/package.json'))
const Vue = loadAdminDep('vue')
const compiler = loadAdminDep('vue/compiler-sfc')
const dayjs = loadAdminDep('dayjs')

const renderer = Vue.createRenderer({
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  insert() {},
  remove() {},
  setText() {},
  setElementText() {},
  patchProp() {},
  parentNode: () => null,
  nextSibling: () => null
})

const settle = async () => {
  await Vue.nextTick()
  await new Promise((resolve) => setImmediate(resolve))
  await Vue.nextTick()
}

const mountDateRangePicker = async (props) => {
  const source = await readFile(
    'web/admin-spa/src/components/common/app_date_range_picker.vue',
    'utf8'
  )
  const { descriptor } = compiler.parse(source)
  let script = compiler.compileScript(descriptor, { id: 'adr-picker-test' }).content
  script = script
    .replace(
      /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/gm,
      (_, binding, specifier) => {
        if (specifier === 'vue') {
          return `const ${binding.replace(/\s+as\s+/g, ':')} = Vue;`
        }
        if (specifier === 'dayjs') {
          return `const ${binding} = _dayjs;`
        }
        if (specifier === '@/libs/time.js') {
          return `const ${binding.replace(/\s+as\s+/g, ':')} = timeLib;`
        }
        return `const ${binding} = { render: () => null };`
      }
    )
    .replace('export default', 'return')

  const origDocument = globalThis.document
  const origWindow = globalThis.window
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {}
  }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    innerWidth: 1280,
    innerHeight: 800
  }

  const component = new Function('Vue', '_dayjs', 'timeLib', script)(Vue, dayjs, {
    buildDateRangePreset,
    buildInclusiveMinuteDateRangePreset,
    DEFAULT_DATE_RANGE_PRESETS,
    SIMPLE_DATE_RANGE_PRESETS,
    toStoreDateTime
  })
  component.render = () => Vue.h('div')
  const app = renderer.createApp({ render: () => Vue.h(component, props) })
  app.mount({})
  await settle()

  return {
    state: app._instance.subTree.component.setupState,
    close: () => {
      app.unmount()
      globalThis.document = origDocument
      globalThis.window = origWindow
    }
  }
}

test('近24小时按系统时区含当前桶，刷新时同步控件和四张报表，迟到响应不回写', async () => {
  const source = await readFile('web/admin-spa/src/stores/dashboard.js', 'utf8')
  const requests = []
  const queue = (url) => new Promise((resolve) => {
    requests.push({ url, reply: (data, code = 200) => resolve({ code, data }) })
  })
  const deps = {
    pinia: { defineStore: (_name, setup) => setup },
    vue: Vue,
    '@/libs/http_apis': { getUsageStatsApi: queue, getDashboardApi: queue, getUsageCostsApi: queue },
    '@/libs/http_envelope': { isOk },
    '@/libs/tools': { showToast: () => {} },
    '@/libs/dashboard_date_range': dashboardRange
  }
  const script = source
    .replace(/^import\s+([\s\S]*?)\s+from\s+'([^']+)'/gm, "const $1 = deps['$2']")
    .replace('export const useDashboardStore =', 'return')
  let current = '2026-12-11T07:30:00Z'
  class Clock extends Date {
    constructor(value = current) {
      super(value)
    }
  }
  const store = new Function('deps', 'Date', script)(deps, Clock)()
  store.setTrendGranularity('hour', { silent: true })
  const first = store.refreshChartsData()
  assert.deepEqual(store.dateFilter.value.customRange, ['2026-12-10 16:00:00', '2026-12-11 15:30:00'])
  current = '2026-12-11T08:30:00Z'
  const second = store.refreshChartsData()
  assert.deepEqual(store.dateFilter.value.customRange, ['2026-12-10 17:00:00', '2026-12-11 16:30:00'])
  assert.equal(requests.length, 8)
  for (const { url } of requests.slice(4)) {
    const params = new URL(url, 'http://localhost').searchParams
    assert.equal(params.get('startDate'), '2026-12-10T09:00:00.000Z')
    assert.equal(params.get('endDate'), '2026-12-11T08:30:00.000Z')
  }
  const reply = (index, value) => {
    requests[index].reply([value])
    requests[index + 1].reply({ items: [value], coverage: { value } })
    requests[index + 2].reply({ data: [value] })
    requests[index + 3].reply({ data: [value] })
  }
  reply(4, 'new')
  await second
  reply(0, 'old')
  await first
  assert.deepEqual(store.trendData.value, ['new'])
  assert.deepEqual(store.dashboardModelStats.value, ['new'])
  assert.equal(store.modelStatsMeta.value.coverage.value, 'new')
  assert.deepEqual(store.apiKeysTrendData.value.data, ['new'])
  assert.deepEqual(store.accountUsageTrendData.value.data, ['new'])
  const earlier = store.loadDashboardData()
  const latest = store.loadDashboardData()
  requests[11].reply({})
  requests[12].reply({ totalCosts: { totalCost: 2 } })
  requests[13].reply({ totalCosts: { totalCost: 22 } })
  await latest
  requests[8].reply({})
  requests[9].reply({ totalCosts: { totalCost: 1 } })
  requests[10].reply({ totalCosts: { totalCost: 11 } })
  await earlier
  assert.equal(store.costsData.value.todayCosts.totalCost, 2)
  assert.equal(store.costsData.value.totalCosts.totalCost, 22)
  current = '2026-12-11T09:30:00Z'
  const third = store.refreshChartsData()
  assert.deepEqual(store.trendData.value, [])
  assert.deepEqual(store.apiKeysTrendData.value.data, [])
  assert.deepEqual(store.accountUsageTrendData.value.data, [])
  requests[14].reply(['third'])
  requests[15].reply(null, 503)
  requests[16].reply({ data: ['third'] })
  requests[17].reply({ data: ['third'] })
  await third
  assert.deepEqual(store.trendData.value, ['third'])
  assert.deepEqual(store.dashboardModelStats.value, [])
  assert.equal(store.modelStatsMeta.value.coverage, null)
})

test('P1-1: 按天自定义历史单日、三日、跨月与 7/30 天预设的查询范围一致', () => {
  // 固定系统时间：2026-12-11 16:00:00+08:00
  const now = new Date('2026-12-11T08:00:00.000Z')
  const dayPresets = [
    { value: 'today', label: '今日', days: 1 },
    { value: '7days', label: '7天', days: 7 },
    { value: '30days', label: '30天', days: 30 }
  ]

  // 包含式天数计算：单日 = 1，三日 = 3，跨月 = 4，整月 31 天 = 31
  assert.equal(calculateInclusiveDaysBetween('2026-12-01', '2026-12-01'), 1)
  assert.equal(calculateInclusiveDaysBetween('2026-12-01', '2026-12-03'), 3)
  assert.equal(calculateInclusiveDaysBetween('2026-11-29', '2026-12-02'), 4)
  assert.equal(calculateInclusiveDaysBetween('2026-12-01 00:00:00', '2026-12-31 23:59:59'), 31)

  // 历史单日 2026-12-01：趋势与模型表共用同一份自然日范围
  const singleDay = resolveDashboardQueryContext({
    dateFilter: {
      type: 'custom',
      preset: '',
      customStart: '2026-12-01',
      customEnd: '2026-12-01',
      customRange: ['2026-12-01 00:00:00', '2026-12-01 23:59:00'],
      presetOptions: dayPresets
    },
    trendGranularity: 'day',
    systemTimezone: 8,
    now,
    refreshId: 'r-single'
  })
  assert.equal(singleDay.days, 1)
  assert.equal(singleDay.trendParams.startDate, '2026-11-30T16:00:00.000Z')
  assert.equal(singleDay.trendParams.endDate, '2026-12-01T15:59:59.999Z')
  assert.equal(singleDay.modelStatsParams.startDate, singleDay.trendParams.startDate)
  assert.equal(singleDay.modelStatsParams.endDate, singleDay.trendParams.endDate)
  assert.equal(singleDay.trendParams.days, undefined)

  // 历史三日 2026-12-01 至 2026-12-03
  const threeDays = resolveDashboardQueryContext({
    dateFilter: {
      type: 'custom',
      preset: '',
      customStart: '2026-12-01',
      customEnd: '2026-12-03',
      customRange: ['2026-12-01 00:00:00', '2026-12-03 23:59:00'],
      presetOptions: dayPresets
    },
    trendGranularity: 'day',
    systemTimezone: 8,
    now,
    refreshId: 'r-3d'
  })
  assert.equal(threeDays.days, 3)
  assert.equal(threeDays.trendParams.startDate, '2026-11-30T16:00:00.000Z')
  assert.equal(threeDays.trendParams.endDate, '2026-12-03T15:59:59.999Z')
  assert.equal(threeDays.modelStatsParams.startDate, threeDays.trendParams.startDate)
  assert.equal(threeDays.modelStatsParams.endDate, threeDays.trendParams.endDate)

  // 跨月区间 2026-11-29 至 2026-12-02
  const crossMonth = resolveDashboardQueryContext({
    dateFilter: {
      type: 'custom',
      preset: '',
      customStart: '2026-11-29',
      customEnd: '2026-12-02',
      customRange: ['2026-11-29 00:00:00', '2026-12-02 23:59:00'],
      presetOptions: dayPresets
    },
    trendGranularity: 'day',
    systemTimezone: 8,
    now,
    refreshId: 'r-cross'
  })
  assert.equal(crossMonth.days, 4)
  assert.equal(crossMonth.trendParams.startDate, '2026-11-28T16:00:00.000Z')
  assert.equal(crossMonth.trendParams.endDate, '2026-12-02T15:59:59.999Z')
  assert.equal(crossMonth.modelStatsParams.startDate, crossMonth.trendParams.startDate)
  assert.equal(crossMonth.modelStatsParams.endDate, crossMonth.trendParams.endDate)

  // 7 天 / 30 天无范围预设：趋势图用最近 N 天，模型表与趋势同以当天结束并共享 refreshId
  const preset7 = resolveDashboardQueryContext({
    dateFilter: { type: 'preset', preset: '7days', presetOptions: dayPresets },
    trendGranularity: 'day',
    systemTimezone: 8,
    now,
    refreshId: 'r-p7'
  })
  assert.deepEqual(preset7.trendParams, { granularity: 'day', days: 7, refreshId: 'r-p7' })
  assert.equal(preset7.startDateStr, '2026-12-05')
  assert.equal(preset7.endDateStr, '2026-12-11')
  assert.equal(preset7.modelStatsParams.refreshId, 'r-p7')
  assert.equal(preset7.modelStatsParams.granularity, 'day')

  const preset30 = resolveDashboardQueryContext({
    dateFilter: { type: 'preset', preset: '30days', presetOptions: dayPresets },
    trendGranularity: 'day',
    systemTimezone: 8,
    now,
    refreshId: 'r-p30'
  })
  assert.deepEqual(preset30.trendParams, { granularity: 'day', days: 30, refreshId: 'r-p30' })
  assert.equal(preset30.startDateStr, '2026-11-12')
  assert.equal(preset30.endDateStr, '2026-12-11')
  assert.equal(preset30.modelStatsParams.refreshId, 'r-p30')
})

test('P1-2: 按小时筛选明确向模型接口传递 granularity=hour 且与趋势共用跨夜与近24小时边界', () => {
  const now = new Date('2026-12-11T08:00:00.000Z')

  // 跨夜 22:00 - 次日 01:59
  const overnight = resolveDashboardQueryContext({
    dateFilter: {
      type: 'custom',
      preset: '',
      customRange: ['2026-12-10 22:00:00', '2026-12-11 01:59:00'],
      presetOptions: []
    },
    trendGranularity: 'hour',
    systemTimezone: 8,
    now,
    refreshId: 'r-night'
  })
  assert.equal(overnight.granularity, 'hour')
  assert.equal(overnight.modelStatsParams.granularity, 'hour')
  assert.equal(overnight.modelStatsParams.includeMeta, '1')
  assert.equal(overnight.modelStatsParams.startDate, '2026-12-10T14:00:00.000Z')
  assert.equal(overnight.modelStatsParams.endDate, '2026-12-10T17:59:00.000Z')
  assert.equal(overnight.trendParams.startDate, overnight.modelStatsParams.startDate)
  assert.equal(overnight.trendParams.endDate, overnight.modelStatsParams.endDate)

  // 按天切到今日预设时，实际统计粒度自动细化为按小时，并同步传给模型与趋势
  const todayAutoHour = resolveDashboardQueryContext({
    dateFilter: {
      type: 'preset',
      preset: 'today',
      presetOptions: [{ value: 'today', label: '今日', days: 1 }]
    },
    trendGranularity: 'day',
    systemTimezone: 8,
    now
  })
  assert.equal(todayAutoHour.granularity, 'hour')
  assert.equal(todayAutoHour.modelStatsParams.granularity, 'hour')
  assert.equal(todayAutoHour.trendParams.granularity, 'hour')
})

test('P1-3: 订单日期预设、原样重开确认与手选昨日整天三者等价，均只命中 23:59:00/30/59.999 且不改变其他场景精度', async () => {
  const yesterday = dayjs().subtract(1, 'day').startOf('day')
  const today = yesterday.add(1, 'day')

  const simulatedOrders = [
    { id: 'at-235900', createdMs: yesterday.hour(23).minute(59).second(0).millisecond(0).valueOf(), amount: 10 },
    { id: 'at-235930', createdMs: yesterday.hour(23).minute(59).second(30).millisecond(0).valueOf(), amount: 20 },
    { id: 'at-235959999', createdMs: yesterday.hour(23).minute(59).second(59).millisecond(999).valueOf(), amount: 30 },
    { id: 'next-day-000000', createdMs: today.hour(0).minute(0).second(0).millisecond(0).valueOf(), amount: 40 }
  ]

  const filterWithBackendRule = (range) => {
    const query = buildPaymentOrderQueryParams({ dateRange: range })
    const { startMs, endMs } = parseOrderTimeRange(query.startTime, query.endTime)
    const matched = simulatedOrders.filter((o) => o.createdMs >= startMs && o.createdMs <= endMs)
    const sum = matched.reduce((acc, o) => acc + o.amount, 0)
    return { query, ids: matched.map((o) => o.id), sum }
  }

  // 1) 订单页模式（inclusiveEndMinute: true）
  const emitted = []
  const orderPickerProps = Vue.reactive({
    modelValue: null,
    presets: 'filter',
    inclusiveEndMinute: true,
    'onUpdate:modelValue': (val) => {
      orderPickerProps.modelValue = val
      emitted.push(val)
    }
  })
  const orderPicker = await mountDateRangePicker(orderPickerProps)
  try {
    // 场景 A：点击“昨天”预设
    orderPicker.state.applyPreset('yesterday')
    await settle()
    const presetRange = [...orderPickerProps.modelValue]
    const resPreset = filterWithBackendRule(presetRange)

    // 场景 B：重新打开日期控件，不做任何修改直接点“确定”
    orderPicker.state.syncDraftFromModel()
    await settle()
    orderPicker.state.applyDraft()
    await settle()
    const reopenedRange = [...orderPickerProps.modelValue]
    const resReopened = filterWithBackendRule(reopenedRange)

    // 场景 C：手选昨日整天（点选昨日两次，默认 00:00 至 23:59）后点“确定”
    const yCell = { date: yesterday, disabled: false }
    orderPicker.state.pickDay(yCell)
    orderPicker.state.pickDay(yCell)
    await settle()
    orderPicker.state.applyDraft()
    await settle()
    const manualRange = [...orderPickerProps.modelValue]
    const resManual = filterWithBackendRule(manualRange)

    // 三次提交值、查询参数、命中订单与汇总金额必须完全一致
    assert.deepEqual(reopenedRange, presetRange)
    assert.deepEqual(manualRange, presetRange)
    assert.deepEqual(resReopened.query, resPreset.query)
    assert.deepEqual(resManual.query, resPreset.query)
    assert.deepEqual(resPreset.ids, ['at-235900', 'at-235930', 'at-235959999'])
    assert.deepEqual(resReopened.ids, ['at-235900', 'at-235930', 'at-235959999'])
    assert.deepEqual(resManual.ids, ['at-235900', 'at-235930', 'at-235959999'])
    assert.equal(resPreset.sum, 60)
    assert.equal(resReopened.sum, 60)
    assert.equal(resManual.sum, 60)
  } finally {
    orderPicker.close()
  }

  // 2) 非订单页默认模式（inclusiveEndMinute: false）：不改变其他场景时间输入精度（仍保留 :00）
  const defaultProps = Vue.reactive({
    modelValue: null,
    presets: false,
    'onUpdate:modelValue': (val) => {
      defaultProps.modelValue = val
    }
  })
  const defaultPicker = await mountDateRangePicker(defaultProps)
  try {
    const yCell = { date: yesterday, disabled: false }
    defaultPicker.state.pickDay(yCell)
    defaultPicker.state.pickDay(yCell)
    await settle()
    defaultPicker.state.applyDraft()
    await settle()
    assert.equal(defaultProps.modelValue[1].endsWith(':59:00'), true)
  } finally {
    defaultPicker.close()
  }

  // 验证 localDateTimeInputToISOString 与 localDateTimeInputToEndOfMinuteISOString 区分明确
  const sample = '2026-12-10 23:59:00'
  assert.equal(
    Date.parse(localDateTimeInputToEndOfMinuteISOString(sample)) -
      Date.parse(localDateTimeInputToISOString(sample)),
    59999
  )
})

test('P1-2 UI: dashboard_view 展示实际统计粒度与小时覆盖不足提示且不以整日数据代替', async () => {
  const source = await readFile('web/admin-spa/src/views/dashboard_view.vue', 'utf8')
  const { descriptor } = compiler.parse(source)
  const compiled = compiler.compileTemplate({
    source: descriptor.template.content,
    filename: 'dashboard_view.vue',
    id: 'dashboard-view-test'
  })
  assert.equal(compiled.errors.length, 0)
  assert.match(descriptor.template.content, /effective-granularity-badge/)
  assert.match(descriptor.template.content, /统计粒度：\{\{ effectiveGranularity === 'hour' \? '按小时' : '按天'/)
  assert.match(descriptor.template.content, /hourly-coverage-warning/)
  assert.match(descriptor.template.content, /modelStatsMeta\?\.coverage\?\.incomplete/)
  assert.match(descriptor.template.content, /未以整日数据代替/)
  // 图表 X 轴标题应随实际统计粒度 effectiveGranularity 变化
  assert.equal(source.includes("text: effectiveGranularity.value === 'hour' ? '时间' : '日期'"), true)
  assert.equal(source.includes("text: trendGranularity.value === 'hour' ? '时间' : '日期'"), false)
})
