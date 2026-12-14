import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserAuthStore } from '../stores/userAuth'
import { useI18n } from 'vue-i18n'
import { debounceAsync } from '../utils/debounce'
import { useAppStore } from '../stores/app'
import type { CaptchaPayload } from '../api'
import ImageCaptcha from '../components/captcha/ImageCaptcha.vue'
import TurnstileCaptcha from '../components/captcha/TurnstileCaptcha.vue'
import {
  canApplyForgotSessionEffect,
  captureForgotSessionSnapshot,
  normalizeAccountEmail,
  resolveSafeAuthRedirect,
  type ForgotSessionState,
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
 * 支持未登录与已登录（老账号可选通过邮件验证码重新核验邮箱）访问，不强制退登或改密。
 */
export function useForgot() {
  const route = useRoute()
  const router = useRouter()
  const userAuthStore = useUserAuthStore()
  const appStore = useAppStore()
  const { t } = useI18n()
  let disposed = false
  let sendCodeSeq = 0
  let resetSeq = 0

  const readCurrentSessionState = (): ForgotSessionState => ({
    piniaToken: userAuthStore.token,
    piniaUser: userAuthStore.user,
    storageToken: readStorageItemSafely('user_token'),
    storageProfile: readStorageItemSafely('user_profile'),
  })

  const brandSiteName = computed(() => {
    const siteName = String(appStore.config?.brand?.site_name || '').trim()
    return siteName !== '' ? siteName : '若木云卡'
  })

  const emailVerificationEnabled = computed(() => appStore.config?.email_verification_enabled !== false)

  const backRoute = computed(() =>
    userAuthStore.isAuthenticated ? resolveSafeAuthRedirect(route.query.redirect, '/me/orders') : '/auth/login',
  )
  const backLabel = computed(() =>
    userAuthStore.isAuthenticated ? t('guestOrderSync.backToAccount') : t('auth.forgot.backLogin'),
  )

  const email = ref('')
  const code = ref('')
  const newPassword = ref('')
  const error = ref('')
  const sending = ref(false)
  const countdown = ref(0)
  const captchaPayload = ref<CaptchaPayload>({})
  const turnstileToken = ref('')
  const imageCaptchaRef = ref<InstanceType<typeof ImageCaptcha> | null>(null)
  const turnstileRef = ref<InstanceType<typeof TurnstileCaptcha> | null>(null)
  let timer: number | undefined

  const captchaConfig = computed(() => appStore.config?.captcha || null)
  const captchaProvider = computed(() => String(captchaConfig.value?.provider || 'none'))
  const sendCodeCaptchaEnabled = computed(() => !!captchaConfig.value?.scenes?.reset_send_code && captchaProvider.value !== 'none')
  const turnstileSiteKey = computed(() => String(captchaConfig.value?.turnstile?.site_key || ''))

  const startCountdown = () => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    countdown.value = 60
    timer = window.setInterval(() => {
      countdown.value -= 1
      if (countdown.value <= 0 && timer) {
        clearInterval(timer)
        timer = undefined
      }
    }, 1000)
  }

  const getCaptchaPayload = (): CaptchaPayload | undefined => {
    if (!sendCodeCaptchaEnabled.value) return undefined
    if (captchaProvider.value === 'image') {
      return {
        captcha_id: captchaPayload.value.captcha_id || '',
        captcha_code: captchaPayload.value.captcha_code || '',
      }
    }
    if (captchaProvider.value === 'turnstile') {
      return {
        turnstile_token: turnstileToken.value,
      }
    }
    return undefined
  }

  const handleCaptchaConfigStale = async () => {
    await appStore.loadConfig(true)
    captchaPayload.value = {}
    turnstileToken.value = ''
  }

  const performSendCode = async () => {
    error.value = ''
    if (!email.value) {
      error.value = t('auth.forgot.errors.emailRequired')
      return
    }
    if (countdown.value > 0) return

    if (sendCodeCaptchaEnabled.value && captchaProvider.value === 'image') {
      if (!captchaPayload.value.captcha_id || !captchaPayload.value.captcha_code) {
        error.value = t('auth.common.captchaRequired')
        return
      }
    }
    if (sendCodeCaptchaEnabled.value && captchaProvider.value === 'turnstile') {
      if (!turnstileToken.value) {
        error.value = t('auth.common.captchaRequired')
        return
      }
    }

    const seq = ++sendCodeSeq
    const sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
    sending.value = true
    try {
      await userAuthStore.sendVerifyCode({
        email: email.value,
        purpose: 'reset',
        captcha_payload: getCaptchaPayload(),
      })
      if (seq !== sendCodeSeq || !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)) {
        return
      }
      startCountdown()
    } catch (err: any) {
      if (seq !== sendCodeSeq || !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)) {
        return
      }
      error.value = err.message || t('auth.forgot.errors.sendCodeFailed')
      if (captchaProvider.value === 'image') {
        imageCaptchaRef.value?.refresh()
      }
      if (captchaProvider.value === 'turnstile') {
        turnstileRef.value?.reset()
        turnstileToken.value = ''
      }
    } finally {
      if (!disposed && seq === sendCodeSeq) {
        sending.value = false
      }
    }
  }

  const performReset = async () => {
    error.value = ''
    if (!email.value || !code.value || !newPassword.value) return
    const seq = ++resetSeq
    const sessionSnapshot = captureForgotSessionSnapshot(readCurrentSessionState())
    const redirectAfterReLogin = sessionSnapshot.wasAuthenticated
      ? resolveSafeAuthRedirect(route.query.redirect, '')
      : ''
    try {
      await userAuthStore.forgotPassword({
        email: email.value,
        code: code.value,
        new_password: newPassword.value,
      })
      if (seq !== resetSeq || !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)) {
        return
      }
      if (sessionSnapshot.wasAuthenticated) {
        userAuthStore.clearAuth()
      }
      const loginQuery: Record<string, string> = { reason: 'password_changed' }
      if (redirectAfterReLogin) {
        loginQuery.redirect = redirectAfterReLogin
      }
      if (!disposed) {
        await router.push({ path: '/auth/login', query: loginQuery })
      }
    } catch (err: any) {
      if (seq !== resetSeq || !canApplyForgotSessionEffect(sessionSnapshot, readCurrentSessionState(), disposed)) {
        return
      }
      error.value = err.message || t('auth.forgot.errors.resetFailed')
    }
  }

  const handleSendCode = debounceAsync(performSendCode, 200)
  const handleReset = debounceAsync(performReset, 200)

  onMounted(async () => {
    if (!email.value && userAuthStore.isAuthenticated) {
      const currentEmail = normalizeAccountEmail(userAuthStore.user?.email)
      if (currentEmail && !currentEmail.endsWith('.local')) {
        email.value = currentEmail
      }
    }
    await appStore.loadConfig(true)
  })

  onUnmounted(() => {
    disposed = true
    sendCodeSeq += 1
    resetSeq += 1
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    handleSendCode.cancel()
    handleReset.cancel()
  })

  return {
    userAuthStore,
    brandSiteName,
    emailVerificationEnabled,
    backRoute,
    backLabel,
    email,
    code,
    newPassword,
    error,
    sending,
    countdown,
    captchaPayload,
    turnstileToken,
    imageCaptchaRef,
    turnstileRef,
    captchaProvider,
    sendCodeCaptchaEnabled,
    turnstileSiteKey,
    handleCaptchaConfigStale,
    handleSendCode,
    handleReset,
  }
}
