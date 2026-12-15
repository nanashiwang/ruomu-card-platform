import test from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, ref } from 'vue'
import {
  buildGuestOrderSyncPayload,
  canApplyForgotSessionEffect,
  captureForgotSessionSnapshot,
  createForgotPasswordController,
  createGuestOrderSyncCoordinator,
  createGuestOrderSyncSession,
  evaluateUserApiPostResponse,
  evaluateUserApiPreRequest,
  guestOrderSyncAccountKey,
  guestOrderSyncNotices,
  isAuthTokenConsistent,
  isForgotEmailAllowedForSession,
  isPublicOrAuthUserApiPath,
  isStoredProfileConsistentWithUser,
  normalizeGuestOrderSyncResult,
  parseStoredGuestOrderAuth,
  redactSensitiveLog,
  resolveAuthSubRouteWithRedirect,
  resolveSafeAuthRedirect,
  resolveTelegramOidcCallbackTarget,
  sanitizeTelegramOidcRedirectToStore,
  shouldClearSessionOnUnauthorized,
  shouldClearSharedAuthStorage,
  type GuestOrderSyncPayload,
} from '../src/utils/guestOrderSync.ts'
import { guestOrderSyncMessages } from '../src/i18n/guestOrderSync.ts'
import { storefrontMessages } from '../src/i18n/storefront.ts'
import { buildSyntheticOrderFixture, createSyntheticOrderBackend } from './fixtures/guestOrderSyncFixtures.ts'

const stored = (email: unknown, order_password: unknown) => JSON.stringify({ email, order_password })
const ok = { email_verified: true, placeholder_email: false, linked_count: 2 }

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('stored guest auth parsing never throws on malformed values', () => {
  assert.equal(parseStoredGuestOrderAuth(null), null)
  assert.equal(parseStoredGuestOrderAuth(''), null)
  assert.equal(parseStoredGuestOrderAuth('{not json'), null)
  assert.equal(parseStoredGuestOrderAuth('[1,2]'), null)
  assert.equal(parseStoredGuestOrderAuth('"text"'), null)
  assert.deepEqual(parseStoredGuestOrderAuth(stored(1, { a: 1 })), { email: '', order_password: '' })
  assert.deepEqual(parseStoredGuestOrderAuth(stored('a@b.com', 'pw')), { email: 'a@b.com', order_password: 'pw' })
})

test('payload carries order_password only for a normalized exact email match and never the email', () => {
  assert.deepEqual(buildGuestOrderSyncPayload(' Buyer@Example.COM ', stored('buyer@example.com  ', 'secret')), {
    order_password: 'secret',
  })
  const payload = buildGuestOrderSyncPayload('buyer@example.com', stored('buyer@example.com', 'secret'))
  assert.deepEqual(Object.keys(payload), ['order_password'])

  assert.deepEqual(buildGuestOrderSyncPayload('other@example.com', stored('buyer@example.com', 'secret')), {})
  assert.deepEqual(buildGuestOrderSyncPayload('buyer@example.com', stored('buyer@example.co', 'secret')), {})
  assert.deepEqual(buildGuestOrderSyncPayload('', stored('', 'secret')), {})
  assert.deepEqual(buildGuestOrderSyncPayload('buyer@example.com', stored('', 'secret')), {})
  assert.deepEqual(buildGuestOrderSyncPayload('buyer@example.com', stored('buyer@example.com', '')), {})
  assert.deepEqual(buildGuestOrderSyncPayload('buyer@example.com', null), {})
  assert.deepEqual(buildGuestOrderSyncPayload('buyer@example.com', '{broken'), {})
  assert.deepEqual(buildGuestOrderSyncPayload(undefined, stored('buyer@example.com', 'secret')), {})
})

test('account key is derived from id or email only', () => {
  assert.equal(guestOrderSyncAccountKey({ id: 7, email: 'A@b.com' }), 'id:7')
  assert.equal(guestOrderSyncAccountKey({ email: ' A@B.com ' }), 'email:a@b.com')
  assert.equal(guestOrderSyncAccountKey({}), '')
  assert.equal(guestOrderSyncAccountKey(null), '')
})

test('response normalization tolerates partial data', () => {
  assert.deepEqual(normalizeGuestOrderSyncResult({ email_verified: true, linked_count: '3' }), {
    email_verified: true,
    placeholder_email: false,
    linked_count: 3,
  })
  assert.deepEqual(normalizeGuestOrderSyncResult({ linked_count: -1 }), {
    email_verified: false,
    placeholder_email: false,
    linked_count: 0,
  })
  assert.equal(normalizeGuestOrderSyncResult(null), null)
  assert.equal(normalizeGuestOrderSyncResult([]), null)
})

test('concurrent ensure calls for one account share a single request with bound token', async () => {
  const calls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []
  const pending = deferred<unknown>()
  const coordinator = createGuestOrderSyncCoordinator({
    request: (payload, token) => {
      calls.push({ payload, token })
      return pending.promise
    },
    readStoredAuth: () => null,
  })
  const account = { key: 'id:1', token: 'tok-1', email: 'a@b.com' }
  const results = Promise.all([coordinator.ensure(account), coordinator.ensure(account), coordinator.ensure(account)])
  pending.resolve(ok)
  assert.deepEqual(await results, [ok, ok, ok])
  assert.deepEqual(calls, [{ payload: {}, token: 'tok-1' }])
  assert.deepEqual(await coordinator.ensure(account), ok)
  assert.equal(calls.length, 1)
})

test('failures resolve to null, do not block, and are retried on the next call', async () => {
  let attempt = 0
  const coordinator = createGuestOrderSyncCoordinator({
    request: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('network')
      return ok
    },
    readStoredAuth: () => {
      throw new Error('storage blocked')
    },
  })
  const account = { key: 'id:1', token: 'tok-1', email: 'a@b.com' }
  assert.equal(await coordinator.ensure(account), null)
  assert.equal(coordinator.snapshot('id:1')?.status, 'error')
  assert.deepEqual(await coordinator.ensure(account), ok)
  assert.equal(coordinator.snapshot('id:1')?.status, 'success')
  assert.equal(attempt, 2)
})

test('invalid response shape counts as a failure', async () => {
  const coordinator = createGuestOrderSyncCoordinator({ request: async () => 'oops', readStoredAuth: () => null })
  assert.equal(await coordinator.ensure({ key: 'id:1', token: 'tok-1', email: 'a@b.com' }), null)
  assert.equal(coordinator.snapshot('id:1')?.status, 'error')
})

test('switching accounts never reuses another account state, token, or credentials', async () => {
  const calls: Array<{ key: string; token: string; payload: GuestOrderSyncPayload }> = []
  let currentKey = ''
  const changes: string[] = []
  const coordinator = createGuestOrderSyncCoordinator({
    request: async (payload, token) => {
      calls.push({ key: currentKey, token, payload })
      return currentKey === 'id:1' ? ok : { email_verified: false, placeholder_email: false, linked_count: 0 }
    },
    readStoredAuth: () => stored('first@example.com', 'secret'),
    onChange: (key, snapshot) => changes.push(`${key}:${snapshot.status}`),
  })
  currentKey = 'id:1'
  assert.deepEqual(await coordinator.ensure({ key: 'id:1', token: 'tok-a', email: 'First@example.com' }), ok)
  currentKey = 'id:2'
  const second = await coordinator.ensure({ key: 'id:2', token: 'tok-b', email: 'second@example.com' })
  assert.deepEqual(second, { email_verified: false, placeholder_email: false, linked_count: 0 })
  assert.deepEqual(calls, [
    { key: 'id:1', token: 'tok-a', payload: { order_password: 'secret' } },
    { key: 'id:2', token: 'tok-b', payload: {} },
  ])
  assert.deepEqual(changes, ['id:1:pending', 'id:1:success', 'id:2:pending', 'id:2:success'])
  assert.equal(await coordinator.ensure(null), null)
  assert.equal(await coordinator.ensure({ key: '', token: 'tok-x', email: 'x@y.com' }), null)
  assert.equal(await coordinator.ensure({ key: 'id:3', token: '', email: 'x@y.com' }), null)
  assert.equal(calls.length, 2)
})

