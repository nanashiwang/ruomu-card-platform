import { computed, effectScope, reactive, ref, watch, type Ref } from 'vue'

/**
 * 登录后关联同邮箱游客订单（纯逻辑 + 响应式会话控制器，便于 node:test 直接测试）。
 *
 * 安全约束：
 * - 仅当登录账号邮箱与本浏览器 guest_order_auth.email 规范化后完全一致，才提交非空 order_password；
 * - 同步账号与调用时 token 强绑定；一旦 Pinia token 与 localStorage token（或已存资料身份）不一致立即放弃；
 * - 请求体从不携带邮箱，凭据不进入 URL、日志、缓存 key 或界面；
 * - 同一账号同一时刻并发调用合并为一次请求；手动刷新支持 force 强制再同步；
 * - coordinator.reset 后绝不补发旧排队请求、绝不重写快照；失败不缓存，下次读取可重试。
 */

export const GUEST_ORDER_AUTH_STORAGE_KEY = 'guest_order_auth'

export interface StoredGuestOrderAuth {
  email: string
  order_password: string
}

export interface GuestOrderSyncPayload {
  order_password?: string
}

export interface GuestOrderSyncResult {
  email_verified: boolean
  placeholder_email: boolean
  linked_count: number
}

export interface GuestOrderSyncAccount {
  /** 账号隔离 key：仅由用户 ID / 规范化账号邮箱推导，不含任何凭据。 */
  key: string
  /** 调用时绑定的登录会话 token，与 HTTP 请求强绑定。 */
  token: string
  email: string
  emailVerified?: boolean
}

export interface GuestOrderSyncEnsureOptions {
  /** 手动刷新时设为 true：跳过已成功缓存并强制重新同步（仍合并同一时刻进行中的覆盖请求）。 */
  force?: boolean
}

export type GuestOrderSyncStatus = 'pending' | 'success' | 'error'

export interface GuestOrderSyncSnapshot {
  status: GuestOrderSyncStatus
  result: GuestOrderSyncResult | null
}

/** 与后端 NormalizeEmail 一致：去首尾空白并转小写。非字符串视为空。 */
export const normalizeAccountEmail = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase()
}

