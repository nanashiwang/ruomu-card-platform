import { onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { userOrderAPI } from '../api'
import { useUserAuthStore } from '../stores/userAuth'
import { debounceAsync } from '../utils/debounce'
import { createOrderDetailController } from '../utils/orderDetailSession'
import { useConfirmDialog } from './useConfirmDialog'
import { toast } from './useToast'
import { useOrderDisplayHelpers } from './useOrderDisplayHelpers'
import { useGuestOrderSync } from './useGuestOrderSync'

/**
 * 已登录用户订单详情逻辑（classic + vault 共用）。
 */
export function useOrderDetail() {
  const route = useRoute()
  const router = useRouter()
  const userAuthStore = useUserAuthStore()
  const { confirm: showConfirm } = useConfirmDialog()
  const { t } = useI18n()
  const { ensureGuestOrderSync } = useGuestOrderSync()

  const fulfillmentDownloading = ref(false)

  let cancelDebouncedLoads = () => {}

  const detailController = createOrderDetailController<any>({
    getOrderNo: () => String(route.params.order_no || ''),
    getToken: () => String(userAuthStore.token || ''),
    ensureGuestOrderSync: (options) => ensureGuestOrderSync(options),
    fetchDetail: async (orderNo, token) => {
      const response = await userOrderAPI.detail(orderNo, { authToken: token })
      return response.data.data
    },
    onMissingOrderNo: () => {
      void router.push('/me/orders')
    },
    getFallbackErrorMessage: () => t('orderDetail.notFound'),
    onInvalidatePendingDebounce: () => {
      cancelDebouncedLoads()
    },
  })

  const { loading, order, error, loadOrder, retryLoadOrder } = detailController

  const debouncedLoadOrder = debounceAsync(() => loadOrder(), 300)
  const debouncedRetryLoadOrder = debounceAsync(() => retryLoadOrder(), 300)
  cancelDebouncedLoads = () => {
    debouncedLoadOrder.cancel()
    debouncedRetryLoadOrder.cancel()
  }

  const helpers = useOrderDisplayHelpers(order)

  const handleDownloadFulfillment = async (orderNo: string) => {
    if (fulfillmentDownloading.value) return
    const tokenAtStart = userAuthStore.token
    if (!tokenAtStart) return
    fulfillmentDownloading.value = true
    try {
      const res = await userOrderAPI.downloadFulfillment(orderNo, { authToken: tokenAtStart })
      if (userAuthStore.token !== tokenAtStart) return
      const blob = new Blob([res.data], { type: 'text/plain; charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `fulfillment-${orderNo}.txt`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
    } finally {
      if (userAuthStore.token === tokenAtStart || !userAuthStore.token) {
        fulfillmentDownloading.value = false
      }
    }
  }

  const cancelOrder = async () => {
    const currentOrder = order.value
    const tokenAtStart = userAuthStore.token
    if (!currentOrder || !tokenAtStart) return
    const targetOrderNo = String(currentOrder.order_no || '')
    const confirmed = await showConfirm({
      title: t('orderDetail.cancel'),
      message: t('orderDetail.cancelConfirm'),
      confirmText: t('common.confirm'),
      cancelText: t('common.cancel'),
      variant: 'danger',
    })
    if (!confirmed) return
    if (userAuthStore.token !== tokenAtStart || String(route.params.order_no || '').trim() !== targetOrderNo) return
    try {
      await userOrderAPI.cancel(targetOrderNo, { authToken: tokenAtStart })
      if (userAuthStore.token === tokenAtStart && String(route.params.order_no || '').trim() === targetOrderNo) {
        await debouncedLoadOrder()
      }
    } catch {
      if (userAuthStore.token === tokenAtStart) {
        toast.error(t('orderDetail.cancelFailed'))
      }
    }
  }

  onMounted(() => {
    void loadOrder()
  })

  onUnmounted(() => {
    detailController.dispose()
  })

  return {
    loading,
    order,
    error,
    loadOrder,
    debouncedLoadOrder,
    retryLoadOrder,
    debouncedRetryLoadOrder,
    cancelOrder,
    fulfillmentDownloading,
    handleDownloadFulfillment,
    ...helpers,
  }
}
