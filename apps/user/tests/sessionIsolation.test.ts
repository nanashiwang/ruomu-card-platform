import test from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import {
  createAccountSessionKeyTracker,
  createPersonalCenterOverviewController,
  createUserProfileSession,
  type OverviewSyncSnapshot,
  type ProfileSessionUserData,
} from '../src/utils/userProfileSession.ts'
import { createOrderDetailController } from '../src/utils/orderDetailSession.ts'

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

test('userProfile session isolates loadProfile Promise per token and blocks User A late responses/errors/finally from overwriting User B', async () => {
  const tokenRef = ref('token-A')
  const syncedProfiles: Array<{ email: string; token: string }> = []

  const profileReqA = deferred<ProfileSessionUserData>()
  const profileReqB = deferred<ProfileSessionUserData>()
  const ordersReqA = deferred<{ items: any[]; total: number }>()
  const ordersReqB = deferred<{ items: any[]; total: number }>()
  const saveReqA = deferred<ProfileSessionUserData>()

  const store = createUserProfileSession({
    tokenRef,
    syncUserProfile: (data, expectedToken) => {
      syncedProfiles.push({ email: data.email, token: expectedToken })
    },
    fetchCurrentProfile: (token) => {
      if (token === 'token-A') return profileReqA.promise
      if (token === 'token-B') return profileReqB.promise
      throw new Error(`unexpected token ${token}`)
    },
    updateProfile: () => saveReqA.promise,
    sendChangeEmailCode: async () => {},
    changeEmail: async () => ({ id: 0, email: '' }),
    changePassword: async () => {},
    listOrders: (_params, token) => {
      if (token === 'token-A') return ordersReqA.promise
      if (token === 'token-B') return ordersReqB.promise
      throw new Error(`unexpected token ${token}`)
    },
    listMemberLevels: async () => [],
    listLoginLogs: async () => [],
    getTelegramBinding: async () => ({ bound: false }),
    bindTelegram: async () => ({ bound: true }),
    bindTelegramMiniApp: async () => ({ bound: true }),
    unbindTelegram: async () => {},
  })

  // 1. User A triggers loadProfile (deduped within session A), loadRecentOrders, and saveProfile
  const promiseA1 = store.loadProfile()
  const promiseA2 = store.loadProfile()
  assert.equal(promiseA1, promiseA2)
  const ordersPromiseA = store.loadRecentOrders(5)
  const savePromiseA = store.saveProfile({ nickname: 'A-Edit' })
  assert.equal(store.loadingProfile.value, true)
  assert.equal(store.loadingOrders.value, true)
  assert.equal(store.savingProfile.value, true)

  // 2. Switch to User B while all of A's requests are still in flight
  tokenRef.value = 'token-B'
  assert.equal(store.profile.value, null)
  assert.deepEqual(store.recentOrders.value, [])
  assert.equal(store.ordersTotal.value, 0)
  assert.equal(store.profileError.value, '')
  assert.equal(store.loadingProfile.value, false)
  assert.equal(store.loadingOrders.value, false)
  assert.equal(store.savingProfile.value, false)

  // 3. User B starts loadProfile & loadRecentOrders -> MUST get fresh Promises isolated from A!
  const promiseB = store.loadProfile()
  assert.notEqual(promiseB, promiseA1)
  const ordersPromiseB = store.loadRecentOrders(5)
  assert.equal(store.loadingProfile.value, true)
  assert.equal(store.loadingOrders.value, true)

  // 4. User A's slow requests finish/fail BEFORE User B's requests finish -> must NOT clear B's loading flags or write A's data/errors!
  profileReqA.resolve({ id: 1, email: 'userA@example.com', nickname: 'Alice' })
  ordersReqA.resolve({ items: [{ id: 1, order_no: 'ORD-A-1' }], total: 9 })
  saveReqA.reject(new Error('A save failed'))
  assert.equal(await promiseA1, false)
  assert.equal(await ordersPromiseA, false)
  assert.equal(await savePromiseA, false)

  assert.equal(store.loadingProfile.value, true, 'A finally must not reset B loadingProfile')
  assert.equal(store.loadingOrders.value, true, 'A finally must not reset B loadingOrders')
  assert.equal(store.profile.value, null)
  assert.equal(store.ordersTotal.value, 0)
  assert.equal(store.profileError.value, '')
  assert.deepEqual(syncedProfiles, [])

  // 5. User B's requests resolve -> written cleanly
  profileReqB.resolve({ id: 2, email: 'userB@example.com', nickname: 'Bob' })
  ordersReqB.resolve({ items: [{ id: 2, order_no: 'ORD-B-1' }], total: 3 })
  assert.equal(await promiseB, true)
  assert.equal(await ordersPromiseB, true)
  assert.equal(store.loadingProfile.value, false)
  assert.equal(store.loadingOrders.value, false)
  assert.equal(store.profile.value?.email, 'userB@example.com')
  assert.equal(store.ordersTotal.value, 3)
  assert.deepEqual(
    store.recentOrders.value.map((o) => o.order_no),
    ['ORD-B-1'],
  )
  assert.deepEqual(syncedProfiles, [{ email: 'userB@example.com', token: 'token-B' }])
})

