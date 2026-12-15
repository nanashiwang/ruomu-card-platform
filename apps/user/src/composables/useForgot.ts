import { computed, onMounted, onUnmounted, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useRoute, useRouter } from 'vue-router'
import { useUserAuthStore } from '../stores/userAuth'
import { useUserProfileStore } from '../stores/userProfile'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '../stores/app'
import ImageCaptcha from '../components/captcha/ImageCaptcha.vue'
import TurnstileCaptcha from '../components/captcha/TurnstileCaptcha.vue'
import {
  createForgotPasswordController,
  normalizeAccountEmail,
  resolveAuthSubRouteWithRedirect,
  resolveSafeAuthRedirect,
} from '../utils/guestOrderSync'

const readStorageItemSafely = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * 找回密码页共享逻辑（classic + vault 双模板共用）。
 * 支持未登录（含另一标签持有其他账号登录态时的本页匿名找回）与已登录（严格限定为本账号绑定邮箱）访问；
 * 跨标签退出、清空存储或切换账号时立即清空输入、倒计时与验证状态并取消待执行防抖回调。
 */
export function useForgot() {
  const route = useRoute()
  const router = useRouter()
  const userAuthStore = useUserAuthStore()
  const userProfileStore = useUserProfileStore()
  const appStore = useAppStore()
  const { t } = useI18n()
  const { token, user, accountSessionKey } = storeToRefs(userAuthStore)
  let unmounted = false

  const resolveCurrentBoundEmail = async (): Promise<string> => {
    userAuthStore.ensureStorageSessionConsistency({ redirectToLogin: false })
    if (!userAuthStore.isAuthenticated) return ''
    const cached = normalizeAccountEmail(userAuthStore.user?.email || userProfileStore.profile?.email)
    if (cached) return cached
    await userProfileStore.loadProfile()
    return normalizeAccountEmail(userAuthStore.user?.email || userProfileStore.profile?.email)
  }

  const brandSiteName = computed(() => {
    const siteName = String(appStore.config?.brand?.site_name || '').trim()
    return siteName !== '' ? siteName : '若木云卡'
  })

  const emailVerificationEnabled = computed(() => appStore.config?.email_verification_enabled !== false)

  const backRoute = computed(() =>
    userAuthStore.isAuthenticated
      ? resolveSafeAuthRedirect(route.query.redirect, '/me/orders')
      : resolveAuthSubRouteWithRedirect('/auth/login', route.query.redirect),
  )
  const backLabel = computed(() =>
    userAuthStore.isAuthenticated ? t('guestOrderSync.backToAccount') : t('auth.forgot.backLogin'),
  )

  const imageCaptchaRef = ref<InstanceType<typeof ImageCaptcha> | null>(null)
  const turnstileRef = ref<InstanceType<typeof TurnstileCaptcha> | null>(null)

  const captchaConfig = computed(() => appStore.config?.captcha || null)
  const captchaProvider = computed(() => String(captchaConfig.value?.provider || 'none'))
  const sendCodeCaptchaEnabled = computed(
    () => !!captchaConfig.value?.scenes?.reset_send_code && captchaProvider.value !== 'none',
  )
  const turnstileSiteKey = computed(() => String(captchaConfig.value?.turnstile?.site_key || ''))

  const controller = createForgotPasswordController({
    tokenRef: token,
    userRef: user,
    accountSessionKeyRef: accountSessionKey,
    readStorageToken: () => readStorageItemSafely('user_token'),
    readStoredProfile: () => readStorageItemSafely('user_profile'),
    ensureStorageSessionConsistency: () => {
      userAuthStore.ensureStorageSessionConsistency({ redirectToLogin: false })
    },
    resolveCurrentBoundEmail,
    clearSessionAuth: (expectedToken) => userAuthStore.clearSessionAuth(expectedToken),
    sendVerifyCode: (payload) => userAuthStore.sendVerifyCode(payload),
    forgotPassword: (payload) => userAuthStore.forgotPassword(payload),
    navigateToLogin: (target) => router.push(target),
    getRedirectQuery: () => route.query.redirect,
    getCaptchaMode: () => ({
      enabled: sendCodeCaptchaEnabled.value,
      provider: captchaProvider.value,
    }),
    onClearCaptchaWidgets: () => {
      imageCaptchaRef.value?.clear()
      turnstileRef.value?.reset()
    },
    onSendCodeCaptchaFailed: (provider) => {
      if (provider === 'image') {
        imageCaptchaRef.value?.refresh()
      }
      if (provider === 'turnstile') {
        turnstileRef.value?.reset()
      }
    },
    messages: {
      emailRequired: () => t('auth.forgot.errors.emailRequired'),
      captchaRequired: () => t('auth.common.captchaRequired'),
      currentAccountEmailOnly: () => t('auth.forgot.errors.currentAccountEmailOnly'),
      sendCodeFailed: () => t('auth.forgot.errors.sendCodeFailed'),
      resetFailed: () => t('auth.forgot.errors.resetFailed'),
    },
  })

  const handleCaptchaConfigStale = async () => {
    await appStore.loadConfig(true)
    if (unmounted) return
    controller.captchaPayload.value = {}
    controller.turnstileToken.value = ''
  }

  const handleWindowStorage = (event: StorageEvent) => {
    if (typeof window !== 'undefined' && event.storageArea && event.storageArea !== window.localStorage) {
      return
    }
    controller.handleCrossTabStorage(event.key)
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleWindowStorage)
  }

  onMounted(async () => {
    await controller.prefillAuthenticatedEmail()
    if (!unmounted) {
      await appStore.loadConfig(true)
    }
  })

  onUnmounted(() => {
    unmounted = true
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', handleWindowStorage)
    }
    controller.dispose()
  })

  return {
    userAuthStore,
    brandSiteName,
    emailVerificationEnabled,
    backRoute,
    backLabel,
    email: controller.email,
    code: controller.code,
    newPassword: controller.newPassword,
    error: controller.error,
    sending: controller.sending,
    submitting: controller.submitting,
    countdown: controller.countdown,
    captchaPayload: controller.captchaPayload,
    turnstileToken: controller.turnstileToken,
    formResetKey: controller.formResetKey,
    imageCaptchaRef,
    turnstileRef,
    captchaProvider,
    sendCodeCaptchaEnabled,
    turnstileSiteKey,
    handleCaptchaConfigStale,
    handleSendCode: controller.handleSendCode,
    handleReset: controller.handleReset,
  }
}
