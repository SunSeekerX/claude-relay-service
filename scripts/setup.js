import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import chalk from 'chalk'
import ora from 'ora'
import { config } from '../config/config.js'
import { pathToFileURL } from 'node:url'
import { env } from '../config/env.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const HELP_TEXT = `Claude Relay Service 初始化脚本

用法:
  pnpm run setup

功能:
  - 创建 logs/、data/、temp/ 目录
  - 若 .env 不存在，基于 .env.example 生成随机 JWT_SECRET 与 ENCRYPTION_KEY
  - 生成或使用环境变量预设的管理员凭据并写入 data/init.json
`

export async function setup() {
  console.log(chalk.blue.bold('\nClaude Relay Service 初始化设置\n'))

  const spinner = ora('正在进行初始化设置...').start()
  let envPlaceholderWarning = false

  try {
    // 1. 创建必要目录
    const directories = ['logs', 'data', 'temp']

    directories.forEach((dir) => {
      const dirPath = path.join(__dirname, '..', dir)
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true })
      }
    })

    // 2. 生成环境配置文件
    const envPath = path.join(__dirname, '..', '.env')
    if (!fs.existsSync(envPath)) {
      const envTemplate = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8')

      // 生成随机密钥
      const jwtSecret = crypto.randomBytes(64).toString('hex')
      const encryptionKey = crypto.randomBytes(32).toString('hex')

      const envContent = envTemplate
        .replace('your-jwt-secret-here', jwtSecret)
        .replace('your-encryption-key-here', encryptionKey)

      fs.writeFileSync(envPath, envContent)
    } else {
      const existingEnv = fs.readFileSync(envPath, 'utf8')
      if (existingEnv.includes('your-jwt-secret-here') || existingEnv.includes('your-encryption-key-here')) {
        envPlaceholderWarning = true
      }
    }

    // 3. 生成或使用环境变量中的管理员凭据
    const adminUsername = env.ADMIN_USERNAME || `cr_admin_${crypto.randomBytes(4).toString('hex')}`
    const adminPassword =
      env.ADMIN_PASSWORD ||
      crypto
        .randomBytes(16)
        .toString('base64')
        .replace(/[^a-zA-Z0-9]/g, '')
        .substring(0, 16)

    // 4. 创建初始化完成标记文件
    const initData = {
      initializedAt: new Date().toISOString(),
      adminUsername,
      adminPassword,
      version: '1.0.0',
    }

    fs.writeFileSync(path.join(__dirname, '..', 'data', 'init.json'), JSON.stringify(initData, null, 2))

    spinner.succeed('初始化设置完成')

    if (envPlaceholderWarning) {
      console.log(
        chalk.yellow(
          '\n警告: 检测到现有 .env 仍包含示例占位密钥（your-jwt-secret-here / your-encryption-key-here），请及时替换为随机密钥！',
        ),
      )
    }

    console.log(chalk.green('\n设置完成！\n'))
    console.log(chalk.yellow('重要信息：\n'))
    console.log(`  管理员用户名: ${chalk.cyan(adminUsername)}`)
    console.log(`  管理员密码:   ${chalk.cyan(adminPassword)}`)

    if (!env.ADMIN_USERNAME && !env.ADMIN_PASSWORD) {
      console.log(chalk.red('\n请立即保存这些凭据！首次登录后建议修改密码。'))
      console.log(chalk.yellow('提示: 也可通过环境变量 ADMIN_USERNAME 和 ADMIN_PASSWORD 预设管理员凭据。\n'))
    } else {
      console.log(chalk.green('\n已使用环境变量中预设的管理员凭据。\n'))
    }

    console.log(chalk.blue('下一步（启动服务）：\n'))
    console.log('  pnpm start              - 启动生产服务')
    console.log('  pnpm run dev            - 启动开发服务')
    console.log('  pnpm run cli -- admin   - 管理员 CLI 工具\n')

    console.log(chalk.blue('访问地址：\n'))
    console.log(`  Web 管理界面: http://localhost:${config.server.port}/admin-next/`)
    console.log(`  API 端点:     http://localhost:${config.server.port}/api/v1/messages`)
    console.log(`  健康检查:     http://localhost:${config.server.port}/health\n`)
  } catch (error) {
    spinner.fail('初始化设置失败')
    console.error(chalk.red('错误:'), error.message)
    process.exitCode = 1
  }
}

// 检查是否已初始化
export function checkInitialized() {
  const initFile = path.join(__dirname, '..', 'data', 'init.json')
  if (fs.existsSync(initFile)) {
    const initData = JSON.parse(fs.readFileSync(initFile, 'utf8'))
    console.log(chalk.yellow('服务已经初始化过了！'))
    console.log(`  初始化时间: ${new Date(initData.initializedAt).toLocaleString()}`)
    console.log(`  管理员用户名: ${initData.adminUsername}`)
    console.log('\n如需重新初始化，请删除 data/init.json 文件后再运行此命令。')
    console.log(chalk.red('\n重要提示：'))
    console.log('  1. 删除 data/init.json 后运行 pnpm run setup')
    console.log('  2. 生成新凭据后需要重启服务才能生效')
    console.log('  3. 使用 pnpm run service:restart 重启服务\n')
    return true
  }
  return false
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP_TEXT)
  } else if (!checkInitialized()) {
    setup()
  }
}
