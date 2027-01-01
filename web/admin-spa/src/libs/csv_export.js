// CSV 单元转义（含公式注入防护）与浏览器端 BOM 文件下载工具
export const escapeCsvCell = (value, { guardFormula = true } = {}) => {
  let text = value === null || value === undefined ? '' : String(value)
  if (guardFormula && /^[=+\-@]/.test(text)) {
    text = `'${text}`
  }
  return `"${text.replace(/"/g, '""')}"`
}

export const buildCsvContent = (headers, rows, options = {}) =>
  [headers.join(','), ...rows.map((row) => row.map((cell) => escapeCsvCell(cell, options)).join(','))].join(
    '\n'
  )

export const downloadCsv = (filename, headers, rows, options = {}) => {
  const csv = buildCsvContent(headers, rows, options)
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
