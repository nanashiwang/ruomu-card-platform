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
  let failNextMeCount = 0
  let failNextSyncCount = 0
  let holdMemberLevelsGate: DeferredGate | null = null
  let holdForgotPasswordGate: DeferredGate | null = null
  const slowProfileGates = new Map<string, DeferredGate>()
  const slowOrdersGates = new Map<string, DeferredGate>()
  const slowDetailGates = new Map<string, DeferredGate>()
  const force401ForTokens = new Set<string>()
  const totpEnabledAccountIds = new Set<number>()
  const recordedSyncCalls: Array<{ token: string; body: any }> = []
  const recordedRechargeCalls: Array<{ pathname: string; token: string }> = []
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
    failNextMeCount = 0
    failNextSyncCount = 0
    holdMemberLevelsGate = null
    holdForgotPasswordGate = null
    slowProfileGates.clear()
    slowOrdersGates.clear()
    slowDetailGates.clear()
    force401ForTokens.clear()
    totpEnabledAccountIds.clear()
    recordedSyncCalls.length = 0
    recordedRechargeCalls.length = 0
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
            registration_enabled: true,
            email_verification_enabled: emailVerificationEnabled,
            brand: { site_name: '若木云卡', site_icon: '' },
            captcha: { provider: 'none', scenes: {} },
            telegram_auth: {
              enabled: true,
              mode: 'oidc',
              bot_username: 'ruomu_test_bot',
            },
            tenant: { mode: 'platform' },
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
          ],
        })
      }

      if (method === 'POST' && pathname === '/api/v1/auth/login') {
        const body = await readJsonBody(req)
        const targetEmail = String(body?.email || '').trim().toLowerCase()
        for (const candidateToken of ['tok-A', 'tok-B', 'tok-legacy', 'tok-verified', 'tok-placeholder']) {
          const acc = backend.getAccountByToken(candidateToken)
          if (acc && acc.email.trim().toLowerCase() === targetEmail) {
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
                },
              },
            })
          }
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
        const gate = slowProfileGates.get(token)
        if (gate) await gate.promise
        if (token && force401ForTokens.has(token)) {
          return sendJson(res, 200, { status_code: 401, msg: 'token_expired', data: null })
        }
        if (failNextMeCount > 0) {
          failNextMeCount -= 1
          return sendJson(res, 200, { status_code: 500, msg: '临时获取账户资料失败', data: null })
        }
        const acc = backend.getAccountByToken(token)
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
            total_recharged: '0.00',
            total_spent: '88.00',
          },
        })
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

      if (method === 'GET' && pathname === '/api/v1/wallet/recharges') {
        recordedRechargeCalls.push({ pathname, token })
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

      if (method === 'POST' && pathname === '/api/v1/auth/forgot-password') {
        await readJsonBody(req)
        if (holdForgotPasswordGate) {
          await holdForgotPasswordGate.promise
        }
        return sendJson(res, 200, { status_code: 0, msg: 'ok', data: null })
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

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    resetScenario,
    setEmailVerificationEnabled: (v: boolean) => {
      emailVerificationEnabled = v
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
    slowProfileGates,
    slowOrdersGates,
    slowDetailGates,
    force401ForTokens,
    recordedSyncCalls,
    recordedRechargeCalls,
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
  const SENSITIVE_SECRETS = ['GuestPwSecret!2026', 'tok-A', 'tok-B', 'tok-legacy', 'tok-verified']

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

  const spaPush = async (page: any, targetPath: string) => {
    await page.evaluate(async (p: string) => {
      const appEl = document.querySelector('#app') as any
      const router = appEl?.__vue_app__?.config?.globalProperties?.$router
      if (!router) throw new Error('Vue router instance not found on #app')
      await router.push(p)
    }, targetPath)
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
        await page.waitForURL('**/me')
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
        await page.waitForURL('**/me')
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
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B',
          `${template}: active token must remain tok-B`,
        )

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

        // --- Rework 2 Item 1: OrdersPanel Recharge list & stats bind panel token (never read other tab's token from localStorage) ---
        await spaPush(page, '/me/orders')
        await page.waitForSelector('text=ORD-BOB-PAID')
        const rechargeCallsBefore = srv.recordedRechargeCalls.length
        // Simulate another tab switching shared localStorage to Alice ('tok-A') while this tab's OrdersPanel belongs to Bob ('tok-B')
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-A')
        })
        await page.getByRole('button', { name: '余额充值订单' }).click()
        await page.waitForSelector('text=RCH-BOB-OWN-200')
        const rechargeBodyText = await page.locator('body').innerText()
        assert.ok(rechargeBodyText.includes('RCH-BOB-OWN-200'), `${template}: Bob's own recharge must display`)
        assert.equal(
          rechargeBodyText.includes('RCH-ALICE-OTHER-100'),
          false,
          `${template}: other tab's recharge must NEVER display in Bob's panel`,
        )
        const recentRechargeCalls = srv.recordedRechargeCalls.slice(rechargeCallsBefore)
        assert.ok(
          recentRechargeCalls.some((c) => c.pathname === '/api/v1/wallet/recharges' && c.token === 'tok-B'),
          `${template}: walletAPI.rechargeOrders must send bound tok-B`,
        )
        assert.ok(
          recentRechargeCalls.some((c) => c.pathname === '/api/v1/wallet/recharges/stats' && c.token === 'tok-B'),
          `${template}: walletAPI.rechargeStats must send bound tok-B`,
        )
        assert.equal(
          recentRechargeCalls.some((c) => c.token === 'tok-A'),
          false,
          `${template}: wallet recharge requests must NEVER use tok-A from shared localStorage`,
        )
        // Restore localStorage to Bob's active session token before 2FA test
        await page.evaluate(() => {
          localStorage.setItem('user_token', 'tok-B')
        })

        // --- Rework 2 Item 4 (BOTH classic & vault): Enabling 2FA rotates token without unmounting SecurityPanel or losing 8 recovery codes ---
        await spaPush(page, '/me/security')
        const start2faBtn = page.getByRole('button', { name: /启用两步验证|啟用兩步驟驗證|Enable 2FA/i })
        await start2faBtn.waitFor({ state: 'visible' })
        await start2faBtn.click()
        await page.waitForSelector('text=JBSWY3DPEHPK3PXP')
        await page.locator('input[maxlength="6"]').fill('123456')
        await page.getByRole('button', { name: /完成绑定|完成綁定|Confirm and Enable/i }).click()

        await page.waitForSelector('text=RC01-AAAA')
        await page.waitForTimeout(150)
        const displayedCodes = await page.evaluate(() =>
          Array.from(document.querySelectorAll('code'))
            .map((el) => (el.textContent || '').trim())
            .filter((txt) => /^RC0[1-8]-[A-H]{4}$/.test(txt)),
        )
        assert.deepEqual(
          displayedCodes,
          ['RC01-AAAA', 'RC02-BBBB', 'RC03-CCCC', 'RC04-DDDD', 'RC05-EEEE', 'RC06-FFFF', 'RC07-GGGG', 'RC08-HHHH'],
          `${template}: all 8 one-time recovery codes must remain visible after 2FA token rotation`,
        )
        assert.equal(
          await page.evaluate(() => localStorage.getItem('user_token')),
          'tok-B-2fa-renewed',
          `${template}: 2FA token rotation persisted tok-B-2fa-renewed`,
        )
        await snap(page, `rework2-${template}-desktop-2fa-recovery-codes.png`)

        // Switching to a genuinely different account MUST immediately unmount/clear Bob's recovery codes
        await page.evaluate(() => {
          const appEl = document.querySelector('#app') as any
          const pinia = appEl?.__vue_app__?.config?.globalProperties?.$pinia
          const authStore = pinia?._s?.get('user-auth')
          authStore?.setUser({ id: 3, email: 'verified@example.com', nickname: 'VerifiedBuyer' })
          authStore?.setToken('tok-verified')
        })
        await page.waitForTimeout(100)
        const codesAfterAccountSwitch = await page.evaluate(() =>
          Array.from(document.querySelectorAll('code'))
            .map((el) => (el.textContent || '').trim())
            .filter((txt) => /^RC0[1-8]-[A-H]{4}$/.test(txt)),
        )
        assert.deepEqual(
          codesAfterAccountSwitch,
          [],
          `${template}: switching to a different account must clear recovery codes`,
        )

        // --- Rework 2 Item 3: Delayed /auth/forgot reset must NOT clear storage or redirect if another tab switched/logged in ---
        // (3a) Logged-in VerifiedBuyer submits reset; another tab switches storage to tok-B-2fa-renewed while request is in-flight
        await spaPush(page, '/auth/forgot')
        await page.locator('input[type="email"]').waitFor({ state: 'visible' })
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
        await oidcPage.waitForURL('**/me/invoices')

        await oidcPage.evaluate(() => {
          localStorage.removeItem('user_token')
          localStorage.removeItem('user_profile')
          sessionStorage.setItem('tg_oidc_redirect', '/auth/telegram/callback?code=loop&state=loop')
        })
        await oidcPage.goto(`${srv.baseUrl}/auth/telegram/callback?code=syn_code&state=syn_state`, {
          waitUntil: 'networkidle',
        })
        await oidcPage.waitForURL('**/me/orders')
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
        await page.waitForURL('**/auth/forgot**')
        assert.equal(
          await page.locator('input[type="email"]').inputValue(),
          'legacy@example.com',
          `${template}-mobile: /auth/forgot prefills logged-in email`,
        )
        await page.getByRole('link', { name: '返回个人中心' }).click()
        await page.waitForURL('**/me/invoices')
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
        await page.waitForURL('**/me')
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
  console.error('Synthetic browser verification failed:', redactSensitiveLog(err))
  process.exit(1)
})
