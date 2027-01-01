import { fileURLToPath } from 'node:url'
import express from 'express'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { redis } from '../../infra/redis.js'
import { isValidAdminSessionToken } from '../../infra/redis_session_store.js'
import { logger } from '../../common/logger.js'
import { asyncRoute } from '../../common/route_handler.js'
import { ok, badRequest, unauthorized } from '../../common/http_result.js'
import { parseObjectBody } from '../../common/parse_body.js'
import { assertAdminLoginAllowed, clearAdminLoginAttempts } from './admin_login_policy.js'
import {
  adminLoginSettingsService,
  adminSessionIssuePolicy,
  assertAdminSessionActive,
} from './admin_login_settings_service.js'
import { notifySecurityAlert } from '../webhook/webhook_alert_service.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const router = express.Router()

// 页面路由重定向到新版 admin-spa
router.get('/', (req, res) => {
  res.redirect(301, '/admin-next/api-stats')
})

// 管理员登录
router.post(
  '/auth/login',
  asyncRoute('Login error', async (req) => {
    await assertAdminLoginAllowed(req)
    const { username, password } = parseObjectBody(req.body, '管理员登录')

    if (!username || !password) {
      throw badRequest('请输入用户名和密码')
    }

    // 从Redis获取管理员信息（独立 admin:credentials 键，兼容迁移旧键）
    let adminData = await redis.getAdminCredentials()

    // 如果Redis中没有管理员凭据，尝试从init.json重新加载
    // DEC_20260902_171157 模块迁到 src/modules/admin 后回退路径要三级到仓库根 data/
    if (!adminData || Object.keys(adminData).length === 0) {
      const initFilePath = path.join(__dirname, '../../../data/init.json')

      if (fs.existsSync(initFilePath)) {
        try {
          const initData = JSON.parse(fs.readFileSync(initFilePath, 'utf8'))
          const saltRounds = 10
          const passwordHash = await bcrypt.hash(initData.adminPassword, saltRounds)

          adminData = {
            username: initData.adminUsername,
            passwordHash,
            createdAt: initData.initializedAt || new Date().toISOString(),
            lastLogin: null,
            updatedAt: initData.updatedAt || null,
          }

          // 重新存储到Redis独立凭据键，不设置过期时间
          await redis.setAdminCredentials(adminData)

          logger.info('Admin credentials reloaded from init.json')
        } catch (error) {
          logger.error('Failed to reload admin credentials:', error)
          throw unauthorized('用户名或密码错误')
        }
      } else {
        throw unauthorized('用户名或密码错误')
      }
    }

    // 验证用户名和密码
    const isValidUsername = adminData.username === username
    const isValidPassword = await bcrypt.compare(password, adminData.passwordHash)

    if (!isValidUsername || !isValidPassword) {
      logger.security(`Failed login attempt for username: ${username}`)
      throw unauthorized('用户名或密码错误')
    }

    await clearAdminLoginAttempts(req)

    // 生成会话token
    const sessionId = crypto.randomBytes(32).toString('hex')

    // 存储会话
    const sessionData = {
      ...(await adminLoginSettingsService.newSessionFields()),
      username: adminData.username,
      loginTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    }

    const sessionPolicy = adminSessionIssuePolicy(sessionData)
    await redis.setSession(sessionId, sessionData, sessionPolicy.ttlSeconds)

    // 不写 Redis 最后登录时间（Redis 仅为缓存）
    // init.json 是唯一真实数据源

    logger.success(`Admin login successful: ${username}`)

    return {
      token: sessionId,
      expiresIn: sessionPolicy.expiresIn,
      username: adminData.username,
    }
  }),
)

// 管理员登出
router.post(
  '/auth/logout',
  asyncRoute('Logout error', async (req) => {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '') || req.cookies?.adminToken

    if (token) {
      if (!isValidAdminSessionToken(token)) {
        logger.security(`Rejected logout with invalid admin session token format from ${req.ip || 'unknown'}`)
        throw badRequest('会话令牌格式无效')
      }
      await redis.deleteSession(token)
      logger.success('Admin logout successful')
    }

    return ok(undefined, '已退出登录')
  }),
)

