import { defineStore } from 'pinia'
import { toRef } from 'vue'
import { memberLevelAPI, userOrderAPI, userProfileAPI } from '../api'
import type {
    ChangeEmailPayload,
    ChangeUserPasswordPayload,
    PublicMemberLevel,
    SendChangeEmailCodePayload,
    TelegramAuthPayload,
    TelegramBindingData,
    UpdateUserProfilePayload,
    UserLoginLogItem,
    UserProfileData,
} from '../api'
import { createUserProfileSession, type PersonalOrderSummaryItem } from '../utils/userProfileSession'
import { useUserAuthStore } from './userAuth'

export const useUserProfileStore = defineStore('user-profile', () => {
    const userAuthStore = useUserAuthStore()

    return createUserProfileSession<
        UpdateUserProfilePayload,
        SendChangeEmailCodePayload,
        ChangeEmailPayload,
        ChangeUserPasswordPayload,
        TelegramAuthPayload
    >({
        tokenRef: toRef(userAuthStore, 'token'),
        accountSessionKeyRef: toRef(userAuthStore, 'accountSessionKey'),
        syncUserProfile: (data, expectedToken) => {
            userAuthStore.syncUserProfile(data as UserProfileData, expectedToken)
        },
        fetchCurrentProfile: async (token) => {
            const response = await userProfileAPI.current({ authToken: token, silentError: true })
            return response.data.data as UserProfileData
        },
        updateProfile: async (payload, token) => {
            const response = await userProfileAPI.updateProfile(payload, { authToken: token })
            return response.data.data as UserProfileData
        },
        sendChangeEmailCode: async (payload, token) => {
            await userProfileAPI.sendChangeEmailCode(payload, { authToken: token })
        },
        changeEmail: async (payload, token) => {
            const response = await userProfileAPI.changeEmail(payload, { authToken: token })
            return response.data.data as UserProfileData
        },
        changePassword: async (payload, token) => {
            await userProfileAPI.changePassword(payload, { authToken: token })
        },
        listOrders: async (params, token) => {
            const response = await userOrderAPI.list(params, { authToken: token })
            const data = response.data.data
            const items = Array.isArray(data) ? (data as PersonalOrderSummaryItem[]) : []
            const total = response.data.pagination?.total ?? items.length
            return { items, total }
        },
        listMemberLevels: async () => {
            const response = await memberLevelAPI.list()
            return Array.isArray(response.data.data) ? (response.data.data as PublicMemberLevel[]) : []
        },
        listLoginLogs: async (params, token) => {
            const response = await userProfileAPI.loginLogs(params, { authToken: token })
            const data = response.data.data
            return Array.isArray(data) ? (data as UserLoginLogItem[]) : []
        },
        getTelegramBinding: async (token) => {
            const response = await userProfileAPI.getTelegramBinding({ authToken: token })
            return response.data.data as TelegramBindingData | null | undefined
        },
        bindTelegram: async (payload, token) => {
            const response = await userProfileAPI.bindTelegram(payload, { authToken: token })
            return response.data.data as TelegramBindingData | null | undefined
        },
        bindTelegramMiniApp: async (initData, token) => {
            const response = await userProfileAPI.bindTelegramMiniApp({ init_data: initData }, { authToken: token })
            return response.data.data as TelegramBindingData | null | undefined
        },
        unbindTelegram: async (token) => {
            await userProfileAPI.unbindTelegram({ authToken: token })
        },
    })
})
