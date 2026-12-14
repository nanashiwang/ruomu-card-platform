import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useRouter } from 'vue-router'
import { userAuthAPI } from '../api'
import { createAccountSessionKeyTracker } from '../utils/userProfileSession'

export const useUserAuthStore = defineStore('user-auth', () => {
    const router = useRouter()

    const token = ref<string>(localStorage.getItem('user_token') || '')
    const storedUser = localStorage.getItem('user_profile')
    let parsedUser = null
    try {
        if (storedUser && storedUser !== 'undefined') {
            parsedUser = JSON.parse(storedUser)
        }
    } catch (e) {
        console.error('Failed to parse user profile from localStorage', e)
        localStorage.removeItem('user_profile')
    }
    const user = ref<any>(parsedUser)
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

    const setToken = (newToken: string) => {
        if (newToken) {
            localStorage.setItem('user_token', newToken)
        } else {
            localStorage.removeItem('user_token')
        }
        token.value = newToken
    }

    /** 同账号启用 2FA 等场景续签令牌：核对当前会话与共享 storage 未串号后原地替换，不变更账号级组件 key。 */
    const renewSessionToken = (newToken: string, expectedCurrentToken?: string): boolean => {
        const cleanNew = String(newToken || '').trim()
        const cleanCurrent = String(token.value || '').trim()
        if (!cleanNew || !cleanCurrent) return false
        if (expectedCurrentToken !== undefined && cleanCurrent !== String(expectedCurrentToken || '').trim()) {
            return false
        }
        const storageToken = String(localStorage.getItem('user_token') || '').trim()
        if (storageToken && storageToken !== cleanCurrent) {
            return false
        }
        lastExplicitRenewal = { from: cleanCurrent, to: cleanNew }
        localStorage.setItem('user_token', cleanNew)
        token.value = cleanNew
        return true
    }

    const setUser = (newUser: any) => {
        if (newUser === null || newUser === undefined) {
            localStorage.removeItem('user_profile')
            user.value = null
            return
        }
        localStorage.setItem('user_profile', JSON.stringify(newUser))
        user.value = newUser
    }

    const applyAuthenticatedSession = (accessToken: string, userData: any) => {
        lastExplicitRenewal = null
        // 先同步写入 storage 与 user，再触发 token 响应式切换，确保所有同步观察者读取到一致的新会话状态
        setUser(userData ?? null)
        setToken(accessToken || '')
    }

    const clearAuth = () => {
        lastExplicitRenewal = null
        localStorage.removeItem('user_token')
        localStorage.removeItem('user_profile')
        user.value = null
        token.value = ''
    }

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
        loading.value = true
        try {
            const response = await userAuthAPI.register(payload)
            const { token: accessToken, user: userData } = response.data.data
            if (accessToken) {
                applyAuthenticatedSession(accessToken, userData)
            } else if (userData) {
                setUser(userData)
            }
            return true
        } finally {
            loading.value = false
        }
    }

    const clearChallenge = () => {
        challengeToken.value = ''
        challengeExpiresAt.value = ''
    }

    const login = async (payload: any) => {
        loading.value = true
        try {
            const response = await userAuthAPI.login(payload)
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const verify2FA = async (payload: { code?: string; recovery_code?: string }) => {
        if (!challengeToken.value) {
            throw new Error('challenge_token_missing')
        }
        loading.value = true
        try {
            const response = await userAuthAPI.verify2FA({
                challenge_token: challengeToken.value,
                ...payload,
            })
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
        loading.value = true
        try {
            const response = await userAuthAPI.telegramLogin(payload)
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const telegramOidcLogin = async (payload: { code: string; state: string }) => {
        loading.value = true
        try {
            const response = await userAuthAPI.telegramOidcCallback(payload)
            return handleLoginResponse(response.data.data)
        } finally {
            loading.value = false
        }
    }

    const telegramMiniAppLogin = async (initData: string) => {
        loading.value = true
        try {
            const response = await userAuthAPI.telegramMiniAppLogin({ init_data: initData })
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
            email_change_mode?: 'bind_only' | 'change_with_old_and_new'
            password_change_mode?: 'set_without_old' | 'change_with_old'
        },
        expectedToken?: string,
    ) => {
        if (!token.value) return
        if (expectedToken !== undefined && token.value.trim() !== expectedToken.trim()) return
        const storageToken = (localStorage.getItem('user_token') || '').trim()
        if (storageToken && storageToken !== token.value.trim()) return
        const nextUser = { ...(user.value || {}), ...profile }
        setUser(nextUser)
    }

    const logout = (redirect = '/auth/login') => {
        clearAuth()
        router.push(redirect)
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