// 修改账户信息
router.post(
  '/auth/change-password',
  asyncRoute('Change password error', async (req) => {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '') || req.cookies?.adminToken

    if (!token || !isValidAdminSessionToken(token)) {
      throw unauthorized('请先登录')
    }

    const { newUsername, currentPassword, newPassword } = parseObjectBody(req.body, '修改管理员密码')

    if (!currentPassword || !newPassword) {
      throw badRequest('请输入当前密码和新密码')
    }

    // 验证新密码长度
    if (newPassword.length < 8) {
      throw badRequest('新密码长度至少为 8 位')
    }

    // 获取当前会话
    const sessionData = await redis.getSession(token)

    await assertAdminSessionActive(token, sessionData)

    // 获取当前管理员信息
    const adminData = await redis.getAdminCredentials()
    if (!adminData || !adminData.passwordHash) {
      throw new Error('Administrator credentials not found')
    }

    // 验证当前密码
    const isValidPassword = await bcrypt.compare(currentPassword, adminData.passwordHash)
    if (!isValidPassword) {
      logger.security(`Invalid current password attempt for user: ${sessionData.username}`)
      throw unauthorized('当前密码不正确')
    }

    // 准备更新的数据
    const updatedUsername = newUsername && newUsername.trim() ? newUsername.trim() : adminData.username

    // 先更新 init.json（唯一真实数据源）
    const initFilePath = path.join(__dirname, '../../../data/init.json')
    if (!fs.existsSync(initFilePath)) {
      throw new Error('init.json file is missing')
    }

    try {
      const initData = JSON.parse(fs.readFileSync(initFilePath, 'utf8'))

      // 更新 init.json
      initData.adminUsername = updatedUsername
      initData.adminPassword = newPassword // 保存明文密码到init.json
      initData.updatedAt = new Date().toISOString()

      // 先写入文件（如果失败则不会影响 Redis）
      fs.writeFileSync(initFilePath, JSON.stringify(initData, null, 2))

      // 文件写入成功后，更新 Redis 缓存（独立无 TTL 键）
      const saltRounds = 10
      const newPasswordHash = await bcrypt.hash(newPassword, saltRounds)

      const updatedAdminData = {
        username: updatedUsername,
        passwordHash: newPasswordHash,
        createdAt: adminData.createdAt,
        lastLogin: adminData.lastLogin,
        updatedAt: new Date().toISOString(),
      }

      await redis.setAdminCredentials(updatedAdminData)
    } catch (fileError) {
      logger.error('Failed to update init.json:', fileError)
      throw new Error('Failed to update configuration file', { cause: fileError })
    }

    // 清除当前会话及全部旧的管理员 session:* 会话（强制所有终端重新登录）
    await redis.deleteSession(token)
    if (typeof redis.clearAllAdminSessions === 'function') {
      await redis.clearAllAdminSessions()
    }

    logger.success(`Admin password changed successfully for user: ${updatedUsername}`)

    void notifySecurityAlert('admin_credentials_changed', {
      actor: sessionData.username,
      newUsername: updatedUsername,
      ip: req.ip,
      reason: '管理员账户密码或用户名已修改',
    }).catch((error) => {
      logger.warn('Failed to send admin credentials changed alert:', error)
    })

    return ok({ newUsername: updatedUsername }, '密码修改成功，请重新登录')
  }),
)

// 获取当前用户信息
router.get(
  '/auth/user',
  asyncRoute('Get user info error', async (req) => {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '') || req.cookies?.adminToken

    if (!token || !isValidAdminSessionToken(token)) {
      throw unauthorized('请先登录')
    }

    // 获取当前会话
    const sessionData = await redis.getSession(token)

    await assertAdminSessionActive(token, sessionData)

    // 获取管理员信息
    const adminData = await redis.getAdminCredentials()
    if (!adminData || !adminData.username) {
      throw new Error('Administrator credentials not found')
    }

    return {
      user: {
        username: adminData.username,
        loginTime: sessionData.loginTime,
        lastActivity: sessionData.lastActivity,
      },
    }
  }),
)

// 刷新token
router.post(
  '/auth/refresh',
  asyncRoute('Token refresh error', async (req) => {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '') || req.cookies?.adminToken

    if (!token || !isValidAdminSessionToken(token)) {
      throw unauthorized('请先登录')
    }

    const sessionData = await redis.getSession(token)

    await assertAdminSessionActive(token, sessionData)

    // 更新最后活动时间
    sessionData.lastActivity = new Date().toISOString()
    const sessionPolicy = adminSessionIssuePolicy(sessionData)
    await redis.setSession(token, sessionData, sessionPolicy.ttlSeconds)

    return {
      token,
      expiresIn: sessionPolicy.expiresIn,
    }
  }),
)