test('coordinator.reset aborts queued follow-up syncs and prevents late in-flight responses from rewriting snapshots', async () => {
  const calls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []
  const first = deferred<unknown>()
  let raw: string | null = null
  const changes: string[] = []

  const coordinator = createGuestOrderSyncCoordinator({
    request: (payload, token) => {
      calls.push({ payload, token })
      return calls.length === 1 ? first.promise : Promise.resolve(ok)
    },
    readStoredAuth: () => raw,
    onChange: (key, snap) => {
      changes.push(`${key}:${snap.status}`)
    },
  })

  const accountA = { key: 'id:1', token: 'tok-a', email: 'a@b.com' }
  const initialCall = coordinator.ensure(accountA)
  // Queue a second call with newly discovered credentials waiting behind initialCall
  raw = stored('a@b.com', 'pw-after-start')
  const queuedFollowUp = coordinator.ensure(accountA)
  assert.equal(calls.length, 1)
  assert.deepEqual(changes, ['id:1:pending'])

  // Session switches / resets BEFORE first finishes!
  coordinator.reset()
  assert.equal(coordinator.snapshot('id:1'), null)

  // Now resolve the stale first request
  first.resolve(ok)
  assert.equal(await initialCall, null)
  assert.equal(await queuedFollowUp, null)

  // Neither a follow-up request nor a snapshot rewrite may happen after reset!
  assert.equal(calls.length, 1)
  assert.equal(coordinator.snapshot('id:1'), null)
  assert.deepEqual(changes, ['id:1:pending'])
})

test('storage/Pinia token or profile mismatch immediately abandons sync without leaking User A credentials to User B', async () => {
  assert.equal(isAuthTokenConsistent('tok-a', 'tok-a', 'tok-a'), true)
  assert.equal(isAuthTokenConsistent('tok-a', 'tok-b'), false)
  assert.equal(isAuthTokenConsistent('tok-a', null), false)
  assert.equal(isAuthTokenConsistent('', ''), false)
  assert.equal(isStoredProfileConsistentWithUser({ id: 1, email: 'a@b.com' }, null), true)
  assert.equal(
    isStoredProfileConsistentWithUser({ id: 1, email: 'a@b.com' }, JSON.stringify({ id: 2, email: 'b@b.com' })),
    false,
  )

  const tokenRef = ref('tok-a')
  const userRef = ref<any>({ id: 1, email: 'a@example.com' })
  let storageToken: string | null = 'tok-b' // Another tab already switched to User B!
  let storedProfile: string | null = JSON.stringify({ id: 2, email: 'b@example.com' })
  const sentRequests: Array<{ payload: GuestOrderSyncPayload; token: string }> = []

  const session = createGuestOrderSyncSession({
    tokenRef,
    userRef,
    readStorageToken: () => storageToken,
    readStoredProfile: () => storedProfile,
    readStoredAuth: () => stored('a@example.com', 'secret-a'),
    loadProfile: async () => true,
    request: async (payload, token) => {
      sentRequests.push({ payload, token })
      return ok
    },
  })

  const state = session.useSession()
  assert.equal(await state.ensureGuestOrderSync(), null)
  assert.equal(sentRequests.length, 0)
  assert.equal(state.snapshot.value, null)

  // Align storage to User A -> now and only now sends secret-a with tok-a
  storageToken = 'tok-a'
  storedProfile = JSON.stringify({ id: 1, email: 'a@example.com' })
  assert.deepEqual(await state.ensureGuestOrderSync(), ok)
  assert.deepEqual(sentRequests, [{ payload: { order_password: 'secret-a' }, token: 'tok-a' }])
})

test('stale 401 from old session never clears a newly switched session', () => {
  // User switched from tok-a to tok-b while a tok-a request was in flight
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: 'tok-a',
      currentStorageToken: 'tok-b',
    }),
    false,
  )
  // User already logged out while tok-a request was in flight
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: 'tok-a',
      currentStorageToken: null,
    }),
    false,
  )
  // User logged in while an unauthenticated call was in flight
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: '',
      currentStorageToken: 'tok-b',
    }),
    false,
  )
  // Active session matches failing request token -> clear session
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: 'tok-a',
      currentStorageToken: 'tok-a',
      currentPiniaToken: 'tok-a',
    }),
    true,
  )
  // Pinia already switched or evicted -> do not clear storage
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: 'tok-a',
      currentStorageToken: 'tok-a',
      currentPiniaToken: 'tok-b',
    }),
    false,
  )
  // Unauthenticated request when no session exists -> never trigger clear/redirect
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: false,
      requestToken: '',
      currentStorageToken: '',
    }),
    false,
  )
  // Auth endpoints never clear session on 401
  assert.equal(
    shouldClearSessionOnUnauthorized({
      injectAuth: true,
      isAuthPath: true,
      requestToken: 'tok-a',
      currentStorageToken: 'tok-a',
    }),
    false,
  )
})

test('token watcher survives unmounting the first component scope that invoked useSession', async () => {
  const tokenRef = ref('tok-a')
  const userRef = ref<any>({ id: 1, email: 'a@example.com', email_verified_at: '2026-12-15T00:00:00Z' })
  let storageToken: string | null = 'tok-a'

  const session = createGuestOrderSyncSession({
    tokenRef,
    userRef,
    readStorageToken: () => storageToken,
    readStoredAuth: () => null,
    loadProfile: async () => true,
    request: async () => ok,
  })

  // Mount first component in its own child effectScope, then unmount it!
  const firstPageScope = effectScope()
  await firstPageScope.run(async () => {
    const firstPage = session.useSession()
    await firstPage.ensureGuestOrderSync()
    assert.deepEqual(firstPage.notices.value, ['linked'])
  })
  firstPageScope.stop()

  // Mount second component, then switch account without calling ensureGuestOrderSync yet
  const secondPageScope = effectScope()
  secondPageScope.run(() => {
    const secondPage = session.useSession()
    assert.deepEqual(secondPage.notices.value, ['linked'])

    // Switch session to User B (with same id or new user) -> detached watcher must immediately clear A's snapshot
    storageToken = 'tok-b'
    userRef.value = { id: 1, email: 'a@example.com', email_verified_at: '2026-12-15T00:00:00Z' }
    tokenRef.value = 'tok-b'

    assert.equal(secondPage.snapshot.value, null)
    assert.deepEqual(secondPage.notices.value, [])
  })
  secondPageScope.stop()
})

