import { computed, effectScope, ref, watch, type ComputedRef, type Ref } from 'vue'

export interface PersonalOrderSummaryItem {
  id: number
  order_no: string
  total_amount?: string
  currency?: string
  status?: string
  created_at?: string
}

export interface ProfileSessionMemberLevel {
  id: number
  name: Record<string, string>
  slug: string
  icon: string
  discount_rate: number
  recharge_threshold: number
  spend_threshold: number
  is_default: boolean
  sort_order: number
}

export interface ProfileSessionUserData {
  id: number
  email: string
  nickname?: string
  email_verified_at?: string | null
  locale?: string
  email_change_mode?: 'bind_only' | 'change_with_old_and_new'
  password_change_mode?: 'set_without_old' | 'change_with_old'
  member_level_id?: number
  total_recharged?: string | number
  total_spent?: string | number
  created_at?: string
}

export interface ProfileSessionTelegramBinding {
  bound: boolean
  provider?: string
  provider_user_id?: string
  username?: string
  avatar_url?: string
  auth_at?: string | null
}

export interface ProfileSessionLoginLogItem {
  id: number
  user_id: number
  email: string
  status: string
  fail_reason?: string
  client_ip?: string
  login_source?: string
  created_at?: string
}

export interface CachedUserProfileData {
  id?: number
  email?: string
  nickname?: string
  email_verified_at?: string | null
  locale?: string
  member_level_id?: number
}

export const CACHED_USER_PROFILE_ALLOWED_KEYS = [
  'id',
  'email',
  'nickname',
  'email_verified_at',
  'locale',
  'member_level_id',
] as const

const ALLOWED_CACHED_PROFILE_KEY_SET = new Set<string>(CACHED_USER_PROFILE_ALLOWED_KEYS)

/**
 * 持久化到 localStorage['user_profile'] 的严格白名单清洗：
 * - 仅保留账号识别与界面展示所需的最小字段；
 * - 剔除 total_spent / total_recharged 等财务累计及任何非白名单字段。
 */
export const sanitizeCachedUserProfile = (raw: unknown): CachedUserProfileData | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const out: CachedUserProfileData = {}
  let hasField = false

  if (typeof rec.id === 'number' && Number.isFinite(rec.id) && rec.id > 0) {
    out.id = Math.trunc(rec.id)
    hasField = true
  } else if (typeof rec.id === 'string' && /^\d+$/.test(rec.id.trim()) && Number(rec.id.trim()) > 0) {
    out.id = Number(rec.id.trim())
    hasField = true
  }

  if (typeof rec.email === 'string') {
    out.email = rec.email.trim()
    hasField = true
  }

  if (typeof rec.nickname === 'string') {
    out.nickname = rec.nickname
    hasField = true
  }

  if (rec.email_verified_at === null || typeof rec.email_verified_at === 'string') {
    out.email_verified_at = rec.email_verified_at
    hasField = true
  }

  if (typeof rec.locale === 'string' && rec.locale.trim() !== '') {
    out.locale = rec.locale.trim()
    hasField = true
  }

  if (typeof rec.member_level_id === 'number' && Number.isFinite(rec.member_level_id) && rec.member_level_id >= 0) {
    out.member_level_id = Math.trunc(rec.member_level_id)
    hasField = true
  } else if (typeof rec.member_level_id === 'string' && /^\d+$/.test(rec.member_level_id.trim())) {
    out.member_level_id = Number(rec.member_level_id.trim())
    hasField = true
  }

  return hasField ? out : null
}

/**
 * 解析并升级已有 localStorage['user_profile'] 老缓存：
 * 若旧缓存包含 total_spent / total_recharged 等非白名单字段或格式异常，标记 needsStorageRewrite 立即重写或清理。
 */
export const parseAndSanitizeStoredUserProfile = (
  rawStored: string | null,
): { profile: CachedUserProfileData | null; needsStorageRewrite: boolean } => {
  if (rawStored === null || rawStored === '') {
    return { profile: null, needsStorageRewrite: false }
  }
  if (rawStored === 'undefined' || rawStored.trim() === '') {
    return { profile: null, needsStorageRewrite: true }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawStored)
  } catch {
    return { profile: null, needsStorageRewrite: true }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { profile: null, needsStorageRewrite: true }
  }
  const sanitized = sanitizeCachedUserProfile(parsed)
  if (!sanitized) {
    return { profile: null, needsStorageRewrite: true }
  }
  const rawKeys = Object.keys(parsed as Record<string, unknown>)
  const hasDisallowedKey = rawKeys.some((key) => !ALLOWED_CACHED_PROFILE_KEY_SET.has(key))
  const canonicalJson = JSON.stringify(sanitized)
  return {
    profile: sanitized,
    needsStorageRewrite: hasDisallowedKey || canonicalJson !== rawStored,
  }
}

