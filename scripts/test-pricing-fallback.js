#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pricingService } from '../src/modules/pricing/pricing_service.js'

const HELP_TEXT = `定价服务回退机制自检脚本（在独立临时目录运行，不改动项目 data/model_pricing.json）

用法:
  pnpm run test:pricing-fallback
  node scripts/test-pricing-fallback.js [--help]
`

const testPricingFallback = async () => {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const startedAt = Date.now()
  console.log('开始验证定价服务回退机制（隔离临时目录，不修改项目 data/ 目录）...\n')

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crs-pricing-fallback-'))
  const originalDataDir = pricingService.dataDir
  const originalPricingFile = pricingService.pricingFile
  const originalLocalHashFile = pricingService.localHashFile
  const originalDownload = pricingService._downloadFromRemote
  const originalPricingData = pricingService.pricingData
  const originalLastUpdated = pricingService.lastUpdated

  try {
    pricingService.dataDir = tempDir
    pricingService.pricingFile = path.join(tempDir, 'model_pricing.json')
    pricingService.localHashFile = path.join(tempDir, 'model_pricing.sha256')
    pricingService.pricingData = null
    pricingService.lastUpdated = null

    // 模拟远端下载失败，验证本地回退逻辑
    pricingService._downloadFromRemote = async () => {
      throw new Error('模拟网络失败（用于回退机制验证）')
    }

    await pricingService.initialize()

    const status = pricingService.getStatus()
    console.log('回退初始化结果:')
    console.log(`  - 已初始化: ${status.initialized ? '是' : '否'}`)
    console.log(`  - 加载模型数: ${status.modelCount}`)
    console.log(`  - 最后更新: ${status.lastUpdated || '未知'}`)

    const testModels = ['claude-3-opus-20240229', 'gpt-4', 'gemini-pro']
    console.log('\n抽样查询模型价格:')
    let matchedCount = 0
    for (const model of testModels) {
      const pricing = pricingService.getModelPricing(model)
      if (pricing) {
        matchedCount++
        console.log(`  - ${model}: 命中`)
      } else {
        console.log(`  - ${model}: 未命中`)
      }
    }

    const fileCreated = fs.existsSync(pricingService.pricingFile)
    const fileSizeKb = fileCreated ? (fs.statSync(pricingService.pricingFile).size / 1024).toFixed(2) : '0.00'
    console.log(`\n临时定价文件生成: ${fileCreated ? `是 (${fileSizeKb} KB)` : '否'}`)
    console.log(`耗时: ${Date.now() - startedAt} ms`)

    if (!status.initialized || status.modelCount === 0 || !fileCreated || matchedCount === 0) {
      console.error('\n回退机制验证失败：未成功从内置回退文件恢复定价数据。')
      process.exitCode = 1
      return
    }

    console.log('\n回退机制验证通过（项目 data/model_pricing.json 未受影响）。')
  } finally {
    pricingService.cleanup()
    pricingService.dataDir = originalDataDir
    pricingService.pricingFile = originalPricingFile
    pricingService.localHashFile = originalLocalHashFile
    pricingService._downloadFromRemote = originalDownload
    pricingService.pricingData = originalPricingData
    pricingService.lastUpdated = originalLastUpdated
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

testPricingFallback().catch((error) => {
  console.error(`回退机制验证异常: ${error?.message || error}`)
  process.exitCode = 1
})
