// 按挂载的 <tbody> DOM 实例缓存测量结果（卸载重建后自动重测，避免离屏期间单位/语言切换残留陈旧窄宽），
// 并在 measure 结束后延后到微任务完成（Vue DOM patch 之后）再重连 MutationObserver，彻底阻断自身写回自旋。
const SELF_LAYOUT_TAGS = new Set(['TABLE', 'COLGROUP', 'COL', 'THEAD', 'TBODY'])

const isIgnoredSelfMutation = (record, element) => {
  if (record.type !== 'attributes') return false
  if (SELF_LAYOUT_TAGS.has(element.tagName)) return true
  if ((element.tagName === 'TD' || element.tagName === 'TH') && record.attributeName === 'style') return true
  if (element.tagName === 'TR' && record.attributeName === 'class') return true
  if (record.attributeName === 'class' && element.classList?.contains('cell') && element.parentElement?.tagName === 'TD') return true
  return false
}

export const createTableMeasurementCache = (onChange) => {
  let table, observer, generation = 0
  let measuredNodes = new WeakSet()

  const collect = (records, notify = true) => {
    let changed = false, headerChanged = false
    for (const record of records) {
      const element = record.target.nodeType === 1 ? record.target : record.target.parentElement
      if (!element || element.closest('table') !== table) continue
      if (isIgnoredSelfMutation(record, element)) continue
      const row = element.closest('tbody[data-virtual-key], tbody.virtual-table-row-group')
      if (row) {
        measuredNodes.delete(row)
        changed = true
      } else if (element.closest('thead')) {
        headerChanged = true
        changed = true
      }
    }
    if (changed && notify) onChange(headerChanged)
  }

  const connect = () => {
    if (table && observer) observer.observe(table, {
      subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['class', 'style', 'hidden'],
    })
  }

  return {
    observe: (element) => {
      if (table === element) return
      generation++
      observer?.disconnect()
      table = element
      measuredNodes = new WeakSet()
      observer = new MutationObserver(records => collect(records))
      connect()
    },
    has: element => measuredNodes.has(element),
    mark: element => measuredNodes.add(element),
    reset: () => {
      measuredNodes = new WeakSet()
    },
    measure: (readAndWrite) => {
      const currentGen = ++generation
      if (observer) {
        collect(observer.takeRecords(), false)
        observer.disconnect()
      }
      try { return readAndWrite() }
      finally {
        if (observer && table) {
          Promise.resolve().then(() => {
            if (generation === currentGen && observer && table) connect()
          })
        }
      }
    },
    disconnect: () => {
      generation++
      observer?.disconnect()
      table = undefined
      measuredNodes = new WeakSet()
    },
  }
}
