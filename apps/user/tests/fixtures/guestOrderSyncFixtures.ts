/**
 * 与后端 apps/api/internal/dto/order.go (81bb2ff) 严格对齐的测试夹具与本地合成后端状态机。
 * 同时供 node:test 单测与 Playwright 双模板浏览器测试复用。
 */

export interface SyntheticOrderChildFixture {
  order_no: string
  status: string
  currency: string
  total_amount: string
  refunded_amount: string
  paid_at: string | null
  canceled_at?: string | null
  created_at: string
}

export interface SyntheticOrderFixture {
  id: number
  order_no: string
  user_id: number
  guest_email: string
  guest_password: string
  status: string
  currency: string
  original_amount: string
  discount_amount: string
  member_discount_amount: string
  promotion_discount_amount: string
  wholesale_discount_amount: string
  total_amount: string
  wallet_paid_amount: string
  online_paid_amount: string
  refunded_amount: string
  paid_at: string | null
  expires_at: string | null
  canceled_at: string | null
  created_at: string
  items: Array<{
    id: number
    title: Record<string, string>
    sku_snapshot: Record<string, any>
    quantity: number
    fulfillment_type: string
    original_unit_price: string
    original_total_price: string
    coupon_discount_amount: string
    promotion_discount_amount: string
    member_discount_amount: string
    wholesale_discount_amount: string
    total_price: string
  }>
  fulfillment?: {
    type: string
    status: string
    payload: string
    payload_line_count: number
  } | null
  children?: SyntheticOrderChildFixture[]
}

export const buildSyntheticOrderFixture = (
  overrides: Partial<SyntheticOrderFixture> & { order_no: string },
): SyntheticOrderFixture => {
  const status = overrides.status ?? 'completed'
  const isUnpaid = status === 'pending_payment' || status === 'canceled' || status === 'expired'
  const paidAt = overrides.paid_at !== undefined ? overrides.paid_at : isUnpaid ? null : '2026-12-15T00:10:00Z'
  return {
    id: overrides.id ?? 101,
    order_no: overrides.order_no,
    user_id: overrides.user_id ?? 0,
    guest_email: overrides.guest_email ?? '',
    guest_password: overrides.guest_password ?? '',
    status,
    currency: overrides.currency ?? 'CNY',
    original_amount: overrides.original_amount ?? '88.00',
    discount_amount: overrides.discount_amount ?? '0.00',
    member_discount_amount: overrides.member_discount_amount ?? '0.00',
    promotion_discount_amount: overrides.promotion_discount_amount ?? '0.00',
    wholesale_discount_amount: overrides.wholesale_discount_amount ?? '0.00',
    total_amount: overrides.total_amount ?? '88.00',
    wallet_paid_amount: overrides.wallet_paid_amount ?? '0.00',
    online_paid_amount: overrides.online_paid_amount ?? (paidAt ? (overrides.total_amount ?? '88.00') : '0.00'),
    refunded_amount: overrides.refunded_amount ?? '0.00',
    paid_at: paidAt,
    expires_at: overrides.expires_at ?? null,
    canceled_at: overrides.canceled_at ?? null,
    created_at: overrides.created_at ?? '2026-12-15T00:05:00Z',
    items: overrides.items ?? [
      {
        id: 501,
        title: {
          'zh-CN': '云端专业订阅月卡',
          'zh-TW': '雲端專業訂閱月卡',
          'en-US': 'Cloud Pro Monthly Pass',
        },
        sku_snapshot: {},
        quantity: 1,
        fulfillment_type: 'auto',
        original_unit_price: overrides.total_amount ?? '88.00',
        original_total_price: overrides.total_amount ?? '88.00',
        coupon_discount_amount: '0.00',
        promotion_discount_amount: '0.00',
        member_discount_amount: '0.00',
        wholesale_discount_amount: '0.00',
        total_price: overrides.total_amount ?? '88.00',
      },
    ],
    fulfillment:
      overrides.fulfillment !== undefined
        ? overrides.fulfillment
        : paidAt
          ? {
              type: 'auto',
              status: 'delivered',
              payload: `CARD-${overrides.order_no}-DEMO`,
              payload_line_count: 1,
            }
          : null,
    children: overrides.children,
  }
}

/** 模拟后端 dto.NewOrderSummary：包含 paid_at 与 refunded_amount，不含 instructions / guest_email。 */
export const toOrderSummaryDto = (order: SyntheticOrderFixture) => ({
  order_no: order.order_no,
  status: order.status,
  currency: order.currency,
  discount_amount: order.discount_amount,
  member_discount_amount: order.member_discount_amount,
  promotion_discount_amount: order.promotion_discount_amount,
  wholesale_discount_amount: order.wholesale_discount_amount,
  total_amount: order.total_amount,
  refunded_amount: order.refunded_amount,
  paid_at: order.paid_at,
  created_at: order.created_at,
  items: order.items,
  ...(order.children
    ? {
        children: order.children.map((child) => ({
          order_no: child.order_no,
          status: child.status,
          currency: child.currency,
          discount_amount: '0.00',
          member_discount_amount: '0.00',
          promotion_discount_amount: '0.00',
          wholesale_discount_amount: '0.00',
          total_amount: child.total_amount,
          refunded_amount: child.refunded_amount,
          paid_at: child.paid_at,
          created_at: child.created_at,
        })),
      }
    : {}),
})

