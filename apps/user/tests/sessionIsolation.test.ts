import test from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import {
  CACHED_USER_PROFILE_ALLOWED_KEYS,
  createAccountSessionKeyTracker,
  createPersonalCenterOverviewController,
  createUserProfileSession,
  evaluateCrossTabStorageChange,
  parseAndSanitizeStoredUserProfile,
  reconcileInitialAuthStorage,
  sanitizeCachedUserProfile,
  type OverviewSyncSnapshot,
  type ProfileSessionUserData,
} from '../src/utils/userProfileSession.ts'
import { createOrderDetailController } from '../src/utils/orderDetailSession.ts'
import {
  captureForgotSessionSnapshot,
  createGuestOrderSyncSession,
  type GuestOrderSyncPayload,
} from '../src/utils/guestOrderSync.ts'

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

test('changeEmail invalidates in-flight GET /me and saveProfile Promises/loading states, blocks old-email guest password resend, and links new email', async () => {
  const tokenRef = ref('tok-rebind-7')
  const userRef = ref<any>({ id: 7, email: 'old@example.com', email_verified_at: null })
  let storedProfile = JSON.stringify({ id: 7, email: 'old@example.com' })
  const slowGetMe = deferred<ProfileSessionUserData>()
  const freshGetMe = deferred<ProfileSessionUserData>()
  const slowSaveProfile = deferred<ProfileSessionUserData>()
  let getMeCallCount = 0

  const profileStore = createUserProfileSession({
    tokenRef,
    syncUserProfile: (data, expectedToken) => {
      if (expectedToken === tokenRef.value) {
        const sanitized = sanitizeCachedUserProfile({ ...userRef.value, ...data })
        userRef.value = sanitized
        storedProfile = JSON.stringify(sanitized)
      }
    },
    fetchCurrentProfile: () => {
      getMeCallCount += 1
      return getMeCallCount === 1 ? slowGetMe.promise : freshGetMe.promise
    },
    updateProfile: () => slowSaveProfile.promise,
    sendChangeEmailCode: async () => {},
    changeEmail: async () => ({
      id: 7,
      email: 'new@example.com',
      nickname: 'ReboundUser',
      email_verified_at: '2026-12-15T02:00:00Z',
    }),
    changePassword: async () => {},
    listOrders: async () => ({ items: [], total: 0 }),
    listMemberLevels: async () => [],
    listLoginLogs: async () => [],
    getTelegramBinding: async () => ({ bound: false }),
    bindTelegram: async () => ({ bound: true }),
    bindTelegramMiniApp: async () => ({ bound: true }),
    unbindTelegram: async () => {},
  })

  const sentSyncCalls: Array<{ payload: GuestOrderSyncPayload; token: string }> = []
  const firstOldEmailSync = deferred<unknown>()
  let guestStored: string | null = null

  const syncSession = createGuestOrderSyncSession({
    tokenRef,
    userRef,
    readStorageToken: () => tokenRef.value,
    readStoredProfile: () => storedProfile,
    readStoredAuth: () => guestStored,
    loadProfile: () => profileStore.loadProfile(),
    request: (payload, token) => {
      sentSyncCalls.push({ payload, token })
      if (sentSyncCalls.length === 1) return firstOldEmailSync.promise
      return Promise.resolve({ email_verified: true, placeholder_email: false, linked_count: 1 })
    },
  })
  const syncState = syncSession.useSession()

  // 1. Start slow GET /me, slow saveProfile, and an in-flight sync + queued password sync for old@example.com
  const staleProfilePromise = profileStore.loadProfile()
  const staleSavePromise = profileStore.saveProfile({ nickname: 'OldNick' })
  assert.equal(profileStore.loadingProfile.value, true)
  assert.equal(profileStore.savingProfile.value, true)

  const initialOldSync = syncState.ensureGuestOrderSync()
  guestStored = JSON.stringify({ email: 'old@example.com', order_password: 'OldEmailSecretPassword!1' })
  const queuedOldPasswordSync = syncState.ensureGuestOrderSync()
  assert.equal(sentSyncCalls.length, 1)

  // 2. Email rebind succeeds BEFORE slow GET /me, slow saveProfile, or initialOldSync resolves!
  assert.equal(await profileStore.changeEmail({ new_email: 'new@example.com', new_code: '888888' }), true)
  assert.equal(profileStore.loadingProfile.value, false, 'changeEmail must clear stale loadingProfile')
  assert.equal(profileStore.savingProfile.value, false, 'changeEmail must clear stale savingProfile')
  assert.equal(profileStore.profile.value?.email, 'new@example.com')
  assert.equal(userRef.value?.email, 'new@example.com')

  // Subsequent loadProfile() must NOT reuse invalidated inFlightProfile Promise!
  const freshProfilePromise = profileStore.loadProfile()
  assert.notEqual(freshProfilePromise, staleProfilePromise)
  assert.equal(profileStore.loadingProfile.value, true)

  // 3. New email can immediately sync without waiting on old email's pending request and without sending old password
  const newEmailSyncResult = await syncState.ensureGuestOrderSync({ force: true })
  assert.deepEqual(newEmailSyncResult, { email_verified: true, placeholder_email: false, linked_count: 1 })

  // 4. Now resolve all stale pre-rebind requests with old@example.com -> MUST be completely ignored!
  slowGetMe.resolve({ id: 7, email: 'old@example.com', nickname: 'StaleMe' })
  slowSaveProfile.resolve({ id: 7, email: 'old@example.com', nickname: 'StaleSave' })
  firstOldEmailSync.resolve({ email_verified: false, placeholder_email: false, linked_count: 0 })

  assert.equal(await staleProfilePromise, false)
  assert.equal(await staleSavePromise, false)
  assert.equal(await initialOldSync, null)
  assert.equal(await queuedOldPasswordSync, null)

  assert.equal(profileStore.loadingProfile.value, true, 'stale GET /me finally must not clear fresh loadProfile loading state')
  assert.equal(profileStore.profile.value?.email, 'new@example.com')
  assert.equal(userRef.value?.email, 'new@example.com')

  freshGetMe.resolve({ id: 7, email: 'new@example.com', nickname: 'ReboundUser', email_verified_at: '2026-12-15T02:00:00Z' })
  assert.equal(await freshProfilePromise, true)
  assert.equal(profileStore.loadingProfile.value, false)

  // Verify old@example.com's order_password was NEVER sent!
  assert.equal(
    sentSyncCalls.some((c) => c.payload.order_password === 'OldEmailSecretPassword!1'),
    false,
    'stale profile or queued sync must never send old email guest order password',
  )
})

