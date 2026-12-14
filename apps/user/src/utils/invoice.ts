export interface InvoiceOrderChild {
  status?: string
  refunded_amount?: string | number | null
  canceled_at?: string | null
}

export interface InvoiceOrder {
  parent_id?: number | null
  status: string
  paid_at?: string | null
  canceled_at?: string | null
  refunded_amount?: string | number | null
  total_amount: string | number
  children?: InvoiceOrderChild[] | null
}

const PAID_INVOICE_ORDER_STATUSES = ['paid', 'fulfilling', 'partially_delivered', 'delivered', 'completed']

const hasTimestamp = (value: string | null | undefined): boolean =>
  typeof value === 'string' && value.trim() !== ''

const hasNonZeroRefund = (value: string | number | null | undefined): boolean => {
  if (value === null || value === undefined) return false
  const text = String(value).trim()
  if (text === '') return false
  const parsed = Number(text)
  return !Number.isFinite(parsed) || parsed !== 0
}

const isCanceledOrder = (order: { status?: string; canceled_at?: string | null }): boolean =>
  order.status === 'canceled' || hasTimestamp(order.canceled_at)

const isRefundedOrder = (order: { status?: string; refunded_amount?: string | number | null }): boolean =>
  ['refunded', 'partially_refunded'].includes(String(order.status || '')) || hasNonZeroRefund(order.refunded_amount)

// Display eligibility only; the API rechecks ownership and child-order refunds.
// Both GET /api/v1/orders (OrderSummary) and GET /api/v1/orders/:order_no (OrderDetail)
// include paid_at and refunded_amount on parent and child orders.
export function invoiceIneligibleReason(order: InvoiceOrder): string | null {
  if (order.parent_id != null) return 'invoice.ineligibleChild'
  const children = Array.isArray(order.children) ? order.children : []
  if (isCanceledOrder(order)) return 'invoice.ineligibleCanceled'
  if (order.status === 'expired') return 'invoice.ineligibleExpired'
  if (isRefundedOrder(order) || children.some((child) => Boolean(child) && isRefundedOrder(child))) {
    return 'invoice.ineligibleRefunded'
  }
  if (children.some((child) => Boolean(child) && isCanceledOrder(child))) {
    return 'invoice.ineligibleCanceled'
  }
  if (order.status === 'pending_payment' || !hasTimestamp(order.paid_at)) {
    return 'invoice.ineligibleUnpaid'
  }
  if (!(Number(order.total_amount) > 0)) return 'invoice.ineligibleAmount'
  if (!PAID_INVOICE_ORDER_STATUSES.includes(order.status)) return 'invoice.eligible'
  return null
}
