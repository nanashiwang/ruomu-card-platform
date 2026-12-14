import { userApi, type RequestOptions } from './client'
import type {
    UpdateUserProfilePayload,
    SendChangeEmailCodePayload,
    ChangeEmailPayload,
    ChangeUserPasswordPayload,
    TelegramAuthPayload,
    TelegramMiniAppAuthPayload,
} from './types'

export const userProfileAPI = {
    current: (options?: RequestOptions) => userApi.get('/me', options),
    loginLogs: (params?: any, options?: RequestOptions) => userApi.get('/me/login-logs', { ...(options || {}), params }),
    updateProfile: (data: UpdateUserProfilePayload, options?: RequestOptions) => userApi.put('/me/profile', data, options),
    sendChangeEmailCode: (data: SendChangeEmailCodePayload, options?: RequestOptions) =>
        userApi.post('/me/email/send-verify-code', data, options),
    changeEmail: (data: ChangeEmailPayload, options?: RequestOptions) => userApi.post('/me/email/change', data, options),
    changePassword: (data: ChangeUserPasswordPayload, options?: RequestOptions) => userApi.put('/me/password', data, options),
    getTelegramBinding: (options?: RequestOptions) => userApi.get('/me/telegram', options),
    bindTelegram: (data: TelegramAuthPayload, options?: RequestOptions) => userApi.post('/me/telegram/bind', data, options),
    bindTelegramMiniApp: (data: TelegramMiniAppAuthPayload, options?: RequestOptions) =>
        userApi.post('/me/telegram/miniapp/bind', data, options),
    telegramOidcBindStart: (options?: RequestOptions) => userApi.get('/me/telegram/oidc/start', options),
    telegramOidcBindCallback: (data: { code: string; state: string }, options?: RequestOptions) =>
        userApi.post('/me/telegram/oidc/callback', data, options),
    unbindTelegram: (options?: RequestOptions) => userApi.delete('/me/telegram/unbind', options),
}