/** 模拟后端 dto.NewOrderDetail。 */
export const toOrderDetailDto = (order: SyntheticOrderFixture) => ({
  order_no: order.order_no,
  ...(order.guest_email ? { guest_email: order.guest_email } : {}),
  status: order.status,
  currency: order.currency,
  original_amount: order.original_amount,
  discount_amount: order.discount_amount,
  member_discount_amount: order.member_discount_amount,
  promotion_discount_amount: order.promotion_discount_amount,
  wholesale_discount_amount: order.wholesale_discount_amount,
  total_amount: order.total_amount,
  wallet_paid_amount: order.wallet_paid_amount,
  online_paid_amount: order.online_paid_amount,
  refunded_amount: order.refunded_amount,
  expires_at: order.expires_at,
  paid_at: order.paid_at,
  canceled_at: order.canceled_at,
  created_at: order.created_at,
  items: order.items,
  ...(order.fulfillment ? { fulfillment: order.fulfillment } : {}),
  ...(order.children ? { children: order.children } : {}),
})

export interface SyntheticAccountFixture {
  id: number
  token: string
  email: string
  nickname: string
  email_verified_at: string | null
  /** 是否有归属本账号与当前邮箱的验证码核验记录 */
  has_verified_receipt: boolean
  placeholder_email?: boolean
}

const CLAIMABLE_PAID_STATUSES = new Set([
  'paid',
  'fulfilling',
  'partially_delivered',
  'delivered',
  'completed',
  'partially_refunded',
  'refunded',
])

const normEmail = (v: string) => String(v || '').trim().toLowerCase()

/**
 * 严格对齐后端 81bb2ff 的内存订单+游客关联+原凭据回查状态机：
 * - ClaimPaidGuestOrdersByEmailScoped 仅把已付款游客根单 user_id 从 0 改为账号 ID，保留原 guest_email / guest_password；
 * - guestOrderQuery 按 (guest_email, guest_password) 查询，关联后原游客 GET /guest/orders 与 GET /guest/orders/:order_no 仍可回查。
 */
