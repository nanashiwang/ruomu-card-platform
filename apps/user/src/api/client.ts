import i18n from '../i18n'
import {
    evaluateUserApiPostResponse,
    evaluateUserApiPreRequest,
    isPublicOrAuthUserApiPath,
    redactSensitiveLog,
} from '../utils/guestOrderSync'

export const t = (key: string, params?: Record<string, any>) =>
    (params ? i18n.global.t(key, params) : i18n.global.t(key)) as string

export interface ApiResponse<T = any> {
    status_code: number
    msg: string
    data: T
    pagination?: {
        page: number
        page_size: number
        total: number
        total_page: number
    }
}

export interface ClientAuthSessionGuard {
    getPiniaToken: () => string
    getPiniaUser: () => unknown
    evictInMemorySession: () => void
    clearUnauthorizedSession: (failedToken: string) => void
}

let activeAuthSessionGuard: ClientAuthSessionGuard | null = null

export const configureClientAuthSessionGuard = (guard: ClientAuthSessionGuard | null) => {
    activeAuthSessionGuard = guard
}

const readStorageItem = (key: string): string | null => {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

export const hasConsistentAuthenticatedSession = (): boolean => {
    const guard = activeAuthSessionGuard
    const decision = evaluateUserApiPreRequest({
        injectAuth: true,
        path: '/products',
        piniaToken: guard ? guard.getPiniaToken() : undefined,
        piniaUser: guard ? guard.getPiniaUser() : undefined,
        storageToken: readStorageItem('user_token'),
        storageProfile: readStorageItem('user_profile'),
        hasPiniaGuard: Boolean(guard),
    })
    if (decision.evictInMemory) {
        guard?.evictInMemorySession()
    }
    return decision.allow && decision.requestToken !== ''
}

const API_BASE_URL = (import.meta as any).env?.VITE_API_BASE_URL || ''
const API_PREFIX = '/api/v1'

export interface RequestOptions {
    params?: Record<string, any>
    headers?: Record<string, string>
    blob?: boolean
    silentBusinessError?: boolean
    silentError?: boolean
    authToken?: string
    [key: string]: any
}

function createBlockedSessionError(): Error & { staleSession: boolean; silentBusinessError: boolean } {
    const err = new Error(t('common.api.unauthorized')) as Error & {
        staleSession: boolean
        silentBusinessError: boolean
    }
    err.staleSession = true
    err.silentBusinessError = true
    return err
}

function buildUrl(base: string, path: string, params?: Record<string, any>): string {
    const url = `${base}${path}`
    if (!params) return url
    const searchParams = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            searchParams.append(key, String(value))
        }
    }
    const qs = searchParams.toString()
    return qs ? `${url}?${qs}` : url
}

function getLocale(): string {
    return (i18n.global.locale as any).value || i18n.global.locale || ''
}

function getHttpErrorMessage(status: number): string {
    switch (status) {
        case 401: return t('common.api.unauthorized')
        case 403: return t('common.api.forbidden')
        case 500: return t('common.api.serverError')
        case 502: return t('common.api.badGateway')
        case 503: return t('common.api.serviceUnavailable')
        case 404: return t('common.api.notFound')
        default: return t('common.api.requestFailedStatus', { status })
    }
}