test('same-browser credential user syncing 0 before late payment forces re-sync on manual refresh while merging concurrent calls', async () => {
  const calls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []
  let paymentArrived = false
  let pendingRefresh: ReturnType<typeof deferred<unknown>> | null = null

  const coordinator = createGuestOrderSyncCoordinator({
    request: (payload, token) => {
      calls.push({ payload, token })
      if (pendingRefresh) return pendingRefresh.promise
      return Promise.resolve({
        email_verified: false,
        placeholder_email: false,
        linked_count: paymentArrived ? 1 : 0,
      })
    },
    readStoredAuth: () => stored('legacy@example.com', 'guest-pw-1'),
  })

  const account = { key: 'id:5', token: 'tok-legacy', email: 'legacy@example.com', emailVerified: false }

  // 1. Initial sync before payment webhook arrives -> linked_count: 0
  const first = await coordinator.ensure(account)
  assert.deepEqual(first, { email_verified: false, placeholder_email: false, linked_count: 0 })
  assert.equal(calls.length, 1)

  // 2. Ordinary passive ensure reuses cached result
  paymentArrived = true
  const passive = await coordinator.ensure(account)
  assert.equal(passive?.linked_count, 0)
  assert.equal(calls.length, 1)

  // 3. Manual refresh (force: true) forces re-sync AND deduplicates concurrent refreshes at the same moment
  pendingRefresh = deferred<unknown>()
  const refreshA = coordinator.ensure(account, { force: true })
  const refreshB = coordinator.ensure(account, { force: true })
  const passiveDuringRefresh = coordinator.ensure(account)
  assert.equal(calls.length, 2)

  pendingRefresh.resolve({ email_verified: false, placeholder_email: false, linked_count: 1 })
  const [resA, resB, resC] = await Promise.all([refreshA, refreshB, passiveDuringRefresh])
  assert.equal(resA?.linked_count, 1)
  assert.equal(resB?.linked_count, 1)
  assert.equal(resC?.linked_count, 1)
  assert.deepEqual(calls, [
    { payload: { order_password: 'guest-pw-1' }, token: 'tok-legacy' },
    { payload: { order_password: 'guest-pw-1' }, token: 'tok-legacy' },
  ])
})

test('token-only session without cached profile exposes failed notice & retry when GET /me fails temporarily without blocking orders', async () => {
  const tokenRef = ref('tok-only')
  const userRef = ref<any>(null)
  let profileAttempt = 0
  const syncCalls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []

  const session = createGuestOrderSyncSession({
    tokenRef,
    userRef,
    readStorageToken: () => 'tok-only',
    readStoredProfile: () => null,
    readStoredAuth: () => stored('member@example.com', 'pw-99'),
    loadProfile: async () => {
      profileAttempt += 1
      if (profileAttempt === 1) {
        return false // Simulate temporary GET /me 500 failure
      }
      userRef.value = { id: 88, email: 'member@example.com', email_verified_at: '2026-12-15T00:00:00Z' }
      return true
    },
    request: async (payload, token) => {
      syncCalls.push({ payload, token })
      return { email_verified: true, placeholder_email: false, linked_count: 1 }
    },
  })

  const state = session.useSession()

  // First attempt: GET /me fails -> resolves null (does not throw / block orders), shows 'failed' notice
  const firstResult = await state.ensureGuestOrderSync()
  assert.equal(firstResult, null)
  assert.equal(syncCalls.length, 0)
  assert.deepEqual(state.notices.value, ['failed'])

  // User clicks Retry -> GET /me succeeds, then sync-guest runs with matching credential and succeeds!
  const retryResult = await state.ensureGuestOrderSync({ force: true })
  assert.deepEqual(retryResult, { email_verified: true, placeholder_email: false, linked_count: 1 })
  assert.deepEqual(syncCalls, [{ payload: { order_password: 'pw-99' }, token: 'tok-only' }])
  assert.deepEqual(state.notices.value, ['linked'])
})

test('a matching credential saved after a plain sync triggers one follow-up sync', async () => {
  const calls: GuestOrderSyncPayload[] = []
  let raw: string | null = null
  const coordinator = createGuestOrderSyncCoordinator({
    request: async (payload) => {
      calls.push(payload)
      return ok
    },
    readStoredAuth: () => raw,
  })
  const account = { key: 'id:1', token: 'tok-1', email: 'a@b.com' }
  await coordinator.ensure(account)
  raw = stored('A@B.com', 'pw')
  await coordinator.ensure(account)
  await coordinator.ensure(account)
  assert.deepEqual(calls, [{}, { order_password: 'pw' }])
})

test('a credential appearing during an in-flight plain sync waits and then resends once', async () => {
  const calls: GuestOrderSyncPayload[] = []
  const first = deferred<unknown>()
  let raw: string | null = null
  const coordinator = createGuestOrderSyncCoordinator({
    request: (payload) => {
      calls.push(payload)
      return calls.length === 1 ? first.promise : Promise.resolve(ok)
    },
    readStoredAuth: () => raw,
  })
  const account = { key: 'id:1', token: 'tok-1', email: 'a@b.com' }
  const plain = coordinator.ensure(account)
  raw = stored('a@b.com', 'pw')
  const withCredential = coordinator.ensure(account)
  first.resolve({ email_verified: true, placeholder_email: false, linked_count: 0 })
  await plain
  assert.deepEqual(await withCredential, ok)
  assert.deepEqual(calls, [{}, { order_password: 'pw' }])
})

test('notices reflect linked, placeholder, unverified and failed states', () => {
  assert.deepEqual(guestOrderSyncNotices(null), [])
  assert.deepEqual(guestOrderSyncNotices({ status: 'pending', result: null }), [])
  assert.deepEqual(guestOrderSyncNotices({ status: 'error', result: ok }), ['failed'])
  assert.deepEqual(guestOrderSyncNotices({ status: 'success', result: ok }), ['linked'])
  assert.deepEqual(
    guestOrderSyncNotices({ status: 'success', result: { email_verified: false, placeholder_email: true, linked_count: 0 } }),
    ['placeholder'],
  )
  assert.deepEqual(
    guestOrderSyncNotices({ status: 'success', result: { email_verified: false, placeholder_email: false, linked_count: 1 } }),
    ['linked', 'unverified'],
  )
  assert.deepEqual(
    guestOrderSyncNotices({ status: 'success', result: { email_verified: true, placeholder_email: false, linked_count: 0 } }),
    [],
  )
})

test('binding or changing email or verifying email on the same user id triggers a fresh sync', async () => {
  const calls: GuestOrderSyncPayload[] = []
  let callIndex = 0
  const coordinator = createGuestOrderSyncCoordinator({
    request: async (payload) => {
      calls.push(payload)
      callIndex += 1
      if (callIndex === 1) return { email_verified: false, placeholder_email: true, linked_count: 0 }
      if (callIndex === 2) return { email_verified: false, placeholder_email: false, linked_count: 0 }
      return { email_verified: true, placeholder_email: false, linked_count: 2 }
    },
    readStoredAuth: () => null,
  })

  const first = await coordinator.ensure({ key: 'id:7', token: 'tok-7', email: 'telegram_100@login.local', emailVerified: false })
  assert.deepEqual(first, { email_verified: false, placeholder_email: true, linked_count: 0 })

  const second = await coordinator.ensure({ key: 'id:7', token: 'tok-7', email: 'buyer@example.com', emailVerified: false })
  assert.deepEqual(second, { email_verified: false, placeholder_email: false, linked_count: 0 })

  const third = await coordinator.ensure({ key: 'id:7', token: 'tok-7', email: 'buyer@example.com', emailVerified: true })
  assert.deepEqual(third, { email_verified: true, placeholder_email: false, linked_count: 2 })
  await coordinator.ensure({ key: 'id:7', token: 'tok-7', email: 'buyer@example.com', emailVerified: true })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls, [{}, {}, {}])
})