export interface AuthStorageAdapter {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export interface InitialAuthStorageState {
  token: string
  user: CachedUserProfileData | null
}

/**
 * 启动时对齐共享 localStorage 中的 user_token 与 user_profile：
 * - 无有效 user_token（缺失、空串或纯空白）时：浏览器共享存储不存在有效登录态，
 *   按登出存储策略删除残留 user_profile（及纯空白 user_token），彻底清除 total_spent / total_recharged
 *   等旧财务字段与前账号资料，同时保留 guest_order_auth、cart_items、locale 等业务数据；
 *   删除前复核最新 user_token 仍为空，防止误删并发写入的新会话资料。
 * - 有有效 user_token 时：按严格白名单清洗升级旧 user_profile，并在复核 token 一致后回写或移除无效缓存。
 */
export const reconcileInitialAuthStorage = (storage: AuthStorageAdapter): InitialAuthStorageState => {
  const rawStoredToken = storage.getItem('user_token')
  const initialToken = String(rawStoredToken || '').trim()
  const rawStoredUser = storage.getItem('user_profile')

  if (!initialToken) {
    if (String(storage.getItem('user_token') || '').trim() === '') {
      if (rawStoredToken !== null) {
        storage.removeItem('user_token')
      }
      if (rawStoredUser !== null || storage.getItem('user_profile') !== null) {
        storage.removeItem('user_profile')
      }
    }
    return { token: '', user: null }
  }

  const { profile: sanitized, needsStorageRewrite } = parseAndSanitizeStoredUserProfile(rawStoredUser)
  if (needsStorageRewrite && String(storage.getItem('user_token') || '').trim() === initialToken) {
    if (sanitized) {
      storage.setItem('user_profile', JSON.stringify(sanitized))
    } else {
      storage.removeItem('user_profile')
    }
  }
  return { token: initialToken, user: sanitized }
}

export interface CrossTabStorageCheckInput {
  key: string | null
  piniaToken: string
  piniaUser: unknown
  hasChallenge: boolean
  storageToken: string | null
  storageProfile: string | null
}

export interface CrossTabStorageDecision {
  clearChallenge: boolean
  evictInMemory: boolean
  syncedProfile: CachedUserProfileData | null
}

/**
 * 跨标签页 window 'storage' 事件响应判定：
 * - 另一标签退出、切换账号或清空 storage 时，立即清空本标签旧登录态与旧 2FA 挑战，且绝不回写/删除另一标签的 storage；
 * - 无关存储键（如 locale、guest_order_auth 等）不影响当前登录会话。
 */
export const evaluateCrossTabStorageChange = (input: CrossTabStorageCheckInput): CrossTabStorageDecision => {
  if (input.key !== null && input.key !== 'user_token' && input.key !== 'user_profile') {
    return { clearChallenge: false, evictInMemory: false, syncedProfile: null }
  }
  const cleanPinia = typeof input.piniaToken === 'string' ? input.piniaToken.trim() : ''
  const cleanStorage = typeof input.storageToken === 'string' ? input.storageToken.trim() : ''
  const clearChallenge =
    input.hasChallenge &&
    (input.key === null || input.key === 'user_token' || cleanStorage !== cleanPinia || cleanStorage !== '')

  if (!cleanPinia) {
    return { clearChallenge, evictInMemory: false, syncedProfile: null }
  }

  if (!cleanStorage || cleanStorage !== cleanPinia) {
    return { clearChallenge: true, evictInMemory: true, syncedProfile: null }
  }

  if (input.storageProfile !== null && input.storageProfile !== '') {
    const parsed = parseAndSanitizeStoredUserProfile(input.storageProfile)
    if (!parsed.profile) {
      return { clearChallenge: true, evictInMemory: true, syncedProfile: null }
    }
    const piniaIdentity = extractAccountIdentity(input.piniaUser)
    const storedIdentity = extractAccountIdentity(parsed.profile)
    if (piniaIdentity.id && storedIdentity.id && piniaIdentity.id !== storedIdentity.id) {
      return { clearChallenge: true, evictInMemory: true, syncedProfile: null }
    }
    if (piniaIdentity.email && storedIdentity.email && piniaIdentity.email !== storedIdentity.email) {
      return { clearChallenge: true, evictInMemory: true, syncedProfile: null }
    }
    return { clearChallenge, evictInMemory: false, syncedProfile: parsed.profile }
  }

  return { clearChallenge, evictInMemory: false, syncedProfile: null }
}

export interface AccountSessionKeyTrackerDeps {
  tokenRef: Ref<string>
  userRef: Ref<unknown>
  isExplicitTokenRenewal?: (prevToken: string, nextToken: string) => boolean
}

const extractAccountIdentity = (raw: unknown): { id: string; email: string } => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { id: '', email: '' }
  }
  const rec = raw as Record<string, unknown>
  const rawId = rec.id
  const id =
    (typeof rawId === 'number' && Number.isFinite(rawId) && rawId > 0) ||
    (typeof rawId === 'string' && rawId.trim() !== '')
      ? String(rawId).trim()
      : ''
  const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : ''
  return { id, email }
}

