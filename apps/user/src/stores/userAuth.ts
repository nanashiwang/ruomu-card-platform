import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useRouter } from 'vue-router'
import { userAuthAPI } from '../api'
import { configureClientAuthSessionGuard } from '../api/client'
import router from '../router'
import {
    isStoredProfileConsistentWithUser,
    resolveSafeAuthRedirect,
    shouldClearSharedAuthStorage,
} from '../utils/guestOrderSync'
import {
    createAccountSessionKeyTracker,
    evaluateCrossTabStorageChange,
    reconcileInitialAuthStorage,
    sanitizeCachedUserProfile,
    type CachedUserProfileData,
} from '../utils/userProfileSession'

const readLocalStorage = (key: string): string | null => {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

const writeLocalStorage = (key: string, value: string) => {
    try {
        localStorage.setItem(key, value)
    } catch {
        // ignore storage write failures
    }
}

const removeLocalStorage = (key: string) => {
    try {
        localStorage.removeItem(key)
    } catch {
        // ignore storage remove failures
    }
}

let detachActiveStorageListener: (() => void) | null = null

export const useUserAuthStore = defineStore('user-auth', () => {
    const setupRouter = useRouter()
    const resolveRouter = () => setupRouter || router

    const { token: initialToken, user: initialUser } = reconcileInitialAuthStorage({
        getItem: readLocalStorage,
        setItem: writeLocalStorage,
        removeItem: removeLocalStorage,
    })
    const token = ref<string>(initialToken)
    const user = ref<CachedUserProfileData | null>(initialUser)
    const loading = ref(false)
    let lastExplicitRenewal: { from: string; to: string } | null = null

    const accountSessionTracker = createAccountSessionKeyTracker({
        tokenRef: token,
        userRef: user,
        isExplicitTokenRenewal: (prev, next) =>
            Boolean(lastExplicitRenewal && lastExplicitRenewal.from === prev && lastExplicitRenewal.to === next),
    })

    // 2FA 挑战中间状态（不持久化到 localStorage）
    const challengeToken = ref<string>('')
    const challengeExpiresAt = ref<string>('')

    const isAuthenticated = computed(() => !!token.value)

    const clearChallenge = () => {
        challengeToken.value = ''
        challengeExpiresAt.value = ''
    }

    /**
     * 仅清空本标签页内存中的登录会话与挑战状态，绝不删除或覆盖共享 localStorage 中其他标签页的登录态。
     */
    const evictInMemorySession = (options?: { redirectToLogin?: boolean }): boolean => {
        const hadState = Boolean(token.value || user.value || challengeToken.value || challengeExpiresAt.value)
        lastExplicitRenewal = null
        clearChallenge()
        user.value = null
        token.value = ''
        if (options?.redirectToLogin !== false) {
            const activeRouter = resolveRouter()
            const currentRoute = activeRouter?.currentRoute?.value
            if (currentRoute?.meta?.requiresUserAuth) {
                const safeRedirect = resolveSafeAuthRedirect(currentRoute.fullPath, '')
                void activeRouter.replace(
                    safeRedirect ? { path: '/auth/login', query: { redirect: safeRedirect } } : '/auth/login',
                )
            }
        }
        return hadState
    }

    const reconcileOrphanStoredProfile = () => {
        if (
            String(readLocalStorage('user_token') || '').trim() === '' &&
            readLocalStorage('user_profile') !== null &&
            String(readLocalStorage('user_token') || '').trim() === ''
        ) {
            removeLocalStorage('user_profile')
        }
    }

    /**
     * 校验当前页内存登录态是否与共享 localStorage 一致；若另一标签已退出或切号则立即使本页退出内存登录。
     */
    const ensureStorageSessionConsistency = (options?: { redirectToLogin?: boolean }): boolean => {
        const cleanCurrent = String(token.value || '').trim()
        const storageToken = String(readLocalStorage('user_token') || '').trim()
        if (!cleanCurrent) {
            if (!storageToken) {
                reconcileOrphanStoredProfile()
            }
            return storageToken === ''
        }
        const profileConsistent = isStoredProfileConsistentWithUser(user.value, readLocalStorage('user_profile'))
        if (!storageToken || storageToken !== cleanCurrent || !profileConsistent) {
            evictInMemorySession(options)
            if (!storageToken) {
                reconcileOrphanStoredProfile()
            }
            return false
        }
        return true
    }

    const setToken = (newToken: string) => {
        const cleanToken = String(newToken || '').trim()
        if (cleanToken) {
            writeLocalStorage('user_token', cleanToken)
        } else if (
            shouldClearSharedAuthStorage({
                piniaToken: token.value,
                piniaUser: user.value,
                storageToken: readLocalStorage('user_token'),
                storageProfile: readLocalStorage('user_profile'),
            })
        ) {
            removeLocalStorage('user_token')
        }
        token.value = cleanToken
    }

    /** 同账号启用 2FA 等场景续签令牌：仅在共享 token 仍存在且完全匹配发起会话时允许原地替换。 */
    const renewSessionToken = (newToken: string, expectedCurrentToken?: string): boolean => {
        const cleanNew = String(newToken || '').trim()
        const cleanCurrent = String(token.value || '').trim()
        if (!cleanNew || !cleanCurrent) return false
        if (expectedCurrentToken !== undefined && cleanCurrent !== String(expectedCurrentToken || '').trim()) {
            return false
        }
        const storageToken = String(readLocalStorage('user_token') || '').trim()
        if (!storageToken || storageToken !== cleanCurrent) {
            evictInMemorySession()
            return false
        }
        if (!isStoredProfileConsistentWithUser(user.value, readLocalStorage('user_profile'))) {
            evictInMemorySession()
            return false
        }
        lastExplicitRenewal = { from: cleanCurrent, to: cleanNew }
        writeLocalStorage('user_token', cleanNew)
        token.value = cleanNew
        return true
    }

    const setUser = (newUser: any) => {
        const sanitized = sanitizeCachedUserProfile(newUser)
        const canMutateSharedStorage = shouldClearSharedAuthStorage({
            piniaToken: token.value,
            piniaUser: user.value,
            storageToken: readLocalStorage('user_token'),
            storageProfile: readLocalStorage('user_profile'),
        })
        if (!sanitized) {
            if (canMutateSharedStorage) {
                removeLocalStorage('user_profile')
            }
            user.value = null
            return
        }
        if (canMutateSharedStorage) {
            writeLocalStorage('user_profile', JSON.stringify(sanitized))
        }
        user.value = sanitized
    }

    const applyAuthenticatedSession = (accessToken: string, userData: any) => {
        const cleanAccess = String(accessToken || '').trim()
        if (!cleanAccess) return
        lastExplicitRenewal = null
        const sanitized = sanitizeCachedUserProfile(userData)
        // 先同步写入 user_token 再写入白名单 user_profile，最后触发响应式状态切换，确保跨标签与同步观察者不会看到无 token 的孤立资料
        writeLocalStorage('user_token', cleanAccess)
        if (sanitized) {
            writeLocalStorage('user_profile', JSON.stringify(sanitized))
        } else {
            removeLocalStorage('user_profile')
        }
        user.value = sanitized
        token.value = cleanAccess
    }

    /**
     * 针对特定发起会话（如 401、旧改密成功、已登录重置密码）执行登录后清理：
     * 仅在共享 token 仍存在且与当前页、发起会话完全一致时才清理 localStorage，绝不清除别人的新会话。
     */
    const clearSessionAuth = (expectedToken: string): boolean => {
        const cleanExpected = String(expectedToken || '').trim()
        if (!cleanExpected) return false
        const cleanCurrent = String(token.value || '').trim()
        const storageToken = String(readLocalStorage('user_token') || '').trim()
        if (
            shouldClearSharedAuthStorage({
                piniaToken: token.value,
                piniaUser: user.value,
                storageToken,
                storageProfile: readLocalStorage('user_profile'),
                expectedToken: cleanExpected,
            })
        ) {
            lastExplicitRenewal = null
            clearChallenge()
            removeLocalStorage('user_token')
            removeLocalStorage('user_profile')
            user.value = null
            token.value = ''
            return true
        }
        if (cleanCurrent === cleanExpected && storageToken !== cleanExpected) {
            evictInMemorySession()
        }
        return false
    }

    const logoutSession = (expectedToken: string, redirect = '/auth/login'): boolean => {
        if (!clearSessionAuth(expectedToken)) return false
        const activeRouter = resolveRouter()
        if (activeRouter) {
            void activeRouter.push(redirect)
        } else if (typeof window !== 'undefined') {
            window.location.href = redirect
        }
        return true
    }

    const clearAuth = () => {
        const canClearShared = shouldClearSharedAuthStorage({
            piniaToken: token.value,
            piniaUser: user.value,
            storageToken: readLocalStorage('user_token'),
            storageProfile: readLocalStorage('user_profile'),
        })
        lastExplicitRenewal = null
        clearChallenge()
        if (canClearShared) {
            removeLocalStorage('user_token')
            removeLocalStorage('user_profile')
        } else {
            reconcileOrphanStoredProfile()
        }
        user.value = null
        token.value = ''
    }

    const captureAuthAttemptBaseline = () => ({
        piniaToken: String(token.value || '').trim(),
        storageToken: String(readLocalStorage('user_token') || '').trim(),
    })

    const isAuthAttemptBaselineCurrent = (baseline: { piniaToken: string; storageToken: string }) =>
        String(token.value || '').trim() === baseline.piniaToken &&
        String(readLocalStorage('user_token') || '').trim() === baseline.storageToken

    const sendVerifyCode = async (payload: any) => {
        loading.value = true
        try {
            await userAuthAPI.sendVerifyCode(payload)
            return true
        } finally {
            loading.value = false
        }
    }

    const register = async (payload: any) => {
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.register(payload)
            if (!isAuthAttemptBaselineCurrent(baseline)) {
                throw new Error('session_changed')
            }
            const { token: accessToken, user: userData } = response.data.data
            if (accessToken) {
                applyAuthenticatedSession(accessToken, userData)
            }
            return true
        } finally {
            loading.value = false
        }
    }

    const login = async (payload: any) => {
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.login(payload)
            if (!isAuthAttemptBaselineCurrent(baseline)) {
                throw new Error('session_changed')
            }
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const verify2FA = async (payload: { code?: string; recovery_code?: string }) => {
        const challengeAtStart = String(challengeToken.value || '').trim()
        if (!challengeAtStart) {
            throw new Error('challenge_token_missing')
        }
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.verify2FA({
                challenge_token: challengeAtStart,
                ...payload,
            })
            if (
                String(challengeToken.value || '').trim() !== challengeAtStart ||
                !isAuthAttemptBaselineCurrent(baseline)
            ) {
                throw new Error('session_changed')
            }
            const data = response.data.data || {}
            const { token: accessToken, user: userData } = data
            applyAuthenticatedSession(accessToken, userData)
            clearChallenge()
            return true
        } finally {
            loading.value = false
        }
    }

    const handleLoginResponse = (data: any): { requiresTotp: boolean } => {
        if (data?.requires_totp) {
            challengeToken.value = data.challenge_token || ''
            challengeExpiresAt.value = data.challenge_expires_at || ''
            return { requiresTotp: true }
        }
        clearChallenge()
        const { token: accessToken, user: userData } = data || {}
        applyAuthenticatedSession(accessToken, userData)
        return { requiresTotp: false }
    }

    const telegramLogin = async (payload: any) => {
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.telegramLogin(payload)
            if (!isAuthAttemptBaselineCurrent(baseline)) {
                throw new Error('session_changed')
            }
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const telegramOidcLogin = async (payload: { code: string; state: string }) => {
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.telegramOidcCallback(payload)
            if (!isAuthAttemptBaselineCurrent(baseline)) {
                throw new Error('session_changed')
            }
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const telegramMiniAppLogin = async (initData: string) => {
        const baseline = captureAuthAttemptBaseline()
        loading.value = true
        try {
            const response = await userAuthAPI.telegramMiniAppLogin({ init_data: initData })
            if (!isAuthAttemptBaselineCurrent(baseline)) {
                throw new Error('session_changed')
            }
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const forgotPassword = async (payload: any) => {
        loading.value = true
        try {
            await userAuthAPI.forgotPassword(payload)
            return true
        } finally {
            loading.value = false
        }
    }

    const syncUserProfile = (
        profile: {
            id?: number
            email?: string
            nickname?: string
            locale?: string
            email_verified_at?: string | null
            member_level_id?: number
            email_change_mode?: 'bind_only' | 'change_with_old_and_new'
            password_change_mode?: 'set_without_old' | 'change_with_old'
        },
        expectedToken?: string,
    ) => {
        const cleanCurrent = String(token.value || '').trim()
        if (!cleanCurrent) return
        if (expectedToken !== undefined && cleanCurrent !== expectedToken.trim()) return
        const storageToken = String(readLocalStorage('user_token') || '').trim()
        if (!storageToken || storageToken !== cleanCurrent) {
            evictInMemorySession()
            return
        }
        if (!isStoredProfileConsistentWithUser(user.value, readLocalStorage('user_profile'))) {
            evictInMemorySession()
            return
        }
        const nextUser = sanitizeCachedUserProfile({ ...(user.value || {}), ...profile })
        setUser(nextUser)
    }

    const logout = (redirect = '/auth/login') => {
        clearAuth()
        void resolveRouter()?.push(redirect)
    }

    configureClientAuthSessionGuard({
        getPiniaToken: () => token.value,
        getPiniaUser: () => user.value,
        evictInMemorySession: () => {
            evictInMemorySession()
        },
        clearUnauthorizedSession: (failedToken: string) => {
            logoutSession(failedToken, '/auth/login')
        },
    })

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        detachActiveStorageListener?.()
        const handleCrossTabStorage = (event: StorageEvent) => {
            if (event.storageArea && event.storageArea !== window.localStorage) return
            const decision = evaluateCrossTabStorageChange({
                key: event.key,
                piniaToken: token.value,
                piniaUser: user.value,
                hasChallenge: Boolean(challengeToken.value || challengeExpiresAt.value),
                storageToken: readLocalStorage('user_token'),
                storageProfile: readLocalStorage('user_profile'),
            })
            if (decision.clearChallenge) {
                clearChallenge()
            }
            if (decision.evictInMemory) {
                evictInMemorySession()
                return
            }
            if (decision.syncedProfile) {
                user.value = decision.syncedProfile
            }
        }
        window.addEventListener('storage', handleCrossTabStorage)
        detachActiveStorageListener = () => {
            window.removeEventListener('storage', handleCrossTabStorage)
        }
    }

    return {
        token,
        user,
        loading,
        challengeToken,
        challengeExpiresAt,
        accountSessionKey: accountSessionTracker.sessionKey,
        isAuthenticated,
        setToken,
        renewSessionToken,
        setUser,
        clearAuth,
        clearSessionAuth,
        logoutSession,
        evictInMemorySession,
        ensureStorageSessionConsistency,
        sendVerifyCode,
        register,
        login,
        verify2FA,
        clearChallenge,
        telegramLogin,
        telegramOidcLogin,
        telegramMiniAppLogin,
        forgotPassword,
        syncUserProfile,
        logout,
    }
})