test('resolveSafeAuthRedirect and Telegram OIDC helpers reject callback/auth loops and preserve /me/invoices', () => {
  assert.equal(resolveSafeAuthRedirect('/me/invoices'), '/me/invoices')
  assert.equal(resolveSafeAuthRedirect(' /orders/ORD-1 '), '/orders/ORD-1')
  assert.equal(resolveSafeAuthRedirect('https://evil.example/phish'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('//evil.example/phish'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/\\evil.example'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/auth/login?redirect=/me'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/auth/telegram/callback?code=1&state=2'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/Auth/telegram/callback'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/auth?next=/me'), '/me/orders')
  assert.equal(resolveSafeAuthRedirect('/me/orders\r\nLocation: evil'), '/me/orders')

  // Storage sanitizer in useLogin.startTelegramOidc
  assert.equal(sanitizeTelegramOidcRedirectToStore('/me/invoices'), '/me/invoices')
  assert.equal(sanitizeTelegramOidcRedirectToStore('/auth/telegram/callback?code=abc'), '')
  assert.equal(sanitizeTelegramOidcRedirectToStore('https://evil.example'), '')
  assert.equal(sanitizeTelegramOidcRedirectToStore(''), '')

  // Consumer in useTelegramCallback
  assert.equal(resolveTelegramOidcCallbackTarget('/me/invoices', false), '/me/invoices')
  assert.equal(resolveTelegramOidcCallbackTarget('/auth/telegram/callback?code=1', false), '/me/orders')
  assert.equal(resolveTelegramOidcCallbackTarget('//evil.example', false), '/me/orders')
  assert.deepEqual(resolveTelegramOidcCallbackTarget('/me/invoices', true), {
    path: '/auth/login',
    query: { tg2fa: '1', redirect: '/me/invoices' },
  })
  assert.deepEqual(resolveTelegramOidcCallbackTarget('/auth/telegram/callback', true), {
    path: '/auth/login',
    query: { tg2fa: '1' },
  })
})

test('linked guest orders remain queryable via original guest GET credentials and failure logs redact secrets', () => {
  const backend = createSyntheticOrderBackend({
    accounts: [
      {
        id: 12,
        token: 'jwt-member-12',
        email: 'buyer@example.com',
        nickname: 'Buyer',
        email_verified_at: '2026-12-15T00:00:00Z',
        has_verified_receipt: false,
      },
    ],
    orders: [
      buildSyntheticOrderFixture({
        id: 501,
        order_no: 'ORD-GUEST-RECHECK-1',
        user_id: 0,
        guest_email: 'Buyer@Example.com',
        guest_password: 'SuperSecretQueryPw!9',
        status: 'completed',
        paid_at: '2026-12-15T00:10:00Z',
        refunded_amount: '0.00',
      }),
    ],
  })

  // 1. Pre-link guest GET lookup succeeds
  const preGuestList = backend.listGuestOrdersGet({
    email: 'buyer@example.com',
    order_password: 'SuperSecretQueryPw!9',
  })
  assert.equal(preGuestList.status, 200)
  assert.equal(preGuestList.body.data?.length, 1)

  // 2. Link order to member account
  const syncRes = backend.syncGuest('jwt-member-12', { order_password: 'SuperSecretQueryPw!9' })
  assert.deepEqual(syncRes.body.data, {
    email_verified: false,
    placeholder_email: false,
    linked_count: 1,
  })
  assert.equal(backend.orders[0]?.user_id, 12)

  // 3. Post-link re-lookup (回查) with original guest GET credentials STILL returns the order & detail!
  const postGuestList = backend.listGuestOrdersGet({
    email: '  BUYER@example.com ',
    order_password: 'SuperSecretQueryPw!9',
  })
  assert.equal(postGuestList.status, 200)
  assert.equal(postGuestList.body.data?.[0]?.order_no, 'ORD-GUEST-RECHECK-1')
  assert.equal(postGuestList.body.data?.[0]?.paid_at, '2026-12-15T00:10:00Z')

  const postGuestDetail = backend.getGuestOrderDetailGet('ORD-GUEST-RECHECK-1', {
    email: 'buyer@example.com',
    order_password: 'SuperSecretQueryPw!9',
  })
  assert.equal(postGuestDetail.status, 200)
  assert.equal(postGuestDetail.body.data?.order_no, 'ORD-GUEST-RECHECK-1')

  // Wrong password still returns 404
  const wrongPw = backend.getGuestOrderDetailGet('ORD-GUEST-RECHECK-1', {
    email: 'buyer@example.com',
    order_password: 'wrong',
  })
  assert.equal(wrongPw.status, 404)

  // 4. Failure log redaction never leaks guest query credentials, JSON passwords, or Bearer tokens
  const dirtyLog =
    'GET /api/v1/guest/orders/ORD-1?email=buyer@example.com&order_password=SuperSecretQueryPw!9 failed; body={"order_password":"SuperSecretQueryPw!9","token":"jwt-member-12"} auth=Bearer jwt-member-12'
  const redacted = redactSensitiveLog(dirtyLog)
  assert.equal(redacted.includes('SuperSecretQueryPw!9'), false)
  assert.equal(redacted.includes('buyer@example.com'), false)
  assert.equal(redacted.includes('jwt-member-12'), false)
  assert.equal(redacted.includes('[REDACTED]'), true)
})

test('trilingual guest sync and storefront messages are concise, jargon-free, and avoid unconditional same-email promises', () => {
  const forbiddenJargon = ['老账号', '老帳號', 'legacy account', '核验记录', '核驗紀錄', 'verification-code record']
  for (const locale of ['zh-CN', 'zh-TW', 'en-US'] as const) {
    const msg = guestOrderSyncMessages[locale]
    const sf = storefrontMessages[locale]
    assert.ok(
      msg.linked &&
        msg.moreMissing &&
        msg.placeholder &&
        msg.unverified &&
        msg.unverifiedNoReset &&
        msg.failed &&
        msg.hint &&
        msg.guestTip &&
        msg.guestLookup &&
        msg.refreshSync &&
        msg.reverifyReset &&
        msg.backToAccount,
    )
    assert.ok(sf.orderDescription && sf.faq.lookup.a)
    const combined = `${Object.values(msg).join(' ')} ${sf.orderDescription} ${sf.faq.lookup.a}`
    for (const term of forbiddenJargon) {
      assert.equal(combined.toLowerCase().includes(term.toLowerCase()), false, `${locale} must not contain jargon: ${term}`)
    }
  }

  assert.equal(guestOrderSyncMessages['zh-CN'].moreMissing, '还有订单没找到？')
  assert.equal(guestOrderSyncMessages['zh-CN'].reverifyReset, '通过邮箱重置密码')
  assert.equal(guestOrderSyncMessages['zh-TW'].reverifyReset, '透過信箱重設密碼')
  assert.equal(guestOrderSyncMessages['en-US'].reverifyReset, 'Reset password via email')

  // Must not promise unconditional "会自动出现" / "will appear" solely from same email
  assert.equal(guestOrderSyncMessages['zh-CN'].guestTip.includes('会自动出现'), false)
  assert.equal(guestOrderSyncMessages['zh-TW'].guestTip.includes('會自動出現'), false)
  assert.equal(guestOrderSyncMessages['en-US'].guestTip.includes('and the order will appear'), false)

  // Must not claim email itself is unverified or include password-reset wording when reset is disabled
  assert.equal(guestOrderSyncMessages['zh-CN'].unverified.includes('邮箱未验证'), false)
  assert.equal(guestOrderSyncMessages['zh-CN'].unverifiedNoReset.includes('重置密码'), false)
  assert.equal(guestOrderSyncMessages['zh-TW'].unverifiedNoReset.includes('重設密碼'), false)
  assert.equal(guestOrderSyncMessages['en-US'].unverifiedNoReset.includes('reset your password'), false)
})

test('same-account email rebind with unchanged token abandons queued old-email resend without leaking old password while allowing fresh sync', async () => {
  const tokenRef = ref('tok-same-7')
  const userRef = ref<any>({ id: 7, email: 'old@example.com', email_verified_at: null })
  let storedProfile = JSON.stringify({ id: 7, email: 'old@example.com' })
  let guestStored: string | null = null
  const firstInFlight = deferred<unknown>()
  const sentCalls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []

  const session = createGuestOrderSyncSession({
    tokenRef,
    userRef,
    readStorageToken: () => 'tok-same-7',
    readStoredProfile: () => storedProfile,
    readStoredAuth: () => guestStored,
    loadProfile: async () => true,
    request: (payload, token) => {
      sentCalls.push({ payload, token })
      if (sentCalls.length === 1) return firstInFlight.promise
      return Promise.resolve({ email_verified: true, placeholder_email: false, linked_count: 1 })
    },
  })

  const state = session.useSession()
  // 1. First sync starts for old@example.com without stored password
  const initialPromise = state.ensureGuestOrderSync()
  assert.equal(sentCalls.length, 1)
  assert.deepEqual(sentCalls[0], { payload: {}, token: 'tok-same-7' })

  // 2. Matching password for old@example.com appears and queues a waiting follow-up
  guestStored = stored('old@example.com', 'OldEmailPw"Secret\\99')
  const queuedOldEmailFollowUp = state.ensureGuestOrderSync()
  assert.equal(sentCalls.length, 1)

  // 3. Same account (id:7) rebinds email to new@example.com with token UNCHANGED ('tok-same-7')
  userRef.value = { id: 7, email: 'new@example.com', email_verified_at: '2026-12-15T01:00:00Z' }
  storedProfile = JSON.stringify({ id: 7, email: 'new@example.com' })

  // 4. Resolve initial request: queued old@example.com follow-up MUST re-read current email and abandon without sending old password
  firstInFlight.resolve({ email_verified: false, placeholder_email: false, linked_count: 0 })
  assert.equal(await initialPromise, null)
  assert.equal(await queuedOldEmailFollowUp, null)
  assert.equal(sentCalls.length, 1, 'queued old-email follow-up must not send old email password after rebind')

  // 5. New sync request for the same account (new@example.com) still syncs normally without old email password
  const freshNewEmailResult = await state.ensureGuestOrderSync()
  assert.deepEqual(freshNewEmailResult, { email_verified: true, placeholder_email: false, linked_count: 1 })
  assert.equal(sentCalls.length, 2)
  assert.deepEqual(sentCalls[1], { payload: {}, token: 'tok-same-7' })
})

test('forgot-password session snapshot guards logged-in A->B switch, logged-out->B login, and component unmount', () => {
  const userA = { id: 1, email: 'alice@example.com' }
  const userB = { id: 2, email: 'bob@example.com' }
  const profileA = JSON.stringify(userA)
  const profileB = JSON.stringify(userB)

  // 1. Logged-in A submits reset; same session & still mounted -> allowed
  const snapLoggedA = captureForgotSessionSnapshot({
    piniaToken: 'tok-A',
    piniaUser: userA,
    storageToken: 'tok-A',
    storageProfile: profileA,
  })
  assert.equal(
    canApplyForgotSessionEffect(
      snapLoggedA,
      { piniaToken: 'tok-A', piniaUser: userA, storageToken: 'tok-A', storageProfile: profileA },
      false,
    ),
    true,
  )
  // Another tab logged in as B -> blocked (must not clear B storage or redirect)
  assert.equal(
    canApplyForgotSessionEffect(
      snapLoggedA,
      { piniaToken: 'tok-A', piniaUser: userA, storageToken: 'tok-B', storageProfile: profileB },
      false,
    ),
    false,
  )
  // Unmounted -> blocked
  assert.equal(
    canApplyForgotSessionEffect(
      snapLoggedA,
      { piniaToken: 'tok-A', piniaUser: userA, storageToken: 'tok-A', storageProfile: profileA },
      true,
    ),
    false,
  )

  // 2. Unauthenticated user submits reset; another tab logs in as B before completion -> blocked
  const snapAnon = captureForgotSessionSnapshot({
    piniaToken: '',
    piniaUser: null,
    storageToken: null,
    storageProfile: null,
  })
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnon,
      { piniaToken: '', piniaUser: null, storageToken: null, storageProfile: null },
      false,
    ),
    true,
  )
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnon,
      { piniaToken: '', piniaUser: null, storageToken: 'tok-B', storageProfile: profileB },
      false,
    ),
    false,
  )
})