/**
 * 稳定的账号级会话 key 追踪器：
 * - 绝不使用原始 token 作为 Vue 组件 key；
 * - 同一账号在启用 2FA 等流程中换发/续签 token、补充 GET /me 资料或更换绑定邮箱时保持 key 不变，避免卸载面板丢失一次性恢复码；
 * - 真正退出登录或切换至不同账号时立即切换 key，确保旧账号敏感状态彻底卸载清空。
 */
export const createAccountSessionKeyTracker = (deps: AccountSessionKeyTrackerDeps) => {
  const epoch = ref(0)
  const active = ref(false)
  let activeToken = ''
  let boundId = ''
  let boundEmail = ''

  const syncBoundary = () => {
    const nextToken = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
    if (!nextToken) {
      if (active.value || activeToken !== '' || boundId !== '' || boundEmail !== '') {
        active.value = false
        activeToken = ''
        boundId = ''
        boundEmail = ''
      }
      return
    }

    const live = extractAccountIdentity(deps.userRef.value)
    if (!active.value) {
      active.value = true
      epoch.value += 1
      activeToken = nextToken
      boundId = live.id
      boundEmail = live.email
      return
    }

    const explicitRenewal =
      nextToken !== activeToken && deps.isExplicitTokenRenewal?.(activeToken, nextToken) === true
    let accountMismatch = false

    if (boundId !== '' && live.id !== '') {
      accountMismatch = live.id !== boundId
    } else if (boundId === '' && boundEmail !== '') {
      if (live.id !== '') {
        accountMismatch = live.email !== '' && live.email !== boundEmail
      } else if (live.email !== '' && live.email !== boundEmail) {
        accountMismatch = true
      } else if (nextToken !== activeToken && live.email === '' && !explicitRenewal) {
        accountMismatch = true
      }
    } else if (boundId !== '' && live.id === '') {
      if (live.email !== '' && boundEmail !== '' && live.email !== boundEmail) {
        accountMismatch = true
      } else if (nextToken !== activeToken && !explicitRenewal) {
        accountMismatch = true
      }
    } else if (nextToken !== activeToken && !explicitRenewal) {
      accountMismatch = true
    }

    if (accountMismatch) {
      epoch.value += 1
      activeToken = nextToken
      boundId = live.id
      boundEmail = live.email
      return
    }

    activeToken = nextToken
    if (!boundId && live.id) {
      boundId = live.id
    }
    if (live.email && (!boundId || live.id === boundId)) {
      boundEmail = live.email
    }
  }

  const detachedScope = effectScope(true)
  detachedScope.run(() => {
    watch(
      () => {
        const token = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
        const identity = extractAccountIdentity(deps.userRef.value)
        return `${token}\u0000${identity.id}\u0000${identity.email}`
      },
      () => {
        syncBoundary()
      },
      { flush: 'sync', immediate: true },
    )
  })

  const sessionKey = computed(() => (active.value ? `acct:${epoch.value}` : 'anon'))

  return {
    sessionKey,
  }
}

export interface UserProfileSessionDeps<
  TUpdatePayload = any,
  TSendCodePayload = any,
  TChangeEmailPayload = any,
  TChangePasswordPayload = any,
  TTelegramPayload = any,