test('cross-tab storage evaluator evicts stale session and challenge on logout/switch/clear without affecting unrelated keys', () => {
  // Unrelated key (e.g. locale) leaves session & challenge untouched
  assert.deepEqual(
    evaluateCrossTabStorageChange({
      key: 'locale',
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      hasChallenge: false,
      storageToken: 'tok-A',
      storageProfile: JSON.stringify({ id: 1, email: 'alice@example.com' }),
    }),
    { clearChallenge: false, evictInMemory: false, syncedProfile: null },
  )

  // Other tab logged out (user_token removed)
  assert.deepEqual(
    evaluateCrossTabStorageChange({
      key: 'user_token',
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      hasChallenge: true,
      storageToken: null,
      storageProfile: null,
    }),
    { clearChallenge: true, evictInMemory: true, syncedProfile: null },
  )

  // Other tab switched account (tok-A -> tok-B)
  assert.deepEqual(
    evaluateCrossTabStorageChange({
      key: 'user_token',
      piniaToken: 'tok-A',
      piniaUser: { id: 1, email: 'alice@example.com' },
      hasChallenge: false,
      storageToken: 'tok-B',
      storageProfile: JSON.stringify({ id: 2, email: 'bob@example.com' }),
    }),
    { clearChallenge: true, evictInMemory: true, syncedProfile: null },
  )

  // Other tab cleared storage while this tab was on unauthenticated 2FA challenge step
  assert.deepEqual(
    evaluateCrossTabStorageChange({
      key: null,
      piniaToken: '',
      piniaUser: null,
      hasChallenge: true,
      storageToken: null,
      storageProfile: null,
    }),
    { clearChallenge: true, evictInMemory: false, syncedProfile: null },
  )
})

