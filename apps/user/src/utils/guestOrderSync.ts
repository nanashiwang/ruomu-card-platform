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

/**
 * 构造登录/注册/忘记密码之间跳转的目标路由，仅携带通过白名单校验的安全站内 redirect，剔除登录循环与外链。
 */
export const resolveAuthSubRouteWithRedirect = <
  TPath extends '/auth/login' | '/auth/register' | '/auth/forgot',
>(
  targetPath: TPath,
  rawRedirect: unknown,
  extraQuery?: Record<string, string>,
): string | { path: TPath; query: Record<string, string> } => {
  const safeRedirect =
    typeof rawRedirect === 'string' && rawRedirect.trim() !== ''
      ? resolveSafeAuthRedirect(rawRedirect, '')
      : ''
  const query: Record<string, string> = { ...(extraQuery || {}) }
  if (safeRedirect) {
    query.redirect = safeRedirect
  }
  return Object.keys(query).length > 0 ? { path: targetPath, query } : targetPath
}

/**
 * 校验找回密码目标邮箱是否符合当前会话边界：
 * - 未登录会话：允许任意非空输入邮箱；
 * - 已登录会话：严格限定为当前登录账号已绑定的真实邮箱（拒绝其他账号邮箱与 .local 占位邮箱），防止已登录 A 重置 B 后误将 A 登出。
 */
export const isForgotEmailAllowedForSession = (
  snapshot: ForgotSessionSnapshot,
  submittedEmail: unknown,
  resolvedAuthenticatedEmail?: unknown,
): boolean => {
  const target = normalizeAccountEmail(submittedEmail)
  if (!target) return false
  if (!snapshot.wasAuthenticated) return snapshot.consistentAtStart
  if (!snapshot.consistentAtStart) return false
  const boundEmail = normalizeAccountEmail(resolvedAuthenticatedEmail ?? snapshot.piniaEmail)
  if (!boundEmail || boundEmail.endsWith('.local')) return false
  return target === boundEmail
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
  currentPiniaToken?: string | null
}): boolean => {
  if (!options.injectAuth || options.isAuthPath) return false
  const reqToken = (options.requestToken || '').trim()
  if (reqToken === '') return false
  const currentStorage = (options.currentStorageToken || '').trim()
  if (!currentStorage || currentStorage !== reqToken) return false
  if (options.currentPiniaToken !== undefined && options.currentPiniaToken !== null) {
    const currentPinia = String(options.currentPiniaToken).trim()
    if (!currentPinia || currentPinia !== reqToken) return false
  }
  return true
}

/**
 * 校验本标签页执行 clearAuth / clearSessionAuth 时是否允许移除共享 localStorage 中的登录态：
 * - 当前页内存无会话（piniaToken 为空）或与共享 storage 不一致时，一律禁止删除或改写其他标签页的共享数据；
 * - 仅当本页内存 token 非空、与共享 user_token 完全一致（及可选 expectedToken 一致）且资料未串号时返回 true。
 */
export const shouldClearSharedAuthStorage = (options: {
  piniaToken: unknown
  piniaUser: unknown
  storageToken: unknown
  storageProfile: unknown
  expectedToken?: string
}): boolean => {
  const cleanPinia = typeof options.piniaToken === 'string' ? options.piniaToken.trim() : ''
  const cleanStorage = typeof options.storageToken === 'string' ? options.storageToken.trim() : ''
  if (!cleanPinia || !cleanStorage || cleanPinia !== cleanStorage) {
    return false
  }
  if (options.expectedToken !== undefined && cleanPinia !== String(options.expectedToken).trim()) {
    return false
  }
  return isStoredProfileConsistentWithUser(options.piniaUser, options.storageProfile)
}

export const isPublicOrAuthUserApiPath = (path: string): boolean => {
  const trimmed = typeof path === 'string' ? path.trim() : ''
  return /^\/auth(?:\/|$|\?)/.test(trimmed) || /^\/guest(?:\/|$|\?)/.test(trimmed)
}

export interface UserApiPreRequestCheckInput {
  injectAuth: boolean
  path: string
  explicitToken?: string
  piniaToken?: string | null
  piniaUser?: unknown
  storageToken: string | null
  storageProfile?: string | null
  hasPiniaGuard: boolean
}