> {
  tokenRef: Ref<string>
  accountSessionKeyRef?: ComputedRef<string> | Ref<string>
  syncUserProfile: (profile: ProfileSessionUserData, expectedToken: string) => void
  fetchCurrentProfile: (token: string) => Promise<ProfileSessionUserData>
  updateProfile: (payload: TUpdatePayload, token: string) => Promise<ProfileSessionUserData>
  sendChangeEmailCode: (payload: TSendCodePayload, token: string) => Promise<void>
  changeEmail: (payload: TChangeEmailPayload, token: string) => Promise<ProfileSessionUserData>
  changePassword: (payload: TChangePasswordPayload, token: string) => Promise<void>
  listOrders: (
    params: { page: number; page_size: number },
    token: string,
  ) => Promise<{ items: PersonalOrderSummaryItem[]; total: number }>
  listMemberLevels: () => Promise<ProfileSessionMemberLevel[]>
  listLoginLogs: (
    params: { page: number; page_size: number },
    token: string,
  ) => Promise<ProfileSessionLoginLogItem[]>
  getTelegramBinding: (token: string) => Promise<ProfileSessionTelegramBinding | null | undefined>
  bindTelegram: (payload: TTelegramPayload, token: string) => Promise<ProfileSessionTelegramBinding | null | undefined>
  bindTelegramMiniApp: (initData: string, token: string) => Promise<ProfileSessionTelegramBinding | null | undefined>
  unbindTelegram: (token: string) => Promise<void>
}

const normalizeErrorMessage = (error: unknown, fallback: string) => {
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message
  }
  return fallback
}

export const createUserProfileSession = <
  TUpdatePayload = any,
  TSendCodePayload = any,
  TChangeEmailPayload = any,
  TChangePasswordPayload = any,
  TTelegramPayload = any,
