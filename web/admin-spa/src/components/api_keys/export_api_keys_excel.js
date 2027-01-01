import { formatDate, formatTokenCount, showToast } from '@/libs/tools'

// 导出 API Keys 数据到 Excel（按需异步加载 xlsx-js-style，避免首屏加载 3MB+ 导出库）
export const exportApiKeysToExcel = async ({
  keys,
  globalDateFilter,
  getPeriodRequests,
  calculatePeriodCost,
  getPeriodTokens,
  getPeriodInputTokens,
  getPeriodOutputTokens,
  getApiKeyStatusLabel,
  getApiKeyDisplayStatus,
  getLastUsageFullName,
  getLastUsageTypeLabel
}) => {
  try {
    const XLSX = await import('xlsx-js-style')
    const exportData = keys.map((key) => {
      const periodRequests = getPeriodRequests(key)
      const periodCost = calculatePeriodCost(key)
      const periodTokens = getPeriodTokens(key)
      const periodInputTokens = getPeriodInputTokens(key)
      const periodOutputTokens = getPeriodOutputTokens(key)

      const baseData = {
        ID: key.id || '',
        名称: key.name || '',
        描述: key.description || '',
        状态: getApiKeyStatusLabel(getApiKeyDisplayStatus(key)),
        API密钥: key.apiKey || '',

        过期模式:
          key.expirationMode === 'activation'
            ? '首次使用后激活'
            : key.expirationMode === 'fixed'
              ? '固定时间'
              : '无',
        激活期限: key.activationDays || '',
        激活单位:
          key.activationUnit === 'hours' ? '小时' : key.activationUnit === 'days' ? '天' : '',
        已激活: key.isActivated ? '是' : '否',
        激活时间: key.activatedAt ? formatDate(key.activatedAt) : '',
        过期时间: key.expiresAt ? formatDate(key.expiresAt) : '',

        服务权限: (() => {
          const p = key.permissions
          if (!p || p === 'all') return '全部服务'
          if (Array.isArray(p)) return p.length === 0 ? '全部服务' : p.join(', ')
          return p
        })(),

        令牌限制: key.tokenLimit === '0' || key.tokenLimit === 0 ? '无限制' : key.tokenLimit || '',
        并发限制:
          key.concurrencyLimit === '0' || key.concurrencyLimit === 0
            ? '无限制'
            : key.concurrencyLimit || '',
        '速率窗口(分钟)':
          key.rateLimitWindow === '0' || key.rateLimitWindow === 0
            ? '无限制'
            : key.rateLimitWindow || '',
        速率请求限制:
          key.rateLimitRequests === '0' || key.rateLimitRequests === 0
            ? '无限制'
            : key.rateLimitRequests || '',
        '日费用限制($)':
          key.dailyCostLimit === '0' || key.dailyCostLimit === 0
            ? '无限制'
            : `$${key.dailyCostLimit}`,
        '总费用限制($)':
          key.totalCostLimit === '0' || key.totalCostLimit === 0
            ? '无限制'
            : `$${key.totalCostLimit}`,

        Claude专属账户: key.claudeAccountId || '',
        Claude控制台账户: key.claudeConsoleAccountId || '',
        Gemini专属账户: key.geminiAccountId || '',
        OpenAI专属账户: key.openaiAccountId || '',
        'Azure OpenAI专属账户': key.azureOpenaiAccountId || '',
        Bedrock专属账户: key.bedrockAccountId || '',
        Droid专属账户: key.droidAccountId || '',

        启用模型限制: key.enableModelRestriction ? '是' : '否',
        限制的模型:
          key.restrictedModels && key.restrictedModels.length > 0
            ? key.restrictedModels.join('; ')
            : '',
        启用客户端限制: key.enableClientRestriction ? '是' : '否',
        允许的客户端:
          key.allowedClients && key.allowedClients.length > 0 ? key.allowedClients.join('; ') : '',

        创建时间: key.createdAt ? formatDate(key.createdAt) : '',
        创建者: key.createdBy || '',
        用户ID: key.userId || '',
        用户名: key.userUsername || '',

        标签: key.tags && key.tags.length > 0 ? key.tags.join(', ') : '无',
        请求总数: periodRequests,
        '总费用($)': periodCost.toFixed(2),
        Token数: formatTokenCount(periodTokens),
        输入Token: formatTokenCount(periodInputTokens),
        输出Token: formatTokenCount(periodOutputTokens),
        最后使用时间: key.lastUsedAt ? formatDate(key.lastUsedAt) : '从未使用',
        最后使用账号: getLastUsageFullName(key),
        最后使用类型: getLastUsageTypeLabel(key)
      }

      const modelStats = {}
      let modelsData = null
      if (globalDateFilter.preset === 'today') {
        modelsData = key.usage?.daily?.models
      } else if (globalDateFilter.preset === '7days') {
        modelsData = key.usage?.weekly?.models
      } else if (globalDateFilter.preset === '30days') {
        modelsData = key.usage?.monthly?.models
      } else if (globalDateFilter.preset === 'all') {
        modelsData = key.usage?.total?.models
      }

      if (modelsData) {
        Object.entries(modelsData).forEach(([model, stats]) => {
          let modelName = model.includes(':') ? model.split(':').pop() : model
          modelName = modelName.replace(/[:/]/g, '_')

          modelStats[`${modelName}_请求数`] = stats.requests || 0
          modelStats[`${modelName}_费用($)`] = (stats.cost || 0).toFixed(2)
          modelStats[`${modelName}_Token`] = formatTokenCount(stats.totalTokens || 0)
          modelStats[`${modelName}_输入Token`] = formatTokenCount(stats.inputTokens || 0)
          modelStats[`${modelName}_输出Token`] = formatTokenCount(stats.outputTokens || 0)
        })
      }

      return { ...baseData, ...modelStats }
    })

    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet(exportData)
    const range = XLSX.utils.decode_range(ws['!ref'])
    const headers = Object.keys(exportData[0] || {})

    ws['!cols'] = headers.map((header) => {
      if (header === 'ID') return { wch: 40 }
      if (header === '名称') return { wch: 25 }
      if (header === '描述') return { wch: 30 }
      if (header === 'API密钥') return { wch: 45 }
      if (header === '标签') return { wch: 20 }
      if (header.includes('时间')) return { wch: 20 }
      if (header.includes('限制') || header.includes('费用') || header.includes('Token')) {
        return { wch: 15 }
      }
      if (header.includes('请求')) return { wch: 12 }
      if (header.includes('账户')) return { wch: 30 }
      if (header.includes('权限') || header.includes('模型') || header.includes('客户端')) {
        return { wch: 20 }
      }
      if (header.includes('激活') || header.includes('过期')) return { wch: 18 }
      return { wch: 15 }
    })

    for (let C = range.s.c; C <= range.e.c; ++C) {
      const cellAddress = XLSX.utils.encode_cell({ r: 0, c: C })
      if (!ws[cellAddress]) continue
      const header = headers[C]
      const isModelColumn = header && header.includes('_')
      ws[cellAddress].s = {
        fill: { fgColor: { rgb: isModelColumn ? '70AD47' : '4472C4' } },
        font: { color: { rgb: 'FFFFFF' }, bold: true, sz: 12 },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: {
          top: { style: 'thin', color: { rgb: '2F5597' } },
          bottom: { style: 'thin', color: { rgb: '2F5597' } },
          left: { style: 'thin', color: { rgb: '2F5597' } },
          right: { style: 'thin', color: { rgb: '2F5597' } }
        }
      }
    }

    for (let R = 1; R <= range.e.r; ++R) {
      for (let C = range.s.c; C <= range.e.c; ++C) {
        const cellAddress = XLSX.utils.encode_cell({ r: R, c: C })
        if (!ws[cellAddress]) continue
        const header = headers[C]
        const value = ws[cellAddress].v
        const cellStyle = {
          font: { sz: 11 },
          border: {
            top: { style: 'thin', color: { rgb: 'D3D3D3' } },
            bottom: { style: 'thin', color: { rgb: 'D3D3D3' } },
            left: { style: 'thin', color: { rgb: 'D3D3D3' } },
            right: { style: 'thin', color: { rgb: 'D3D3D3' } }
          }
        }
        if (R % 2 === 0) cellStyle.fill = { fgColor: { rgb: 'F2F2F2' } }
        if (header === '名称') {
          cellStyle.alignment = { horizontal: 'left', vertical: 'center' }
        } else if (header === '标签') {
          cellStyle.alignment = { horizontal: 'left', vertical: 'center' }
          if (value === '无') {
            cellStyle.font = { ...cellStyle.font, color: { rgb: '999999' }, italic: true }
          }
        } else if (header === '最后使用时间') {
          cellStyle.alignment = { horizontal: 'right', vertical: 'center' }
          if (value === '从未使用') {
            cellStyle.font = { ...cellStyle.font, color: { rgb: '999999' }, italic: true }
          }
        } else if (header && header.includes('费用')) {
          cellStyle.alignment = { horizontal: 'right', vertical: 'center' }
          cellStyle.font = { ...cellStyle.font, color: { rgb: '0066CC' }, bold: true }
        } else if (header && (header.includes('Token') || header.includes('请求'))) {
          cellStyle.alignment = { horizontal: 'right', vertical: 'center' }
        }
        ws[cellAddress].s = cellStyle
      }
    }

    XLSX.utils.book_append_sheet(wb, ws, '用量统计')

    const now = new Date()
    const timestamp =
      now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getDate()).padStart(2, '0') +
      '_' +
      String(now.getHours()).padStart(2, '0') +
      String(now.getMinutes()).padStart(2, '0') +
      String(now.getSeconds()).padStart(2, '0')

    const presetLabels = {
      today: '今日',
      '7days': '最近7天',
      '30days': '最近30天',
      all: '全部时间'
    }
    const timeRangeLabel =
      globalDateFilter.type === 'preset'
        ? presetLabels[globalDateFilter.preset] || globalDateFilter.preset
        : '自定义时间'

    const filename = `API_Keys_用量统计_${timeRangeLabel}_${timestamp}.xlsx`
    XLSX.writeFile(wb, filename)
    showToast(`成功导出 ${exportData.length} 条API Key用量数据`, 'success')
  } catch (error) {
    showToast('导出失败，请重试', 'error')
  }
}