test('overview ordersTotal refreshes immediately when child panel retry succeeds even while loadMemberLevels is still pending', async () => {
  const tokenRef = ref('token-overview')
  const syncSnapshot = ref<OverviewSyncSnapshot | null>(null)
  const syncing = computed(() => syncSnapshot.value?.status === 'pending')
  const pendingLevels = deferred<any[]>()

  let linkedOrdersCount = 0
  let syncAttempt = 0

  const profileStore = createUserProfileSession({
    tokenRef,
    syncUserProfile: () => {},
    fetchCurrentProfile: async () => ({
      id: 10,
      email: 'overview@example.com',
      nickname: 'OverviewUser',
      email_verified_at: '2026-12-15T00:00:00Z',
    }),
    updateProfile: async () => ({ id: 10, email: 'overview@example.com' }),
    sendChangeEmailCode: async () => {},
    changeEmail: async () => ({ id: 10, email: 'overview@example.com' }),
    changePassword: async () => {},
    listOrders: async () => {
      if (linkedOrdersCount === 0) {
        return { items: [], total: 0 }
      }
      return {
        items: [
          { id: 1, order_no: 'ORD-LINKED-1', total_amount: '88.00', currency: 'CNY', status: 'completed' },
          { id: 2, order_no: 'ORD-LINKED-2', total_amount: '66.00', currency: 'CNY', status: 'paid' },
        ],
        total: linkedOrdersCount,
      }
    },
    listMemberLevels: () => pendingLevels.promise,
    listLoginLogs: async () => [],
    getTelegramBinding: async () => ({ bound: false }),
    bindTelegram: async () => ({ bound: true }),
    bindTelegramMiniApp: async () => ({ bound: true }),
    unbindTelegram: async () => {},
  })

  const ensureGuestOrderSync = async () => {
    syncAttempt += 1
    syncSnapshot.value = { status: 'pending', result: null }
    await Promise.resolve()
    if (syncAttempt === 1) {
      syncSnapshot.value = { status: 'error', result: null }
      return null
    }
    linkedOrdersCount = 2
    const result = { email_verified: true, placeholder_email: false, linked_count: 2 }
    syncSnapshot.value = { status: 'success', result }
    return result
  }

  const overview = createPersonalCenterOverviewController({
    tokenRef,
    userEmailGetter: () => 'overview@example.com',
    profileRef: profileStore.profile,
    profileErrorRef: profileStore.profileError,
    loadingOrdersRef: profileStore.loadingOrders,
    syncSnapshotRef: syncSnapshot,
    syncingRef: syncing,
    loadProfile: () => profileStore.loadProfile(),
    loadRecentOrders: (limit) => profileStore.loadRecentOrders(limit),
    loadMemberLevels: () => profileStore.loadMemberLevels(),
    ensureGuestOrderSync,
    getLoadFailedMessage: () => '加载失败',
  })

  // Start overview initialization; member levels request stays pending!
  let initFinished = false
  const initPromise = overview.initialize().then(() => {
    initFinished = true
  })

  await flushMicrotasks()
  assert.equal(initFinished, false, 'initialize is still waiting on loadMemberLevels')
  assert.equal(profileStore.ordersTotal.value, 0)
  assert.equal(syncSnapshot.value?.status, 'error')

  // Child panel (e.g. OrdersPanel) retries guest sync and succeeds WHILE loadMemberLevels is still pending!
  await ensureGuestOrderSync()
  await flushMicrotasks()

  // Direct numeric assertion before member levels resolves!
  assert.equal(initFinished, false, 'loadMemberLevels is still pending')
  assert.strictEqual(profileStore.ordersTotal.value, 2)
  assert.equal(profileStore.recentOrders.value.length, 2)

  pendingLevels.resolve([])
  await initPromise
  assert.equal(initFinished, true)
  assert.strictEqual(profileStore.ordersTotal.value, 2)
  overview.dispose()
})