function createClient(injectAuth: boolean) {
    const baseURL = `${API_BASE_URL}${API_PREFIX}`
    const timeout = 10000

    async function request(method: string, path: string, bodyOrOptions?: any, options?: RequestOptions): Promise<{ data: any }> {
        let body: any = undefined
        let opts: RequestOptions = {}

        if (method === 'GET' || method === 'DELETE') {
            opts = bodyOrOptions || {}
        } else {
            body = bodyOrOptions
            opts = options || {}
        }

        const url = buildUrl(baseURL, path, opts.params)
        const headers: Record<string, string> = { ...opts.headers }

        const locale = getLocale()
        if (locale) {
            headers['X-Lang'] = locale
        }

        const isPublicOrAuthPath = isPublicOrAuthUserApiPath(path)
        let requestToken = ''
        if (injectAuth && !isPublicOrAuthPath) {
            const guard = activeAuthSessionGuard
            const pre = evaluateUserApiPreRequest({
                injectAuth,
                path,
                explicitToken: typeof opts.authToken === 'string' ? opts.authToken : undefined,
                piniaToken: guard ? guard.getPiniaToken() : undefined,
                piniaUser: guard ? guard.getPiniaUser() : undefined,
                storageToken: readStorageItem('user_token'),
                storageProfile: readStorageItem('user_profile'),
                hasPiniaGuard: Boolean(guard),
            })
            if (pre.evictInMemory) {
                guard?.evictInMemorySession()
            }
            if (!pre.allow) {
                return Promise.reject(createBlockedSessionError())
            }
            requestToken = pre.requestToken
            if (requestToken) {
                headers['Authorization'] = `Bearer ${requestToken}`
            }
        }

        const evaluatePostBoundary = (isUnauthorized: boolean) => {
            if (!injectAuth || isPublicOrAuthPath) {
                return { accept: true, clearUnauthorizedSession: false, evictInMemory: false }
            }
            const guard = activeAuthSessionGuard
            const post = evaluateUserApiPostResponse({
                injectAuth,
                path,
                requestToken,
                isUnauthorized,
                piniaToken: guard ? guard.getPiniaToken() : undefined,
                piniaUser: guard ? guard.getPiniaUser() : undefined,
                storageToken: readStorageItem('user_token'),
                storageProfile: readStorageItem('user_profile'),
                hasPiniaGuard: Boolean(guard),
            })
            if (post.clearUnauthorizedSession) {
                if (guard) {
                    guard.clearUnauthorizedSession(requestToken)
                } else {
                    try {
                        localStorage.removeItem('user_token')
                        localStorage.removeItem('user_profile')
                    } catch {
                        // ignore
                    }
                    if (typeof window !== 'undefined') {
                        window.location.href = '/auth/login'
                    }
                }
            } else if (post.evictInMemory) {
                guard?.evictInMemorySession()
            }
            return post
        }

        if (body !== undefined && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json'
        }

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeout)

        let response: Response
        try {
            response = await fetch(url, {
                method,
                headers,
                body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
                signal: controller.signal,
            })
        } catch (err: any) {
            if (injectAuth && !isPublicOrAuthPath && !evaluatePostBoundary(false).accept) {
                return Promise.reject(createBlockedSessionError())
            }
            if (err.name === 'AbortError') {
                const message = t('common.api.networkError')
                if (!opts.silentError) console.error('Request Timeout:', redactSensitiveLog(message))
                return Promise.reject(new Error(message))
            }
            const message = t('common.api.networkError')
            if (!opts.silentError) console.error('Network Error:', redactSensitiveLog(message))
            return Promise.reject(new Error(message))
        } finally {
            clearTimeout(timer)
        }

        // Blob response
        if (opts.blob) {
            if (!response.ok) {
                if (response.status === 401) {
                    const post = evaluatePostBoundary(true)
                    const message = getHttpErrorMessage(401)
                    if (!opts.silentError && (isPublicOrAuthPath || post.clearUnauthorizedSession)) {
                        console.error('HTTP Error:', redactSensitiveLog(message))
                    }
                    return Promise.reject(post.clearUnauthorizedSession || isPublicOrAuthPath ? new Error(message) : createBlockedSessionError())
                }
                if (!evaluatePostBoundary(false).accept) {
                    return Promise.reject(createBlockedSessionError())
                }
                const message = getHttpErrorMessage(response.status)
                if (!opts.silentError) console.error('HTTP Error:', redactSensitiveLog(message))
                return Promise.reject(new Error(message))
            }
            const blob = await response.blob()
            if (!evaluatePostBoundary(false).accept) {
                return Promise.reject(createBlockedSessionError())
            }
            return { data: blob }
        }

        // Parse JSON
        let data: ApiResponse
        try {
            data = await response.json()
        } catch {
            if (!response.ok) {
                const status = response.status
                const message = getHttpErrorMessage(status)
                if (status === 401) {
                    const post = evaluatePostBoundary(true)
                    if (!opts.silentError && (isPublicOrAuthPath || post.clearUnauthorizedSession)) {
                        console.error('HTTP Error:', redactSensitiveLog(message))
                    }
                    return Promise.reject(post.clearUnauthorizedSession || isPublicOrAuthPath ? new Error(message) : createBlockedSessionError())
                }
                if (!evaluatePostBoundary(false).accept) {
                    return Promise.reject(createBlockedSessionError())
                }
                if (!opts.silentError) console.error('HTTP Error:', redactSensitiveLog(message))
                return Promise.reject(new Error(message))
            }
            if (!evaluatePostBoundary(false).accept) {
                return Promise.reject(createBlockedSessionError())
            }
            if (!opts.silentError) console.error('API Error: No response data')
            return Promise.reject(new Error(t('common.api.responseMissing')))
        }

        // HTTP error with JSON body
        if (!response.ok) {
            const status = response.status
            const message = data?.msg || getHttpErrorMessage(status)
            if (status === 401) {
                const post = evaluatePostBoundary(true)
                if (!opts.silentError && (isPublicOrAuthPath || post.clearUnauthorizedSession)) {
                    console.error('HTTP Error:', redactSensitiveLog(message))
                }
                return Promise.reject(post.clearUnauthorizedSession || isPublicOrAuthPath ? new Error(message) : createBlockedSessionError())
            }
            if (!evaluatePostBoundary(false).accept) {
                return Promise.reject(createBlockedSessionError())
            }
            if (!opts.silentError) console.error('HTTP Error:', redactSensitiveLog(message))
            return Promise.reject(new Error(message))
        }

        // Business error check
        if (typeof data.status_code !== 'undefined' && data.status_code !== 0) {
            if (data.status_code === 401) {
                const post = evaluatePostBoundary(true)
                return Promise.reject(
                    post.clearUnauthorizedSession || isPublicOrAuthPath
                        ? new Error(t('common.api.unauthorized'))
                        : createBlockedSessionError(),
                )
            }
            if (!evaluatePostBoundary(false).accept) {
                return Promise.reject(createBlockedSessionError())
            }
            const fallbackMessage = t('common.api.requestFailed')
            const errorMessage = data.msg || fallbackMessage
            const silentBusinessError = Boolean(opts.silentBusinessError || opts.silentError)
            if (!silentBusinessError) {
                console.error('API Error:', redactSensitiveLog(errorMessage))
            }
            const businessError = new Error(errorMessage) as Error & { silentBusinessError?: boolean }
            businessError.silentBusinessError = silentBusinessError
            return Promise.reject(businessError)
        }

        if (!evaluatePostBoundary(false).accept) {
            return Promise.reject(createBlockedSessionError())
        }

        return { data }
    }

    return {
        get: (path: string, options?: RequestOptions) => request('GET', path, options),
        post: (path: string, body?: any, options?: RequestOptions) => request('POST', path, body, options),
        put: (path: string, body?: any, options?: RequestOptions) => request('PUT', path, body, options),
        patch: (path: string, body?: any, options?: RequestOptions) => request('PATCH', path, body, options),
        delete: (path: string, options?: RequestOptions) => request('DELETE', path, options),
    }
}

const api = createClient(false)
const userApi = createClient(true)

export { api, userApi }
export default api
