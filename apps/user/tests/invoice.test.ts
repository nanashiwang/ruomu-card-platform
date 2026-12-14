import test from 'node:test'
import assert from 'node:assert/strict'
import { invoiceIneligibleReason } from '../src/utils/invoice.ts'
import { buildSyntheticOrderFixture, toOrderDetailDto, toOrderSummaryDto } from './fixtures/guestOrderSyncFixtures.ts'

test('paid parent orders with paid_at and zero refunded_amount are eligible in both OrderSummary and OrderDetail', () => {
  const paidStatuses = ['paid', 'fulfilling', 'partially_delivered', 'delivered', 'completed']
  for (const status of paidStatuses) {
    const fixture = buildSyntheticOrderFixture({
      order_no: `ORD-${status}`,
      status,
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '0.00',
      total_amount: '99.00',
    })
    assert.equal(invoiceIneligibleReason(toOrderSummaryDto(fixture)), null, `summary status=${status}`)
    assert.equal(invoiceIneligibleReason(toOrderDetailDto(fixture)), null, `detail status=${status}`)
  }
})

test('orders missing paid_at are blocked from requesting invoices even if status looks paid', () => {
  for (const missingPaidAt of [undefined, null, '', '   ']) {
    assert.equal(
      invoiceIneligibleReason({
        status: 'paid',
        paid_at: missingPaidAt,
        refunded_amount: '0.00',
        total_amount: '99.00',
      }),
      'invoice.ineligibleUnpaid',
    )
    assert.equal(
      invoiceIneligibleReason({
        status: 'completed',
        paid_at: missingPaidAt,
        refunded_amount: '0.00',
        total_amount: '99.00',
      }),
      'invoice.ineligibleUnpaid',
    )
  }
  assert.equal(
    invoiceIneligibleReason({ status: 'pending_payment', paid_at: null, total_amount: '99.00' }),
    'invoice.ineligibleUnpaid',
  )
})

test('parent and child cancellations or refunds block invoice application', () => {
  // Parent canceled (status or canceled_at)
  assert.equal(
    invoiceIneligibleReason({
      status: 'canceled',
      paid_at: '2026-12-15T00:00:00Z',
      total_amount: '99.00',
    }),
    'invoice.ineligibleCanceled',
  )
  assert.equal(
    invoiceIneligibleReason({
      status: 'paid',
      paid_at: '2026-12-15T00:00:00Z',
      canceled_at: '2026-12-15T00:05:00Z',
      total_amount: '99.00',
    }),
    'invoice.ineligibleCanceled',
  )

  // Child canceled (status or canceled_at)
  assert.equal(
    invoiceIneligibleReason({
      status: 'delivered',
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '0.00',
      total_amount: '99.00',
      children: [{ status: 'canceled', refunded_amount: '0.00' }],
    }),
    'invoice.ineligibleCanceled',
  )
  assert.equal(
    invoiceIneligibleReason({
      status: 'delivered',
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '0.00',
      total_amount: '99.00',
      children: [{ status: 'paid', canceled_at: '2026-12-15T00:06:00Z', refunded_amount: '0.00' }],
    }),
    'invoice.ineligibleCanceled',
  )

  // Parent refunded (status or non-zero refunded_amount)
  assert.equal(
    invoiceIneligibleReason({ status: 'refunded', paid_at: '2026-12-15T00:00:00Z', total_amount: '99.00' }),
    'invoice.ineligibleRefunded',
  )
  assert.equal(
    invoiceIneligibleReason({ status: 'partially_refunded', paid_at: '2026-12-15T00:00:00Z', total_amount: '99.00' }),
    'invoice.ineligibleRefunded',
  )
  assert.equal(
    invoiceIneligibleReason({
      status: 'completed',
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '10.00',
      total_amount: '99.00',
    }),
    'invoice.ineligibleRefunded',
  )

  // Child refunded (status or non-zero refunded_amount before parent status sync)
  assert.equal(
    invoiceIneligibleReason({
      status: 'delivered',
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '0.00',
      total_amount: '99.00',
      children: [{ status: 'partially_refunded', refunded_amount: '0.00' }],
    }),
    'invoice.ineligibleRefunded',
  )
  assert.equal(
    invoiceIneligibleReason({
      status: 'delivered',
      paid_at: '2026-12-15T00:00:00Z',
      refunded_amount: '0.00',
      total_amount: '99.00',
      children: [{ status: 'completed', refunded_amount: '5.00' }],
    }),
    'invoice.ineligibleRefunded',
  )
})

test('expired, child and zero-amount orders return specific ineligible reasons', () => {
  assert.equal(
    invoiceIneligibleReason({ status: 'expired', paid_at: null, total_amount: '99.00' }),
    'invoice.ineligibleExpired',
  )
  assert.equal(
    invoiceIneligibleReason({ status: 'paid', paid_at: '2026-12-15T00:00:00Z', total_amount: '0.00' }),
    'invoice.ineligibleAmount',
  )
  assert.equal(
    invoiceIneligibleReason({ parent_id: 42, status: 'paid', paid_at: '2026-12-15T00:00:00Z', total_amount: '99.00' }),
    'invoice.ineligibleChild',
  )
})