test('useOrderDetail controller clears stale detail on order_no/token switch and ignores slow responses from previous order or token', async () => {
  const orderNoRef = ref('ORD-1')
  const tokenRef = ref('tok-A')
  let missingRedirectCount = 0

  const detailReq1 = deferred<any>()
  const detailReq2 = deferred<any>()
  const detailReqB = deferred<any>()

  const controller = createOrderDetailController({
    getOrderNo: () => orderNoRef.value,
    getToken: () => tokenRef.value,
    ensureGuestOrderSync: async () => null,
    fetchDetail: (orderNo, token) => {
      if (orderNo === 'ORD-1' && token === 'tok-A') return detailReq1.promise
      if (orderNo === 'ORD-2' && token === 'tok-A') return detailReq2.promise
      if (orderNo === 'ORD-2' && token === 'tok-B') return detailReqB.promise
      throw new Error(`unexpected ${orderNo} ${token}`)
    },
    onMissingOrderNo: () => {
      missingRedirectCount += 1
    },
    getFallbackErrorMessage: () => '订单不存在',
  })

  // 1. Start loading ORD-1 (slow)
  const load1 = controller.loadOrder()
  await flushMicrotasks()
  assert.equal(controller.loading.value, true)

  // 2. Switch route to ORD-2 before ORD-1 resolves
  orderNoRef.value = 'ORD-2'
  await flushMicrotasks()
  assert.equal(controller.order.value, null)
  assert.equal(controller.loading.value, true)

  // 3. Slow ORD-1 finishes FIRST while ORD-2 is still pending -> must NOT overwrite order or set loading=false!
  detailReq1.resolve({ order_no: 'ORD-1', total_amount: '10.00' })
  await load1
  await flushMicrotasks()
  assert.equal(controller.order.value, null)
  assert.equal(controller.loading.value, true)

  // 4. ORD-2 resolves -> writes ORD-2 and sets loading=false
  detailReq2.resolve({ order_no: 'ORD-2', total_amount: '20.00' })
  await flushMicrotasks()
  assert.equal(controller.order.value?.order_no, 'ORD-2')
  assert.equal(controller.loading.value, false)

  // 5. Switch token from tok-A to tok-B -> immediately clears ORD-2 from tok-A and fetches for tok-B
  tokenRef.value = 'tok-B'
  await flushMicrotasks()
  assert.equal(controller.order.value, null)
  assert.equal(controller.loading.value, true)

  detailReqB.resolve({ order_no: 'ORD-2', total_amount: '20.00', owner: 'B' })
  await flushMicrotasks()
  assert.equal(controller.order.value?.owner, 'B')
  assert.equal(controller.loading.value, false)
  assert.equal(missingRedirectCount, 0)

  controller.dispose()
})