export interface UserApiPreRequestDecision {
  allow: boolean
  requestToken: string
  evictInMemory: boolean
}

/**
 * userApi 发送请求前的统一会话一致性判定：
 * - 匿名/认证(/auth/*)/访客(/guest/*)接口不注入用户令牌、不因跨页令牌失配阻断；
 * - 受保护用户接口要求当前页 Pinia 会话与共享 localStorage 令牌及资料一致，绝不借用另一标签的令牌发送请求；
 * - 一旦检测到本页仍持旧内存会话而共享 storage 已退出或切号，立即指示本页退出内存登录（不动 localStorage）。
 */
export const evaluateUserApiPreRequest = (input: UserApiPreRequestCheckInput): UserApiPreRequestDecision => {
  if (!input.injectAuth || isPublicOrAuthUserApiPath(input.path)) {
    return { allow: true, requestToken: '', evictInMemory: false }
  }
  const storageToken = typeof input.storageToken === 'string' ? input.storageToken.trim() : ''
  const hasExplicit = typeof input.explicitToken === 'string'
  const explicitToken = hasExplicit ? input.explicitToken!.trim() : ''

  if (input.hasPiniaGuard) {
    const piniaToken = typeof input.piniaToken === 'string' ? input.piniaToken.trim() : ''
    const profileOk = isStoredProfileConsistentWithUser(input.piniaUser, input.storageProfile)
    if (piniaToken !== '' && (!storageToken || storageToken !== piniaToken || !profileOk)) {
      return { allow: false, requestToken: '', evictInMemory: true }
    }
    if (!piniaToken || !storageToken || piniaToken !== storageToken || !profileOk) {
      return { allow: false, requestToken: '', evictInMemory: false }
    }
    if (hasExplicit && (!explicitToken || explicitToken !== piniaToken)) {
      return { allow: false, requestToken: '', evictInMemory: false }
    }
    return { allow: true, requestToken: piniaToken, evictInMemory: false }
  }

  const candidate = hasExplicit ? explicitToken : storageToken
  if (!candidate || !storageToken || candidate !== storageToken) {
    return { allow: false, requestToken: '', evictInMemory: false }
  }
  return { allow: true, requestToken: candidate, evictInMemory: false }
}

export interface UserApiPostResponseCheckInput {
  injectAuth: boolean
  path: string
  requestToken: string
  isUnauthorized: boolean
  piniaToken?: string | null
  piniaUser?: unknown
  storageToken: string | null
  storageProfile?: string | null
  hasPiniaGuard: boolean
}

export interface UserApiPostResponseDecision {
  accept: boolean
  clearUnauthorizedSession: boolean
  evictInMemory: boolean
}

/**
 * userApi 收到响应后的统一会话边界核验：
 * - 迟到的旧会话 401 不得清除新会话，仅在发起令牌仍同时匹配当前页 Pinia 与共享 storage 时清理；
 * - 迟到的旧会话成功或错误响应一律丢弃，不得落入已切换/已退出的会话。
 */