test('redactSensitiveLog handles JSON escaped quotes/backslashes via standard JSON and conservatively redacts malformed secret text', () => {
  const trickySecret = 'Quote"Slash\\End\\'
  const validJson = JSON.stringify({
    order_password: trickySecret,
    token: 'jwt-"quoted"\\tok',
    nested: JSON.stringify({ new_password: trickySecret, ok: 1 }),
    safe: 'keep-visible',
  })
  const redactedJson = redactSensitiveLog(validJson)
  assert.equal(redactedJson.includes('Quote'), false)
  assert.equal(redactedJson.includes('Slash'), false)
  assert.equal(redactedJson.includes('quoted'), false)
  assert.equal(JSON.parse(redactedJson).safe, 'keep-visible')
  assert.equal(JSON.parse(redactedJson).order_password, '[REDACTED]')

  // Malformed / truncated JSON or mixed unparseable secret text -> conservatively returns '[REDACTED]'
  const truncated = `{"order_password":"${trickySecret}`
  assert.equal(redactSensitiveLog(truncated), '[REDACTED]')
  const mixed = `HTTP 400 body={"order_password":"My\\"Secret\\\\Tail"}`
  assert.equal(redactSensitiveLog(mixed), '[REDACTED]')

  // Item 4 regressions: truncated quoted password/token, prefixed JSON, api_secret, Authorization Basic & Bearer
  for (const sample of [
    '{"password":"TruncatedPasswordSecret!99',
    '{"token":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.trunc',
    "'password': 'SingleQuotedTruncatedSecret",
    'API Error: {"password":"PrefixedJsonPassword!1","status":400}',
    '[HTTP 500] payload={"token":"PrefixedJsonToken!2"}',
    '{"api_secret":"sk_live_TruncatedApiSecret99',
    'regenerate failed: api_secret=sk_live_PlainApiSecret88',
    '{"credential":"cred_live_TruncatedCredential77',
    'API Error: {"credential":"cred_live_PrefixedCredential66","ok":false}',
    'upstream auth failed: credential=cred_live_PlainText55',
    'Authorization: Basic dXNlcjpTdXBlclNlY3JldFB3',
    'header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretPayload',
    '{"headers":{"Authorization":"Basic dXNlcjpTdXBlclNlY3JldFB3"}}',
  ]) {
    const out = redactSensitiveLog(sample)
    assert.equal(out.includes('TruncatedPasswordSecret'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('eyJhbGciOiJIUzI1Ni'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('SingleQuotedTruncatedSecret'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('PrefixedJsonPassword'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('PrefixedJsonToken'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('sk_live_'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('cred_live_'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('dXNlcjpTdXBlclNlY3JldFB3'), false, `leaked in: ${sample}`)
    assert.equal(out.includes('[REDACTED]'), true, `expected [REDACTED] for: ${sample}`)
  }

  const structuredApiSecret = redactSensitiveLog(
    JSON.stringify({
      api_secret: 'sk_live_StructuredSecret77',
      api_key: 'ak_live_Key77',
      credential: 'cred_live_Struct77',
      credentials: { secret_id: 'cred_live_Nested77' },
      api_credential: 'cred_live_ApiCred77',
      safe: 'ok',
    }),
  )
  assert.equal(structuredApiSecret.includes('sk_live_StructuredSecret77'), false)
  assert.equal(structuredApiSecret.includes('ak_live_Key77'), false)
  assert.equal(structuredApiSecret.includes('cred_live_'), false)
  assert.equal(JSON.parse(structuredApiSecret).api_secret, '[REDACTED]')
  assert.equal(JSON.parse(structuredApiSecret).credential, '[REDACTED]')
  assert.equal(JSON.parse(structuredApiSecret).credentials, '[REDACTED]')
  assert.equal(JSON.parse(structuredApiSecret).api_credential, '[REDACTED]')
  assert.equal(JSON.parse(structuredApiSecret).safe, 'ok')
})

test('shouldClearSharedAuthStorage forbids sessionless or mismatched tabs from deleting another tab shared token or profile', () => {
  const profileA = JSON.stringify({ id: 1, email: 'alice@example.com' })
  const profileB = JSON.stringify({ id: 2, email: 'bob@example.com' })

  // Empty in-memory session while another tab holds tok-B -> MUST NOT clear shared storage!
  assert.equal(
    shouldClearSharedAuthStorage({
      piniaToken: '',
      piniaUser: null,
      storageToken: 'tok-B',
      storageProfile: profileB,
    }),
    false,
  )

  // Stale in-memory tok-A while another tab holds tok-B -> MUST NOT clear shared storage!
  assert.equal(
    shouldClearSharedAuthStorage({
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      storageToken: 'tok-B',
      storageProfile: profileB,
    }),
    false,
  )

  // Conflicting user_profile in shared storage -> MUST NOT clear shared storage!
  assert.equal(
    shouldClearSharedAuthStorage({
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      storageToken: 'tok-A',
      storageProfile: profileB,
    }),
    false,
  )

  // Matching active session -> allowed to clear its own shared storage
  assert.equal(
    shouldClearSharedAuthStorage({
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      storageToken: 'tok-A',
      storageProfile: profileA,
    }),
    true,
  )
})

test('unified userApi session guard blocks cross-tab token borrowing across wallet/redeem/withdraw/api-credential while keeping auth & guest paths intact', () => {
  const userA = { id: 1, email: 'alice@example.com' }
  const profileB = JSON.stringify({ id: 2, email: 'bob@example.com' })

  // Sensitive endpoints must NEVER borrow tok-B when Page A holds tok-A (or after Page A is evicted to '')
  for (const sensitivePath of [
    '/wallet',
    '/wallet/transactions',
    '/wallet/recharge',
    '/gift-cards/redeem',
    '/affiliate/withdraws',
    '/api-credential/regenerate',
    '/me/password',
  ]) {
    const mismatchPre = evaluateUserApiPreRequest({
      injectAuth: true,
      path: sensitivePath,
      piniaToken: 'tok-A',
      piniaUser: userA,
      storageToken: 'tok-B',
      storageProfile: profileB,
      hasPiniaGuard: true,
    })
    assert.deepEqual(mismatchPre, { allow: false, requestToken: '', evictInMemory: true })

    const evictedPre = evaluateUserApiPreRequest({
      injectAuth: true,
      path: sensitivePath,
      piniaToken: '',
      piniaUser: null,
      storageToken: 'tok-B',
      storageProfile: profileB,
      hasPiniaGuard: true,
    })
    assert.deepEqual(evictedPre, { allow: false, requestToken: '', evictInMemory: false })

    // In-flight tok-A response arriving after session switched to tok-B must be rejected and never clear tok-B
    const post200 = evaluateUserApiPostResponse({
      injectAuth: true,
      path: sensitivePath,
      requestToken: 'tok-A',
      isUnauthorized: false,
      piniaToken: 'tok-B',
      piniaUser: { id: 2, email: 'bob@example.com' },
      storageToken: 'tok-B',
      storageProfile: profileB,
      hasPiniaGuard: true,
    })
    assert.deepEqual(post200, { accept: false, clearUnauthorizedSession: false, evictInMemory: false })

    const post401 = evaluateUserApiPostResponse({
      injectAuth: true,
      path: sensitivePath,
      requestToken: 'tok-A',
      isUnauthorized: true,
      piniaToken: 'tok-B',
      piniaUser: { id: 2, email: 'bob@example.com' },
      storageToken: 'tok-B',
      storageProfile: profileB,
      hasPiniaGuard: true,
    })
    assert.deepEqual(post401, { accept: false, clearUnauthorizedSession: false, evictInMemory: false })
  }

  // Auth & guest payment/order paths remain unaffected by token mismatch
  for (const openPath of ['/auth/login', '/auth/send-verify-code', '/auth/forgot-password', '/guest/orders', '/guest/payments']) {
    assert.equal(isPublicOrAuthUserApiPath(openPath), true)
    const openPre = evaluateUserApiPreRequest({
      injectAuth: true,
      path: openPath,
      piniaToken: 'tok-A',
      piniaUser: userA,
      storageToken: 'tok-B',
      storageProfile: profileB,
      hasPiniaGuard: true,
    })
    assert.deepEqual(openPre, { allow: true, requestToken: '', evictInMemory: false })
  }
})

test('logged-in forgot-password restricts target email to current account and login->forgot->login preserves safe /me/invoices redirect', () => {
  const snapLoggedA = captureForgotSessionSnapshot({
    piniaToken: 'tok-A',
    piniaUser: { id: 1, email: 'alice@example.com' },
    storageToken: 'tok-A',
    storageProfile: JSON.stringify({ id: 1, email: 'alice@example.com' }),
  })
  assert.equal(isForgotEmailAllowedForSession(snapLoggedA, '  ALICE@example.com '), true)
  assert.equal(isForgotEmailAllowedForSession(snapLoggedA, 'bob@example.com'), false)

  const snapPlaceholder = captureForgotSessionSnapshot({
    piniaToken: 'tok-TG',
    piniaUser: { id: 9, email: 'telegram_9@login.local' },
    storageToken: 'tok-TG',
    storageProfile: JSON.stringify({ id: 9, email: 'telegram_9@login.local' }),
  })
  assert.equal(isForgotEmailAllowedForSession(snapPlaceholder, 'telegram_9@login.local'), false)
  assert.equal(isForgotEmailAllowedForSession(snapPlaceholder, 'bob@example.com'), false)

  const snapAnon = captureForgotSessionSnapshot({
    piniaToken: '',
    piniaUser: null,
    storageToken: null,
    storageProfile: null,
  })
  assert.equal(isForgotEmailAllowedForSession(snapAnon, 'bob@example.com'), true)

  // Item 7: Login -> Forgot -> Post-reset Login redirect chain
  assert.deepEqual(resolveAuthSubRouteWithRedirect('/auth/forgot', '/me/invoices'), {
    path: '/auth/forgot',
    query: { redirect: '/me/invoices' },
  })
  assert.deepEqual(
    resolveAuthSubRouteWithRedirect('/auth/login', '/me/invoices', { reason: 'password_changed' }),
    {
      path: '/auth/login',
      query: { reason: 'password_changed', redirect: '/me/invoices' },
    },
  )
  assert.equal(resolveAuthSubRouteWithRedirect('/auth/forgot', '/auth/login?redirect=/me'), '/auth/forgot')
  assert.equal(resolveAuthSubRouteWithRedirect('/auth/forgot', 'https://evil.example/phish'), '/auth/forgot')
  assert.deepEqual(
    resolveAuthSubRouteWithRedirect('/auth/login', '//evil.example', { reason: 'password_changed' }),
    {
      path: '/auth/login',
      query: { reason: 'password_changed' },
    },
  )
})

test('anonymous forgot-password snapshot allows recovery when another tab holds session B while blocking mid-submit mutations', () => {
  const userA = { id: 1, email: 'alice@example.com' }
  const userB = { id: 2, email: 'bob@example.com' }
  const userC = { id: 3, email: 'carol@example.com' }
  const profileA = JSON.stringify(userA)
  const profileB = JSON.stringify(userB)
  const profileC = JSON.stringify(userC)

  // Orphan user_profile with NO user_token remains inconsistent at start
  const snapOrphan = captureForgotSessionSnapshot({
    piniaToken: '',
    piniaUser: null,
    storageToken: null,
    storageProfile: profileA,
  })
  assert.equal(snapOrphan.wasAuthenticated, false)
  assert.equal(snapOrphan.consistentAtStart, false)
  assert.equal(isForgotEmailAllowedForSession(snapOrphan, 'alice@example.com'), false)

  // This tab is anonymous in memory while another tab is logged in as B -> consistent baseline for anonymous recovery of A
  const snapAnonWhileTab2IsB = captureForgotSessionSnapshot({
    piniaToken: '',
    piniaUser: null,
    storageToken: 'tok-B',
    storageProfile: profileB,
  })
  assert.equal(snapAnonWhileTab2IsB.wasAuthenticated, false)
  assert.equal(snapAnonWhileTab2IsB.consistentAtStart, true)
  assert.equal(isForgotEmailAllowedForSession(snapAnonWhileTab2IsB, 'alice@example.com'), true)

  // Stable across submission (Tab 2 still logged in as B, this tab still anonymous) -> allowed
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: '', piniaUser: null, storageToken: 'tok-B', storageProfile: profileB },
      false,
    ),
    true,
  )

  // Any mutation during submission is rejected:
  // 1) Tab 2 logged out B
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: '', piniaUser: null, storageToken: null, storageProfile: null },
      false,
    ),
    false,
  )
  // 2) Tab 2 switched B -> C
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: '', piniaUser: null, storageToken: 'tok-C', storageProfile: profileC },
      false,
    ),
    false,
  )
  // 3) Tab 2 rotated B's token
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: '', piniaUser: null, storageToken: 'tok-B-2fa-renewed', storageProfile: profileB },
      false,
    ),
    false,
  )
  // 4) Tab 2 rebound B's email under same token
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      {
        piniaToken: '',
        piniaUser: null,
        storageToken: 'tok-B',
        storageProfile: JSON.stringify({ id: 2, email: 'bob-new@example.com' }),
      },
      false,
    ),
    false,
  )
  // 5) This tab logged in as A during submission
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: 'tok-A', piniaUser: userA, storageToken: 'tok-A', storageProfile: profileA },
      false,
    ),
    false,
  )
  // 6) Component unmounted
  assert.equal(
    canApplyForgotSessionEffect(
      snapAnonWhileTab2IsB,
      { piniaToken: '', piniaUser: null, storageToken: 'tok-B', storageProfile: profileB },
      true,
    ),
    false,
  )
})