test('user_profile whitelist strips total_spent/total_recharged and upgrades legacy cache while profile store keeps member upgradeProgress', async () => {
  const legacyRaw = JSON.stringify({
    id: 2,
    email: 'bob@example.com',
    nickname: 'Bob',
    email_verified_at: '2026-12-15T00:00:00Z',
    locale: 'zh-CN',
    member_level_id: 1,
    total_spent: '188.50',
    total_recharged: '500.00',
    email_change_mode: 'change_with_old_and_new',
    password_change_mode: 'change_with_old',
    wallet_balance: '9999.00',
  })

  const upgraded = parseAndSanitizeStoredUserProfile(legacyRaw)
  assert.equal(upgraded.needsStorageRewrite, true)
  assert.ok(upgraded.profile)
  assert.equal('total_spent' in (upgraded.profile as Record<string, unknown>), false)
  assert.equal('total_recharged' in (upgraded.profile as Record<string, unknown>), false)
  assert.equal('wallet_balance' in (upgraded.profile as Record<string, unknown>), false)
  for (const key of Object.keys(upgraded.profile!)) {
    assert.ok((CACHED_USER_PROFILE_ALLOWED_KEYS as readonly string[]).includes(key), `unexpected cached key: ${key}`)
  }

  const cleanJson = JSON.stringify(upgraded.profile)
  assert.equal(parseAndSanitizeStoredUserProfile(cleanJson).needsStorageRewrite, false)

  // Member upgrade progress continues to read total_spent & total_recharged from userProfileStore in memory
  const tokenRef = ref('tok-bob')
  const profileStore = createUserProfileSession({
    tokenRef,
    syncUserProfile: () => {},
    fetchCurrentProfile: async () => ({
      id: 2,
      email: 'bob@example.com',
      nickname: 'Bob',
      member_level_id: 1,
      total_recharged: '150.00',
      total_spent: '80.00',
    }),
    updateProfile: async () => ({ id: 2, email: 'bob@example.com' }),
    sendChangeEmailCode: async () => {},
    changeEmail: async () => ({ id: 2, email: 'bob@example.com' }),
    changePassword: async () => {},
    listOrders: async () => ({ items: [], total: 0 }),
    listMemberLevels: async () => [
      {
        id: 1,
        name: { 'zh-CN': '标准会员' },
        slug: 'standard',
        icon: '',
        discount_rate: 100,
        recharge_threshold: 0,
        spend_threshold: 0,
        is_default: true,
        sort_order: 1,
      },
      {
        id: 2,
        name: { 'zh-CN': '黄金会员' },
        slug: 'gold',
        icon: '',
        discount_rate: 95,
        recharge_threshold: 300,
        spend_threshold: 200,
        is_default: false,
        sort_order: 2,
      },
    ],
    listLoginLogs: async () => [],
    getTelegramBinding: async () => ({ bound: false }),
    bindTelegram: async () => ({ bound: true }),
    bindTelegramMiniApp: async () => ({ bound: true }),
    unbindTelegram: async () => {},
  })

  await Promise.all([profileStore.loadProfile(), profileStore.loadMemberLevels()])
  assert.deepEqual(profileStore.upgradeProgress.value, {
    rechargePercent: 50,
    spendPercent: 40,
    recharged: 150,
    spent: 80,
    rechargeThreshold: 300,
    spendThreshold: 200,
  })
})