export const evaluateUserApiPostResponse = (input: UserApiPostResponseCheckInput): UserApiPostResponseDecision => {
  if (!input.injectAuth || isPublicOrAuthUserApiPath(input.path)) {
    return { accept: true, clearUnauthorizedSession: false, evictInMemory: false }
  }
  const reqToken = typeof input.requestToken === 'string' ? input.requestToken.trim() : ''
  const storageToken = typeof input.storageToken === 'string' ? input.storageToken.trim() : ''
  const piniaToken = input.hasPiniaGuard
    ? typeof input.piniaToken === 'string'
      ? input.piniaToken.trim()
      : ''
    : undefined
  const profileOk = input.hasPiniaGuard
    ? isStoredProfileConsistentWithUser(input.piniaUser, input.storageProfile)
    : true
  const piniaMismatchesStorage = Boolean(
    input.hasPiniaGuard && piniaToken && (!storageToken || storageToken !== piniaToken || !profileOk),
  )

  if (input.isUnauthorized) {
    const shouldClear =
      profileOk &&
      shouldClearSessionOnUnauthorized({
        injectAuth: input.injectAuth,
        isAuthPath: false,
        requestToken: reqToken,
        currentStorageToken: input.storageToken,
        currentPiniaToken: piniaToken,
      })
    return {
      accept: false,
      clearUnauthorizedSession: shouldClear,
      evictInMemory: !shouldClear && piniaMismatchesStorage,
    }
  }

  const stillCurrent =
    reqToken !== '' &&
    storageToken === reqToken &&
    (!input.hasPiniaGuard || (piniaToken === reqToken && profileOk))

  if (!stillCurrent) {
    return {
      accept: false,
      clearUnauthorizedSession: false,
      evictInMemory: piniaMismatchesStorage,
    }
  }

  return {
    accept: true,
    clearUnauthorizedSession: false,
    evictInMemory: false,
  }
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
 * 找回密码提交前捕获调用时 Pinia 会话与共享 localStorage 快照：
 * - 已登录标签页（piniaToken 非空）：要求共享 user_token 与本页一致且 user_profile 未串号/损坏；
 * - 未登录标签页（piniaToken 为空）：既允许浏览器完全无登录态，也允许另一标签页持有有效会话 B（本页无内存登录）
 *   时由本页明确发起匿名找回 A（请求走 /auth/* 匿名通道，绝不借用或清除 B 的令牌与资料）；
 *   若无 user_token 却残留孤立 user_profile 或格式损坏，则视为不一致。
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
    : piniaAccountKey === '' &&
      piniaEmail === '' &&
      (storageToken === '' ? !storedProfile.present : !storedProfile.malformed)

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
 * 校验找回密码异步请求返回时是否仍处于提交时的同一会话基线且组件未卸载：
 * - 已登录 A 发起后另一标签切到 B（或登出）：拒绝写回、清除 storage 或跳转；
 * - 未登录发起（含完全未登录，或本页无内存登录而另一标签已登录 B 的稳定基线）后，提交期间若本页登录、
 *   或另一标签发生登录/登出/清空/切换账号/换绑邮箱：一律拒绝写回、倒计时或跳转；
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
    if (
      currentPiniaToken !== '' ||
      currentPiniaKey !== '' ||
      currentPiniaEmail !== '' ||
      currentStorageToken !== snapshot.storageToken ||
      currentStoredProfile.malformed ||
      currentStoredProfile.present !== snapshot.storedProfile.present
    ) {
      return false
    }
    if (snapshot.storedProfile.present) {
      if (currentStoredProfile.key !== snapshot.storedProfile.key) return false
      if (currentStoredProfile.email !== snapshot.storedProfile.email) return false
    }
    return true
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

export interface ForgotCaptchaPayload {
  captcha_id?: string
  captcha_code?: string
  turnstile_token?: string
}

export interface ForgotActiveBoundary {
  piniaToken: string
  accountSessionKey: string
  piniaAccountKey: string
  piniaEmail: string
  storageToken: string
  storedProfile: ForgotStoredProfileIdentity
}

export const buildForgotActiveBoundary = (
  state: ForgotSessionState & { accountSessionKey?: unknown },
): ForgotActiveBoundary => ({
  piniaToken: typeof state.piniaToken === 'string' ? state.piniaToken.trim() : '',
  accountSessionKey: typeof state.accountSessionKey === 'string' ? state.accountSessionKey.trim() : '',
  piniaAccountKey: guestOrderSyncAccountKey(state.piniaUser),
  piniaEmail: normalizeAccountEmail((state.piniaUser as Record<string, unknown> | null)?.email),
  storageToken: typeof state.storageToken === 'string' ? state.storageToken.trim() : '',
  storedProfile: parseForgotStoredProfileIdentity(state.storageProfile),
})

export const hasForgotReactiveSessionChanged = (
  prev: ForgotActiveBoundary,
  next: ForgotActiveBoundary,
): boolean => {
  if (prev.accountSessionKey !== '' || next.accountSessionKey !== '') {
    if (prev.accountSessionKey !== next.accountSessionKey) return true
  } else if (prev.piniaToken !== next.piniaToken) {
    return true
  }
  if ((prev.piniaToken === '') !== (next.piniaToken === '')) return true
  if (prev.piniaAccountKey !== '' && next.piniaAccountKey !== prev.piniaAccountKey) return true
  if (prev.piniaEmail !== '' && next.piniaEmail !== prev.piniaEmail) return true
  return false
}

export const hasForgotStorageBoundaryChanged = (
  prev: ForgotActiveBoundary,
  next: ForgotActiveBoundary,
): boolean => {
  if (hasForgotReactiveSessionChanged(prev, next)) return true
  if (prev.piniaToken !== next.piniaToken) return true
  if (prev.storageToken !== next.storageToken) return true
  if (prev.storedProfile.malformed !== next.storedProfile.malformed) return true
  if (prev.storedProfile.present !== next.storedProfile.present) return true
  if (prev.storedProfile.key !== next.storedProfile.key) return true
  if (prev.storedProfile.email !== next.storedProfile.email) return true
  return false
}

export type CancelableAsyncAction = ((...args: unknown[]) => Promise<void>) & {
  cancel: () => void
}

const createCancelableDebouncedAction = (fn: () => Promise<void>, waitMs: number): CancelableAsyncAction => {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null
  let pending: Array<{ resolve: () => void; reject: (reason?: unknown) => void }> = []

  const action = ((..._args: unknown[]) =>
    new Promise<void>((resolve, reject) => {
      pending.push({ resolve, reject })
      if (timer !== null) {
        globalThis.clearTimeout(timer)
      }
      timer = globalThis.setTimeout(async () => {
        const current = pending
        pending = []
        timer = null
        try {
          await fn()
          current.forEach((item) => item.resolve())
        } catch (err) {
          current.forEach((item) => item.reject(err))
        }
      }, waitMs)
    })) as CancelableAsyncAction

  action.cancel = () => {
    if (timer !== null) {
      globalThis.clearTimeout(timer)
      timer = null
    }
    if (pending.length > 0) {
      const current = pending
      pending = []
      current.forEach((item) => item.resolve())
    }
  }

  return action
}

export interface ForgotPasswordControllerDeps {
  tokenRef: Ref<string>
  userRef: Ref<unknown>
  accountSessionKeyRef?: Ref<string>
  readStorageToken: () => string | null
  readStoredProfile: () => string | null
  ensureStorageSessionConsistency: () => void
  resolveCurrentBoundEmail: () => Promise<string>
  clearSessionAuth: (expectedToken: string) => boolean
  sendVerifyCode: (payload: {
    email: string
    purpose: 'reset'
    captcha_payload?: ForgotCaptchaPayload
  }) => Promise<unknown>
  forgotPassword: (payload: { email: string; code: string; new_password: string }) => Promise<unknown>
  navigateToLogin: (
    target: string | { path: '/auth/login'; query: Record<string, string> },
  ) => Promise<unknown> | void
  getRedirectQuery: () => unknown
  getCaptchaMode: () => { enabled: boolean; provider: string }
  onClearCaptchaWidgets?: () => void
  onSendCodeCaptchaFailed?: (provider: string) => void
  messages: {
    emailRequired: () => string
    captchaRequired: () => string
    currentAccountEmailOnly: () => string
    sendCodeFailed: () => string
    resetFailed: () => string
  }
  debounceMs?: number
  countdownSeconds?: number
  countdownIntervalMs?: number
}

/**
 * 找回密码会话隔离控制器（classic + vault 双模板共用）：
 * 1. 已登录 A 在 /auth/forgot 已填写邮箱、验证码、新密码、图形/Turnstile 验证、处于倒计时或存在延迟/在途提交时，
 *    一旦另一标签退出、清空 storage 或切换账号（或本页会话失效切换），立即清空全部输入、倒计时与验证状态，
 *    取消待执行的防抖回调并作废先前在途请求，绝不自动送出表单；
 * 2. 另一标签登录 B、本页无内存登录时，允许本页明确发起匿名找回 A，验证码与重置各真实请求一次，
 *    成功后跳回 /auth/login 并保留安全 redirect，绝不借用、清除或覆盖 B 的令牌与资料，同时拦截提交期间发生的变更。
 */
export const createForgotPasswordController = (deps: ForgotPasswordControllerDeps) => {
  const email = ref('')
  const code = ref('')
  const newPassword = ref('')
  const error = ref('')
  const sending = ref(false)
  const submitting = ref(false)
  const countdown = ref(0)
  const captchaPayload = ref<ForgotCaptchaPayload>({})
  const turnstileToken = ref('')
  const formResetKey = ref(0)

  const debounceMs = deps.debounceMs ?? 200
  const countdownSeconds = deps.countdownSeconds ?? 60
  const countdownIntervalMs = deps.countdownIntervalMs ?? 1000

  let disposed = false
  let sessionEpoch = 0
  let sendCodeSeq = 0
  let resetSeq = 0
  let resetCount = 0
  let countdownTimer: ReturnType<typeof globalThis.setInterval> | null = null

  const readCurrentSessionState = (): ForgotSessionState & { accountSessionKey?: string } => ({
    piniaToken: deps.tokenRef.value,
    piniaUser: deps.userRef.value,
    accountSessionKey: deps.accountSessionKeyRef?.value,
    storageToken: deps.readStorageToken(),
    storageProfile: deps.readStoredProfile(),
  })

  deps.ensureStorageSessionConsistency()
  let activeBoundary = buildForgotActiveBoundary(readCurrentSessionState())

  const stopCountdown = () => {
    if (countdownTimer !== null) {
      globalThis.clearInterval(countdownTimer)
      countdownTimer = null
    }
    countdown.value = 0
  }

  const startCountdown = () => {
    stopCountdown()
    countdown.value = countdownSeconds
    const epochForCountdown = sessionEpoch
    countdownTimer = globalThis.setInterval(() => {
      if (disposed || epochForCountdown !== sessionEpoch) {
        stopCountdown()
        return
      }
      countdown.value = Math.max(0, countdown.value - 1)
      if (countdown.value <= 0) {
        stopCountdown()
      }
    }, countdownIntervalMs)
  }

  const getCaptchaPayload = (): ForgotCaptchaPayload | undefined => {
    const mode = deps.getCaptchaMode()
    if (!mode.enabled) return undefined
    if (mode.provider === 'image') {
      return {
        captcha_id: captchaPayload.value.captcha_id || '',
        captcha_code: captchaPayload.value.captcha_code || '',
      }
    }
    if (mode.provider === 'turnstile') {
      return {
        turnstile_token: turnstileToken.value,
      }
    }
    return undefined
  }

  let handleSendCode!: CancelableAsyncAction
  let handleReset!: CancelableAsyncAction

  const resetFormAndPendingState = () => {
    resetCount += 1
    sessionEpoch += 1
    sendCodeSeq += 1
    resetSeq += 1
    handleSendCode?.cancel()
    handleReset?.cancel()
    stopCountdown()
    sending.value = false
    submitting.value = false
    error.value = ''
    email.value = ''
    code.value = ''
    newPassword.value = ''
    deps.onClearCaptchaWidgets?.()
    captchaPayload.value = {}
    turnstileToken.value = ''
    formResetKey.value += 1
    activeBoundary = buildForgotActiveBoundary(readCurrentSessionState())
  }

  const detachedScope = effectScope(true)
  detachedScope.run(() => {
    watch(
      () => {
        const token = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
        const acctKey = deps.accountSessionKeyRef ? String(deps.accountSessionKeyRef.value || '').trim() : ''
        const userKey = guestOrderSyncAccountKey(deps.userRef.value)
        const userEmail = normalizeAccountEmail((deps.userRef.value as Record<string, unknown> | null)?.email)
        return `${token}\u0000${acctKey}\u0000${userKey}\u0000${userEmail}`
      },
      () => {
        if (disposed) return
        const nextBoundary = buildForgotActiveBoundary(readCurrentSessionState())
        if (hasForgotReactiveSessionChanged(activeBoundary, nextBoundary)) {
          resetFormAndPendingState()
        } else {
          activeBoundary = nextBoundary
        }
      },
      { flush: 'sync' },
    )
  })

  const handleCrossTabStorage = (key: string | null): boolean => {
    if (disposed) return false
    if (key !== null && key !== 'user_token' && key !== 'user_profile') {
      return false
    }
    const prevBoundary = activeBoundary
    const countBefore = resetCount
    deps.ensureStorageSessionConsistency()
    if (resetCount !== countBefore) {
      activeBoundary = buildForgotActiveBoundary(readCurrentSessionState())
      return true
    }
    const nextBoundary = buildForgotActiveBoundary(readCurrentSessionState())
    if (key === null || hasForgotStorageBoundaryChanged(prevBoundary, nextBoundary)) {
      resetFormAndPendingState()
      return true
    }
    activeBoundary = nextBoundary
    return false
  }

  const prefillAuthenticatedEmail = async (): Promise<void> => {
    if (disposed) return
    const epochAtStart = sessionEpoch
    deps.ensureStorageSessionConsistency()
    if (disposed || epochAtStart !== sessionEpoch) return
    const hasAuth = (typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : '') !== ''
    if (!email.value && hasAuth) {
      const currentEmail = await deps.resolveCurrentBoundEmail()
      const stillHasAuth = (typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : '') !== ''
      if (
        !disposed &&
        epochAtStart === sessionEpoch &&
        stillHasAuth &&
        !email.value &&
        currentEmail &&
        !currentEmail.endsWith('.local')
      ) {
        email.value = currentEmail
      }
    }
  }

  const performSendCode = async (): Promise<void> => {
    if (disposed) return
    const epochAtStart = sessionEpoch
    error.value = ''
    const trimmedEmail = email.value.trim()
    if (!trimmedEmail) {
      error.value = deps.messages.emailRequired()
      return
    }
    if (countdown.value > 0 || sending.value) return

    const captchaMode = deps.getCaptchaMode()
    if (captchaMode.enabled && captchaMode.provider === 'image') {
      if (!captchaPayload.value.captcha_id || !captchaPayload.value.captcha_code) {
        error.value = deps.messages.captchaRequired()
        return
      }
    }
    if (captchaMode.enabled && captchaMode.provider === 'turnstile') {
      if (!turnstileToken.value) {
        error.value = deps.messages.captchaRequired()
        return
      }
    }

    const submittedCaptchaPayload = getCaptchaPayload()
    deps.ensureStorageSessionConsistency()
    if (disposed || epochAtStart !== sessionEpoch) return

    let sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
    if (sessionSnapshot.wasAuthenticated) {
      const boundEmail = await deps.resolveCurrentBoundEmail()
      if (disposed || epochAtStart !== sessionEpoch) return
      sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
      if (!sessionSnapshot.wasAuthenticated || !sessionSnapshot.consistentAtStart) {
        return
      }
      if (!isForgotEmailAllowedForSession(sessionSnapshot, trimmedEmail, boundEmail)) {
        error.value = deps.messages.currentAccountEmailOnly()
        return
      }
    } else if (!sessionSnapshot.consistentAtStart) {
      return
    }

    const seq = ++sendCodeSeq
    sending.value = true
    try {
      await deps.sendVerifyCode({
        email: trimmedEmail,
        purpose: 'reset',
        captcha_payload: submittedCaptchaPayload,
      })
      if (
        seq !== sendCodeSeq ||
        epochAtStart !== sessionEpoch ||
        !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)
      ) {
        return
      }
      startCountdown()
    } catch (err: any) {
      if (
        seq !== sendCodeSeq ||
        epochAtStart !== sessionEpoch ||
        !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)
      ) {
        return
      }
      error.value = err?.message || deps.messages.sendCodeFailed()
      const currentMode = deps.getCaptchaMode()
      if (currentMode.provider === 'turnstile') {
        turnstileToken.value = ''
      }
      deps.onSendCodeCaptchaFailed?.(currentMode.provider)
    } finally {
      if (!disposed && seq === sendCodeSeq && epochAtStart === sessionEpoch) {
        sending.value = false
      }
    }
  }

  const performReset = async (): Promise<void> => {
    if (disposed) return
    const epochAtStart = sessionEpoch
    error.value = ''
    const trimmedEmail = email.value.trim()
    const submittedCode = code.value
    const submittedPassword = newPassword.value
    if (!trimmedEmail || !submittedCode || !submittedPassword || submitting.value) return

    deps.ensureStorageSessionConsistency()
    if (disposed || epochAtStart !== sessionEpoch) return

    let sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
    let boundEmail = ''
    if (sessionSnapshot.wasAuthenticated) {
      boundEmail = await deps.resolveCurrentBoundEmail()
      if (disposed || epochAtStart !== sessionEpoch) return
      sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
      if (!sessionSnapshot.wasAuthenticated || !sessionSnapshot.consistentAtStart) {
        return
      }
      if (!isForgotEmailAllowedForSession(sessionSnapshot, trimmedEmail, boundEmail)) {
        error.value = deps.messages.currentAccountEmailOnly()
        return
      }
    } else if (!sessionSnapshot.consistentAtStart) {
      return
    }

    const seq = ++resetSeq
    const submittedEmail = normalizeAccountEmail(trimmedEmail)
    const loginTarget = resolveAuthSubRouteWithRedirect('/auth/login', deps.getRedirectQuery(), {
      reason: 'password_changed',
    })

    submitting.value = true
    try {
      await deps.forgotPassword({
        email: trimmedEmail,
        code: submittedCode,
        new_password: submittedPassword,
      })
      if (
        seq !== resetSeq ||
        epochAtStart !== sessionEpoch ||
        !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)
      ) {
        return
      }
      if (sessionSnapshot.wasAuthenticated) {
        if (!boundEmail || submittedEmail !== boundEmail) {
          return
        }
        if (!deps.clearSessionAuth(sessionSnapshot.piniaToken)) {
          return
        }
      }
      if (!disposed) {
        await deps.navigateToLogin(loginTarget)
      }
    } catch (err: any) {
      if (
        seq !== resetSeq ||
        epochAtStart !== sessionEpoch ||
        !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)
      ) {
        return
      }
      error.value = err?.message || deps.messages.resetFailed()
    } finally {
      if (!disposed && seq === resetSeq && epochAtStart === sessionEpoch) {
        submitting.value = false
      }
    }
  }

  handleSendCode = createCancelableDebouncedAction(performSendCode, debounceMs)
  handleReset = createCancelableDebouncedAction(performReset, debounceMs)

  const dispose = () => {
    disposed = true
    sessionEpoch += 1
    sendCodeSeq += 1
    resetSeq += 1
    handleSendCode.cancel()
    handleReset.cancel()
    stopCountdown()
    sending.value = false
    submitting.value = false
    detachedScope.stop()
  }

  return {
    email,
    code,
    newPassword,
    error,
    sending,
    submitting,
    countdown,
    captchaPayload,
    turnstileToken,
    formResetKey,
    prefillAuthenticatedEmail,
    performSendCode,
    performReset,
    handleSendCode,
    handleReset,
    handleCrossTabStorage,
    resetFormAndPendingState,
    dispose,
  }
}

