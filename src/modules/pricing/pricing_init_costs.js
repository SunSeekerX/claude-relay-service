#!/usr/bin/env node

const HELP_TEXT = `初始化所有 API Key 的历史费用汇总数据

用法:
  pnpm run init:costs
  node src/modules/pricing/pricing_init_costs.js [--help]
`

const main = async () => {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const [{ costInitService }, { logger }, { redis }] = await Promise.all([
    import('./pricing_cost_init_service.js'),
    import('../../common/logger.js'),
    import('../../infra/redis.js'),
  ])

  const startedAt = Date.now()
  try {
    await redis.connect()

    console.log('开始初始化 API Key 费用汇总数据...\n')

    const result = await costInitService.initializeAllCosts()
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)

    console.log('\n费用数据初始化完成')
    console.log(`  已处理 API Keys: ${result.processed}`)
    console.log(`  失败数量: ${result.errors}`)
    console.log(`  耗时: ${elapsedSec} 秒`)

    if (result.errors > 0) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(`\n费用数据初始化失败: ${error?.message || error}`)
    logger.error('Cost initialization failed:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
  }
  process.exit(process.exitCode || 0)
}

main()
