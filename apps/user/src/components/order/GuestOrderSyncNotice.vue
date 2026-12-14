<template>
  <div v-if="notices.length > 0 || showHint" class="space-y-2" data-testid="guest-order-sync-notice">
    <template v-for="kind in notices" :key="kind">
      <!-- 已找回订单时：成功提示 + 可选“还有订单没找到？”折叠开关，避免长段重复引导 -->
      <div
        v-if="kind === 'linked'"
        role="status"
        class="flex flex-col gap-2 rounded-xl border px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        :class="toneClass('linked')"
      >
        <p class="w-full leading-relaxed sm:w-auto sm:flex-1" data-testid="guest-sync-message-linked">
          {{ message('linked') }}
        </p>
        <button
          v-if="hasCollapsedUnverified"
          type="button"
          class="self-start text-xs font-semibold underline underline-offset-4 opacity-90 transition-opacity hover:opacity-100 sm:self-auto sm:shrink-0"
          :aria-expanded="moreHelpExpanded"
          data-testid="guest-sync-more-missing-toggle"
          @click="moreHelpExpanded = !moreHelpExpanded"
        >
          {{ t('guestOrderSync.moreMissing') }}
        </button>
      </div>

      <!-- 未核验提示：上下两行布局，正文占满整行，按钮在下一行自由换行；已找回订单时默认折叠 -->
      <div
        v-else-if="kind === 'unverified' && (!hasCollapsedUnverified || moreHelpExpanded)"
        role="status"
        class="flex flex-col gap-2.5 rounded-xl border px-4 py-3 text-sm"
        :class="toneClass('unverified')"
        data-testid="guest-sync-unverified-card"
      >
        <p class="w-full leading-relaxed" data-testid="guest-sync-message-unverified">
          {{ message('unverified') }}
        </p>
        <div class="flex w-full flex-wrap items-center gap-2">
          <Button as-child variant="outline" size="sm" class="rounded-full">
            <router-link to="/guest/orders">{{ t('guestOrderSync.guestLookup') }}</router-link>
          </Button>
          <Button type="button" variant="outline" size="sm" class="rounded-full" :disabled="syncing" @click="emit('retry')">
            {{ t('guestOrderSync.refreshSync') }}
          </Button>
          <Button
            v-if="emailVerificationEnabled"
            as-child
            variant="outline"
            size="sm"
            class="rounded-full"
          >
            <router-link :to="forgotRoute">{{ t('guestOrderSync.reverifyReset') }}</router-link>
          </Button>
        </div>
      </div>

      <!-- 占位邮箱 / 同步失败：上下两行（宽屏同行），正文不与按钮挤占 -->
      <div
        v-else-if="kind === 'placeholder' || kind === 'failed'"
        :role="kind === 'failed' ? 'alert' : 'status'"
        class="flex flex-col items-start gap-2.5 rounded-xl border px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        :class="toneClass(kind)"
      >
        <p class="w-full leading-relaxed sm:w-auto sm:flex-1" :data-testid="`guest-sync-message-${kind}`">
          {{ message(kind) }}
        </p>
        <Button v-if="kind === 'placeholder'" as-child variant="outline" size="sm" class="rounded-full sm:shrink-0">
          <router-link to="/me/security">{{ t('guestOrderSync.bindEmail') }}</router-link>
        </Button>
        <Button
          v-else
          type="button"
          variant="outline"
          size="sm"
          class="rounded-full sm:shrink-0"
          :disabled="syncing"
          @click="emit('retry')"
        >
          {{ t('guestOrderSync.retry') }}
        </Button>
      </div>
    </template>

    <p v-if="showHint" class="text-xs leading-relaxed text-muted-foreground">{{ t('guestOrderSync.hint') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { useAppStore } from '../../stores/app'
import { useGuestOrderSync } from '../../composables/useGuestOrderSync'
import { resolveSafeAuthRedirect, type GuestOrderSyncNoticeKind } from '../../utils/guestOrderSync'

const props = withDefaults(defineProps<{ hint?: boolean }>(), { hint: false })
const emit = defineEmits<{ retry: [] }>()
const route = useRoute()
const appStore = useAppStore()
const { t } = useI18n()
const { snapshot, notices, linkedCount, syncing } = useGuestOrderSync()

const moreHelpExpanded = ref(false)

const emailVerificationEnabled = computed(() => appStore.config?.email_verification_enabled !== false)
const forgotRoute = computed(() => ({
  path: '/auth/forgot',
  query: { redirect: resolveSafeAuthRedirect(route.fullPath, '/me/orders') },
}))

// 已找回订单且同时存在未核验提示时，默认折叠未核验引导为“还有订单没找到？”
const hasCollapsedUnverified = computed(
  () => notices.value.includes('linked') && notices.value.includes('unverified'),
)

watch(
  () => snapshot.value,
  (next) => {
    if (!next) {
      moreHelpExpanded.value = false
    }
  },
)

// 一般性找回提示仅在无其他提示时显示，避免重复。
const showHint = computed(() => props.hint && notices.value.length === 0)

const message = (kind: GuestOrderSyncNoticeKind) => {
  if (kind === 'linked') return t('guestOrderSync.linked', { count: linkedCount.value })
  if (kind === 'unverified') {
    return t(emailVerificationEnabled.value ? 'guestOrderSync.unverified' : 'guestOrderSync.unverifiedNoReset')
  }
  return t(`guestOrderSync.${kind}`)
}

const toneClass = (kind: GuestOrderSyncNoticeKind) => {
  switch (kind) {
    case 'linked':
      return 'border-success/30 bg-success-soft text-success'
    case 'placeholder':
      return 'border-warning/30 bg-warning-soft text-foreground'
    case 'failed':
      return 'border-destructive/30 bg-card text-muted-foreground'
    default:
      return 'border-primary/20 bg-primary/5 text-foreground'
  }
}
</script>