test('accountSessionKey never embeds raw token, stays stable across same-account 2FA token renewal and profile reload, and changes on account switch', async () => {
  const tokenRef = ref('tok-A-initial')
  const userRef = ref<any>({ id: 1, email: 'alice@example.com' })
  let explicitRenewal: { from: string; to: string } | null = null

  const tracker = createAccountSessionKeyTracker({
    tokenRef,
    userRef,
    isExplicitTokenRenewal: (prev, next) =>
      Boolean(explicitRenewal && explicitRenewal.from === prev && explicitRenewal.to === next),
  })

  const initialKey = tracker.sessionKey.value
  assert.equal(initialKey, 'acct:1')
  assert.equal(initialKey.includes('tok-A'), false)

  let profileFetchTokens: string[] = []
  const store = createUserProfileSession({
    tokenRef,
    accountSessionKeyRef: tracker.sessionKey,
    syncUserProfile: (data) => {
      userRef.value = { ...userRef.value, ...data }
    },
    fetchCurrentProfile: async (token) => {
      profileFetchTokens.push(token)
      return {
        id: userRef.value?.id ?? 1,
        email: userRef.value?.email ?? 'alice@example.com',
        nickname: 'Alice',
        email_change_mode: 'change_with_old_and_new',
        password_change_mode: 'change_with_old',
      }
    },
    updateProfile: async () => ({ id: 1, email: 'alice@example.com' }),
    sendChangeEmailCode: async () => {},
    changeEmail: async () => ({ id: 1, email: 'alice-new@example.com' }),
    changePassword: async () => {},
    listOrders: async () => ({ items: [], total: 0 }),
    listMemberLevels: async () => [],
    listLoginLogs: async () => [{ id: 11, user_id: 1, email: 'alice@example.com', status: 'success' }],
    getTelegramBinding: async () => ({ bound: true, username: 'alice_tg' }),
    bindTelegram: async () => ({ bound: true }),
    bindTelegramMiniApp: async () => ({ bound: true }),
    unbindTelegram: async () => {},
  })

  await store.loadProfile()
  await store.loadRecentLoginLogs(5)
  await store.loadTelegramBinding()
  assert.equal(store.profile.value?.email_change_mode, 'change_with_old_and_new')
  assert.equal(store.recentLoginLogs.value.length, 1)
  assert.equal(store.telegramBinding.value?.username, 'alice_tg')

  // Simulate 2FA enable rotating token for the SAME user (id: 1)
  explicitRenewal = { from: 'tok-A-initial', to: 'tok-A-after-2fa' }
  tokenRef.value = 'tok-A-after-2fa'

  // Key MUST stay identical so SecurityPanel & TwoFactorSection do NOT unmount, and profile/canManagePassword must NOT blank out!
  assert.equal(tracker.sessionKey.value, initialKey)
  assert.notEqual(store.profile.value, null, 'profile must remain available during same-account token renewal')
  assert.equal(store.profile.value?.email_change_mode, 'change_with_old_and_new')
  assert.equal(store.recentLoginLogs.value.length, 1)
  assert.equal(store.telegramBinding.value?.username, 'alice_tg')

  // Reloading profile under renewed token uses new token and keeps key stable
  assert.equal(await store.loadProfile(), true)
  assert.deepEqual(profileFetchTokens, ['tok-A-initial', 'tok-A-after-2fa'])
  assert.equal(tracker.sessionKey.value, initialKey)

  // Switching to User B (id: 2) MUST immediately change key and wipe User A's profile/logs/telegram
  explicitRenewal = null
  userRef.value = { id: 2, email: 'bob@example.com' }
  tokenRef.value = 'tok-B'
  assert.notEqual(tracker.sessionKey.value, initialKey)
  assert.equal(tracker.sessionKey.value, 'acct:2')
  assert.equal(store.profile.value, null)
  assert.deepEqual(store.recentLoginLogs.value, [])
  assert.equal(store.telegramBinding.value, null)

  // Logging out transitions to 'anon'
  userRef.value = null
  tokenRef.value = ''
  assert.equal(tracker.sessionKey.value, 'anon')
})
