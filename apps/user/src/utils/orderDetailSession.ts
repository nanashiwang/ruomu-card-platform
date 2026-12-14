import { ref, watch } from 'vue'

export interface OrderDetailControllerDeps<TOrder = any> {
  getOrderNo: () => string
  getToken: () => string
  ensureGuestOrderSync: (options?: { force?: boolean }) => Promise<unknown>
  fetchDetail: (orderNo: string, token: string) => Promise<TOrder>
  onMissingOrderNo: () => void
  getFallbackErrorMessage?: () => string
  onInvalidatePendingDebounce?: () => void
}

/**
 * 订单详情加载控制器：
 * - 切换订单号或切换登录 token 时立即清空旧详情与旧错误，防止旧单内容或发票表单残留；
 * - 仅当最后一个请求序号、当前路由订单号与调用时 token 三者均相符时，才写回 order / error / loading。
 */
export const createOrderDetailController = <TOrder = any>(deps: OrderDetailControllerDeps<TOrder>) => {
  const loading = ref(true)
  const order = ref<TOrder | null>(null)
  const error = ref('')

  let disposed = false
  let latestRequestId = 0

  const currentOrderNo = () => String(deps.getOrderNo() || '').trim()
  const currentToken = () => String(deps.getToken() || '').trim()

  const loadOrder = async (options?: { forceSync?: boolean }) => {
    if (disposed) return
    const orderNo = currentOrderNo()
    if (!orderNo) {
      latestRequestId += 1
      order.value = null
      error.value = ''
      loading.value = false
      deps.onMissingOrderNo()
      return
    }

    const requestId = ++latestRequestId
    const tokenAtStart = currentToken()
    order.value = null
    error.value = ''

    if (!tokenAtStart) {
      loading.value = false
      return
    }

    loading.value = true

    const isLatestValid = () =>
      !disposed &&
      requestId === latestRequestId &&
      currentOrderNo() === orderNo &&
      currentToken() === tokenAtStart

    await deps.ensureGuestOrderSync(options?.forceSync ? { force: true } : undefined)
    if (!isLatestValid()) return

    try {
      const detail = await deps.fetchDetail(orderNo, tokenAtStart)
      if (!isLatestValid()) return
      order.value = (detail ?? null) as any
      error.value = ''
    } catch (err) {
      if (!isLatestValid()) return
      order.value = null
      error.value =
        err instanceof Error && err.message.trim() !== ''
          ? err.message
          : (deps.getFallbackErrorMessage?.() ?? 'order_not_found')
    } finally {
      if (isLatestValid()) {
        loading.value = false
      }
    }
  }

  watch(
    () => currentOrderNo(),
    (nextOrderNo, prevOrderNo) => {
      if (disposed || nextOrderNo === prevOrderNo) return
      deps.onInvalidatePendingDebounce?.()
      latestRequestId += 1
      order.value = null
      error.value = ''
      if (nextOrderNo) {
        void loadOrder()
      } else {
        loading.value = false
      }
    },
  )

  watch(
    () => currentToken(),
    (nextToken, prevToken) => {
      if (disposed || nextToken === prevToken) return
      deps.onInvalidatePendingDebounce?.()
      latestRequestId += 1
      order.value = null
      error.value = ''
      if (nextToken) {
        void loadOrder()
      } else {
        loading.value = false
      }
    },
  )

  const dispose = () => {
    disposed = true
    latestRequestId += 1
    deps.onInvalidatePendingDebounce?.()
  }

  return {
    loading,
    order,
    error,
    loadOrder,
    retryLoadOrder: () => loadOrder({ forceSync: true }),
    dispose,
  }
}