const SENSITIVE_JSON_KEY_RE =
  /(?:password|passwd|pwd|token|secret|credential|authorization|recovery_codes?|api_key|private_key|init_data|otpauth|totp|captcha_code|verify_code|^code$)/i
const URL_IDENTITY_PARAM_RE = /([?&](?:email|code)=)[^&#\s"']*/gi
const SUSPICIOUS_SECRET_TEXT_RE =
  /(?:password|passwd|pwd|token|secret|credential|recovery_codes?|api_key|private_key|init_data|otpauth:\/\/|\bauthorization\b|\bbearer\s+\S|\bbasic\s+[A-Za-z0-9+/=._-]{4,})/i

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
  if (SUSPICIOUS_SECRET_TEXT_RE.test(text)) {
    return '[REDACTED]'
  }
  const hasUrlIdentityParam = URL_IDENTITY_PARAM_RE.test(text)
  URL_IDENTITY_PARAM_RE.lastIndex = 0
  if (!hasUrlIdentityParam) {
    return text
  }
  const urlCleaned = text.replace(URL_IDENTITY_PARAM_RE, '$1[REDACTED]')
  if (/\[REDACTED\]["'\\]/.test(urlCleaned)) {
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
    if (entry?.status === 'pending' && entry.promise && entry.token === token && entry.accountEmail === accountEmail) {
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
  let profileStageSeq = 0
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
      profileStageSeq += 1
      profileStageSnapshot.value = null
      snapshots[key] = snap
      if (meta?.accountEmail !== undefined) {
        snapshotEmails[key] = meta.accountEmail
      }
    },
    onReset: () => {
      profileStageSeq += 1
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
      const stageSeq = ++profileStageSeq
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
      if (!accountAfterProfile || !normalizeAccountEmail(accountAfterProfile.email)) {
        if (stageSeq === profileStageSeq) {
          profileStageSnapshot.value = { status: 'error', result: null }
        }
        return null
      }
      if (!ok && stageSeq === profileStageSeq) {
        profileStageSnapshot.value = null
      } else if (stageSeq === profileStageSeq) {
        profileStageSnapshot.value = null
      }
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