export const createSyntheticOrderBackend = (init: {
  accounts: SyntheticAccountFixture[]
  orders: SyntheticOrderFixture[]
}) => {
  const accountsByToken = new Map<string, SyntheticAccountFixture>()
  for (const acc of init.accounts) {
    accountsByToken.set(acc.token, { ...acc })
  }
  const orders = init.orders.map((o) => ({ ...o }))

  const claimForAccount = (acc: SyntheticAccountFixture, orderPassword: string): number => {
    if (acc.placeholder_email || !normEmail(acc.email)) return 0
    const email = normEmail(acc.email)
    const password = String(orderPassword || '').trim()
    const verified = acc.has_verified_receipt && Boolean(acc.email_verified_at)
    if (!verified && !password) return 0

    let linked = 0
    for (const order of orders) {
      if (
        order.user_id === 0 &&
        order.paid_at !== null &&
        order.canceled_at === null &&
        CLAIMABLE_PAID_STATUSES.has(order.status) &&
        normEmail(order.guest_email) === email &&
        (verified || (order.guest_password !== '' && order.guest_password === password))
      ) {
        order.user_id = acc.id
        linked += 1
      }
    }
    return linked
  }

  return {
    orders,
    getAccountByToken: (token: string) => accountsByToken.get(token) || null,
    findAccountByEmail: (email: string) => {
      const target = normEmail(email)
      if (!target) return null
      for (const acc of accountsByToken.values()) {
        if (normEmail(acc.email) === target) return acc
      }
      return null
    },
    rotateAccountToken: (oldToken: string, newToken: string) => {
      const existing = accountsByToken.get(oldToken)
      if (!existing) return null
      accountsByToken.delete(oldToken)
      const rotated = { ...existing, token: newToken }
      accountsByToken.set(newToken, rotated)
      return rotated
    },
    rebindAccountEmail: (token: string, newEmail: string) => {
      const existing = accountsByToken.get(token)
      if (!existing) return null
      existing.email = String(newEmail || '').trim()
      existing.email_verified_at = '2026-12-15T01:30:00Z'
      existing.has_verified_receipt = true
      existing.placeholder_email = false
      return { ...existing }
    },
    registerAccount: (email: string, token = `tok-reg-${Date.now()}`) => {
      const cleanEmail = String(email || '').trim()
      const created: SyntheticAccountFixture = {
        id: 900 + accountsByToken.size + 1,
        token,
        email: cleanEmail,
        nickname: cleanEmail.split('@')[0] || 'NewBuyer',
        email_verified_at: '2026-12-15T01:40:00Z',
        has_verified_receipt: true,
        placeholder_email: false,
      }
      accountsByToken.set(token, created)
      return { ...created }
    },
    syncGuest: (token: string, body: { order_password?: string }) => {
      const acc = accountsByToken.get(token)
      if (!acc) return { status: 401, body: { status_code: 401, msg: 'unauthorized', data: null } }
      if (acc.placeholder_email || normEmail(acc.email).endsWith('@telegram.local')) {
        return {
          status: 200,
          body: {
            status_code: 0,
            msg: 'ok',
            data: { email_verified: false, placeholder_email: true, linked_count: 0 },
          },
        }
      }
      const verified = acc.has_verified_receipt && Boolean(acc.email_verified_at)
      const linkedCount = claimForAccount(acc, body?.order_password || '')
      return {
        status: 200,
        body: {
          status_code: 0,
          msg: 'ok',
          data: {
            email_verified: verified,
            placeholder_email: false,
            linked_count: linkedCount,
          },
        },
      }
    },
    listUserOrders: (token: string, query?: { status?: string; order_no?: string; page?: number; page_size?: number }) => {
      const acc = accountsByToken.get(token)
      if (!acc) return { status: 401, body: { status_code: 401, msg: 'unauthorized', data: null } }
      if (acc.has_verified_receipt && acc.email_verified_at) {
        claimForAccount(acc, '')
      }
      const filtered = orders.filter((o) => {
        if (o.user_id !== acc.id) return false
        if (query?.status && o.status !== query.status) return false
        if (query?.order_no && !o.order_no.includes(query.order_no)) return false
        return true
      })
      const page = Math.max(1, Number(query?.page || 1))
      const pageSize = Math.max(1, Number(query?.page_size || 20))
      const slice = filtered.slice((page - 1) * pageSize, page * pageSize)
      return {
        status: 200,
        body: {
          status_code: 0,
          msg: 'ok',
          data: slice.map(toOrderSummaryDto),
          pagination: {
            page,
            page_size: pageSize,
            total: filtered.length,
            total_page: Math.max(1, Math.ceil(filtered.length / pageSize)),
          },
        },
      }
    },
    getUserOrderDetail: (token: string, orderNo: string) => {
      const acc = accountsByToken.get(token)
      if (!acc) return { status: 401, body: { status_code: 401, msg: 'unauthorized', data: null } }
      if (acc.has_verified_receipt && acc.email_verified_at) {
        claimForAccount(acc, '')
      }
      const found = orders.find((o) => o.user_id === acc.id && o.order_no === orderNo)
      if (!found) return { status: 404, body: { status_code: 404, msg: 'order_not_found', data: null } }
      return { status: 200, body: { status_code: 0, msg: 'ok', data: toOrderDetailDto(found) } }
    },
    /** 原游客 GET /api/v1/guest/orders?email=...&order_password=... 契约（关联后原凭据仍可回查） */
    listGuestOrdersGet: (query: { email?: string; order_password?: string; order_no?: string }) => {
      const email = normEmail(query.email || '')
      const password = String(query.order_password || '').trim()
      if (!email || !password) {
        return { status: 400, body: { status_code: 400, msg: 'guest_credentials_required', data: null } }
      }
      const matched = orders.filter(
        (o) =>
          o.guest_email !== '' &&
          o.guest_password !== '' &&
          normEmail(o.guest_email) === email &&
          o.guest_password === password &&
          (!query.order_no || o.order_no === query.order_no.trim()),
      )
      return {
        status: 200,
        body: {
          status_code: 0,
          msg: 'ok',
          data: matched.map(toOrderSummaryDto),
          pagination: {
            page: 1,
            page_size: 20,
            total: matched.length,
            total_page: 1,
          },
        },
      }
    },
    /** 原游客 GET /api/v1/guest/orders/:order_no?email=...&order_password=... 契约（关联后原凭据仍可回查） */
    getGuestOrderDetailGet: (orderNo: string, query: { email?: string; order_password?: string }) => {
      const email = normEmail(query.email || '')
      const password = String(query.order_password || '').trim()
      if (!email || !password) {
        return { status: 400, body: { status_code: 400, msg: 'guest_credentials_required', data: null } }
      }
      const found = orders.find(
        (o) =>
          o.order_no === orderNo &&
          o.guest_email !== '' &&
          o.guest_password !== '' &&
          normEmail(o.guest_email) === email &&
          o.guest_password === password,
      )
      if (!found) {
        return { status: 404, body: { status_code: 404, msg: 'guest_order_not_found', data: null } }
      }
      return { status: 200, body: { status_code: 0, msg: 'ok', data: toOrderDetailDto(found) } }
    },
  }
}
