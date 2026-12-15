import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactSensitiveLog } from '../../src/utils/guestOrderSync.ts'
import {
  buildSyntheticOrderFixture,
  createSyntheticOrderBackend,
  toOrderDetailDto,
  toOrderSummaryDto,
  type SyntheticOrderFixture,
} from '../fixtures/guestOrderSyncFixtures.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const USER_APP_DIR = path.resolve(__dirname, '../..')
const DIST_DIR = path.join(USER_APP_DIR, 'dist')
const REPO_ROOT = path.resolve(USER_APP_DIR, '../..')
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'output', 'playwright')

async function launchChromium(): Promise<{ browser: any }> {
  const candidates: any[] = []
  try {
    const modName = 'playwright'
    candidates.push(await import(modName))
  } catch {
    // try cached npx installations
  }
  const npxRoot = path.join(process.env.HOME || '', '.npm', '_npx')
  if (fs.existsSync(npxRoot)) {
    for (const entry of fs.readdirSync(npxRoot)) {
      const candidate = path.join(npxRoot, entry, 'node_modules', 'playwright', 'index.mjs')
      if (fs.existsSync(candidate)) {
        candidates.push(await import(pathToFileURL(candidate).href))
      }
    }
  }
  if (candidates.length === 0) {
    throw new Error('Playwright runtime not found')
  }
  for (const pw of candidates) {
    try {
      const exe = pw.chromium.executablePath()
      if (exe && fs.existsSync(exe)) {
        return { browser: await pw.chromium.launch({ headless: true }) }
      }
    } catch {
      // continue
    }
  }
  const cacheRoot = path.join(process.env.HOME || '', 'Library', 'Caches', 'ms-playwright')
  if (fs.existsSync(cacheRoot)) {
    const shells = fs
      .readdirSync(cacheRoot)
      .filter((d) => d.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse()
    for (const dir of shells) {
      for (const archDir of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64']) {
        const exe = path.join(cacheRoot, dir, archDir, 'chrome-headless-shell')
        if (fs.existsSync(exe)) {
          return { browser: await candidates[0].chromium.launch({ headless: true, executablePath: exe }) }
        }
      }
    }
  }
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (fs.existsSync(systemChrome)) {
    return { browser: await candidates[0].chromium.launch({ headless: true, executablePath: systemChrome }) }
  }
  return { browser: await candidates[0].chromium.launch({ headless: true }) }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

interface DeferredGate {
  promise: Promise<void>
  release: () => void
}

const createGate = (): DeferredGate => {
  let release!: () => void
  const promise = new Promise<void>((res) => {
    release = res
  })
  return { promise, release }
}

const readJsonBody = async (req: http.IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

const extractBearer = (req: http.IncomingMessage): string => {
  const header = String(req.headers.authorization || '')
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

async function startSyntheticServer() {
  let activeTemplate: 'classic' | 'vault' = 'classic'
  let emailVerificationEnabled = true
  let resetSendCodeImageCaptchaEnabled = false
  let captchaSeq = 0
  let failNextMeCount = 0
  let failNextSyncCount = 0
  let holdMemberLevelsGate: DeferredGate | null = null
  let holdForgotPasswordGate: DeferredGate | null = null
  let holdEnable2faGate: DeferredGate | null = null
  let holdChangePasswordGate: DeferredGate | null = null
  const slowProfileGates = new Map<string, DeferredGate>()
  const slowOrdersGates = new Map<string, DeferredGate>()
  const slowDetailGates = new Map<string, DeferredGate>()
  const force401ForTokens = new Set<string>()
  const totpEnabledAccountIds = new Set<number>()
  const totpChallengeEmails = new Set<string>()
  const recordedSyncCalls: Array<{ token: string; body: any }> = []
  const recordedRechargeCalls: Array<{ pathname: string; token: string }> = []
  const recordedProtectedApiCalls: Array<{ method: string; pathname: string; token: string }> = []
  const recordedSendVerifyCodeCalls: Array<{
    email: string
    purpose: string
    token: string
    hasCaptchaCode: boolean
  }> = []
  const recordedForgotCalls: Array<{ email: string; token: string }> = []
  const recordedGuestCheckoutCalls: Array<{ pathname: string; token: string }> = []
  const recordedGuestGetQueries: Array<{ pathname: string; hasEmail: boolean; hasPassword: boolean }> = []
  const invoicesByOrderNo = new Map<string, any>()

  let backend = createSyntheticOrderBackend({ accounts: [], orders: [] })

  const resetScenario = (opts: {
    template: 'classic' | 'vault'
    emailVerificationEnabled?: boolean
    accounts: Parameters<typeof createSyntheticOrderBackend>[0]['accounts']
    orders: SyntheticOrderFixture[]
  }) => {
    activeTemplate = opts.template
    emailVerificationEnabled = opts.emailVerificationEnabled ?? true
    resetSendCodeImageCaptchaEnabled = false
    captchaSeq = 0
    failNextMeCount = 0
    failNextSyncCount = 0
    holdMemberLevelsGate = null
    holdForgotPasswordGate = null
    holdEnable2faGate = null
    holdChangePasswordGate = null
    slowProfileGates.clear()
    slowOrdersGates.clear()
    slowDetailGates.clear()
    force401ForTokens.clear()
    totpEnabledAccountIds.clear()
    totpChallengeEmails.clear()
    recordedSyncCalls.length = 0
    recordedRechargeCalls.length = 0
    recordedProtectedApiCalls.length = 0
    recordedSendVerifyCodeCalls.length = 0
    recordedForgotCalls.length = 0
    recordedGuestCheckoutCalls.length = 0
    recordedGuestGetQueries.length = 0
    invoicesByOrderNo.clear()
    backend = createSyntheticOrderBackend({
      accounts: opts.accounts,
      orders: opts.orders,
    })
  }

  const sendJson = (res: http.ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    const method = (req.method || 'GET').toUpperCase()

    if (pathname.startsWith('/api/v1/')) {
      const token = extractBearer(req)

      if (method === 'GET' && (pathname === '/api/v1/public/config' || pathname === '/api/v1/config')) {
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            storefront_template: activeTemplate,
            template_mode: 'card',
            currency: 'CNY',
            registration_enabled: true,
            email_verification_enabled: emailVerificationEnabled,
            brand: { site_name: '若木云卡', site_icon: '' },
            captcha: resetSendCodeImageCaptchaEnabled
              ? { provider: 'image', scenes: { reset_send_code: true } }
              : { provider: 'none', scenes: {} },
            affiliate: { enabled: true, withdraw_channels: [] },
            payment_channels: [
              {
                id: 1,
                name: 'Alipay',
                provider_type: 'alipay',
                channel_type: 'alipay',
                fee_rate: '0',
                fixed_fee: '0',
                min_amount: '1.00',
                max_amount: '10000.00',
              },
            ],
            telegram_auth: {
              enabled: true,
              mode: 'oidc',
              bot_username: 'ruomu_test_bot',
            },
            tenant: { mode: 'platform' },
          },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/public/products/demo-card') {
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            id: 99,
            slug: 'demo-card',
            title: { 'zh-CN': '测试云卡', 'zh-TW': '測試雲卡', 'en-US': 'Demo Cloud Card' },
            price_amount: '88.00',
            is_active: true,
            purchase_type: 'all',
            fulfillment_type: 'auto',
            skus: [{ id: 991, sku_code: 'DEFAULT', price_amount: '88.00', is_active: true, stock_status: 'in_stock' }],
          },
        })
      }

      if (
        method === 'GET' &&
        (pathname === '/api/v1/products' ||
          pathname === '/api/v1/public/products' ||
          pathname === '/api/v1/posts' ||
          pathname === '/api/v1/public/posts' ||
          pathname === '/api/v1/categories' ||
          pathname === '/api/v1/public/categories' ||
          pathname === '/api/v1/banners' ||
          pathname === '/api/v1/public/banners')
      ) {
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: [],
          pagination: { page: 1, page_size: 20, total: 0, total_page: 1 },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/announcements') {
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: [] })
      }

      if (method === 'GET' && (pathname === '/api/v1/public/member-levels' || pathname === '/api/v1/member-levels')) {
        if (holdMemberLevelsGate) {
          await holdMemberLevelsGate.promise
        }
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: [
            {
              id: 1,
              name: { 'zh-CN': '标准会员', 'zh-TW': '標準會員', 'en-US': 'Standard' },
              slug: 'standard',
              icon: '',
              discount_rate: 100,
              recharge_threshold: 0,
              spend_threshold: 0,
              is_default: true,
              sort_order: 1,
            },
            {
              id: 2,
              name: { 'zh-CN': '黄金会员', 'zh-TW': '黃金會員', 'en-US': 'Gold' },
              slug: 'gold',
              icon: '',
              discount_rate: 95,
              recharge_threshold: 300,
              spend_threshold: 200,
              is_default: false,
              sort_order: 2,
            },
          ],
        })
      }

      if (method === 'GET' && pathname === '/api/v1/public/captcha/image') {
        captchaSeq += 1
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            captcha_id: `cap-syn-${captchaSeq}`,
            image_base64:
              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/send-verify-code') {
        const body = await readJsonBody(req)
        recordedSendVerifyCodeCalls.push({
          email: String(body?.email || ''),
          purpose: String(body?.purpose || ''),
          token,
          hasCaptchaCode: Boolean(body?.captcha_payload?.captcha_code),
        })
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/register') {
        const body = await readJsonBody(req)
        const created = backend.registerAccount(String(body?.email || '').trim())
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            token: created.token,
            user: {
              id: created.id,
              email: created.email,
              nickname: created.nickname,
              email_verified_at: created.email_verified_at,
              locale: 'zh-CN',
              member_level_id: 1,
              total_recharged: '0.00',
              total_spent: '0.00',
            },
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/login') {
        const body = await readJsonBody(req)
        const targetEmail = String(body?.email || '').trim().toLowerCase()
        if (totpChallengeEmails.has(targetEmail)) {
          return sendJson(res, 200, {
            status_code: 0,
            msg: 'ok',
            data: {
              requires_totp: true,
              challenge_token: 'chal-2fa-test',
              challenge_expires_at: new Date(Date.now() + 300_000).toISOString(),
            },
          })
        }
        const acc = backend.findAccountByEmail(targetEmail)
        if (acc) {
          return sendJson(res, 200, {
            status_code: 0,
            msg: 'ok',
            data: {
              requires_totp: false,
              token: acc.token,
              user: {
                id: acc.id,
                email: acc.email,
                nickname: acc.nickname,
                email_verified_at: acc.email_verified_at,
                locale: 'zh-CN',
                member_level_id: 1,
                total_recharged: '120.00',
                total_spent: '88.00',
              },
            },
          })
        }
        return sendJson(res, 401, { status_code: 401, msg: 'invalid_credentials', data: null })
      }

      if (method === 'GET' && pathname === '/api/v1/auth/telegram/oidc/start') {
        const host = req.headers.host || '127.0.0.1'
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            auth_url: `http://${host}/auth/telegram/callback?code=syn_code&state=syn_state`,
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/telegram/oidc/callback') {
        const acc = backend.getAccountByToken('tok-verified') || backend.getAccountByToken('tok-B')
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            requires_totp: false,
            token: acc?.token || 'tok-oidc',
            user: acc
              ? {
                  id: acc.id,
                  email: acc.email,
                  nickname: acc.nickname,
                  email_verified_at: acc.email_verified_at,
                }
              : { id: 99, email: 'oidc@example.com', nickname: 'OIDC', email_verified_at: '2026-12-15T00:00:00Z' },
          },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/me') {
        const accAtRequestStart = backend.getAccountByToken(token)
          ? { ...backend.getAccountByToken(token)! }
          : null
        const gate = slowProfileGates.get(token)
        if (gate) await gate.promise
        if (token && force401ForTokens.has(token)) {
          return sendJson(res, 200, { status_code: 401, msg: 'token_expired', data: null })
        }
        if (failNextMeCount > 0) {
          failNextMeCount -= 1
          return sendJson(res, 200, { status_code: 500, msg: '临时获取账户资料失败', data: null })
        }
        const acc = accAtRequestStart || backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            id: acc.id,
            email: acc.email,
            nickname: acc.nickname,
            email_verified_at: acc.email_verified_at,
            locale: 'zh-CN',
            email_change_mode: acc.placeholder_email ? 'bind_only' : 'change_with_old_and_new',
            password_change_mode: 'change_with_old',
            member_level_id: 1,
            total_recharged: '120.00',
            total_spent: '88.00',
          },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/me/login-logs') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: [] })
      }

      if (method === 'GET' && pathname === '/api/v1/me/telegram') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: { bound: false } })
      }

      if (method === 'POST' && pathname === '/api/v1/me/email/send-verify-code') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        await readJsonBody(req)
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
      }

      if (method === 'POST' && pathname === '/api/v1/me/email/change') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const body = await readJsonBody(req)
        const updated = backend.rebindAccountEmail(token, String(body?.new_email || ''))!
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            id: updated.id,
            email: updated.email,
            nickname: updated.nickname,
            email_verified_at: updated.email_verified_at,
            locale: 'zh-CN',
            email_change_mode: 'change_with_old_and_new',
            password_change_mode: 'change_with_old',
            member_level_id: 1,
            total_recharged: '120.00',
            total_spent: '88.00',
          },
        })
      }

      if (method === 'PUT' && pathname === '/api/v1/me/password') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        await readJsonBody(req)
        if (holdChangePasswordGate) {
          await holdChangePasswordGate.promise
        }
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
      }

      if (method === 'POST' && pathname === '/api/v1/orders/sync-guest') {
        const body = await readJsonBody(req)
        recordedSyncCalls.push({ token, body })
        if (token && force401ForTokens.has(token)) {
          return sendJson(res, 200, { status_code: 401, msg: 'token_expired', data: null })
        }
        if (failNextSyncCount > 0) {
          failNextSyncCount -= 1
          return sendJson(res, 200, { status_code: 500, msg: 'sync_temporarily_unavailable', data: null })
        }
        const out = backend.syncGuest(token, body)
        return sendJson(res, out.status, out.body)
      }

      if (method === 'GET' && pathname === '/api/v1/orders') {
        const gate = slowOrdersGates.get(token)
        if (gate) await gate.promise
        if (token && force401ForTokens.has(token)) {
          return sendJson(res, 200, { status_code: 401, msg: 'token_expired', data: null })
        }
        const out = backend.listUserOrders(token, {
          status: reqUrl.searchParams.get('status') || undefined,
          order_no: reqUrl.searchParams.get('order_no') || undefined,
          page: Number(reqUrl.searchParams.get('page') || 1),
          page_size: Number(reqUrl.searchParams.get('page_size') || 20),
        })
        return sendJson(res, out.status, out.body)
      }

      if (method === 'GET' && pathname === '/api/v1/orders/stats') {
        const listOut = backend.listUserOrders(token, {
          order_no: reqUrl.searchParams.get('order_no') || undefined,
          page: 1,
          page_size: 500,
        })
        if (listOut.status !== 200) return sendJson(res, listOut.status, listOut.body)
        const byStatus: Record<string, number> = {}
        for (const item of listOut.body.data || []) {
          byStatus[item.status] = (byStatus[item.status] || 0) + 1
        }
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { total: (listOut.body.data || []).length, by_status: byStatus },
        })
      }

      const invoiceMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)\/invoice$/)
      if (invoiceMatch) {
        const orderNo = decodeURIComponent(invoiceMatch[1] || '')
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        if (method === 'GET') {
          return sendJson(res, 200, { status_code: 0, msg: 'ok', data: invoicesByOrderNo.get(orderNo) || null })
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const detail = backend.getUserOrderDetail(token, orderNo)
          if (detail.status !== 200 || !detail.body.data) {
            return sendJson(res, 404, { status_code: 404, msg: 'order_not_found', data: null })
          }
          const created = {
            id: 701,
            order_no: orderNo,
            invoice_type: body.invoice_type || 'normal',
            kind: body.kind || 'personal',
            title: body.title,
            tax_id: body.tax_id || '',
            email: body.email,
            note: body.note || '',
            amount: detail.body.data.total_amount,
            currency: detail.body.data.currency,
            status: 'pending',
            mail_status: 'pending',
          }
          invoicesByOrderNo.set(orderNo, created)
          return sendJson(res, 200, { status_code: 0, msg: 'ok', data: created })
        }
      }

      const orderDetailMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)$/)
      if (method === 'GET' && orderDetailMatch) {
        const orderNo = decodeURIComponent(orderDetailMatch[1] || '')
        const gate = slowDetailGates.get(`${token}:${orderNo}`) || slowDetailGates.get(orderNo)
        if (gate) await gate.promise
        const out = backend.getUserOrderDetail(token, orderNo)
        return sendJson(res, out.status, out.body)
      }

      if (method === 'GET' && pathname === '/api/v1/wallet') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { balance: acc.id === 1 ? '999.00' : '250.00' },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/wallet/transactions') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const rows =
          acc.id === 1
            ? [{ id: 1, type: 'recharge', direction: 'in', amount: '999.00', balance_after: '999.00', remark: 'ALICE-SECRET-TX', created_at: '2026-12-15T00:05:00Z' }]
            : [{ id: 2, type: 'recharge', direction: 'in', amount: '250.00', balance_after: '250.00', remark: 'BOB-OWN-TX', created_at: '2026-12-15T00:05:00Z' }]
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: rows,
          pagination: { page: 1, page_size: 20, total: rows.length, total_page: 1 },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/wallet/payment-channels') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: [{ id: 1, name: 'Alipay', channel_type: 'alipay', provider_type: 'alipay', fee_rate: '0', fixed_fee: '0', min_amount: '1.00', max_amount: '10000.00' }],
        })
      }

      if (method === 'POST' && pathname === '/api/v1/wallet/recharge') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { recharge_no: acc.id === 1 ? 'WR-ALICE-999' : 'WR-BOB-250' },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/gift-cards/redeem') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const body = await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            wallet_delta: '50.00',
            gift_card: { code: body?.code || 'GC-TEST', amount: '50.00', currency: 'CNY' },
            wallet: { balance: acc.id === 1 ? '1049.00' : '300.00' },
          },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/affiliate/dashboard') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            opened: true,
            affiliate_code: acc.id === 1 ? 'AFF-ALICE' : 'AFF-BOB',
            available_commission: '100.00',
            pending_commission: '0.00',
            withdrawn_commission: '0.00',
            click_count: 5,
            valid_order_count: 1,
            conversion_rate: 20,
          },
        })
      }

      if (method === 'GET' && (pathname === '/api/v1/affiliate/commissions' || pathname === '/api/v1/affiliate/withdraws')) {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: [],
          pagination: { page: 1, page_size: 20, total: 0, total_page: 1 },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/affiliate/withdraws') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const body = await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { id: 1, amount: body?.amount || '10.00', channel: body?.channel || 'Alipay', status: 'pending_review' },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/api-credential') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { id: acc.id, api_key: `ak_user_${acc.id}`, api_secret_tail: `000${acc.id}`, status: 'approved', is_active: true },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/api-credential/regenerate') {
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { api_secret: `sk_secret_for_user_${acc.id}_only` },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/wallet/recharges') {
        recordedRechargeCalls.push({ pathname, token })
        recordedProtectedApiCalls.push({ method, pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const items =
          acc.id === 1
            ? [{ id: 11, recharge_no: 'RCH-ALICE-OTHER-100', amount: '50.00', payable_amount: '50.00', fee_amount: '0.00', currency: 'CNY', status: 'pending', created_at: '2026-12-15T00:10:00Z' }]
            : acc.id === 2
              ? [{ id: 22, recharge_no: 'RCH-BOB-OWN-200', amount: '300.00', payable_amount: '300.00', fee_amount: '0.00', currency: 'CNY', status: 'success', created_at: '2026-12-15T00:20:00Z' }]
              : []
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: items,
          pagination: { page: 1, page_size: 20, total: items.length, total_page: 1 },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/wallet/recharges/stats') {
        recordedRechargeCalls.push({ pathname, token })
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const byStatus = acc.id === 1 ? { pending: 9 } : acc.id === 2 ? { success: 1 } : {}
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: { by_status: byStatus },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/me/2fa/status') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const enabled = totpEnabledAccountIds.has(acc.id)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            enabled,
            enabled_at: enabled ? '2026-12-15T01:00:00Z' : null,
            recovery_codes_remaining: enabled ? 8 : 0,
            recovery_codes_total: enabled ? 8 : 0,
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/me/2fa/setup') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            secret: 'JBSWY3DPEHPK3PXP',
            otpauth_url: `otpauth://totp/Ruomu:${encodeURIComponent(acc.email)}?secret=JBSWY3DPEHPK3PXP&issuer=Ruomu`,
            expires_at: '2026-12-15T02:00:00Z',
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/me/2fa/enable') {
        if (holdEnable2faGate) {
          await holdEnable2faGate.promise
        }
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        const renewedToken = `${token}-2fa-renewed`
        backend.rotateAccountToken(token, renewedToken)
        totpEnabledAccountIds.add(acc.id)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            token: renewedToken,
            recovery_codes: [
              'RC01-AAAA',
              'RC02-BBBB',
              'RC03-CCCC',
              'RC04-DDDD',
              'RC05-EEEE',
              'RC06-FFFF',
              'RC07-GGGG',
              'RC08-HHHH',
            ],
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/me/2fa/recovery-codes/regenerate') {
        const acc = backend.getAccountByToken(token)
        if (!acc) return sendJson(res, 401, { status_code: 401, msg: 'unauthorized', data: null })
        await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            recovery_codes: [
              'RC01-AAAA',
              'RC02-BBBB',
              'RC03-CCCC',
              'RC04-DDDD',
              'RC05-EEEE',
              'RC06-FFFF',
              'RC07-GGGG',
              'RC08-HHHH',
            ],
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/forgot-password') {
        const body = await readJsonBody(req)
        recordedForgotCalls.push({ email: String(body?.email || ''), token })
        if (holdForgotPasswordGate) {
          await holdForgotPasswordGate.promise
        }
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
      }

      if (method === 'POST' && pathname === '/api/v1/guest/orders/preview') {
        recordedGuestCheckoutCalls.push({ pathname, token })
        await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            currency: 'CNY',
            original_amount: '88.00',
            discount_amount: '0.00',
            promotion_discount_amount: '0.00',
            total_amount: '88.00',
            items: [],
          },
        })
      }

      if (method === 'POST' && pathname === '/api/v1/guest/orders/create-and-pay') {
        recordedGuestCheckoutCalls.push({ pathname, token })
        await readJsonBody(req)
        return sendJson(res, 200, {
          status_code: 0,
          msg: 'ok',
          data: {
            order_no: 'ORD-ANON-GUEST-CHECKOUT-1',
            payment_id: 901,
            interaction_mode: 'qr',
            qr_code: 'https://pay.example.invalid/qr/ORD-ANON-GUEST-CHECKOUT-1',
          },
        })
      }

      if (method === 'GET' && pathname === '/api/v1/guest/orders') {
        recordedGuestGetQueries.push({
          pathname,
          hasEmail: Boolean(reqUrl.searchParams.get('email')),
          hasPassword: Boolean(reqUrl.searchParams.get('order_password')),
        })
        const out = backend.listGuestOrdersGet({
          email: reqUrl.searchParams.get('email') || '',
          order_password: reqUrl.searchParams.get('order_password') || '',
          order_no: reqUrl.searchParams.get('order_no') || undefined,
        })
        return sendJson(res, out.status, out.body)
      }

      const guestDetailMatch = pathname.match(/^\/api\/v1\/guest\/orders\/([^/]+)$/)
      if (method === 'GET' && guestDetailMatch) {
        const orderNo = decodeURIComponent(guestDetailMatch[1] || '')
        recordedGuestGetQueries.push({
          pathname,
          hasEmail: Boolean(reqUrl.searchParams.get('email')),
          hasPassword: Boolean(reqUrl.searchParams.get('order_password')),
        })
        const out = backend.getGuestOrderDetailGet(orderNo, {
          email: reqUrl.searchParams.get('email') || '',
          order_password: reqUrl.searchParams.get('order_password') || '',
        })
        return sendJson(res, out.status, out.body)
      }

      return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
    }

    // Serve built SPA assets from dist/
    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    let filePath = path.join(DIST_DIR, pathname === '/' ? 'index.html' : pathname)
    if (!filePath.startsWith(DIST_DIR)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html')
    }
    const ext = path.extname(filePath).toLowerCase()
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' })
    fs.createReadStream(filePath).pipe(res)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as { port: number }
  assert.ok(address.port > 0, 'Expected the OS to assign a local port')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    resetScenario,
    setEmailVerificationEnabled: (v: boolean) => {
      emailVerificationEnabled = v
    },
    setResetSendCodeImageCaptchaEnabled: (v: boolean) => {
      resetSendCodeImageCaptchaEnabled = v
    },
    setFailNextMeCount: (n: number) => {
      failNextMeCount = n
    },
    setFailNextSyncCount: (n: number) => {
      failNextSyncCount = n
    },
    setHoldMemberLevelsGate: (gate: DeferredGate | null) => {
      holdMemberLevelsGate = gate
    },
    setHoldForgotPasswordGate: (gate: DeferredGate | null) => {
      holdForgotPasswordGate = gate
    },
    setHoldEnable2faGate: (gate: DeferredGate | null) => {
      holdEnable2faGate = gate
    },
    setHoldChangePasswordGate: (gate: DeferredGate | null) => {
      holdChangePasswordGate = gate
    },
    slowProfileGates,
    slowOrdersGates,
    slowDetailGates,
    force401ForTokens,
    totpChallengeEmails,
    recordedSyncCalls,
    recordedRechargeCalls,
    recordedProtectedApiCalls,
    recordedSendVerifyCodeCalls,
    recordedForgotCalls,
    recordedGuestCheckoutCalls,
    recordedGuestGetQueries,
    getBackend: () => backend,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