/** 校验登录/注册/OIDC 后的站内跳转路径，阻断外部重定向与登录/回调页循环。 */
export const resolveSafeAuthRedirect = (raw: unknown, fallback = '/me/orders'): string => {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    /[\u0000-\u001f\u007f\\]/.test(trimmed)
  ) {
    return fallback
  }
  const pathname = (trimmed.split(/[?#]/, 1)[0] || '').toLowerCase()
  if (pathname === '/auth' || pathname.startsWith('/auth/')) {
    return fallback
  }
  return trimmed
}

/** Telegram OIDC 发起前清洗待存入 sessionStorage 的 redirect；不安全或为空时返回空串。 */
export const sanitizeTelegramOidcRedirectToStore = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  return resolveSafeAuthRedirect(raw, '')
}

/** Telegram OIDC 回调消费保存的 redirect：统一拒绝回调循环与外链，保留 /me/invoices 等站内目标。 */
export const resolveTelegramOidcCallbackTarget = (
  savedRaw: unknown,
  requiresTotp: boolean,
): string | { path: '/auth/login'; query: Record<string, string> } => {
  if (requiresTotp) {
    const safe = resolveSafeAuthRedirect(savedRaw, '')
    const query: Record<string, string> = { tg2fa: '1' }
    if (safe) {
      query.redirect = safe
    }
    return { path: '/auth/login', query }
  }
  return resolveSafeAuthRedirect(savedRaw, '/me/orders')
}

/** 校验 Pinia 内存 token 与 localStorage token（及可选预期 token）均非空且完全一致。 */
export const isAuthTokenConsistent = (
  piniaToken: unknown,
  storageToken: unknown,
  expectedToken?: string,
): boolean => {
  if (typeof piniaToken !== 'string' || typeof storageToken !== 'string') return false
  const p = piniaToken.trim()
  const s = storageToken.trim()
  if (!p || !s || p !== s) return false
  if (expectedToken !== undefined && p !== expectedToken.trim()) return false
  return true
}

/**
 * 校验 localStorage 中的 user_profile（若存在）未与当前 Pinia 用户发生跨标签串号冲突。
 * 注意：仅存在 user_token 而 user_profile 缺失时返回 true（交由 GET /me 补拉资料）。
 */
export const isStoredProfileConsistentWithUser = (piniaUser: unknown, rawStoredProfile: unknown): boolean => {
  if (!piniaUser || typeof piniaUser !== 'object') return true
  if (typeof rawStoredProfile !== 'string' || rawStoredProfile.trim() === '' || rawStoredProfile === 'undefined') {
    return true
  }
  let stored: unknown
  try {
    stored = JSON.parse(rawStoredProfile)
  } catch {
    return true
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return true
  const piniaRec = piniaUser as Record<string, unknown>
  const storedRec = stored as Record<string, unknown>
  const piniaKey = guestOrderSyncAccountKey(piniaRec)
  const storedKey = guestOrderSyncAccountKey(storedRec)
  if (piniaKey && storedKey && piniaKey !== storedKey) return false
  const piniaEmail = normalizeAccountEmail(piniaRec.email)
  const storedEmail = normalizeAccountEmail(storedRec.email)
  if (piniaEmail && storedEmail && piniaEmail !== storedEmail) return false
  return true
}

/**
 * 判断 401 响应是否属于当前仍生效的会话：
 * 切号或已退出后迟到的旧请求 401 绝不能清除新会话或强制跳转登录页。
 */
export const shouldClearSessionOnUnauthorized = (options: {
  injectAuth: boolean
  isAuthPath: boolean
  requestToken: string
  currentStorageToken: string | null
}): boolean => {
  if (!options.injectAuth || options.isAuthPath) return false
  const reqToken = (options.requestToken || '').trim()
  const currentToken = (options.currentStorageToken || '').trim()
  if (reqToken === '') {
    return currentToken === ''
  }
  return currentToken !== '' && currentToken === reqToken
}

export interface ForgotSessionState {
  piniaToken: unknown
  piniaUser: unknown
  storageToken: unknown
  storageProfile: unknown
}

export interface ForgotStoredProfileIdentity {
  present: boolean
  malformed: boolean
  key: string
  email: string
}

export interface ForgotSessionSnapshot {
  wasAuthenticated: boolean
  consistentAtStart: boolean
  piniaToken: string
  storageToken: string
  piniaAccountKey: string
  piniaEmail: string
  storedProfile: ForgotStoredProfileIdentity
}

const parseForgotStoredProfileIdentity = (raw: unknown): ForgotStoredProfileIdentity => {
  if (typeof raw !== 'string' || raw.trim() === '' || raw === 'undefined') {
    return { present: false, malformed: false, key: '', email: '' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { present: true, malformed: true, key: '', email: '' }
    }
    const rec = parsed as Record<string, unknown>
    return {
      present: true,
      malformed: false,
      key: guestOrderSyncAccountKey(rec),
      email: normalizeAccountEmail(rec.email),
    }
  } catch {
    return { present: true, malformed: true, key: '', email: '' }
  }
}

/**
 * 找回密码提交前捕获调用时 Pinia 会话与共享 localStorage 快照。
 * 同时覆盖已登录发起重置与未登录发起重置两类基线。
 */
export const captureForgotSessionSnapshot = (state: ForgotSessionState): ForgotSessionSnapshot => {
  const piniaToken = typeof state.piniaToken === 'string' ? state.piniaToken.trim() : ''
  const storageToken = typeof state.storageToken === 'string' ? state.storageToken.trim() : ''
  const piniaAccountKey = guestOrderSyncAccountKey(state.piniaUser)
  const piniaEmail = normalizeAccountEmail((state.piniaUser as Record<string, unknown> | null)?.email)
  const storedProfile = parseForgotStoredProfileIdentity(state.storageProfile)
  const wasAuthenticated = piniaToken !== ''
  const consistentAtStart = wasAuthenticated
    ? storageToken === piniaToken &&
      !storedProfile.malformed &&
      isStoredProfileConsistentWithUser(state.piniaUser, state.storageProfile)
    : storageToken === '' && !storedProfile.present && piniaAccountKey === '' && piniaEmail === ''

  return {
    wasAuthenticated,
    consistentAtStart,
    piniaToken,
    storageToken,
    piniaAccountKey,
    piniaEmail,
    storedProfile,
  }
}

/**
 * 校验找回密码异步请求返回时是否仍处于提交时的同一会话且组件未卸载：
 * - 已登录 A 发起后另一标签切到 B（或登出）：拒绝写回、清除 storage 或跳转；
 * - 未登录发起后另一标签登录 B（或本标签切号）：拒绝写回、清除 storage 或跳转；
 * - 组件已卸载：拒绝一切副作用。
 */
export const canApplyForgotSessionEffect = (
  snapshot: ForgotSessionSnapshot,
  currentState: ForgotSessionState,
  disposed: boolean,
): boolean => {
  if (disposed || !snapshot.consistentAtStart) return false
  const currentPiniaToken = typeof currentState.piniaToken === 'string' ? currentState.piniaToken.trim() : ''
  const currentStorageToken = typeof currentState.storageToken === 'string' ? currentState.storageToken.trim() : ''
  const currentPiniaKey = guestOrderSyncAccountKey(currentState.piniaUser)
  const currentPiniaEmail = normalizeAccountEmail((currentState.piniaUser as Record<string, unknown> | null)?.email)
  const currentStoredProfile = parseForgotStoredProfileIdentity(currentState.storageProfile)

  if (!snapshot.wasAuthenticated) {
    return (
      currentPiniaToken === '' &&
      currentStorageToken === '' &&
      !currentStoredProfile.present &&
      currentPiniaKey === '' &&
      currentPiniaEmail === ''
    )
  }

  if (currentPiniaToken !== snapshot.piniaToken || currentStorageToken !== snapshot.storageToken) {
    return false
  }
  if (currentStoredProfile.malformed || !isStoredProfileConsistentWithUser(currentState.piniaUser, currentState.storageProfile)) {
    return false
  }
  if (snapshot.piniaAccountKey) {
    if (currentPiniaKey && currentPiniaKey !== snapshot.piniaAccountKey) return false
    if (currentStoredProfile.key && currentStoredProfile.key !== snapshot.piniaAccountKey) return false
  }
  if (snapshot.storedProfile.present) {
    if (!currentStoredProfile.present) return false
    if (snapshot.storedProfile.key && currentStoredProfile.key !== snapshot.storedProfile.key) return false
    if (
      snapshot.storedProfile.email &&
      currentStoredProfile.email &&
      currentStoredProfile.email !== snapshot.storedProfile.email
    ) {
      return false
    }
  }
  if (snapshot.piniaEmail) {
    if (currentPiniaEmail && currentPiniaEmail !== snapshot.piniaEmail) return false
    if (currentStoredProfile.email && currentStoredProfile.email !== snapshot.piniaEmail) return false
  }
  return true
}

const SENSITIVE_JSON_KEY_RE =
  /^(?:order_password|password|new_password|old_password|(?:access_|refresh_|challenge_)?token|recovery_codes?|secret)$/i
const URL_SENSITIVE_PARAM_RE =
  /([?&](?:order_password|password|email|(?:access_|refresh_|challenge_)?token|code|recovery_code)=)[^&#\s"']*/gi
const SUSPICIOUS_SECRET_TEXT_RE =
  /(?:order_password|new_password|old_password|challenge_token|access_token|refresh_token|recovery_codes?|(?:["'\\]|^|\s|[;,{])(?:password|token|secret)\s*[:=]|\bBearer\s+|\bAuthorization\b)/i

const redactTextValue = (text: string, depth = 0): string => {
  const trimmed = text.trim()
  if (
    depth < 3 &&
    ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    try {
      return stringifyRedactedJson(JSON.parse(trimmed), depth + 1)
    } catch {
      return '[REDACTED]'
    }
  }
  const hasUrlSecretParam = URL_SENSITIVE_PARAM_RE.test(text)
  URL_SENSITIVE_PARAM_RE.lastIndex = 0
  const urlCleaned = hasUrlSecretParam ? text.replace(URL_SENSITIVE_PARAM_RE, '$1[REDACTED]') : text
  if (hasUrlSecretParam && /\[REDACTED\]["'\\]/.test(urlCleaned)) {
    return '[REDACTED]'
  }
  const probe = hasUrlSecretParam ? urlCleaned.replace(URL_SENSITIVE_PARAM_RE, '') : urlCleaned
  if (SUSPICIOUS_SECRET_TEXT_RE.test(probe)) {
    return '[REDACTED]'
  }
  return urlCleaned
}

const stringifyRedactedJson = (value: unknown, depth = 0): string => {
  const seen = new WeakSet<object>()
  const serialized = JSON.stringify(value, (key, val) => {
    if (key && SENSITIVE_JSON_KEY_RE.test(key)) return '[REDACTED]'
    if (val && typeof val === 'object') {
      if (seen.has(val)) return '[Circular]'
      seen.add(val)
      return val
    }
    if (typeof val === 'string') return redactTextValue(val, depth)
    return val
  })
  return typeof serialized === 'string' ? serialized : '[REDACTED]'
}

/**
 * 对控制台与错误日志做凭据脱敏：结构化 JSON 使用标准 JSON.parse/JSON.stringify + replacer 处理转义；
 * 含密码、令牌或授权头且无法按标准 JSON 解析的文本整条保守返回 [REDACTED]。
 */
export const redactSensitiveLog = (input: unknown): string => {
  try {
    if (input instanceof Error) return redactTextValue(input.message || input.name, 0)
    if (typeof input === 'string') return redactTextValue(input, 0)
    if (input && typeof input === 'object') return stringifyRedactedJson(input, 0)
    return redactTextValue(String(input), 0)
  } catch {
    return '[REDACTED]'
  }
}

/** 安全解析 localStorage 原始值；格式异常一律返回 null，不抛错。 */
export const parseStoredGuestOrderAuth = (raw: unknown): StoredGuestOrderAuth | null => {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  return {
    email: typeof record.email === 'string' ? record.email : '',
    order_password: typeof record.order_password === 'string' ? record.order_password : '',
  }
}

/**
 * 生成同步请求体：默认 {}；仅在账号邮箱与存储邮箱均非空且规范化后完全一致、密码非空时附带 order_password。
 * 绝不附带邮箱。
 */
export const buildGuestOrderSyncPayload = (accountEmail: unknown, rawStoredAuth: unknown): GuestOrderSyncPayload => {
  const account = normalizeAccountEmail(accountEmail)
  if (!account) return {}
  const stored = parseStoredGuestOrderAuth(rawStoredAuth)
  if (!stored) return {}
  const storedEmail = normalizeAccountEmail(stored.email)
  if (!storedEmail || storedEmail !== account) return {}
  if (stored.order_password === '') return {}
  return { order_password: stored.order_password }
}

/** 规范化响应 data；结构不符时返回 null（按失败处理）。 */
export const normalizeGuestOrderSyncResult = (data: unknown): GuestOrderSyncResult | null => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  const count = Number(record.linked_count)
  return {
    email_verified: record.email_verified === true,
    placeholder_email: record.placeholder_email === true,
    linked_count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0,
  }
}

/** 账号隔离 key：优先用户 ID，其次规范化邮箱；都缺失时返回空串（不发起同步）。 */
export const guestOrderSyncAccountKey = (user: unknown): string => {
  if (!user || typeof user !== 'object') return ''
  const record = user as Record<string, unknown>
  const id = record.id
  if ((typeof id === 'number' && Number.isFinite(id) && id > 0) || (typeof id === 'string' && id.trim() !== '')) {
    return `id:${String(id).trim()}`
  }
  const email = normalizeAccountEmail(record.email)
  return email ? `email:${email}` : ''
}

/** 不可逆凭据摘要：不在内存中保留明文密码，但可识别同邮箱下本地游客订单密码的补录或变更。 */
const credentialFingerprint = (password: string | undefined): string => {
  if (typeof password !== 'string' || password === '') return ''
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < password.length; i += 1) {
    const code = password.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= code + i
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `${password.length}:${h1.toString(16)}:${h2.toString(16)}`
}

interface CoordinatorEntry {
  status: GuestOrderSyncStatus
  result: GuestOrderSyncResult | null
  token: string
  accountEmail: string
  emailVerified: boolean
  credentialTag: string
  promise: Promise<GuestOrderSyncResult | null> | null
}

export interface GuestOrderSyncCoordinatorDeps {
  request: (payload: GuestOrderSyncPayload, token: string) => Promise<unknown>
  readStoredAuth: () => unknown
  readCurrentAccount?: () => GuestOrderSyncAccount | null
  isTokenCurrent?: (token: string) => boolean
  onChange?: (key: string, snapshot: GuestOrderSyncSnapshot, meta?: { accountEmail: string }) => void
  onReset?: () => void
}

export const createGuestOrderSyncCoordinator = (deps: GuestOrderSyncCoordinatorDeps) => {
  const entries = new Map<string, CoordinatorEntry>()
  const latestAccountByKey = new Map<string, { token: string; accountEmail: string }>()
  let epoch = 0

  const isTokenValid = (token: unknown): token is string => {
    if (typeof token !== 'string' || token.trim() === '') return false
    const trimmed = token.trim()
    return deps.isTokenCurrent ? deps.isTokenCurrent(trimmed) : true
  }

  const readLiveAccountSafely = (): GuestOrderSyncAccount | null => {
    if (!deps.readCurrentAccount) return null
    try {
      return deps.readCurrentAccount()
    } catch {
      return null
    }
  }

  const isAccountSnapshotCurrent = (
    key: string,
    token: string,
    accountEmail: string,
    targetEpoch: number,
  ): boolean => {
    if (epoch !== targetEpoch || !isTokenValid(token)) return false
    if (deps.readCurrentAccount) {
      const live = readLiveAccountSafely()
      if (!live) return false
      if (live.key !== key) return false
      if (!isTokenValid(live.token) || live.token.trim() !== token) return false
      if (normalizeAccountEmail(live.email) !== accountEmail) return false
    }
    const latest = latestAccountByKey.get(key)
    if (latest && (latest.token !== token || latest.accountEmail !== accountEmail)) {
      return false
    }
    return true
  }

  const notify = (key: string, entry: CoordinatorEntry, targetEpoch: number) => {
    if (
      entries.get(key) !== entry ||
      !isAccountSnapshotCurrent(key, entry.token, entry.accountEmail, targetEpoch)
    ) {
      return
    }
    deps.onChange?.(key, { status: entry.status, result: entry.result }, { accountEmail: entry.accountEmail })
  }

  const readStoredSafely = (): unknown => {
    try {
      return deps.readStoredAuth()
    } catch {
      return null
    }
  }

  const isCovered = (
    entry: CoordinatorEntry,
    token: string,
    accountEmail: string,
    emailVerified: boolean,
    credentialTag: string,
  ): boolean => {
    if (entry.token !== token) return false
    if (entry.accountEmail !== accountEmail) return false
    if (emailVerified && !entry.emailVerified) return false
    if (credentialTag !== '' && entry.credentialTag !== credentialTag) return false
    return true
  }

  const run = (
    account: GuestOrderSyncAccount,
    token: string,
    accountEmail: string,
    emailVerified: boolean,
    payload: GuestOrderSyncPayload,
    credentialTag: string,
    runEpoch: number,
  ): Promise<GuestOrderSyncResult | null> => {
    if (!isAccountSnapshotCurrent(account.key, token, accountEmail, runEpoch)) return Promise.resolve(null)
    const previous = entries.get(account.key)
    const preserveResult =
      previous && previous.token === token && previous.accountEmail === accountEmail ? (previous.result ?? null) : null
    const entry: CoordinatorEntry = {
      status: 'pending',
      result: preserveResult,
      token,
      accountEmail,
      emailVerified,
      credentialTag,
      promise: null,
    }
    entries.set(account.key, entry)
    notify(account.key, entry, runEpoch)

    entry.promise = (async () => {
      try {
        if (
          entries.get(account.key) !== entry ||
          !isAccountSnapshotCurrent(account.key, token, accountEmail, runEpoch)
        ) {
          if (epoch === runEpoch && entries.get(account.key) === entry) {
            entries.delete(account.key)
          }
          return null
        }
        const safePayload: GuestOrderSyncPayload =
          typeof payload.order_password === 'string' && payload.order_password !== ''
            ? { order_password: payload.order_password }
            : {}
        const rawResponse = await deps.request(safePayload, token)
        if (
          entries.get(account.key) !== entry ||
          !isAccountSnapshotCurrent(account.key, token, accountEmail, runEpoch)
        ) {
          if (epoch === runEpoch && entries.get(account.key) === entry) {
            entries.delete(account.key)
          }
          return null
        }
        const result = normalizeGuestOrderSyncResult(rawResponse)
        if (!result) throw new Error('invalid_guest_order_sync_response')
        entry.status = 'success'
        entry.result = result
        if (result.email_verified) {
          entry.emailVerified = true
        }
        notify(account.key, entry, runEpoch)
        return result
      } catch {
        if (
          entries.get(account.key) !== entry ||
          !isAccountSnapshotCurrent(account.key, token, accountEmail, runEpoch)
        ) {
          if (epoch === runEpoch && entries.get(account.key) === entry) {
            entries.delete(account.key)
          }
          return null
        }
        entry.status = 'error'
        notify(account.key, entry, runEpoch)
        return null
      } finally {
        entry.promise = null
      }
    })()
    return entry.promise
  }

  /**
   * 确保当前账号已同步。永不 reject：失败或令牌失配时返回 null，调用方继续正常读取订单。
   * - 同账号同一时刻进行中：合并为同一请求；补发前重读当前账号与邮箱，若已换绑邮箱或账号失配立即放弃，绝不复用旧快照发送旧邮箱查单密码。
   * - 已成功：默认复用结果；force=true（手动刷新）时强制再同步（仍合并同一时刻请求）；信息升级时自动补发。
   * - 失败：不缓存，再次调用即重试。
   * - reset 后：所有旧排队请求立即放弃，不补发、不重写快照。
   */
  const ensure = async (
    account: GuestOrderSyncAccount | null,
    options?: GuestOrderSyncEnsureOptions,
  ): Promise<GuestOrderSyncResult | null> => {
    if (!account || !account.key || !isTokenValid(account.token)) return null
    const startEpoch = epoch
    const token = account.token.trim()
    const force = options?.force === true
    const accountEmail = normalizeAccountEmail(account.email)
    const emailVerified = account.emailVerified === true
    if (!isTokenValid(token)) return null
    if (deps.readCurrentAccount) {
      const liveAtStart = readLiveAccountSafely()
      if (
        !liveAtStart ||
        liveAtStart.key !== account.key ||
        !isTokenValid(liveAtStart.token) ||
        liveAtStart.token.trim() !== token ||
        normalizeAccountEmail(liveAtStart.email) !== accountEmail
      ) {
        return null
      }
    }
    latestAccountByKey.set(account.key, { token, accountEmail })
    const payload = buildGuestOrderSyncPayload(accountEmail, readStoredSafely())
    const credentialTag = credentialFingerprint(payload.order_password)
    const entry = entries.get(account.key)
    if (entry?.status === 'pending' && entry.promise && entry.token === token) {
      if (isCovered(entry, token, accountEmail, emailVerified, credentialTag)) return entry.promise
      await entry.promise
      if (!isAccountSnapshotCurrent(account.key, token, accountEmail, startEpoch)) return null
      const currentLive = deps.readCurrentAccount ? readLiveAccountSafely() : account
      if (
        !currentLive ||
        currentLive.key !== account.key ||
        !isTokenValid(currentLive.token) ||
        currentLive.token.trim() !== token ||
        normalizeAccountEmail(currentLive.email) !== accountEmail
      ) {
        return null
      }
      return ensure(currentLive, options)
    }
    if (!force && entry?.status === 'success' && isCovered(entry, token, accountEmail, emailVerified, credentialTag)) {
      return entry.result
    }
    return run(account, token, accountEmail, emailVerified, payload, credentialTag, startEpoch)
  }

  const snapshot = (key: string): GuestOrderSyncSnapshot | null => {
    const entry = entries.get(key)
    return entry ? { status: entry.status, result: entry.result } : null
  }

  const reset = () => {
    epoch += 1
    entries.clear()
    latestAccountByKey.clear()
    deps.onReset?.()
  }

  return { ensure, snapshot, reset }
}

export interface GuestOrderSyncSessionDeps {
  tokenRef: Ref<string>
  userRef: Ref<any>
  readStorageToken: () => string | null
  readStoredProfile?: () => string | null
  readStoredAuth: () => unknown
  loadProfile: () => Promise<boolean>
  request: (payload: GuestOrderSyncPayload, token: string) => Promise<unknown>
}

/**
 * 会话级响应式同步控制器：
 * - 使用独立 detached effectScope(true) 监听 token 变化，不受首个挂载组件卸载影响；
 * - 绑定调用时 token 并校验 Pinia/localStorage 一致性；
 * - 仅 token 无 profile 时若 GET /me 暂时失败，暴露 failed 状态与重试入口且不阻塞订单读取。
 */
export const createGuestOrderSyncSession = (deps: GuestOrderSyncSessionDeps) => {
  const snapshots = reactive<Record<string, GuestOrderSyncSnapshot>>({})
  const snapshotEmails = reactive<Record<string, string>>({})
  const profileStageSnapshot = ref<GuestOrderSyncSnapshot | null>(null)
  let activeSessionToken = ''
  let watcherInitialized = false

  const clearSnapshots = () => {
    for (const key of Object.keys(snapshots)) {
      delete snapshots[key]
    }
    for (const key of Object.keys(snapshotEmails)) {
      delete snapshotEmails[key]
    }
  }

  const isSessionConsistent = (expectedToken?: string): boolean => {
    const piniaToken = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
    let storageToken: string | null = null
    try {
      storageToken = deps.readStorageToken()
    } catch {
      return false
    }
    if (!isAuthTokenConsistent(piniaToken, storageToken, expectedToken)) return false
    if (deps.readStoredProfile) {
      try {
        if (!isStoredProfileConsistentWithUser(deps.userRef.value, deps.readStoredProfile())) return false
      } catch {
        return false
      }
    }
    return true
  }

  const currentAccount = (): GuestOrderSyncAccount | null => {
    const token = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
    if (!token || !isSessionConsistent(token)) return null
    const key = guestOrderSyncAccountKey(deps.userRef.value)
    if (!key) return null
    const email = deps.userRef.value?.email
    return {
      key,
      token,
      email: typeof email === 'string' ? email : '',
      emailVerified: Boolean(deps.userRef.value?.email_verified_at),
    }
  }

  const coordinator = createGuestOrderSyncCoordinator({
    request: (payload, token) => deps.request(payload, token),
    readStoredAuth: deps.readStoredAuth,
    readCurrentAccount: currentAccount,
    isTokenCurrent: (token) => token === activeSessionToken && isSessionConsistent(token),
    onChange: (key, snap, meta) => {
      profileStageSnapshot.value = null
      snapshots[key] = snap
      if (meta?.accountEmail !== undefined) {
        snapshotEmails[key] = meta.accountEmail
      }
    },
    onReset: () => {
      profileStageSnapshot.value = null
      clearSnapshots()
    },
  })

  const syncTokenBoundary = (rawToken: string) => {
    const next = typeof rawToken === 'string' ? rawToken.trim() : ''
    if (next !== activeSessionToken) {
      activeSessionToken = next
      coordinator.reset()
    }
  }

  const ensureDetachedWatcher = () => {
    if (watcherInitialized) return
    watcherInitialized = true
    const detachedScope = effectScope(true)
    detachedScope.run(() => {
      watch(
        () => deps.tokenRef.value,
        (nextToken) => {
          syncTokenBoundary(nextToken)
        },
        { flush: 'sync' },
      )
    })
  }

  const ensureGuestOrderSync = async (
    options?: GuestOrderSyncEnsureOptions,
  ): Promise<GuestOrderSyncResult | null> => {
    ensureDetachedWatcher()
    syncTokenBoundary(deps.tokenRef.value)
    const tokenBefore = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
    if (!tokenBefore || !isSessionConsistent(tokenBefore)) return null

    if (!guestOrderSyncAccountKey(deps.userRef.value) || !normalizeAccountEmail(deps.userRef.value?.email)) {
      profileStageSnapshot.value = { status: 'pending', result: null }
      let ok = false
      try {
        ok = await deps.loadProfile()
      } catch {
        ok = false
      }
      if (
        (typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : '') !== tokenBefore ||
        activeSessionToken !== tokenBefore ||
        !isSessionConsistent(tokenBefore)
      ) {
        return null
      }
      const accountAfterProfile = currentAccount()
      if (!ok || !accountAfterProfile) {
        profileStageSnapshot.value = { status: 'error', result: null }
        return null
      }
      profileStageSnapshot.value = null
      return coordinator.ensure(accountAfterProfile, options)
    }

    if (!isSessionConsistent(tokenBefore)) return null
    return coordinator.ensure(currentAccount(), options)
  }

  const useSession = () => {
    ensureDetachedWatcher()
    syncTokenBoundary(deps.tokenRef.value)

    const snapshot = computed<GuestOrderSyncSnapshot | null>(() => {
      const token = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
      if (!token || token !== activeSessionToken || !isSessionConsistent(token)) return null
      const account = currentAccount()
      if (account && snapshots[account.key]) {
        const recordedEmail = snapshotEmails[account.key]
        if (recordedEmail !== undefined && recordedEmail !== normalizeAccountEmail(account.email)) {
          return null
        }
        return snapshots[account.key] || null
      }
      return profileStageSnapshot.value
    })

    const notices = computed(() => guestOrderSyncNotices(snapshot.value))
    const linkedCount = computed(() => snapshot.value?.result?.linked_count || 0)
    const syncing = computed(() => snapshot.value?.status === 'pending')

    return {
      ensureGuestOrderSync,
      snapshot,
      notices,
      linkedCount,
      syncing,
    }
  }

  return {
    useSession,
    ensureGuestOrderSync,
    reset: () => coordinator.reset(),
  }
}

export type GuestOrderSyncNoticeKind = 'linked' | 'placeholder' | 'unverified' | 'failed'

/** 根据同步状态得出需展示的提示（顺序即展示顺序）。 */
export const guestOrderSyncNotices = (snapshot: GuestOrderSyncSnapshot | null): GuestOrderSyncNoticeKind[] => {
  if (!snapshot || snapshot.status === 'pending') return []
  if (snapshot.status === 'error') return ['failed']
  const result = snapshot.result
  if (!result) return []
  const notices: GuestOrderSyncNoticeKind[] = []
  if (result.linked_count > 0) notices.push('linked')
  if (result.placeholder_email) notices.push('placeholder')
  else if (!result.email_verified) notices.push('unverified')
  return notices
}
