import { toRef } from 'vue'
import { userOrderAPI } from '../api'
import { useUserAuthStore } from '../stores/userAuth'
import { useUserProfileStore } from '../stores/userProfile'
import {
  GUEST_ORDER_AUTH_STORAGE_KEY,
  createGuestOrderSyncSession,
} from '../utils/guestOrderSync'

const sessionsByStore = new WeakMap<object, ReturnType<typeof createGuestOrderSyncSession>>()

/**
 * 登录后关联同邮箱游客订单（classic + vault 共用）。
 * ensureGuestOrderSync 永不抛错：失败或令牌失配时返回 null，调用方继续正常读取订单。
 */
export function useGuestOrderSync() {
  const userAuthStore = useUserAuthStore()
  const userProfileStore = useUserProfileStore()

  let session = sessionsByStore.get(userAuthStore)
  if (!session) {
    session = createGuestOrderSyncSession({
      tokenRef: toRef(userAuthStore, 'token'),
      userRef: toRef(userAuthStore, 'user'),
      readStorageToken: () => localStorage.getItem('user_token'),
      readStoredProfile: () => localStorage.getItem('user_profile'),
      readStoredAuth: () => localStorage.getItem(GUEST_ORDER_AUTH_STORAGE_KEY),
      loadProfile: () => userProfileStore.loadProfile(),
      request: async (payload, token) => {
        const response = await userOrderAPI.syncGuest(payload, token)
        return response.data?.data
      },
    })
    sessionsByStore.set(userAuthStore, session)
  }

  return session.useSession()
}