>(
  deps: UserProfileSessionDeps<
    TUpdatePayload,
    TSendCodePayload,
    TChangeEmailPayload,
    TChangePasswordPayload,
    TTelegramPayload
  >,
) => {
  const profile = ref<ProfileSessionUserData | null>(null)
  const recentOrders = ref<PersonalOrderSummaryItem[]>([])
  const ordersTotal = ref(0)
  const recentLoginLogs = ref<ProfileSessionLoginLogItem[]>([])
  const telegramBinding = ref<ProfileSessionTelegramBinding | null>(null)
  const memberLevels = ref<ProfileSessionMemberLevel[]>([])

  const loadingProfile = ref(false)
  const savingProfile = ref(false)
  const loadingOrders = ref(false)
  const loadingLoginLogs = ref(false)
  const loadingTelegramBinding = ref(false)
  const bindingTelegram = ref(false)
  const unbindingTelegram = ref(false)
  const sendingCode = ref(false)
  const changingEmail = ref(false)
  const changingPassword = ref(false)

  const profileError = ref('')
  const securityError = ref('')

  let activeToken = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
  let activeAccountKey = deps.accountSessionKeyRef ? String(deps.accountSessionKeyRef.value || '').trim() : ''
  let sessionVersion = 0
  let inFlightProfile: { token: string; version: number; promise: Promise<boolean> } | null = null

  let profileSeq = 0
  let saveProfileSeq = 0
  let ordersSeq = 0
  let loginLogsSeq = 0
  let telegramLoadSeq = 0
  let telegramBindSeq = 0
  let telegramUnbindSeq = 0
  let sendCodeSeq = 0
  let changeEmailSeq = 0
  let changePasswordSeq = 0

  const invalidateInFlightOperations = () => {
    sessionVersion += 1
    inFlightProfile = null
    profileError.value = ''
    securityError.value = ''
    loadingProfile.value = false
    savingProfile.value = false
    loadingOrders.value = false
    loadingLoginLogs.value = false
    loadingTelegramBinding.value = false
    bindingTelegram.value = false
    unbindingTelegram.value = false
    sendingCode.value = false
    changingEmail.value = false
    changingPassword.value = false
  }

  const resetUserScopedState = () => {
    invalidateInFlightOperations()
    profile.value = null
    recentOrders.value = []
    ordersTotal.value = 0
    recentLoginLogs.value = []
    telegramBinding.value = null
  }

  const readCurrentAccountKey = () =>
    deps.accountSessionKeyRef ? String(deps.accountSessionKeyRef.value || '').trim() : ''

  const syncTokenBoundary = () => {
    const nextToken = typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : ''
    const nextAccountKey = readCurrentAccountKey()
    const accountChanged =
      deps.accountSessionKeyRef !== undefined && nextAccountKey !== activeAccountKey
    if (nextToken !== activeToken || accountChanged) {
      const sameAccountTokenRenewal =
        !accountChanged &&
        activeToken !== '' &&
        nextToken !== '' &&
        activeAccountKey !== '' &&
        activeAccountKey !== 'anon' &&
        nextAccountKey === activeAccountKey
      activeToken = nextToken
      activeAccountKey = nextAccountKey
      if (sameAccountTokenRenewal) {
        // 同账号换发/续签 token（如启用 2FA）：作废旧 token 在途请求但保留当前账号已加载资料，避免条件渲染抖动卸载安全面板
        invalidateInFlightOperations()
      } else {
        resetUserScopedState()
      }
    }
    return { token: activeToken, version: sessionVersion }
  }

  const detachedScope = effectScope(true)
  detachedScope.run(() => {
    watch(
      () => `${deps.tokenRef.value}\u0000${readCurrentAccountKey()}`,
      () => {
        syncTokenBoundary()
      },
      { flush: 'sync' },
    )
  })

  const currentToken = () => (typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : '')

  const displayName = computed(() => {
    if (profile.value?.nickname && profile.value.nickname.trim() !== '') {
      return profile.value.nickname
    }
    return profile.value?.email || '-'
  })

  const currentLevel = computed(() => {
    const levelId = profile.value?.member_level_id
    if (!levelId || memberLevels.value.length === 0) return null
    return memberLevels.value.find((l) => l.id === levelId) || null
  })

  const nextLevel = computed(() => {
    const sorted = [...memberLevels.value].sort((a, b) => a.sort_order - b.sort_order)
    if (!currentLevel.value) {
      return sorted.length > 0 ? sorted[0] : null
    }
    const idx = sorted.findIndex((l) => l.id === currentLevel.value!.id)
    if (idx < 0 || idx >= sorted.length - 1) return null
    return sorted[idx + 1]
  })

  const upgradeProgress = computed(() => {
    const next = nextLevel.value
    if (!next) return null
    const recharged = Number(profile.value?.total_recharged || 0)
    const spent = Number(profile.value?.total_spent || 0)
    const rechargeThreshold = next.recharge_threshold
    const spendThreshold = next.spend_threshold
    return {
      rechargePercent: rechargeThreshold > 0 ? Math.min(100, (recharged / rechargeThreshold) * 100) : null,
      spendPercent: spendThreshold > 0 ? Math.min(100, (spent / spendThreshold) * 100) : null,
      recharged,
      spent,
      rechargeThreshold,
      spendThreshold,
    }
  })

  const clearProfileError = () => {
    profileError.value = ''
  }

  const clearSecurityError = () => {
    securityError.value = ''
  }

  const invalidateStaleProfileOperations = (options?: { includeSaveAndEmailCode?: boolean }) => {
    profileSeq += 1
    inFlightProfile = null
    loadingProfile.value = false
    profileError.value = ''
    if (options?.includeSaveAndEmailCode) {
      saveProfileSeq += 1
      savingProfile.value = false
      sendCodeSeq += 1
      sendingCode.value = false
    }
  }

  const loadMemberLevels = async () => {
    try {
      const levels = await deps.listMemberLevels()
      memberLevels.value = Array.isArray(levels) ? levels : []
    } catch {
      memberLevels.value = []
    }
  }

  const loadProfile = (): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) {
      resetUserScopedState()
      return Promise.resolve(false)
    }
    if (inFlightProfile && inFlightProfile.token === tokenAtStart && inFlightProfile.version === versionAtStart) {
      return inFlightProfile.promise
    }
    const seq = ++profileSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && profileSeq === seq
    loadingProfile.value = true
    clearProfileError()

    const entry = { token: tokenAtStart, version: versionAtStart, promise: Promise.resolve(false) }
    entry.promise = (async () => {
      try {
        const data = await deps.fetchCurrentProfile(tokenAtStart)
        if (!isCurrent()) return false
        profile.value = data
        deps.syncUserProfile(data, tokenAtStart)
        return true
      } catch (error) {
        if (isCurrent()) {
          // 若当前无同账号已缓存资料，则保持置空；同账号续签重载遇到瞬时错误时保留同账号既有资料，防止 v-if 条件抖动卸载子面板
          if (!profile.value || !activeAccountKey || activeAccountKey === 'anon') {
            profile.value = null
          }
          profileError.value = normalizeErrorMessage(error, '加载个人资料失败')
        }
        return false
      } finally {
        if (inFlightProfile === entry) {
          inFlightProfile = null
        }
        if (isCurrent()) {
          loadingProfile.value = false
        }
      }
    })()

    inFlightProfile = entry
    return entry.promise
  }

  const saveProfile = async (payload: TUpdatePayload): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++saveProfileSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && saveProfileSeq === seq
    savingProfile.value = true
    clearProfileError()
    try {
      const data = await deps.updateProfile(payload, tokenAtStart)
      if (!isCurrent()) return false
      invalidateStaleProfileOperations()
      profile.value = data
      deps.syncUserProfile(data, tokenAtStart)
      return true
    } catch (error) {
      if (isCurrent()) {
        profileError.value = normalizeErrorMessage(error, '保存个人资料失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        savingProfile.value = false
      }
    }
  }

  const sendChangeEmailCode = async (payload: TSendCodePayload): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++sendCodeSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && sendCodeSeq === seq
    sendingCode.value = true
    clearSecurityError()
    try {
      await deps.sendChangeEmailCode(payload, tokenAtStart)
      return isCurrent()
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '发送验证码失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        sendingCode.value = false
      }
    }
  }

  const changeEmail = async (payload: TChangeEmailPayload): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++changeEmailSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && changeEmailSeq === seq
    changingEmail.value = true
    clearSecurityError()
    try {
      const data = await deps.changeEmail(payload, tokenAtStart)
      if (!isCurrent()) return false
      invalidateStaleProfileOperations({ includeSaveAndEmailCode: true })
      profile.value = data
      deps.syncUserProfile(data, tokenAtStart)
      return true
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '更换邮箱失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        changingEmail.value = false
      }
    }
  }

  const changePassword = async (payload: TChangePasswordPayload): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++changePasswordSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && changePasswordSeq === seq
    changingPassword.value = true
    clearSecurityError()
    try {
      await deps.changePassword(payload, tokenAtStart)
      return isCurrent()
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '修改密码失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        changingPassword.value = false
      }
    }
  }

  const loadRecentOrders = async (limit = 5): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) {
      recentOrders.value = []
      ordersTotal.value = 0
      loadingOrders.value = false
      return false
    }
    const seq = ++ordersSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && ordersSeq === seq
    loadingOrders.value = true
    try {
      const result = await deps.listOrders({ page: 1, page_size: limit }, tokenAtStart)
      if (!isCurrent()) return false
      const items = Array.isArray(result?.items) ? result.items : []
      recentOrders.value = items
      ordersTotal.value = typeof result?.total === 'number' ? result.total : items.length
      return true
    } catch {
      if (isCurrent()) {
        recentOrders.value = []
        ordersTotal.value = 0
      }
      return false
    } finally {
      if (isCurrent()) {
        loadingOrders.value = false
      }
    }
  }

  const loadRecentLoginLogs = async (limit = 5): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) {
      recentLoginLogs.value = []
      loadingLoginLogs.value = false
      return false
    }
    const seq = ++loginLogsSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && loginLogsSeq === seq
    loadingLoginLogs.value = true
    try {
      const items = await deps.listLoginLogs({ page: 1, page_size: limit }, tokenAtStart)
      if (!isCurrent()) return false
      recentLoginLogs.value = Array.isArray(items) ? items : []
      return true
    } catch {
      if (isCurrent()) {
        recentLoginLogs.value = []
      }
      return false
    } finally {
      if (isCurrent()) {
        loadingLoginLogs.value = false
      }
    }
  }

  const loadTelegramBinding = async (): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) {
      telegramBinding.value = null
      loadingTelegramBinding.value = false
      return false
    }
    const seq = ++telegramLoadSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && telegramLoadSeq === seq
    loadingTelegramBinding.value = true
    clearSecurityError()
    try {
      const data = await deps.getTelegramBinding(tokenAtStart)
      if (!isCurrent()) return false
      telegramBinding.value = data || { bound: false }
      return true
    } catch (error) {
      if (isCurrent()) {
        telegramBinding.value = null
        securityError.value = normalizeErrorMessage(error, '加载 Telegram 绑定信息失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        loadingTelegramBinding.value = false
      }
    }
  }

  const bindTelegram = async (payload: TTelegramPayload): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++telegramBindSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && telegramBindSeq === seq
    bindingTelegram.value = true
    clearSecurityError()
    try {
      const data = await deps.bindTelegram(payload, tokenAtStart)
      if (!isCurrent()) return false
      telegramBinding.value = data || { bound: true }
      return true
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '绑定 Telegram 失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        bindingTelegram.value = false
      }
    }
  }

  const bindTelegramMiniApp = async (initData: string): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++telegramBindSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && telegramBindSeq === seq
    bindingTelegram.value = true
    clearSecurityError()
    try {
      const data = await deps.bindTelegramMiniApp(initData, tokenAtStart)
      if (!isCurrent()) return false
      telegramBinding.value = data || { bound: true }
      return true
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '绑定 Telegram 失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        bindingTelegram.value = false
      }
    }
  }

  const unbindTelegram = async (): Promise<boolean> => {
    const { token: tokenAtStart, version: versionAtStart } = syncTokenBoundary()
    if (!tokenAtStart) return false
    const seq = ++telegramUnbindSeq
    const isCurrent = () =>
      currentToken() === tokenAtStart && sessionVersion === versionAtStart && telegramUnbindSeq === seq
    unbindingTelegram.value = true
    clearSecurityError()
    try {
      await deps.unbindTelegram(tokenAtStart)
      if (!isCurrent()) return false
      telegramBinding.value = { bound: false }
      return true
    } catch (error) {
      if (isCurrent()) {
        securityError.value = normalizeErrorMessage(error, '解绑 Telegram 失败')
      }
      return false
    } finally {
      if (isCurrent()) {
        unbindingTelegram.value = false
      }
    }
  }

  return {
    profile,
    recentOrders,
    ordersTotal,
    recentLoginLogs,
    telegramBinding,
    memberLevels,
    currentLevel,
    nextLevel,
    upgradeProgress,
    loadingProfile,
    savingProfile,
    loadingOrders,
    loadingLoginLogs,
    loadingTelegramBinding,
    bindingTelegram,
    unbindingTelegram,
    sendingCode,
    changingEmail,
    changingPassword,
    profileError,
    securityError,
    displayName,
    clearProfileError,
    clearSecurityError,
    loadProfile,
    saveProfile,
    sendChangeEmailCode,
    changeEmail,
    changePassword,
    loadRecentOrders,
    loadMemberLevels,
    loadRecentLoginLogs,
    loadTelegramBinding,
    bindTelegram,
    bindTelegramMiniApp,
    unbindTelegram,
    resetUserScopedState,
  }
}