async function run() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Built dist/index.html not found at ${DIST_DIR}; run pnpm build first.`)
  }
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })

  const srv = await startSyntheticServer()
  const { browser } = await launchChromium()

  const jsErrors: string[] = []
  const consoleErrors: string[] = []
  const allDiagnosticLogs: string[] = []
  const screenshots: string[] = []
  const SENSITIVE_SECRETS = [
    'GuestPwSecret!2026',
    'OldRebindPw!2026',
    'NewRebindGuestPw!2026',
    'sk_secret_for_user_1_only',
    'sk_secret_for_user_2_only',
    'chal-2fa-test',
    'tok-A',
    'tok-B',
    'tok-rebind',
    'tok-legacy',
    'tok-verified',
  ]

  const attachDiagnostics = (page: any, tag: string) => {
    page.on('pageerror', (err: Error) => {
      const clean = redactSensitiveLog(`[${tag}] ${err.message}`)
      jsErrors.push(clean)
      allDiagnosticLogs.push(clean)
    })
    page.on('console', (msg: any) => {
      const clean = redactSensitiveLog(`[${tag}:${msg.type()}] ${msg.text()}`)
      allDiagnosticLogs.push(clean)
      if (msg.type() === 'error') {
        consoleErrors.push(clean)
      }
    })
  }

  const snap = async (page: any, filename: string) => {
    const fullPath = path.join(SCREENSHOT_DIR, filename)
    await page.screenshot({ path: fullPath, fullPage: false })
    screenshots.push(fullPath)
    return fullPath
  }

  // A login URL can already contain the target in ?redirect=. Wait for the actual destination.
  const waitForRoute = (page: any, pathname: string, redirect?: string) =>
    page.waitForURL((url: URL) =>
      url.pathname === pathname && (redirect === undefined || url.searchParams.get('redirect') === redirect),
    )

  const spaPush = async (page: any, targetPath: string) => {
    await page.evaluate(async (p: string) => {
      const appEl = document.querySelector('#app') as any
      const router = appEl?.__vue_app__?.config?.globalProperties?.$router
      if (!router) throw new Error('Vue router instance not found on #app')
      await router.push(p)
    }, targetPath)
    await page.waitForTimeout(250)
  }

  try {
    for (const template of ['classic', 'vault'] as const) {
      // =========================================================================
      // DESKTOP (1440×900): Live in-SPA tests for Items 1, 2, 4, 5, 7, 8
      // =========================================================================
      {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const page = await context.newPage()
        attachDiagnostics(page, `${template}-desktop`)

        srv.resetScenario({
          template,
          emailVerificationEnabled: true,
          accounts: [
            {
              id: 1,
              token: 'tok-A',
              email: 'alice@example.com',
              nickname: 'Alice-Stale',
              email_verified_at: '2026-12-15T00:00:00Z',
              has_verified_receipt: true,
            },
            {
              id: 2,
              token: 'tok-B',
              email: 'bob@example.com',
              nickname: 'Bob-Current',
              email_verified_at: '2026-12-15T00:00:00Z',
              has_verified_receipt: true,
            },
            {
              id: 3,
              token: 'tok-verified',
              email: 'verified@example.com',
              nickname: 'VerifiedBuyer',
              email_verified_at: '2026-12-15T00:00:00Z',
              has_verified_receipt: true,
            },
            {
              id: 4,
              token: 'tok-rebind',
              email: 'rebind-old@example.com',
              nickname: 'RebindBuyer',
              email_verified_at: '2026-12-15T00:00:00Z',
              has_verified_receipt: false,
            },
          ],
          orders: [
            buildSyntheticOrderFixture({
              id: 101,
              order_no: 'ORD-ALICE-OLD',
              user_id: 1,
              total_amount: '19.00',
              status: 'completed',
              paid_at: '2026-12-15T00:10:00Z',
              refunded_amount: '0.00',
            }),
            buildSyntheticOrderFixture({
              id: 201,
              order_no: 'ORD-BOB-PAID',
              user_id: 2,
              total_amount: '128.00',
              status: 'completed',
              paid_at: '2026-12-15T00:12:00Z',
              refunded_amount: '0.00',
            }),
            buildSyntheticOrderFixture({
              id: 202,
              order_no: 'ORD-BOB-NOPAIDAT',
              user_id: 2,
              total_amount: '58.00',
              status: 'paid',
              paid_at: null, // Item 5: missing paid_at MUST forbid invoice application!
              refunded_amount: '0.00',
            }),
            buildSyntheticOrderFixture({
              id: 203,
              order_no: 'ORD-BOB-CHILDREFUND',
              user_id: 2,
              total_amount: '96.00',
              status: 'delivered',
              paid_at: '2026-12-15T00:15:00Z',
              refunded_amount: '0.00',
              children: [
                {
                  order_no: 'ORD-BOB-CHILDREFUND-1',
                  status: 'completed',
                  currency: 'CNY',
                  total_amount: '48.00',
                  refunded_amount: '12.00',
                  paid_at: '2026-12-15T00:15:00Z',
                  created_at: '2026-12-15T00:10:00Z',
                },
              ],
            }),
            buildSyntheticOrderFixture({
              id: 204,
              order_no: 'ORD-BOB-CHILDCANCEL',
              user_id: 2,
              total_amount: '76.00',
              status: 'delivered',
              paid_at: '2026-12-15T00:16:00Z',
              refunded_amount: '0.00',
              children: [
                {
                  order_no: 'ORD-BOB-CHILDCANCEL-1',
                  status: 'canceled',
                  currency: 'CNY',
                  total_amount: '76.00',
                  refunded_amount: '0.00',
                  paid_at: null,
                  created_at: '2026-12-15T00:10:00Z',
                },
              ],
            }),
            buildSyntheticOrderFixture({
              id: 301,
              order_no: 'ORD-GUEST-LINKED',
              user_id: 0,
              guest_email: 'bob@example.com',
              guest_password: 'GuestPwSecret!2026',
              total_amount: '199.00',
              status: 'completed',
              paid_at: '2026-12-15T00:20:00Z',
              refunded_amount: '0.00',
            }),
            buildSyntheticOrderFixture({
              id: 401,
              order_no: 'ORD-REBIND-NEW-GUEST',
              user_id: 0,
              guest_email: 'rebind-new@example.com',
              guest_password: 'NewRebindGuestPw!2026',
              total_amount: '268.00',
              status: 'completed',
              paid_at: '2026-12-15T00:22:00Z',
              refunded_amount: '0.00',
            }),
          ],
        })

        // Verify DTO contract sanity on fixtures
        const sampleSummary = toOrderSummaryDto(srv.getBackend().orders[1]!)
        const sampleDetail = toOrderDetailDto(srv.getBackend().orders[1]!)
        assert.ok(sampleSummary.paid_at && sampleDetail.paid_at)

        // Seed ONCE per tab using sessionStorage guard so subsequent navigations never overwrite localStorage
        await page.addInitScript(({ tpl }) => {
          if (!sessionStorage.getItem('__seeded_desktop')) {
            sessionStorage.setItem('__seeded_desktop', '1')
            localStorage.setItem('dj-storefront-template', tpl)
            localStorage.setItem('locale', 'zh-CN')
            localStorage.setItem(
              'guest_order_auth',
              JSON.stringify({ email: 'alice@example.com', order_password: 'GuestPwSecret!2026' }),
            )
          }
        }, { tpl: template })

        // --- Item 1 & Item 2 (LIVE IN-SPA!): Login A via real UI (hold A's /me & /orders slow), switch in-SPA to B, then release A ---
        const gateProfileA = createGate()
        const gateOrdersA = createGate()
        srv.slowProfileGates.set('tok-A', gateProfileA)
        srv.slowOrdersGates.set('tok-A', gateOrdersA)

        await page.goto(`${srv.baseUrl}/auth/login?redirect=%2Fme`, { waitUntil: 'networkidle' })
        await page.locator('input[type="email"]').fill('alice@example.com')
        await page.locator('input[type="password"]').fill('Password123!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me')
        await page.waitForTimeout(120)

        // Simulate cross-tab token mismatch first (Pinia still has tok-A, localStorage switched to tok-B) -> visiting /me/orders must NOT send A's password to B!
        const syncCountBeforeMismatch = srv.recordedSyncCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-B')
        })
        await spaPush(page, '/me/orders')
        await page.waitForTimeout(120)
        const leakedAfterMismatch = srv.recordedSyncCalls
          .slice(syncCountBeforeMismatch)
          .some((c) => c.body?.order_password === 'GuestPwSecret!2026')
        assert.equal(leakedAfterMismatch, false, `${template}: cross-tab token mismatch must abandon sync immediately`)

        // Now cleanly log out in-SPA and log in via real UI as Bob while Alice's /me & /orders are STILL pending in the live SPA!
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          const authStore = pinia?._s?.get('user-auth')
          authStore?.clearAuth()
        })
        await spaPush(page, '/auth/login?redirect=%2Fme')
        await page.locator('input[type="email"]').fill('bob@example.com')
        await page.locator('input[type="password"]').fill('Password123!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me')
        await page.waitForSelector('text=Bob-Current')
        await page.waitForSelector('text=ORD-GUEST-LINKED')

        // Mark tok-A as expired (401) BEFORE releasing Alice's delayed /me & /orders requests,
        // proving both: (Item 1) late A response never overwrites B, AND (Item 2b) late A 401 never wipes B's session!
        srv.force401ForTokens.add('tok-A')
        gateProfileA.release()
        gateOrdersA.release()
        await page.waitForTimeout(200)

        const overviewText = await page.locator('body').innerText()
        assert.ok(overviewText.includes('Bob-Current'), `${template}: expected Bob-Current on overview`)
        assert.ok(!overviewText.includes('Alice-Stale'), `${template}: late Alice profile must not overwrite Bob`)
        assert.ok(!overviewText.includes('ORD-ALICE-OLD'), `${template}: late Alice orders must not overwrite Bob`)
        assert.ok(
          overviewText.includes('120.00') && overviewText.includes('300.00') && overviewText.includes('88.00') && overviewText.includes('200.00'),
          `${template}: Item 8 member upgrade progress must still render from userProfileStore`,
        )
        const cachedBobProfile = await page.evaluate(() => JSON.parse(localStorage.getItem('user_profile') || '{}'))
        assert.equal('total_spent' in cachedBobProfile, false, `${template}: Item 8 user_profile must never persist total_spent`)
        assert.equal('total_recharged' in cachedBobProfile, false, `${template}: Item 8 user_profile must never persist total_recharged`)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B',
          `${template}: active token must remain tok-B`,
        )

        // Item 8 legacy cache upgrade check in a fresh tab with pre-seeded dirty user_profile (with active user_token)
        {
          const legacyCachePage = await context.newPage()
          attachDiagnostics(legacyCachePage, `${template}-legacy-cache`)
          await legacyCachePage.addInitScript(() => {
            if (!sessionStorage.getItem('__seeded_legacy_cache')) {
              sessionStorage.setItem('__seeded_legacy_cache', '1')
              localStorage.setItem(
                'user_profile',
                JSON.stringify({
                  id: 2,
                  email: 'bob@example.com',
                  nickname: 'Bob-Current',
                  member_level_id: 1,
                  total_spent: '999.99',
                  total_recharged: '888.88',
                  wallet_balance: '777.77',
                }),
              )
            }
          })
          await legacyCachePage.goto(`${srv.baseUrl}/`, { waitUntil: 'networkidle' })
          const cleanedProfile = await legacyCachePage.evaluate(() => JSON.parse(localStorage.getItem('user_profile') || '{}'))
          assert.equal('total_spent' in cleanedProfile, false, `${template}: legacy user_profile cache must strip total_spent on boot`)
          assert.equal('total_recharged' in cleanedProfile, false, `${template}: legacy user_profile cache must strip total_recharged on boot`)
          assert.equal('wallet_balance' in cleanedProfile, false, `${template}: legacy user_profile cache must strip unknown fields on boot`)
          assert.equal(cleanedProfile.email, 'bob@example.com')
          await legacyCachePage.close()
        }

        // Item 8b: Orphan legacy financial user_profile WITHOUT user_token in isolated browser context -> real reload purges user_profile while keeping business keys & allowing clean new-account login
        {
          const orphanCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
          const orphanPage = await orphanCtx.newPage()
          attachDiagnostics(orphanPage, `${template}-orphan-profile-reload`)

          await orphanPage.goto(`${srv.baseUrl}/auth/login`, { waitUntil: 'networkidle' })
          await orphanPage.evaluate((tpl) => {
            localStorage.removeItem('user_token')
            localStorage.setItem(
              'user_profile',
              JSON.stringify({
                id: 1,
                email: 'alice@example.com',
                nickname: 'Alice-Stale',
                member_level_id: 1,
                total_spent: '999.99',
                total_recharged: '888.88',
                wallet_balance: '777.77',
              }),
            )
            localStorage.setItem(
              'guest_order_auth',
              JSON.stringify({ email: 'bob@example.com', order_password: 'GuestPwSecret!2026' }),
            )
            localStorage.setItem('dj-storefront-template', tpl)
            localStorage.setItem('locale', 'zh-CN')
          }, template)

          await orphanPage.reload({ waitUntil: 'networkidle' })

          const afterOrphanReload = await orphanPage.evaluate(() => {
            const appEl = document.querySelector('#app') as any
            const authStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')
            const profileStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-profile')
            return {
              rawToken: localStorage.getItem('user_token'),
              rawProfile: localStorage.getItem('user_profile'),
              guestAuth: localStorage.getItem('guest_order_auth'),
              piniaToken: authStore?.token ?? null,
              piniaAuthenticated: Boolean(authStore?.isAuthenticated),
              piniaUser: authStore?.user ?? null,
              profileStoreData: profileStore?.profile ?? null,
              bodyText: document.body.innerText,
            }
          })

          assert.equal(afterOrphanReload.rawToken, null, `${template}: user_token remains absent after reload`)
          assert.equal(
            afterOrphanReload.rawProfile,
            null,
            `${template}: orphan legacy financial user_profile without user_token must be deleted on reload`,
          )
          assert.equal(afterOrphanReload.piniaToken, '', `${template}: Pinia token must be empty without user_token`)
          assert.equal(afterOrphanReload.piniaAuthenticated, false, `${template}: Pinia isAuthenticated must be false`)
          assert.equal(afterOrphanReload.piniaUser, null, `${template}: Pinia user must be null and unreadable`)
          assert.equal(afterOrphanReload.profileStoreData, null, `${template}: userProfileStore must be null`)
          assert.ok(
            !afterOrphanReload.bodyText.includes('Alice-Stale') &&
              !afterOrphanReload.bodyText.includes('alice@example.com') &&
              !afterOrphanReload.bodyText.includes('999.99') &&
              !afterOrphanReload.bodyText.includes('888.88'),
            `${template}: orphan financial profile must not leak into DOM`,
          )
          assert.equal(
            JSON.parse(afterOrphanReload.guestAuth || '{}').email,
            'bob@example.com',
            `${template}: business storage guest_order_auth must remain intact across tokenless profile cleanup`,
          )

          // Verify normal new-account login works cleanly right after orphan profile cleanup
          await orphanPage.locator('input[type="email"]').fill('bob@example.com')
          await orphanPage.locator('input[type="password"]').fill('Password123!')
          await orphanPage.locator('form button[type="submit"]').click()
          await waitForRoute(orphanPage, '/me/orders')
          await orphanPage.waitForSelector('text=ORD-BOB-PAID')

          const postLoginCheck = await orphanPage.evaluate(() => ({
            token: localStorage.getItem('user_token'),
            profile: JSON.parse(localStorage.getItem('user_profile') || 'null'),
            bodyText: document.body.innerText,
          }))
          assert.equal(postLoginCheck.token, 'tok-B', `${template}: new account login stores tok-B`)
          assert.equal(postLoginCheck.profile?.email, 'bob@example.com', `${template}: new account profile persisted cleanly`)
          assert.equal('total_spent' in (postLoginCheck.profile || {}), false, `${template}: new login profile strips total_spent`)
          assert.equal('total_recharged' in (postLoginCheck.profile || {}), false, `${template}: new login profile strips total_recharged`)
          assert.equal(postLoginCheck.bodyText.includes('Alice-Stale'), false, `${template}: no stale Alice data after Bob login`)
          await snap(orphanPage, `rework4-${template}-desktop-orphan-profile-relogin.png`)

          await orphanCtx.close()
        }

        await snap(page, `rework1-${template}-desktop-overview.png`)

        // --- Item 5: /me/invoices checks OrderSummary paid_at & child refund/cancel ---
        await spaPush(page, '/me/invoices')
        await page.waitForSelector('text=ORD-BOB-NOPAIDAT')
        const invoicesText = await page.locator('body').innerText()
        assert.ok(invoicesText.includes('订单尚未付款'), `${template}: missing paid_at order must show unpaid reason`)
        assert.ok(invoicesText.includes('订单已发生退款'), `${template}: child refund must show refunded reason`)
        assert.ok(invoicesText.includes('已取消，无法申请发票'), `${template}: child canceled must show canceled reason`)

        const guestLinkedRow = page
          .locator('div.rounded-2xl', { hasText: 'ORD-GUEST-LINKED' })
          .filter({ has: page.getByRole('button', { name: '申请发票' }) })
          .last()
        await guestLinkedRow.getByRole('button', { name: '申请发票' }).click()
        await page.locator('form input[maxlength="200"]').fill('若木测试个人抬头')
        await page.locator('form input[type="email"]').fill('invoice@example.com')
        await page.locator('form button[type="submit"]').click()
        await page.waitForSelector('text=待审核')
        await snap(page, `rework1-${template}-desktop-invoices.png`)

        // --- Item 4: Live in-SPA OrderDetail slow response race & OrderInvoice key isolation ---
        await spaPush(page, '/orders/ORD-BOB-PAID')
        const titleInput1 = page.locator('form input[maxlength="200"]')
        await titleInput1.waitFor({ state: 'visible' })
        await titleInput1.fill('Draft-For-BOB-PAID-Only')

        // Hold ORD-BOB-NOPAIDAT slow, navigate in-SPA to ORD-BOB-NOPAIDAT, then quickly navigate back to ORD-BOB-PAID before ORD-BOB-NOPAIDAT resolves!
        const slowSwitchGate = createGate()
        srv.slowDetailGates.set('tok-B:ORD-BOB-NOPAIDAT', slowSwitchGate)
        await spaPush(page, '/orders/ORD-BOB-NOPAIDAT')
        await page.waitForTimeout(80)
        await spaPush(page, '/orders/ORD-BOB-PAID')
        await page.waitForSelector('text=ORD-BOB-PAID')
        await page.locator('form input[maxlength="200"]').waitFor({ state: 'visible' })

        // Release slow ORD-BOB-NOPAIDAT AFTER ORD-BOB-PAID is displayed -> must NOT overwrite!
        slowSwitchGate.release()
        await page.waitForTimeout(150)

        const currentDetailText = await page.locator('body').innerText()
        assert.ok(currentDetailText.includes('ORD-BOB-PAID'), `${template}: must stay on ORD-BOB-PAID`)
        assert.ok(!currentDetailText.includes('ORD-BOB-NOPAIDAT'), `${template}: slow previous order must not overwrite`)
        const freshInputValue = await page.locator('form input[maxlength="200"]').inputValue()
        assert.equal(freshInputValue, '', `${template}: OrderInvoice form must not leak across order switches`)
        await snap(page, `rework1-${template}-desktop-order-detail.png`)

        // --- Item 8: Post-link guest order GET re-lookup (回查) with original credentials ---
        await page.evaluate(() => {
          localStorage.setItem(
            'guest_order_auth',
            JSON.stringify({ email: 'bob@example.com', order_password: 'GuestPwSecret!2026' }),
          )
        })
        await spaPush(page, '/guest/orders')
        await page.waitForSelector('text=ORD-GUEST-LINKED')
        assert.ok(
          srv.recordedGuestGetQueries.some((q) => q.pathname === '/api/v1/guest/orders' && q.hasEmail && q.hasPassword),
          `${template}: guest GET /api/v1/guest/orders contract preserved`,
        )
        await spaPush(page, '/guest/orders/ORD-GUEST-LINKED')
        await page.waitForSelector('text=CARD-ORD-GUEST-LINKED-DEMO')
        assert.ok(
          srv.recordedGuestGetQueries.some(
            (q) => q.pathname === '/api/v1/guest/orders/ORD-GUEST-LINKED' && q.hasEmail && q.hasPassword,
          ),
          `${template}: guest GET /api/v1/guest/orders/:order_no contract preserved after linking`,
        )
        await snap(page, `rework1-${template}-desktop-guest-recheck.png`)

        // --- Item 2: Unified userApi & auth store session mismatch guard across Orders/Recharge, Wallet, GiftCard, Affiliate, API Credential & delayed Password Change ---
        const restoreBobSession = async () => {
          await page.evaluate(() => {
            const appEl = document.querySelector('#app') as any
            const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
            const authStore = pinia?._s?.get('user-auth')
            localStorage.setItem('user_token', 'tok-B')
            localStorage.setItem(
              'user_profile',
              JSON.stringify({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current', member_level_id: 1 }),
            )
            authStore?.setToken('tok-B')
            authStore?.setUser({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current', member_level_id: 1 })
          })
        }

        // 2a. OrdersPanel Recharge tab during storage mismatch window -> must NOT borrow tok-A, must evict Bob's stale page in memory without deleting tok-A
        await spaPush(page, '/me/orders')
        await page.waitForSelector('text=ORD-BOB-PAID')
        const protectedBeforeRecharge = srv.recordedProtectedApiCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.getByRole('button', { name: '余额充值订单' }).click()
        await waitForRoute(page, '/auth/login')
        assert.equal(
          srv.recordedProtectedApiCalls.slice(protectedBeforeRecharge).some((c) => c.token === 'tok-A'),
          false,
          `${template}: OrdersPanel recharge must NEVER send tok-A during mismatch window`,
        )
        assert.equal(
          (await page.locator('body').innerText()).includes('RCH-ALICE-OTHER-100'),
          false,
          `${template}: Alice's recharge must NEVER render in Bob's mismatched page`,
        )
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-A',
          `${template}: stale page eviction must NOT delete tok-A from shared localStorage`,
        )

        // 2b. WalletPanel (balance / transactions / recharge submit) during mismatch window
        await restoreBobSession()
        await spaPush(page, '/me/wallet')
        await page.waitForSelector('text=250.00')
        await page.locator('input[inputmode="decimal"], input[placeholder*="金额"], input[type="text"]').first().fill('20')
        await page.waitForTimeout(360)
        const protectedBeforeWalletMismatch = srv.recordedProtectedApiCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.locator('form button[type="submit"]').first().click()
        await waitForRoute(page, '/auth/login')
        assert.equal(
          srv.recordedProtectedApiCalls.slice(protectedBeforeWalletMismatch).some((c) => c.token === 'tok-A'),
          false,
          `${template}: WalletPanel recharge/read must NEVER send tok-A during mismatch window`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-A')

        // 2c. GiftCardPanel redeem during mismatch window
        await restoreBobSession()
        await spaPush(page, '/me/gift-cards')
        await page.locator('input[maxlength="80"]').waitFor({ state: 'visible' })
        await page.locator('input[maxlength="80"]').fill('GC-BOB-ONLY')
        const protectedBeforeRedeem = srv.recordedProtectedApiCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/auth/login')
        assert.equal(
          srv.recordedProtectedApiCalls.slice(protectedBeforeRedeem).some((c) => c.token === 'tok-A'),
          false,
          `${template}: GiftCardPanel redeem must NEVER send tok-A during mismatch window`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-A')

        // 2d. AffiliatePanel withdraw submit during mismatch window
        await restoreBobSession()
        await spaPush(page, '/me/affiliate')
        await page.waitForSelector('text=AFF-BOB')
        const affiliateInputs = page.locator('form input')
        await affiliateInputs.nth(0).fill('15')
        await affiliateInputs.nth(1).fill('Alipay')
        await affiliateInputs.nth(2).fill('bob-alipay@example.com')
        const protectedBeforeWithdraw = srv.recordedProtectedApiCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/auth/login')
        assert.equal(
          srv.recordedProtectedApiCalls.slice(protectedBeforeWithdraw).some((c) => c.token === 'tok-A'),
          false,
          `${template}: AffiliatePanel withdraw must NEVER send tok-A during mismatch window`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-A')

        // 2e. ApiPanel regenerate API secret during mismatch window
        await restoreBobSession()
        await spaPush(page, '/me/api')
        await page.waitForSelector('text=ak_user_2')
        const protectedBeforeRegen = srv.recordedProtectedApiCalls.length
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.getByRole('button', { name: /生成密钥|重新生成/ }).first().click()
        const confirmDialogBtn = page.getByRole('button', { name: /确认重新生成|确认/ })
        if ((await confirmDialogBtn.count()) > 0) {
          await confirmDialogBtn.last().click()
        }
        await waitForRoute(page, '/auth/login')
        assert.equal(
          srv.recordedProtectedApiCalls.slice(protectedBeforeRegen).some((c) => c.token === 'tok-A'),
          false,
          `${template}: ApiPanel regenerate must NEVER send tok-A during mismatch window`,
        )
        assert.equal(
          (await page.locator('body').innerText()).includes('sk_secret_for_user_1_only'),
          false,
          `${template}: Alice's regenerated API secret must NEVER appear in Bob's session`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-A')

        // 2f. Delayed password change from Bob ('tok-B') must NOT log out VerifiedBuyer ('tok-verified') after switch
        await restoreBobSession()
        await spaPush(page, '/me/security')
        const pwInputs = page.locator('input[type="password"]')
        await pwInputs.first().waitFor({ state: 'visible' })
        const pwGate = createGate()
        srv.setHoldChangePasswordGate(pwGate)
        await pwInputs.nth(0).fill('OldPass123!')
        await pwInputs.nth(1).fill('NewPass123!')
        await pwInputs.nth(2).fill('NewPass123!')
        await page.getByRole('button', { name: /更新密码|修改密码/ }).click()
        await page.waitForTimeout(80)
        // Switch storage & Pinia to VerifiedBuyer while Bob's PUT /me/password is still in flight
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          const authStore = pinia?._s?.get('user-auth')
          localStorage.setItem('user_token', 'tok-verified')
          localStorage.setItem(
            'user_profile',
            JSON.stringify({ id: 3, email: 'verified@example.com', nickname: 'VerifiedBuyer' }),
          )
          authStore?.setToken('tok-verified')
          authStore?.setUser({ id: 3, email: 'verified@example.com', nickname: 'VerifiedBuyer' })
        })
        pwGate.release()
        await page.waitForTimeout(150)
        srv.setHoldChangePasswordGate(null)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-verified',
          `${template}: Bob's delayed changePassword success must NEVER clear VerifiedBuyer's session`,
        )

        // Restore Bob's active session token before 2FA test
        await restoreBobSession()

        // --- Item 1 & Item 5 (BOTH classic & vault): Enabling 2FA preserves 8 codes, backdrop click does NOT dismiss, explicit confirm or real two-tab storage event clears ---
        await spaPush(page, '/me/security')
        const start2faBtn = page.getByRole('button', { name: /启用两步验证|啟用兩步驟驗證|Enable 2FA/i })
        await start2faBtn.waitFor({ state: 'visible' })
        await start2faBtn.click()
        await page.waitForSelector('text=JBSWY3DPEHPK3PXP')
        await page.locator('input[maxlength="6"]').fill('123456')
        await page.getByRole('button', { name: /完成绑定|完成綁定|Confirm and Enable/i }).click()

        await page.waitForSelector('text=RC01-AAAA')
        await page.waitForTimeout(150)
        const readDisplayedCodes = () =>
          page.evaluate(() =>
            Array.from(document.querySelectorAll('code'))
              .map((el) => (el.textContent || '').trim())
              .filter((txt) => /^RC0[1-8]-[A-H]{4}$/.test(txt)),
          )
        const expectedEightCodes = [
          'RC01-AAAA',
          'RC02-BBBB',
          'RC03-CCCC',
          'RC04-DDDD',
          'RC05-EEEE',
          'RC06-FFFF',
          'RC07-GGGG',
          'RC08-HHHH',
        ]
        assert.deepEqual(
          await readDisplayedCodes(),
          expectedEightCodes,
          `${template}: all 8 one-time recovery codes must remain visible after 2FA token rotation`,
        )
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B-2fa-renewed',
          `${template}: 2FA token rotation persisted tok-B-2fa-renewed`,
        )

        // Item 5: Real mouse click on modal backdrop outside dialog MUST NOT dismiss the 8 recovery codes!
        await page.locator('[data-testid="twofa-recovery-backdrop"]').click({ position: { x: 40, y: 450 } })
        await page.waitForTimeout(100)
        assert.deepEqual(
          await readDisplayedCodes(),
          expectedEightCodes,
          `${template}: Item 5 clicking backdrop must NOT dismiss recovery codes prematurely`,
        )
        await snap(page, `rework2-${template}-desktop-2fa-recovery-codes.png`)

        // Explicit acknowledge button MUST dismiss recovery codes
        await page.getByRole('button', { name: /我已妥善保存|我已保存|I have saved/i }).click()
        await page.waitForTimeout(80)
        assert.deepEqual(await readDisplayedCodes(), [], `${template}: explicit confirm must dismiss recovery codes`)

        // Re-open 8 recovery codes via Regenerate so we can test REAL TWO-TAB storage event clearing them immediately!
        await page.getByRole('button', { name: /重新生成恢复码|重新產生恢復碼|Regenerate recovery codes/i }).click()
        await page.locator('input[maxlength="6"]').fill('654321')
        await page.getByRole('button', { name: /生成新恢复码|產生新恢復碼|Generate new codes/i }).click()
        await page.waitForSelector('text=RC01-AAAA')
        assert.deepEqual(await readDisplayedCodes(), expectedEightCodes)

        // Item 1: REAL SECOND TAB in the same BrowserContext switches account -> real browser StorageEvent must immediately wipe Tab 1's recovery codes, profile, and orders without deleting Tab 2's login!
        const tab2 = await context.newPage()
        attachDiagnostics(tab2, `${template}-desktop-tab2`)
        await tab2.goto(`${srv.baseUrl}/me`, { waitUntil: 'networkidle' })
        // Tab 2 logs out via store/UI and logs in as VerifiedBuyer ('tok-verified') via real login form
        await tab2.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          pinia?._s?.get('user-auth')?.clearAuth()
        })
        await spaPush(tab2, '/auth/login')
        await tab2.locator('input[type="email"]').fill('verified@example.com')
        await tab2.locator('input[type="password"]').fill('Password123!')
        await tab2.locator('form button[type="submit"]').click()
        await waitForRoute(tab2, '/me/orders')

        // Tab 1 (page) receives REAL cross-tab StorageEvent: must immediately wipe recovery codes, profile, orders & redirect to /auth/login, while keeping tok-verified in localStorage!
        await waitForRoute(page, '/auth/login')
        assert.deepEqual(
          await readDisplayedCodes(),
          [],
          `${template}: cross-tab account switch StorageEvent must immediately wipe Tab 1 recovery codes`,
        )
        const tab1ClearedState = await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          const authStore = pinia?._s?.get('user-auth')
          const profileStore = pinia?._s?.get('user-profile')
          return {
            token: authStore?.token,
            user: authStore?.user,
            profile: profileStore?.profile,
            ordersLen: profileStore?.recentOrders?.length ?? -1,
            storageToken: localStorage.getItem('user_token'),
          }
        })
        assert.equal(tab1ClearedState.token, '', `${template}: Tab 1 memory token cleared`)
        assert.equal(tab1ClearedState.user, null, `${template}: Tab 1 memory user cleared`)
        assert.equal(tab1ClearedState.profile, null, `${template}: Tab 1 memory profile cleared`)
        assert.equal(tab1ClearedState.ordersLen, 0, `${template}: Tab 1 memory orders cleared`)
        assert.equal(
          tab1ClearedState.storageToken,
          'tok-verified',
          `${template}: Tab 1 eviction must NOT delete or overwrite Tab 2's tok-verified login`,
        )

        // Verify sessionless clearAuth() / setToken('') / setUser(null) in Tab 1 (whose memory is now empty) NEVER deletes or rewrites Tab 2's shared storage!
        const storageAfterSessionlessCleanup = await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const authStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')
          authStore?.clearAuth()
          authStore?.setToken('')
          authStore?.setUser(null)
          return {
            token: localStorage.getItem('user_token'),
            profile: JSON.parse(localStorage.getItem('user_profile') || '{}'),
          }
        })
        assert.equal(
          storageAfterSessionlessCleanup.token,
          'tok-verified',
          `${template}: sessionless clearAuth() must NEVER delete another tab's user_token`,
        )
        assert.equal(
          storageAfterSessionlessCleanup.profile.email,
          'verified@example.com',
          `${template}: sessionless cleanup must NEVER delete or rewrite another tab's user_profile`,
        )

        // Verify anonymous guest ordering (real Vue /checkout view -> productAPI + guestOrderAPI.preview via userApi) works cleanly even while Tab 1 has no memory session and Tab 2 holds tok-verified!
        const guestPreviewBefore = srv.recordedGuestCheckoutCalls.length
        await spaPush(page, '/checkout')
        await page.waitForTimeout(260)
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const cartStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('cart')
          cartStore?.clear?.()
          cartStore?.addItem({
            productId: 99,
            skuId: 991,
            slug: 'demo-card',
            title: { 'zh-CN': '测试云卡', 'zh-TW': '測試雲卡', 'en-US': 'Demo Cloud Card' },
            priceAmount: '88.00',
            quantity: 1,
          })
        })
        await page.waitForSelector('text=测试云卡')
        await page.locator('input[type="email"]').first().fill('anon@example.com')
        await page.waitForTimeout(450)
        const recentGuestCheckoutCalls = srv.recordedGuestCheckoutCalls.slice(guestPreviewBefore)
        assert.ok(
          recentGuestCheckoutCalls.some((c) => c.pathname === '/api/v1/guest/orders/preview' && c.token === ''),
          `${template}: anonymous guest checkout preview via userApi must succeed without borrowing another tab's token`,
        )
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('cart')?.clear?.()
          localStorage.removeItem('cart_items')
        })
        await spaPush(page, '/auth/login')
        await page.waitForTimeout(240)

        // Item 1b: Real two-tab localStorage.clear() immediately wipes Tab 1's pending 2FA login challenge!
        await tab2.evaluate(() => {
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
        })
        await page.waitForTimeout(80)
        srv.totpChallengeEmails.add('alice@example.com')
        await page.locator('input[type="email"]').fill('alice@example.com')
        await page.locator('input[type="password"]').fill('Password123!')
        await page.locator('form button[type="submit"]').click()
        await page.locator('input[maxlength="6"]').waitFor({ state: 'visible' })
        // Tab 2 clears storage -> real StorageEvent(key=null) clears Tab 1's old 2FA challenge immediately
        await tab2.evaluate(() => {
          localStorage.clear()
          localStorage.setItem('dj-storefront-template', document.documentElement.dataset.template || '')
        })
        await tab2.evaluate((tpl) => {
          localStorage.setItem('dj-storefront-template', tpl)
          localStorage.setItem('locale', 'zh-CN')
        }, template)
        await page.locator('input[type="email"]').waitFor({ state: 'visible' })
        const challengeAfterClear = await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          return appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')?.challengeToken || ''
        })
        assert.equal(challengeAfterClear, '', `${template}: cross-tab storage clear must wipe pending 2FA challenge`)
        srv.totpChallengeEmails.delete('alice@example.com')

        // Item 1c: Delayed 2FA enable token renewal after cross-tab logout MUST NOT resurrect logged-out session!
        srv.force401ForTokens.delete('tok-A')
        await page.locator('input[type="email"]').fill('alice@example.com')
        await page.locator('input[type="password"]').fill('Password123!')
        await page.locator('form button[type="submit"]').click()
        await page.waitForURL((url: URL) => url.pathname.startsWith('/me/'))
        await spaPush(page, '/me/security')
        const aliceStart2fa = page.getByRole('button', { name: /启用两步验证|啟用兩步驟驗證|Enable 2FA/i })
        await aliceStart2fa.waitFor({ state: 'visible' })
        await aliceStart2fa.click()
        await page.waitForSelector('text=JBSWY3DPEHPK3PXP')
        const holdAlice2faGate = createGate()
        srv.setHoldEnable2faGate(holdAlice2faGate)
        await page.locator('input[maxlength="6"]').fill('123456')
        await page.getByRole('button', { name: /完成绑定|完成綁定|Confirm and Enable/i }).click()
        await page.waitForTimeout(80)
        // Tab 2 logs out while Tab 1's POST /me/2fa/enable is in flight!
        await tab2.evaluate(() => {
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
        })
        await waitForRoute(page, '/auth/login')
        await page.waitForTimeout(250)
        holdAlice2faGate.release()
        await page.waitForTimeout(150)
        srv.setHoldEnable2faGate(null)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          null,
          `${template}: delayed 2FA renewal after cross-tab logout must NEVER resurrect user_token`,
        )
        await tab2.close()

        // --- Item 3: Email rebind invalidates slow pre-rebind GET /me, prevents old-email guest password resend, and links new email ---
        await page.evaluate(() => {
          localStorage.setItem(
            'guest_order_auth',
            JSON.stringify({ email: 'rebind-old@example.com', order_password: 'OldRebindPw!2026' }),
          )
        })
        await spaPush(page, '/auth/login?redirect=%2Fme%2Fsecurity')
        await page.locator('input[type="email"]').fill('rebind-old@example.com')
        await page.locator('input[type="password"]').fill('Password123!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me/security')
        await page.getByPlaceholder('请输入新邮箱').waitFor({ state: 'visible' })
        await page.waitForFunction(() =>
          JSON.parse(localStorage.getItem('user_profile') || '{}').email === 'rebind-old@example.com',
        )

        // Start a slow GET /api/v1/me BEFORE submitting email rebind
        const slowRebindMeGate = createGate()
        srv.slowProfileGates.set('tok-rebind', slowRebindMeGate)
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const profileStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-profile')
          profileStore?.resetUserScopedState()
          void profileStore?.loadProfile()
        })
        await page.waitForTimeout(60)
        // Re-populate profile form mode or submit changeEmail via UI/store while slow GET /me is still in flight
        const syncCountBeforeRebind = srv.recordedSyncCalls.length
        const rebindOk = await page.evaluate(async () => {
          const appEl = document.querySelector('#app') as any
          const profileStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-profile')
          return await profileStore.changeEmail({
            new_email: 'rebind-new@example.com',
            old_code: '111111',
            new_code: '222222',
          })
        })
        assert.equal(rebindOk, true, `${template}: changeEmail must succeed`)
        // Confirm the old /me request is invalidated before releasing its response.
        const loadingClearedBeforeRelease = await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const profileStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-profile')
          return profileStore?.loadingProfile === false && profileStore?.profile?.email === 'rebind-new@example.com'
        })
        assert.equal(loadingClearedBeforeRelease, true, `${template}: Item 3 changeEmail must immediately clear stale loadingProfile`)
        slowRebindMeGate.release()
        srv.slowProfileGates.delete('tok-rebind')
        await page.waitForTimeout(150)

        await spaPush(page, '/me/orders')
        await page.waitForSelector('text=ORD-REBIND-NEW-GUEST')
        assert.equal(
          srv.recordedSyncCalls.slice(syncCountBeforeRebind).some((c) => c.body?.order_password === 'OldRebindPw!2026'),
          false,
          `${template}: Item 3 rebind must never send old email guest password`,
        )

        // Switch to VerifiedBuyer for Item 6 & delayed /auth/forgot tests
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          const authStore = pinia?._s?.get('user-auth')
          localStorage.setItem('user_token', 'tok-verified')
          localStorage.setItem(
            'user_profile',
            JSON.stringify({ id: 3, email: 'verified@example.com', nickname: 'VerifiedBuyer' }),
          )
          authStore?.setToken('tok-verified')
          authStore?.setUser({ id: 3, email: 'verified@example.com', nickname: 'VerifiedBuyer' })
        })

        // --- Item 6: Logged-in User A ('verified@example.com') entering User B ('bob@example.com') on /auth/forgot MUST be blocked & MUST NOT log out User A ---
        await spaPush(page, '/auth/forgot')
        await page.locator('input[type="email"]').waitFor({ state: 'visible' })
        assert.equal(
          await page.locator('input[type="email"]').inputValue(),
          'verified@example.com',
          `${template}: /auth/forgot prefills current logged-in email`,
        )
        const forgotCallsBeforeOtherEmail = srv.recordedForgotCalls.length
        await page.locator('input[type="email"]').fill('bob@example.com')
        await page.locator('form input[type="text"]').last().fill('654321')
        await page.locator('input[type="password"]').fill('OtherUserPass123!')
        await page.locator('form button[type="submit"]').click()
        await page.waitForTimeout(260)
        assert.equal(
          srv.recordedForgotCalls.length,
          forgotCallsBeforeOtherEmail,
          `${template}: Item 6 logged-in A submitting email B must be rejected before calling forgot-password API`,
        )
        assert.ok(
          (await page.locator('body').innerText()).includes('仅可重置当前账号绑定的邮箱'),
          `${template}: Item 6 must show current-account-email-only validation message`,
        )
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-verified',
          `${template}: Item 6 logged-in A must NOT be logged out when entering email B`,
        )

        // --- Rework 2 Item 3: Delayed /auth/forgot reset must NOT clear storage or redirect if another tab switched/logged in ---
        // (3a) Logged-in VerifiedBuyer submits reset for OWN email; another tab switches storage to tok-B-2fa-renewed while request is in-flight
        const forgotGateLogged = createGate()
        srv.setHoldForgotPasswordGate(forgotGateLogged)
        await page.locator('input[type="email"]').fill('verified@example.com')
        await page.locator('form input[type="text"]').last().fill('654321')
        await page.locator('input[type="password"]').fill('NewPass123!')
        await page.locator('form button[type="submit"]').click()
        await page.waitForTimeout(260) // wait past 200ms debounce so request is in-flight
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-B-2fa-renewed')
          localStorage.setItem('user_profile', JSON.stringify({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current' }))
        })
        forgotGateLogged.release()
        await page.waitForTimeout(150)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B-2fa-renewed',
          `${template}: delayed logged-in reset must NOT wipe another tab's user_token`,
        )
        assert.ok(
          page.url().includes('/auth/forgot'),
          `${template}: delayed logged-in reset must NOT redirect after cross-tab account switch`,
        )

        // (3b) Unauthenticated user submits reset; another tab logs in while request is in-flight
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
          pinia?._s?.get('user-auth')?.clearAuth()
        })
        const forgotGateAnon = createGate()
        srv.setHoldForgotPasswordGate(forgotGateAnon)
        await page.locator('input[type="email"]').fill('alice@example.com')
        await page.locator('form input[type="text"]').last().fill('112233')
        await page.locator('input[type="password"]').fill('NewPass456!')
        await page.locator('form button[type="submit"]').click()
        await page.waitForTimeout(260)
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-B-2fa-renewed')
          localStorage.setItem('user_profile', JSON.stringify({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current' }))
        })
        forgotGateAnon.release()
        await page.waitForTimeout(150)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B-2fa-renewed',
          `${template}: delayed unauthenticated reset must NOT wipe another tab's newly logged-in session`,
        )
        assert.ok(
          page.url().includes('/auth/forgot'),
          `${template}: delayed unauthenticated reset must NOT redirect after another tab logged in`,
        )
        srv.setHoldForgotPasswordGate(null)

        // --- Rework 5 (Dual-template REAL StorageEvent + Anonymous Recovery while Tab 2 holds B) ---
        {
          const forgotTab2 = await context.newPage()
          attachDiagnostics(forgotTab2, `${template}-desktop-forgot-tab2`)
          await forgotTab2.goto(`${srv.baseUrl}/auth/login`, { waitUntil: 'networkidle' })

          srv.force401ForTokens.delete('tok-A')
          srv.setResetSendCodeImageCaptchaEnabled(true)

          const seedAliceAndFillForgotDraft = async () => {
            const currentAliceToken = srv.getBackend().findAccountByEmail('alice@example.com')!.token
            srv.force401ForTokens.delete(currentAliceToken)
            await page.evaluate((tok) => {
              const appEl = document.querySelector('#app') as any
              const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
              const authStore = pinia?._s?.get('user-auth')
              localStorage.setItem('user_token', tok)
              localStorage.setItem(
                'user_profile',
                JSON.stringify({ id: 1, email: 'alice@example.com', nickname: 'Alice-Stale' }),
              )
              authStore?.setToken(tok)
              authStore?.setUser({ id: 1, email: 'alice@example.com', nickname: 'Alice-Stale' })
            }, currentAliceToken)
            await spaPush(page, '/')
            await spaPush(page, '/auth/forgot?redirect=%2Fme%2Finvoices')
            await page.locator('input[type="email"]').waitFor({ state: 'visible' })
            await page.waitForFunction(() => {
              const el = document.querySelector('input[type="email"]') as HTMLInputElement | null
              return el?.value === 'alice@example.com'
            })
            const captchaInput = page.locator('form input[autocomplete="off"]')
            await captchaInput.waitFor({ state: 'visible' })
            await captchaInput.fill('ABCD')
            const sendCountBefore = srv.recordedSendVerifyCodeCalls.length
            await page.getByRole('button', { name: /发送验证码|發送驗證碼|Send/i }).click()
            await page.waitForFunction(() => {
              const btns = Array.from(document.querySelectorAll('form button[type="button"]'))
              return btns.some((b) => /\d+\s*(?:s|秒)/i.test(b.textContent || ''))
            })
            assert.equal(
              srv.recordedSendVerifyCodeCalls.length - sendCountBefore,
              1,
              `${template}: logged-in Alice sendVerifyCode fires once with image captcha`,
            )
            assert.equal(srv.recordedSendVerifyCodeCalls.at(-1)?.hasCaptchaCode, true)
            await page.locator('form input[type="text"]').last().fill('654321')
            await page.locator('input[type="password"]').fill('AliceDraftSecret!1')
          }

          const assertForgotFormImmediatelyCleared = async (reasonLabel: string) => {
            await page.waitForFunction(() => {
              const emailEl = document.querySelector('input[type="email"]') as HTMLInputElement | null
              const pwEl = document.querySelector('input[type="password"]') as HTMLInputElement | null
              return emailEl?.value === '' && pwEl?.value === ''
            })
            const state = await page.evaluate(() => {
              const emailEl = document.querySelector('input[type="email"]') as HTMLInputElement | null
              const captchaEl = document.querySelector('form input[autocomplete="off"]') as HTMLInputElement | null
              const textInputs = Array.from(
                document.querySelectorAll('form input[type="text"]'),
              ) as HTMLInputElement[]
              const codeEl = textInputs[textInputs.length - 1] || null
              const pwEl = document.querySelector('input[type="password"]') as HTMLInputElement | null
              const sendBtns = Array.from(document.querySelectorAll('form button[type="button"]'))
              const hasCountdown = sendBtns.some((b) => /\d+\s*(?:s|秒)/i.test(b.textContent || ''))
              const submitBtn = document.querySelector('form button[type="submit"]') as HTMLButtonElement | null
              return {
                email: emailEl?.value ?? 'missing',
                captcha: captchaEl?.value ?? '',
                code: codeEl?.value ?? 'missing',
                password: pwEl?.value ?? 'missing',
                hasCountdown,
                submitDisabled: Boolean(submitBtn?.disabled),
                submitText: (submitBtn?.textContent || '').trim(),
              }
            })
            assert.equal(state.email, '', `${template} (${reasonLabel}): email must clear immediately`)
            assert.equal(state.captcha, '', `${template} (${reasonLabel}): captcha input must clear immediately`)
            assert.equal(state.code, '', `${template} (${reasonLabel}): verify code must clear immediately`)
            assert.equal(state.password, '', `${template} (${reasonLabel}): new password must clear immediately`)
            assert.equal(state.hasCountdown, false, `${template} (${reasonLabel}): countdown must clear immediately`)
            assert.equal(state.submitDisabled, false, `${template} (${reasonLabel}): submit button must not stay busy`)
          }

          // 1a. Real two-tab logout clears all inputs, countdown & captcha and cancels pending 200ms debounced submit
          await seedAliceAndFillForgotDraft()
          const forgotBeforeLogout = srv.recordedForgotCalls.length
          await page.locator('form button[type="submit"]').click() // schedules 200ms debounced reset
          await forgotTab2.evaluate(() => {
            localStorage.removeItem('user_token')
            localStorage.removeItem('user_profile')
          })
          await assertForgotFormImmediatelyCleared('cross-tab logout')
          await page.waitForTimeout(280)
          assert.equal(
            srv.recordedForgotCalls.length,
            forgotBeforeLogout,
            `${template}: cross-tab logout must cancel pending debounced reset without auto-submitting`,
          )

          // 1b. Real two-tab localStorage.clear() (StorageEvent key=null) clears all state and cancels pending debounced submit
          await seedAliceAndFillForgotDraft()
          const forgotBeforeClear = srv.recordedForgotCalls.length
          await page.locator('form button[type="submit"]').click()
          await forgotTab2.evaluate((tpl) => {
            localStorage.clear()
            localStorage.setItem('dj-storefront-template', tpl)
            localStorage.setItem('locale', 'zh-CN')
          }, template)
          await assertForgotFormImmediatelyCleared('cross-tab storage.clear')
          await page.waitForTimeout(280)
          assert.equal(
            srv.recordedForgotCalls.length,
            forgotBeforeClear,
            `${template}: cross-tab storage.clear() must cancel pending debounced reset without auto-submitting`,
          )

          // 1c. Real two-tab account switch (Alice -> VerifiedBuyer) while Alice's reset request is IN-FLIGHT
          await seedAliceAndFillForgotDraft()
          const switchInFlightGate = createGate()
          srv.setHoldForgotPasswordGate(switchInFlightGate)
          const forgotBeforeInFlight = srv.recordedForgotCalls.length
          await page.locator('form button[type="submit"]').click()
          await page.waitForTimeout(260) // request is now genuinely in-flight on server
          assert.equal(srv.recordedForgotCalls.length, forgotBeforeInFlight + 1)

          await forgotTab2.evaluate(() => {
            const appEl = document.querySelector('#app') as any
            appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')?.clearAuth()
          })
          await spaPush(forgotTab2, '/auth/login')
          await forgotTab2.locator('input[type="email"]').fill('verified@example.com')
          await forgotTab2.locator('input[type="password"]').fill('Password123!')
          await forgotTab2.locator('form button[type="submit"]').click()
          await waitForRoute(forgotTab2, '/me/orders')

          // Tab 1 receives REAL cross-tab StorageEvent from Tab 2's login -> immediately clears form & resets busy button BEFORE gate releases!
          await assertForgotFormImmediatelyCleared('cross-tab switch to VerifiedBuyer')
          switchInFlightGate.release()
          srv.setHoldForgotPasswordGate(null)
          await page.waitForTimeout(150)
          assert.equal(
            await page.evaluate(() => localStorage.getItem('user_token')),
            'tok-verified',
            `${template}: stale in-flight Alice reset must NEVER clear Tab 2's tok-verified`,
          )
          assert.ok(page.url().includes('/auth/forgot'), `${template}: stale in-flight Alice reset must NEVER redirect`)

          // 2. Tab 2 holds VerifiedBuyer ('tok-verified') in shared localStorage while Tab 1 has NO in-memory login:
          //    Alice starts from Tab 1's /auth/login?redirect=%2Fme%2Finvoices -> clicks 忘记密码 -> sends code once -> resets once -> lands on /auth/login?redirect=%2Fme%2Finvoices without borrowing/clearing/overwriting VerifiedBuyer!
          srv.setResetSendCodeImageCaptchaEnabled(false)
          await spaPush(page, '/auth/login?redirect=%2Fme%2Finvoices')
          await page.waitForTimeout(120)
          const baselineBeforeAnonForgot = await page.evaluate(() => {
            const appEl = document.querySelector('#app') as any
            const authStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')
            return {
              piniaToken: authStore?.token || '',
              isAuthenticated: Boolean(authStore?.isAuthenticated),
              storageToken: localStorage.getItem('user_token'),
              storageEmail: JSON.parse(localStorage.getItem('user_profile') || '{}').email || '',
            }
          })
          assert.equal(baselineBeforeAnonForgot.piniaToken, '', `${template}: Tab 1 has no in-memory token`)
          assert.equal(baselineBeforeAnonForgot.isAuthenticated, false, `${template}: Tab 1 is unauthenticated`)
          assert.equal(baselineBeforeAnonForgot.storageToken, 'tok-verified', `${template}: shared storage holds Tab 2 token`)
          assert.equal(baselineBeforeAnonForgot.storageEmail, 'verified@example.com', `${template}: shared storage holds Tab 2 profile`)

          await page.getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i }).click()
          await waitForRoute(page, '/auth/forgot', '/me/invoices')
          const anonSendCodeBtn = page.getByRole('button', { name: /发送验证码|發送驗證碼|Send/i })
          await anonSendCodeBtn.waitFor({ state: 'visible' })
          assert.equal(
            await page.locator('form input[type="email"]').inputValue(),
            '',
            `${template}: anonymous Tab 1 on /auth/forgot must not prefill Tab 2 email`,
          )

          const anonSendBefore = srv.recordedSendVerifyCodeCalls.length
          const anonForgotBefore = srv.recordedForgotCalls.length
          await page.locator('form input[type="email"]').fill('alice@example.com')
          await anonSendCodeBtn.click()
          await page.waitForFunction(() => {
            const btns = Array.from(document.querySelectorAll('form button[type="button"]'))
            return btns.some((b) => /\d+\s*(?:s|秒)/i.test(b.textContent || ''))
          })
          assert.equal(
            srv.recordedSendVerifyCodeCalls.length - anonSendBefore,
            1,
            `${template}: anonymous recovery while Tab 2 logged in must send verify code once`,
          )
          assert.deepEqual(
            {
              email: srv.recordedSendVerifyCodeCalls.at(-1)?.email,
              purpose: srv.recordedSendVerifyCodeCalls.at(-1)?.purpose,
              token: srv.recordedSendVerifyCodeCalls.at(-1)?.token,
            },
            { email: 'alice@example.com', purpose: 'reset', token: '' },
            `${template}: send-verify-code must NOT borrow Tab 2 token`,
          )

          await page.locator('form input[type="text"]').last().fill('246810')
          await page.locator('input[type="password"]').fill('AliceRecovered!2026')
          await page.locator('form button[type="submit"]').click()
          await waitForRoute(page, '/auth/login')
          await page.waitForTimeout(480)

          assert.equal(
            srv.recordedForgotCalls.length - anonForgotBefore,
            1,
            `${template}: anonymous recovery while Tab 2 logged in must send forgot-password once`,
          )
          assert.deepEqual(
            srv.recordedForgotCalls.at(-1),
            { email: 'alice@example.com', token: '' },
            `${template}: forgot-password must NOT borrow Tab 2 token`,
          )
          assert.ok(
            page.url().includes('redirect=%2Fme%2Finvoices') || page.url().includes('redirect=/me/invoices'),
            `${template}: post-reset /auth/login must preserve redirect=/me/invoices (got ${page.url()})`,
          )
          const storageAfterAnonForgot = await page.evaluate(() => ({
            token: localStorage.getItem('user_token'),
            profile: JSON.parse(localStorage.getItem('user_profile') || '{}'),
          }))
          assert.equal(
            storageAfterAnonForgot.token,
            'tok-verified',
            `${template}: anonymous recovery must NEVER clear or overwrite Tab 2 user_token`,
          )
          assert.equal(
            storageAfterAnonForgot.profile.email,
            'verified@example.com',
            `${template}: anonymous recovery must NEVER clear or overwrite Tab 2 user_profile`,
          )
          await snap(page, `rework5-${template}-desktop-anon-forgot-with-other-tab-session.png`)

          // 2b. Mid-submit change while Tab 1 started anonymous with Tab 2 holding 'tok-verified':
          //     Tab 2 switches storage during in-flight reset -> Tab 1 clears form immediately and never redirects or touches new session!
          await page.getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i }).click()
          await waitForRoute(page, '/auth/forgot', '/me/invoices')
          await page.getByRole('button', { name: /发送验证码|發送驗證碼|Send/i }).waitFor({ state: 'visible' })
          const anonMidSubmitGate = createGate()
          srv.setHoldForgotPasswordGate(anonMidSubmitGate)
          await page.locator('form input[type="email"]').fill('alice@example.com')
          await page.locator('form input[type="text"]').last().fill('556677')
          await page.locator('input[type="password"]').fill('AliceMidSubmit!2026')
          await page.locator('form button[type="submit"]').click()
          await page.waitForTimeout(260)
          await forgotTab2.evaluate(() => {
            localStorage.setItem('user_token', 'tok-B-2fa-renewed')
            localStorage.setItem(
              'user_profile',
              JSON.stringify({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current' }),
            )
          })
          await assertForgotFormImmediatelyCleared('anon mid-submit cross-tab switch')
          anonMidSubmitGate.release()
          srv.setHoldForgotPasswordGate(null)
          await page.waitForTimeout(150)
          assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-B-2fa-renewed')
          assert.ok(
            page.url().includes('/auth/forgot'),
            `${template}: mid-submit storage change during anonymous recovery must block redirect`,
          )

          await forgotTab2.close()
        }

        // --- Item 7: Classic & Vault Login -> Forgot Password -> Post-reset Login preserves safe redirect=/me/invoices, rejects loops & external URLs, plus Register redirect ---
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
          pinia?._s?.get('user-auth')?.clearAuth()
        })

        // Unsafe external & auth-loop redirects stripped on Login -> Forgot link
        await spaPush(page, '/auth/login?redirect=https%3A%2F%2Fevil.example%2Fphish')
        const forgotLinkExternalHref = await page
          .getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i })
          .getAttribute('href')
        assert.equal(
          (forgotLinkExternalHref || '').includes('evil.example'),
          false,
          `${template}: Item 7 Login -> Forgot link must strip external redirect`,
        )
        await spaPush(page, '/auth/login?redirect=%2Fauth%2Flogin')
        const forgotLinkLoopHref = await page
          .getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i })
          .getAttribute('href')
        assert.equal(
          (forgotLinkLoopHref || '').includes('redirect='),
          false,
          `${template}: Item 7 Login -> Forgot link must strip /auth/* loop redirect`,
        )

        // Safe internal redirect=/me/invoices preserved across Login -> Forgot -> Reset -> Login -> /me/invoices
        await spaPush(page, '/auth/login?redirect=%2Fme%2Finvoices')
        await page.getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i }).click()
        await waitForRoute(page, '/auth/forgot', '/me/invoices')
        await page.waitForTimeout(250)
        await page.locator('input[type="email"]').fill('bob@example.com')
        await page.locator('form input[type="text"]').last().fill('778899')
        await page.locator('input[type="password"]').fill('ResetPass789!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/auth/login')
        await page.waitForTimeout(250)
        assert.ok(
          page.url().includes('redirect=%2Fme%2Finvoices') || page.url().includes('redirect=/me/invoices'),
          `${template}: Item 7 post-reset login URL must preserve redirect=/me/invoices (got ${page.url()})`,
        )
        await page.locator('input[type="email"]').fill('bob@example.com')
        await page.locator('input[type="password"]').fill('ResetPass789!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me/invoices')

        // Login -> Register -> /me/invoices flow
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
          pinia?._s?.get('user-auth')?.clearAuth()
        })
        await spaPush(page, '/auth/login?redirect=%2Fme%2Finvoices')
        await page.getByRole('link', { name: /没有账号|沒有帳號|Don't have an account|Create|注册|註冊/i }).click()
        await waitForRoute(page, '/auth/register', '/me/invoices')
        await page.waitForTimeout(250)
        await page.locator('input[type="email"]').fill(`reg-${template}@example.com`)
        await page.locator('input[type="password"]').fill('RegPass123!')
        await page.locator('form input[type="text"]').last().fill('334455')
        await page.locator('form input[type="checkbox"]').check()
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me/invoices')

        // --- Item 7: Telegram OIDC safe redirect (/me/invoices preserved, callback loop rejected) ---
        const oidcCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const oidcPage = await oidcCtx.newPage()
        attachDiagnostics(oidcPage, `${template}-desktop-oidc`)
        await oidcPage.addInitScript(({ tpl }) => {
          if (!sessionStorage.getItem('__seeded_oidc')) {
            sessionStorage.setItem('__seeded_oidc', '1')
            localStorage.setItem('dj-storefront-template', tpl)
            localStorage.setItem('locale', 'en-US')
          }
        }, { tpl: template })

        await oidcPage.goto(`${srv.baseUrl}/auth/login?redirect=%2Fme%2Finvoices`, { waitUntil: 'networkidle' })
        await oidcPage.getByRole('button', { name: /Log in with Telegram|使用 Telegram 登录|使用 Telegram 登入/i }).click()
        await waitForRoute(oidcPage, '/me/invoices')

        await oidcPage.evaluate(() => {
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
          sessionStorage.setItem('tg_oidc_redirect', '/auth/telegram/callback?code=loop&state=loop')
        })
        await oidcPage.goto(`${srv.baseUrl}/auth/telegram/callback?code=syn_code&state=syn_state`, {
          waitUntil: 'networkidle',
        })
        await waitForRoute(oidcPage, '/me/orders')
        await oidcCtx.close()

        await context.close()
      }

      // =========================================================================
      // MOBILE (390×844): Items 3, 6a, 6b (live pending member-levels!), 9 (site switch & /auth/forgot)
      // =========================================================================
      {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
        const page = await context.newPage()
        attachDiagnostics(page, `${template}-mobile`)

        srv.resetScenario({
          template,
          emailVerificationEnabled: true,
          accounts: [
            {
              id: 5,
              token: 'tok-legacy',
              email: 'legacy@example.com',
              nickname: 'LegacyMember',
              email_verified_at: '2026-12-15T00:00:00Z',
              has_verified_receipt: false,
            },
          ],
          orders: [
            buildSyntheticOrderFixture({
              id: 501,
              order_no: 'ORD-MEMBER-EXISTING',
              user_id: 5,
              total_amount: '39.00',
              status: 'completed',
              paid_at: '2026-12-15T00:08:00Z',
              refunded_amount: '0.00',
            }),
            buildSyntheticOrderFixture({
              id: 502,
              order_no: 'ORD-LATE-PAID-GUEST',
              user_id: 0,
              guest_email: 'legacy@example.com',
              guest_password: 'GuestPwSecret!2026',
              total_amount: '159.00',
              status: 'pending_payment', // Initially unpaid -> syncs 0!
              paid_at: null,
              refunded_amount: '0.00',
            }),
          ],
        })

        // --- Item 6a + Item 6b + Item 3 in ONE continuous live PersonalCenter mount! ---
        // 1. Only user_token (NO user_profile in localStorage!)
        // 2. First GET /api/v1/me fails (500) -> must show failed notice & retry button AND must NOT block ORD-MEMBER-EXISTING!
        // 3. GET /api/v1/member-levels is held pending across the ENTIRE sequence until we check Overview ordersTotal === "2"!
        srv.setFailNextMeCount(1)
        const levelsGate = createGate()
        srv.setHoldMemberLevelsGate(levelsGate)

        await page.addInitScript(({ tpl }) => {
          if (!sessionStorage.getItem('__seeded_mobile')) {
            sessionStorage.setItem('__seeded_mobile', '1')
            localStorage.setItem('dj-storefront-template', tpl)
            localStorage.setItem('locale', 'zh-CN')
            localStorage.setItem('user_token', 'tok-legacy')
            localStorage.removeItem('user_profile')
            // Start WITHOUT guest_order_auth first to verify Mobile State 1 (无凭据 state)!
            localStorage.removeItem('guest_order_auth')
          }
        }, { tpl: template })

        await page.goto(`${srv.baseUrl}/me/invoices`, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('text=ORD-MEMBER-EXISTING')
        const syncNotice = page.locator('[data-testid="guest-order-sync-notice"]')
        await syncNotice.waitFor({ state: 'visible' })
        const failedText = await syncNotice.innerText()
        assert.ok(failedText.includes('游客订单同步暂未完成'), `${template}-mobile: token-only /me failure must show failed notice`)
        await snap(page, `rework1-${template}-mobile-me-failed-nonblocking.png`)

        // Retry in Invoices OrdersPanel (无凭据: no guest_order_auth yet) -> GET /me succeeds, sync-guest returns { email_verified: false, linked_count: 0 }
        await syncNotice.getByRole('button', { name: '重试' }).click()
        const unverifiedMsgEl = page.locator('[data-testid="guest-sync-message-unverified"]')
        await unverifiedMsgEl.waitFor({ state: 'visible' })

        // --- Mobile State 1 (无凭据 / linked_count = 0): full-width top row text + bottom row wrapping buttons ---
        const bodyNoCred = await page.locator('body').innerText()
        assert.ok(bodyNoCred.includes('邮箱已验证'), `${template}-mobile: header badge shows 邮箱已验证`)
        assert.ok(bodyNoCred.includes('没找到订单？用下单邮箱和查单密码查一次，再刷新。'), `${template}-mobile: concise unverified prompt`)
        assert.ok(!bodyNoCred.includes('老账号') && !bodyNoCred.includes('核验记录'), `${template}-mobile: no internal jargon`)
        assert.ok(bodyNoCred.includes('通过邮箱重置密码'), `${template}-mobile: clear reset-password button label`)

        const textBoxNoCred = await unverifiedMsgEl.boundingBox()
        const btnBoxNoCred = await page.locator('[data-testid="guest-sync-unverified-card"] a, [data-testid="guest-sync-unverified-card"] button').first().boundingBox()
        assert.ok(textBoxNoCred && btnBoxNoCred, `${template}-mobile: unverified notice & button boxes exist`)
        assert.ok(
          textBoxNoCred.width >= 260,
          `${template}-mobile: unverified message must span full row (>=260px on 390px viewport, got ${textBoxNoCred.width})`,
        )
        assert.ok(
          btnBoxNoCred.y >= textBoxNoCred.y + textBoxNoCred.height - 2,
          `${template}-mobile: buttons must be stacked below message row`,
        )
        await snap(page, `rework1-${template}-mobile-no-cred-unverified.png`)

        // Test clicking "通过邮箱重置密码" in logged-in state -> opens /auth/forgot (no dead-link redirect!) and returns without forcing password change
        await syncNotice.getByRole('link', { name: '通过邮箱重置密码' }).click()
        await waitForRoute(page, '/auth/forgot')
        assert.equal(
          await page.locator('input[type="email"]').inputValue(),
          'legacy@example.com',
          `${template}-mobile: /auth/forgot prefills logged-in email`,
        )
        await page.getByRole('link', { name: '返回个人中心' }).click()
        await waitForRoute(page, '/me/invoices')
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-legacy',
          `${template}-mobile: returning from /auth/forgot preserves logged-in session without forcing password change`,
        )

        // --- Mobile State 2 (有凭据: user saved guest_order_auth, initially unpaid -> 0, then late payment arrives + manual "刷新"!) ---
        await page.evaluate(() => {
          localStorage.setItem(
            'guest_order_auth',
            JSON.stringify({ email: 'legacy@example.com', order_password: 'GuestPwSecret!2026' }),
          )
        })
        // First refresh while ORD-LATE-PAID-GUEST is still pending_payment -> syncs 0 with credential
        await page.getByRole('button', { name: '刷新', exact: true }).first().click()
        await page.waitForTimeout(120)

        // Now late payment arrives for ORD-LATE-PAID-GUEST while member-levels is STILL held pending!
        const lateOrder = srv.getBackend().orders.find((o) => o.order_no === 'ORD-LATE-PAID-GUEST')!
        lateOrder.status = 'completed'
        lateOrder.paid_at = '2026-12-15T00:25:00Z'

        // Click manual "刷新" -> MUST force re-sync, link ORD-LATE-PAID-GUEST, and COLLAPSE long unverified guide into "还有订单没找到？"!
        await page.getByRole('button', { name: '刷新', exact: true }).first().click()
        await page.waitForSelector('text=ORD-LATE-PAID-GUEST')
        await page.waitForSelector('text=已找回 1 笔')

        const toggleBtn = page.locator('[data-testid="guest-sync-more-missing-toggle"]')
        await toggleBtn.waitFor({ state: 'visible' })
        assert.equal(
          await page.locator('[data-testid="guest-sync-unverified-card"]').count(),
          0,
          `${template}-mobile: unverified card must be collapsed by default when orders were linked`,
        )
        await snap(page, `rework1-${template}-mobile-with-cred-linked-collapsed.png`)

        // Click "还有订单没找到？" to verify expanded two-row layout on 390px mobile as well
        await toggleBtn.click()
        await unverifiedMsgEl.waitFor({ state: 'visible' })
        const textBoxExpanded = await unverifiedMsgEl.boundingBox()
        const btnBoxExpanded = await page
          .locator('[data-testid="guest-sync-unverified-card"] a, [data-testid="guest-sync-unverified-card"] button')
          .first()
          .boundingBox()
        assert.ok(textBoxExpanded && btnBoxExpanded && textBoxExpanded.width >= 260)
        assert.ok(btnBoxExpanded.y >= textBoxExpanded.y + textBoxExpanded.height - 2)
        await snap(page, `rework1-${template}-mobile-with-cred-linked-expanded.png`)

        // Switch in-SPA to Overview (/me) WHILE levelsGate is STILL unresolved (Overview initialize() still waiting on member-levels!)
        await page.getByRole('button', { name: /账户概览|概览/ }).first().click()
        await waitForRoute(page, '/me')
        await page.waitForSelector('text=ORD-LATE-PAID-GUEST')

        // Directly assert Overview orders StatCard numeric value === "2" while member-levels is STILL pending!
        const overviewOrderCountText = await page.evaluate(() => {
          const labels = Array.from(document.querySelectorAll('p, div, span')).filter(
            (el) => (el.textContent || '').trim() === '我的订单' && el.children.length === 0,
          )
          for (const label of labels) {
            const card = label.closest('.rounded-2xl, .rounded-lg, .rounded-xl')
            if (card) {
              const nums = (card.textContent || '').match(/\b\d+\b/g)
              if (nums && nums.length > 0) return nums[0]
            }
          }
          return ''
        })
        assert.strictEqual(
          overviewOrderCountText,
          '2',
          `${template}-mobile: Overview ordersTotal must directly equal '2' while member-levels is still pending (got '${overviewOrderCountText}')`,
        )

        levelsGate.release()
        await page.waitForTimeout(100)
        await snap(page, `rework1-${template}-mobile-overview-orders-total.png`)

        // Item 9 site switch: email_verification_enabled = false hides reset-password entry & wording (tested in zh-TW without credential)
        srv.setEmailVerificationEnabled(false)
        await page.evaluate(() => {
          localStorage.setItem('locale', 'zh-TW')
          localStorage.removeItem('guest_order_auth')
        })
        await page.goto(`${srv.baseUrl}/me/orders`, { waitUntil: 'networkidle' })
        const noticeDisabledVerify = await page.locator('[data-testid="guest-order-sync-notice"]').innerText()
        assert.ok(noticeDisabledVerify.includes('遊客查單'), `${template}-mobile zh-TW: guestLookup shown`)
        assert.equal(
          noticeDisabledVerify.includes('重設密碼'),
          false,
          `${template}-mobile zh-TW: password-reset entry hidden when email_verification_enabled=false`,
        )
        await snap(page, `rework1-${template}-mobile-zhtw-no-email-verify.png`)

        // Trilingual (zh-TW & en-US) mobile check for Item 6 (currentAccountEmailOnly) & Item 7 (Login -> Forgot -> Reset -> Login -> /me/invoices)
        srv.setEmailVerificationEnabled(true)
        await page.goto(`${srv.baseUrl}/auth/forgot`, { waitUntil: 'networkidle' })
        await page.locator('input[type="email"]').fill('other-person@example.com')
        await page.locator('form input[type="text"]').last().fill('123456')
        await page.locator('input[type="password"]').fill('OtherPass123!')
        await page.locator('form button[type="submit"]').click()
        await page.waitForTimeout(260)
        assert.ok(
          (await page.locator('body').innerText()).includes('僅可重設目前帳號綁定的信箱'),
          `${template}-mobile zh-TW: Item 6 currentAccountEmailOnly shown in zh-TW`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-legacy')

        // Mobile (390×844) check: Tab 1 evicted to anonymous while shared localStorage still holds Tab 2 ('tok-legacy'),
        // User A clicks Forgot password from /auth/login?redirect=%2Fme%2Finvoices -> send code once -> reset once -> back to /auth/login?redirect=%2Fme%2Finvoices preserving tok-legacy!
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const authStore = appEl?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('user-auth')
          localStorage.setItem('locale', 'zh-CN')
          localStorage.setItem('user_token', 'tok-legacy')
          localStorage.setItem(
            'user_profile',
            JSON.stringify({ id: 5, email: 'legacy@example.com', nickname: 'LegacyMember' }),
          )
          authStore?.evictInMemorySession({ redirectToLogin: false })
        })
        await spaPush(page, '/auth/login?redirect=%2Fme%2Finvoices')
        await page.getByRole('link', { name: /忘记密码|忘記密碼|Forgot password/i }).click()
        await waitForRoute(page, '/auth/forgot', '/me/invoices')
        const mobileSendCodeBtn = page.getByRole('button', { name: /发送验证码|發送驗證碼|Send/i })
        await mobileSendCodeBtn.waitFor({ state: 'visible' })
        const mobileSendBefore = srv.recordedSendVerifyCodeCalls.length
        const mobileForgotBefore = srv.recordedForgotCalls.length
        await page.locator('form input[type="email"]').fill('mobile-recover@example.com')
        await mobileSendCodeBtn.click()
        await page.waitForFunction(() => {
          const btns = Array.from(document.querySelectorAll('form button[type="button"]'))
          return btns.some((b) => /\d+\s*(?:s|秒)/i.test(b.textContent || ''))
        })
        assert.equal(srv.recordedSendVerifyCodeCalls.length - mobileSendBefore, 1)
        assert.equal(srv.recordedSendVerifyCodeCalls.at(-1)?.token, '')
        await page.locator('form input[type="text"]').last().fill('135790')
        await page.locator('input[type="password"]').fill('MobileRecover!2026')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/auth/login')
        await page.waitForTimeout(480)
        assert.equal(srv.recordedForgotCalls.length - mobileForgotBefore, 1)
        assert.equal(srv.recordedForgotCalls.at(-1)?.token, '')
        assert.ok(
          page.url().includes('redirect=%2Fme%2Finvoices') || page.url().includes('redirect=/me/invoices'),
          `${template}-mobile: post-reset login must preserve redirect=/me/invoices`,
        )
        assert.equal(await page.evaluate(() => localStorage.getItem('user_token')), 'tok-legacy')
        assert.equal(
          await page.evaluate(() => JSON.parse(localStorage.getItem('user_profile') || '{}').email),
          'legacy@example.com',
        )
        await snap(page, `rework5-${template}-mobile-anon-forgot-with-other-tab-session.png`)

        // Switch mobile to en-US, log out, and run Login -> Forgot -> Reset -> Login -> /me/invoices
        await page.evaluate(() => {
          localStorage.setItem('locale', 'en-US')
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
        })
        await page.goto(`${srv.baseUrl}/auth/login?redirect=%2Fme%2Finvoices`, { waitUntil: 'networkidle' })
        await page.getByRole('link', { name: 'Forgot password?' }).click()
        await waitForRoute(page, '/auth/forgot', '/me/invoices')
        await page.waitForTimeout(250)
        await page.locator('input[type="email"]').fill('legacy@example.com')
        await page.locator('form input[type="text"]').last().fill('654321')
        await page.locator('input[type="password"]').fill('NewEnPass123!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/auth/login')
        await page.waitForTimeout(250)
        await snap(page, `rework3-${template}-mobile-en-post-reset-login.png`)
        await page.locator('input[type="email"]').fill('legacy@example.com')
        await page.locator('input[type="password"]').fill('NewEnPass123!')
        await page.locator('form button[type="submit"]').click()
        await waitForRoute(page, '/me/invoices')

        await context.close()
      }
    }

    for (const line of allDiagnosticLogs) {
      for (const secret of SENSITIVE_SECRETS) {
        assert.equal(line.includes(secret), false, `Sensitive secret leaked in diagnostic log: ${line}`)
      }
    }

    assert.equal(jsErrors.length, 0, `Expected 0 JS errors, got: ${JSON.stringify(jsErrors)}`)
    assert.equal(consoleErrors.length, 0, `Expected 0 console errors, got: ${JSON.stringify(consoleErrors)}`)

    console.log(
      JSON.stringify(
        {
          ok: true,
          port: srv.port,
          jsErrorCount: jsErrors.length,
          consoleErrorCount: consoleErrors.length,
          screenshotCount: screenshots.length,
          screenshots,
        },
        null,
        2,
      ),
    )
  } finally {
    await browser.close()
    await srv.close()
  }
}

run().catch((err) => {
  const loc = String(err?.stack || '').match(/verifyGuestOrderSyncBrowser\.ts:\d+:\d+/)?.[0] || 'unknown-line'
  console.error(`Synthetic browser verification failed at ${loc}:`, redactSensitiveLog(err))
  process.exit(1)
})
