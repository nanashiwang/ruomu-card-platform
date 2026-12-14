import { api, userApi, type RequestOptions } from './client'
import type { TelegramAuthPayload, TelegramMiniAppAuthPayload } from './types'

export const userAuthAPI = {
    sendVerifyCode: (data: any) => userApi.post('/auth/send-verify-code', data),
    register: (data: any) => userApi.post('/auth/register', data),
    login: (data: any) => userApi.post('/auth/login', data),
    verify2FA: (data: { challenge_token: string; code?: string; recovery_code?: string }) =>
        userApi.post('/auth/login/verify-2fa', data),
    telegramLogin: (data: TelegramAuthPayload) => userApi.post('/auth/telegram/login', data),
    telegramMiniAppLogin: (data: TelegramMiniAppAuthPayload) =>
        userApi.post('/auth/telegram/miniapp/login', data),
    telegramOidcStart: () => userApi.get('/auth/telegram/oidc/start'),
    telegramOidcCallback: (data: { code: string; state: string }) =>
        userApi.post('/auth/telegram/oidc/callback', data),
    forgotPassword: (data: any) => userApi.post('/auth/forgot-password', data),
}

export const userTotpAPI = {
    status: (options?: RequestOptions) => userApi.get('/me/2fa/status', options),
    setup: (options?: RequestOptions) => userApi.post('/me/2fa/setup', {}, options),
    enable: (data: { code: string }, options?: RequestOptions) => userApi.post('/me/2fa/enable', data, options),
    disable: (data: { code?: string; recovery_code?: string }, options?: RequestOptions) =>
        userApi.post('/me/2fa/disable', data, options),
    regenerateRecoveryCodes: (data: { code: string }, options?: RequestOptions) =>
        userApi.post('/me/2fa/recovery-codes/regenerate', data, options),
}

export const captchaAPI = {
    image: () => api.get('/public/captcha/image'),
}

export const configAPI = {
    get: () => api.get('/public/config'),
}