export interface OverviewSyncSnapshot {
  status: 'pending' | 'success' | 'error'
  result: {
    email_verified: boolean
    placeholder_email: boolean
    linked_count: number
  } | null
}

export interface PersonalCenterOverviewDeps {
  tokenRef: Ref<string>
  userEmailGetter: () => string
  profileRef: Ref<ProfileSessionUserData | null>
  profileErrorRef: Ref<string>
  loadingOrdersRef: Ref<boolean>
  syncSnapshotRef: ComputedRef<OverviewSyncSnapshot | null> | Ref<OverviewSyncSnapshot | null>
  syncingRef: ComputedRef<boolean> | Ref<boolean>
  loadProfile: () => Promise<boolean>
  loadRecentOrders: (limit?: number) => Promise<boolean>
  loadMemberLevels: () => Promise<void>
  ensureGuestOrderSync: (options?: { force?: boolean }) => Promise<unknown>
  getLoadFailedMessage: () => string
}

export const createPersonalCenterOverviewController = (deps: PersonalCenterOverviewDeps) => {
  const globalAlert = ref<{ level: 'success' | 'warning' | 'error'; message: string } | null>(null)
  let disposed = false
  let initSeq = 0
  let initSyncSettledForSeq = 0
  let retryingFromOverview = false

  const normalizeEmail = (raw: string) => (typeof raw === 'string' ? raw.trim().toLowerCase() : '')
  const currentToken = () => (typeof deps.tokenRef.value === 'string' ? deps.tokenRef.value.trim() : '')

  const recentOrdersLoading = computed(() => deps.loadingOrdersRef.value || deps.syncingRef.value)

  const initialize = async () => {
    if (disposed) return
    const seq = ++initSeq
    initSyncSettledForSeq = 0
    const tokenAtStart = currentToken()
    globalAlert.value = null
    if (!tokenAtStart) return

    const isCurrentInit = () => !disposed && initSeq === seq && currentToken() === tokenAtStart
    const emailBefore = normalizeEmail(deps.userEmailGetter())

    const profileTask = deps.loadProfile().then((ok) => {
      if (!isCurrentInit()) return ok
      if (!ok && !deps.profileRef.value) {
        globalAlert.value = {
          level: 'error',
          message: deps.profileErrorRef.value || deps.getLoadFailedMessage(),
        }
      } else {
        globalAlert.value = null
      }
      return ok
    })

    const ordersTask = (async () => {
      await deps.ensureGuestOrderSync()
      if (!isCurrentInit()) return false
      initSyncSettledForSeq = seq
      return deps.loadRecentOrders(5)
    })()

    const levelsTask = deps.loadMemberLevels()

    const [profileOk] = await Promise.all([profileTask, ordersTask])
    if (!isCurrentInit()) return

    if ((profileOk || Boolean(deps.profileRef.value)) && normalizeEmail(deps.userEmailGetter()) !== emailBefore) {
      await deps.ensureGuestOrderSync({ force: true })
      if (isCurrentInit()) {
        await deps.loadRecentOrders(5)
      }
    }

    await levelsTask
  }

  const retryGuestOrderSync = async () => {
    if (disposed) return
    const tokenAtStart = currentToken()
    if (!tokenAtStart) return
    retryingFromOverview = true
    try {
      if (!deps.profileRef.value) {
        const profileOk = await deps.loadProfile()
        if (disposed || currentToken() !== tokenAtStart) return
        if (profileOk) {
          globalAlert.value = null
        } else {
          globalAlert.value = {
            level: 'error',
            message: deps.profileErrorRef.value || deps.getLoadFailedMessage(),
          }
        }
      }
      await deps.ensureGuestOrderSync({ force: true })
      if (!disposed && currentToken() === tokenAtStart) {
        await deps.loadRecentOrders(5)
      }
    } finally {
      retryingFromOverview = false
    }
  }

  watch(
    () => deps.profileRef.value,
    (nextProfile) => {
      if (nextProfile && globalAlert.value?.level === 'error') {
        globalAlert.value = null
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => currentToken(),
    (nextToken, prevToken) => {
      if (disposed || nextToken === prevToken) return
      initSeq += 1
      initSyncSettledForSeq = 0
      globalAlert.value = null
      if (nextToken) {
        void initialize()
      }
    },
  )

  // 在账户安全页绑定/更换邮箱后，重新关联同邮箱游客订单并刷新最近订单。
  watch(
    () => normalizeEmail(deps.userEmailGetter()),
    async (nextEmail, prevEmail) => {
      if (disposed || initSyncSettledForSeq !== initSeq || initSeq === 0) return
      if (!nextEmail || nextEmail === prevEmail) return
      const tokenAtStart = currentToken()
      if (!tokenAtStart) return
      await deps.ensureGuestOrderSync({ force: true })
      if (!disposed && currentToken() === tokenAtStart) {
        await deps.loadRecentOrders(5)
      }
    },
  )

  // 子面板重试或手动强制重同步成功时（即使概览初始化仍在等待会员等级请求），立即刷新概览订单总数与最近订单。
  watch(
    () => {
      const snap = deps.syncSnapshotRef.value
      if (!snap) return ''
      return `${snap.status}:${snap.result?.linked_count ?? -1}:${snap.result?.email_verified ? 1 : 0}`
    },
    (nextKey, prevKey) => {
      if (disposed || !currentToken() || nextKey === prevKey) return
      const snap = deps.syncSnapshotRef.value
      if (!snap || snap.status !== 'success') return
      if (deps.profileRef.value && globalAlert.value?.level === 'error') {
        globalAlert.value = null
      }
      if (initSyncSettledForSeq === initSeq && initSeq > 0 && !retryingFromOverview) {
        void deps.loadRecentOrders(5)
      }
    },
    { flush: 'sync' },
  )

  const dispose = () => {
    disposed = true
  }

  return {
    globalAlert,
    recentOrdersLoading,
    initialize,
    retryGuestOrderSync,
    dispose,
  }
}