test('forgot-password controller clears inputs/countdown/captcha, cancels debounced callbacks, protects in-flight requests on cross-tab logout/clear/switch, and allows anonymous recovery while Tab 2 holds B', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  const tokenRef = ref('tok-A')
  const userRef = ref<any>({ id: 1, email: 'alice@example.com' })
  const accountSessionKeyRef = ref('acct:1')
  let storageToken: string | null = 'tok-A'
  let storageProfile: string | null = JSON.stringify({ id: 1, email: 'alice@example.com' })

  let clearedWidgetCount = 0
  const sendVerifyCalls: Array<{ email: string; purpose: string; captcha_payload?: any }> = []
  const forgotCalls: Array<{ email: string; code: string; new_password: string }> = []
  const clearedTokens: string[] = []
  const navigations: any[] = []

  let pendingForgotGate: ReturnType<typeof deferred<void>> | null = null

  const ensureConsistency = () => {
    const cleanPinia = tokenRef.value.trim()
    const cleanStorage = (storageToken || '').trim()
    if (!cleanPinia) {
      if (!cleanStorage && storageProfile !== null) {
        storageProfile = null
      }
      return
    }
    if (!cleanStorage || cleanStorage !== cleanPinia || !isStoredProfileConsistentWithUser(userRef.value, storageProfile)) {
      userRef.value = null
      tokenRef.value = ''
      accountSessionKeyRef.value = 'anon'
      if (!cleanStorage && storageProfile !== null) {
        storageProfile = null
      }
    }
  }

  const controller = createForgotPasswordController({
    tokenRef,
    userRef,
    accountSessionKeyRef,
    readStorageToken: () => storageToken,
    readStoredProfile: () => storageProfile,
    ensureStorageSessionConsistency: ensureConsistency,
    resolveCurrentBoundEmail: async () => (userRef.value?.email ? String(userRef.value.email).toLowerCase() : ''),
    clearSessionAuth: (expectedToken) => {
      if (tokenRef.value === expectedToken && storageToken === expectedToken) {
        clearedTokens.push(expectedToken)
        storageToken = null
        storageProfile = null
        userRef.value = null
        tokenRef.value = ''
        accountSessionKeyRef.value = 'anon'
        return true
      }
      return false
    },
    sendVerifyCode: async (payload) => {
      sendVerifyCalls.push(payload)
      return true
    },
    forgotPassword: async (payload) => {
      forgotCalls.push(payload)
      if (pendingForgotGate) {
        await pendingForgotGate.promise
      }
      return true
    },
    navigateToLogin: (target) => {
      navigations.push(target)
    },
    getRedirectQuery: () => '/me/invoices',
    getCaptchaMode: () => ({ enabled: true, provider: 'image' }),
    onClearCaptchaWidgets: () => {
      clearedWidgetCount += 1
    },
    messages: {
      emailRequired: () => '请输入邮箱',
      captchaRequired: () => '请完成图形验证',
      currentAccountEmailOnly: () => '仅可重置当前账号绑定的邮箱',
      sendCodeFailed: () => '发送失败',
      resetFailed: () => '重置失败',
    },
    debounceMs: 40,
    countdownSeconds: 60,
    countdownIntervalMs: 5000,
  })

  try {
    // --- 1a. Logged-in User A enters /auth/forgot, fills captcha/code/password, starts countdown, queues debounced submit, then Tab 2 logs out ---
    await controller.prefillAuthenticatedEmail()
    assert.equal(controller.email.value, 'alice@example.com')

    controller.captchaPayload.value = { captcha_id: 'cap-1', captcha_code: 'ABCD' }
    controller.turnstileToken.value = 'ts-tok-1'
    await controller.performSendCode()
    assert.equal(sendVerifyCalls.length, 1)
    assert.equal(controller.countdown.value, 60)

    controller.code.value = '123456'
    controller.newPassword.value = 'AliceDraftSecret1!'
    controller.error.value = '临时提示'

    // Unrelated cross-tab storage event (e.g. locale) must NOT clear form or countdown
    assert.equal(controller.handleCrossTabStorage('locale'), false)
    assert.equal(controller.email.value, 'alice@example.com')
    assert.equal(controller.code.value, '123456')
    assert.equal(controller.countdown.value, 60)

    // Trigger debounced reset & sendCode right BEFORE Tab 2 logs out (must be cancelled, never auto-submitted!)
    const queuedReset1 = controller.handleReset()
    const resetKeyBeforeLogout = controller.formResetKey.value

    storageToken = null
    storageProfile = null
    assert.equal(controller.handleCrossTabStorage('user_token'), true)
    await queuedReset1

    assert.equal(controller.email.value, '')
    assert.equal(controller.code.value, '')
    assert.equal(controller.newPassword.value, '')
    assert.equal(controller.countdown.value, 0)
    assert.equal(controller.sending.value, false)
    assert.equal(controller.submitting.value, false)
    assert.equal(controller.error.value, '')
    assert.deepEqual(controller.captchaPayload.value, {})
    assert.equal(controller.turnstileToken.value, '')
    assert.ok(clearedWidgetCount >= 1)
    assert.ok(controller.formResetKey.value > resetKeyBeforeLogout)

    await sleep(60)
    assert.equal(forgotCalls.length, 0, 'cancelled debounced reset must never auto-submit after cross-tab logout')

    // --- 1b. Logged-in A again -> Tab 2 calls localStorage.clear() (key === null) ---
    storageToken = 'tok-A'
    storageProfile = JSON.stringify({ id: 1, email: 'alice@example.com' })
    userRef.value = { id: 1, email: 'alice@example.com' }
    tokenRef.value = 'tok-A'
    accountSessionKeyRef.value = 'acct:1'

    await controller.prefillAuthenticatedEmail()
    assert.equal(controller.email.value, 'alice@example.com')
    controller.captchaPayload.value = { captcha_id: 'cap-2', captcha_code: 'WXYZ' }
    await controller.performSendCode()
    assert.equal(controller.countdown.value, 60)
    controller.code.value = '654321'
    controller.newPassword.value = 'AliceDraftSecret2!'
    const queuedReset2 = controller.handleReset()

    storageToken = null
    storageProfile = null
    assert.equal(controller.handleCrossTabStorage(null), true)
    await queuedReset2

    assert.equal(controller.email.value, '')
    assert.equal(controller.code.value, '')
    assert.equal(controller.newPassword.value, '')
    assert.equal(controller.countdown.value, 0)
    assert.deepEqual(controller.captchaPayload.value, {})
    await sleep(60)
    assert.equal(forgotCalls.length, 0, 'cancelled debounced reset must never auto-submit after storage clear')

    // --- 1c. Logged-in A has an IN-FLIGHT reset when Tab 2 switches to User B ('tok-B', 'bob@example.com') ---
    storageToken = 'tok-A'
    storageProfile = JSON.stringify({ id: 1, email: 'alice@example.com' })
    userRef.value = { id: 1, email: 'alice@example.com' }
    tokenRef.value = 'tok-A'
    accountSessionKeyRef.value = 'acct:1'

    await controller.prefillAuthenticatedEmail()
    controller.captchaPayload.value = { captcha_id: 'cap-3', captcha_code: '9999' }
    await controller.performSendCode()
    controller.code.value = '777888'
    controller.newPassword.value = 'AliceInFlightSecret!'

    pendingForgotGate = deferred<void>()
    const inFlightResetA = controller.performReset()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(controller.submitting.value, true)
    assert.equal(forgotCalls.length, 1)

    // Tab 2 switches to User B while A's forgotPassword request is still in-flight!
    storageToken = 'tok-B'
    storageProfile = JSON.stringify({ id: 2, email: 'bob@example.com', nickname: 'Bob-Current' })
    assert.equal(controller.handleCrossTabStorage('user_token'), true)

    assert.equal(tokenRef.value, '', 'Tab 1 in-memory session evicted')
    assert.equal(controller.email.value, '', 'email immediately cleared and never prefilled with Bob')
    assert.equal(controller.code.value, '')
    assert.equal(controller.newPassword.value, '')
    assert.equal(controller.countdown.value, 0)
    assert.equal(controller.submitting.value, false)
    assert.deepEqual(controller.captchaPayload.value, {})

    // Release A's stale in-flight request -> must NOT clear tok-B and must NOT navigate!
    pendingForgotGate.resolve()
    await inFlightResetA
    pendingForgotGate = null
    assert.equal(storageToken, 'tok-B')
    assert.ok(storageProfile?.includes('bob@example.com'))
    assert.deepEqual(clearedTokens, [])
    assert.deepEqual(navigations, [])

    // --- 2. Tab 2 holds B ('tok-B'), Tab 1 has NO in-memory login -> User A explicitly performs anonymous recovery for A ---
    const sendCountBeforeAnonA = sendVerifyCalls.length
    const forgotCountBeforeAnonA = forgotCalls.length

    await controller.prefillAuthenticatedEmail()
    assert.equal(controller.email.value, '', 'anonymous tab must not prefill Tab 2 account email')

    controller.email.value = 'alice@example.com'
    controller.captchaPayload.value = { captcha_id: 'cap-anon-a', captcha_code: '4321' }
    await controller.handleSendCode()
    assert.equal(sendVerifyCalls.length - sendCountBeforeAnonA, 1, 'sendVerifyCode must fire exactly once')
    assert.equal(sendVerifyCalls.at(-1)?.email, 'alice@example.com')
    assert.equal(controller.countdown.value, 60)

    controller.code.value = '246810'
    controller.newPassword.value = 'AliceRecoveredPw!2026'
    await controller.handleReset()

    assert.equal(forgotCalls.length - forgotCountBeforeAnonA, 1, 'forgotPassword must fire exactly once')
    assert.deepEqual(forgotCalls.at(-1), {
      email: 'alice@example.com',
      code: '246810',
      new_password: 'AliceRecoveredPw!2026',
    })
    assert.equal(storageToken, 'tok-B', 'Tab 2 token B must remain untouched')
    assert.ok(storageProfile?.includes('bob@example.com'), 'Tab 2 profile B must remain untouched')
    assert.deepEqual(clearedTokens, [], 'must never clear shared storage during anonymous recovery')
    assert.deepEqual(navigations, [
      {
        path: '/auth/login',
        query: { reason: 'password_changed', redirect: '/me/invoices' },
      },
    ])
  } finally {
    controller.dispose()
  }
})
