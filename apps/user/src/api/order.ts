import { userApi, type RequestOptions } from './client'
import type { CreatePaymentPayload } from './types'

export const userOrderAPI = {
    preview: (data: any) => userApi.post('/orders/preview', data),
    getPaymentChannels: (data: any) => userApi.post('/order/payment-channels', data),
    create: (data: any) => userApi.post('/orders', data),
    createAndPay: (data: any) => userApi.post('/orders/create-and-pay', data),
    list: (params?: any, options?: RequestOptions) => userApi.get('/orders', { ...(options || {}), params }),
    stats: (params?: any, options?: RequestOptions) => userApi.get('/orders/stats', { ...(options || {}), params }),
    detail: (orderNo: string, options?: RequestOptions) => userApi.get(`/orders/${encodeURIComponent(orderNo)}`, options),
    submitPostPaymentInfo: (orderNo: string, itemId: number, data: { contact_email: string; current_plan: string; order_note: string }) =>
        userApi.put(`/orders/${encodeURIComponent(orderNo)}/items/${itemId}/post-payment-info`, data),
    cancel: (orderNo: string, options?: RequestOptions) => userApi.post(`/orders/${encodeURIComponent(orderNo)}/cancel`, undefined, options),
    downloadFulfillment: (orderNo: string, options?: RequestOptions) =>
        userApi.get(`/orders/${encodeURIComponent(orderNo)}/fulfillment/download`, { ...(options || {}), blob: true }),
    // 关联同邮箱游客订单：请求体只允许 {} 或 { order_password }，不携带邮箱，且必须显式绑定会话 token
    syncGuest: (data: { order_password?: string } | undefined, authToken: string) => {
        const boundToken = typeof authToken === 'string' ? authToken.trim() : ''
        if (!boundToken) {
            return Promise.reject(new Error('missing_sync_auth_token'))
        }
        const body =
            typeof data?.order_password === 'string' && data.order_password !== ''
                ? { order_password: data.order_password }
                : {}
        return userApi.post('/orders/sync-guest', body, {
            silentBusinessError: true,
            silentError: true,
            authToken: boundToken,
        })
    },
}

export const guestOrderAPI = {
    preview: (data: any) => userApi.post('/guest/orders/preview', data),
    create: (data: any) => userApi.post('/guest/orders', data),
    createAndPay: (data: any) => userApi.post('/guest/orders/create-and-pay', data),
    list: (params: any) => userApi.get('/guest/orders', { params }),
    detail: (orderNo: string, params: any, options?: RequestOptions) =>
        userApi.get(`/guest/orders/${encodeURIComponent(orderNo)}`, { ...(options || {}), params }),
    submitPostPaymentInfo: (orderNo: string, itemId: number, data: { email: string; order_password: string; contact_email: string; current_plan: string; order_note: string }) =>
        userApi.put(`/guest/orders/${encodeURIComponent(orderNo)}/items/${itemId}/post-payment-info`, data),
    downloadFulfillment: (orderNo: string, params: any) => userApi.get(`/guest/orders/${encodeURIComponent(orderNo)}/fulfillment/download`, { params, blob: true }),
    createPayment: (data: any) => userApi.post('/guest/payments', data),
    capturePayment: (id: number, data: any) => userApi.post(`/guest/payments/${id}/capture`, data),
    latestPayment: (params: any) => userApi.get('/guest/payments/latest', { params, silentBusinessError: true }),
}

export const paymentAPI = {
    create: (data: CreatePaymentPayload) => userApi.post('/payments', data),
    capture: (id: number) => userApi.post(`/payments/${id}/capture`),
    latest: (params: any) => userApi.get('/payments/latest', { params, silentBusinessError: true }),
}