test('reconcileInitialAuthStorage removes orphan legacy financial user_profile when user_token is absent while preserving business storage and concurrent sessions', () => {
  const createMemoryStorage = (seed: Record<string, string>) => {
    const map = new Map<string, string>(Object.entries(seed))
    return {
      map,
      adapter: {
        getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
        setItem: (key: string, value: string) => {
          map.set(key, String(value))
        },
        removeItem: (key: string) => {
          map.delete(key)
        },
      },
    }
  }

  // 1. Orphan legacy financial user_profile with NO user_token -> user_profile deleted completely, business keys untouched
  const orphanFinancial = createMemoryStorage({
    user_profile: JSON.stringify({
      id: 1,
      email: 'former@example.com',
      nickname: 'FormerAccount',
      member_level_id: 2,
      total_spent: '988.50',
      total_recharged: '1500.00',
      wallet_balance: '420.00',
    }),
    guest_order_auth: JSON.stringify({ email: 'guest@example.com', order_password: 'GuestSecret!1' }),
    cart_items: JSON.stringify([{ productId: 99, skuId: 991, quantity: 1 }]),
    locale: 'zh-CN',
    'dj-storefront-template': 'vault',
  })

  const bootStateNoToken = reconcileInitialAuthStorage(orphanFinancial.adapter)
  assert.deepEqual(bootStateNoToken, { token: '', user: null })
  assert.equal(orphanFinancial.adapter.getItem('user_token'), null)
  assert.equal(orphanFinancial.adapter.getItem('user_profile'), null, 'orphan user_profile must be completely removed')
  assert.equal(
    orphanFinancial.adapter.getItem('guest_order_auth'),
    JSON.stringify({ email: 'guest@example.com', order_password: 'GuestSecret!1' }),
    'guest_order_auth business data must never be deleted',
  )
  assert.equal(
    orphanFinancial.adapter.getItem('cart_items'),
    JSON.stringify([{ productId: 99, skuId: 991, quantity: 1 }]),
    'cart_items business data must never be deleted',
  )
  assert.equal(orphanFinancial.adapter.getItem('locale'), 'zh-CN')
  assert.equal(orphanFinancial.adapter.getItem('dj-storefront-template'), 'vault')

  // Unauthenticated forgot-password session baseline is immediately consistent after orphan profile cleanup
  const forgotBaseline = captureForgotSessionSnapshot({
    piniaToken: bootStateNoToken.token,
    piniaUser: bootStateNoToken.user,
    storageToken: orphanFinancial.adapter.getItem('user_token'),
    storageProfile: orphanFinancial.adapter.getItem('user_profile'),
  })
  assert.equal(forgotBaseline.wasAuthenticated, false)
  assert.equal(forgotBaseline.consistentAtStart, true)

  // 2. Whitespace-only user_token + orphan white-listed user_profile -> both purged cleanly
  const whitespaceTokenStorage = createMemoryStorage({
    user_token: '   ',
    user_profile: JSON.stringify({ id: 1, email: 'former@example.com', nickname: 'FormerAccount' }),
  })
  assert.deepEqual(reconcileInitialAuthStorage(whitespaceTokenStorage.adapter), { token: '', user: null })
  assert.equal(whitespaceTokenStorage.adapter.getItem('user_token'), null)
  assert.equal(whitespaceTokenStorage.adapter.getItem('user_profile'), null)

  // 3. Concurrent cross-tab login before re-check -> never deletes the newly written session's user_profile
  let tokenReadCount = 0
  const concurrentMap = new Map<string, string>([
    ['user_profile', JSON.stringify({ id: 9, email: 'newtab@example.com', nickname: 'NewTabUser' })],
  ])
  const concurrentState = reconcileInitialAuthStorage({
    getItem: (key: string) => {
      if (key === 'user_token') {
        tokenReadCount += 1
        if (tokenReadCount >= 2) {
          concurrentMap.set('user_token', 'tok-concurrent-new')
        }
      }
      return concurrentMap.has(key) ? concurrentMap.get(key)! : null
    },
    setItem: (key: string, value: string) => {
      concurrentMap.set(key, value)
    },
    removeItem: (key: string) => {
      concurrentMap.delete(key)
    },
  })
  assert.deepEqual(concurrentState, { token: '', user: null })
  assert.equal(concurrentMap.get('user_token'), 'tok-concurrent-new')
  assert.ok(concurrentMap.get('user_profile')?.includes('newtab@example.com'))

  // 4. Active user_token + legacy financial user_profile -> sanitizes in place and strips total_spent/total_recharged
  const activeLegacy = createMemoryStorage({
    user_token: 'tok-active-bob',
    user_profile: JSON.stringify({
      id: 2,
      email: 'bob@example.com',
      nickname: 'Bob',
      member_level_id: 1,
      total_spent: '320.00',
      total_recharged: '600.00',
      wallet_balance: '280.00',
    }),
  })
  const activeBoot = reconcileInitialAuthStorage(activeLegacy.adapter)
  assert.equal(activeBoot.token, 'tok-active-bob')
  assert.deepEqual(activeBoot.user, {
    id: 2,
    email: 'bob@example.com',
    nickname: 'Bob',
    member_level_id: 1,
  })
  const persistedActiveProfile = JSON.parse(activeLegacy.adapter.getItem('user_profile') || '{}')
  assert.equal('total_spent' in persistedActiveProfile, false)
  assert.equal('total_recharged' in persistedActiveProfile, false)
  assert.equal('wallet_balance' in persistedActiveProfile, false)
  assert.equal(persistedActiveProfile.email, 'bob@example.com')
})
