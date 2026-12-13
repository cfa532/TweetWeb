<script setup lang="ts">
import { onMounted, ref, computed } from 'vue';
import type { PropType } from 'vue'
import { useRoute, useRouter } from 'vue-router';
import { formatTimeDifference } from '@/lib';
import { requireLoginForWritableAction } from '@/lib/authNavigation';
import { LoadingSpinner, UserAvatar } from '@/components';
import { useTweetStore } from '@/stores';

const props = defineProps({ 
    userId: {type: String as PropType<MimeiId>, required: true},
    showDetail: {type: Boolean, required: false, default: true},
    showFollowButton: {type: Boolean, required: false, default: false},
})
const emit = defineEmits<{
  (e: 'resolve-failed', userId: MimeiId): void
}>()
const router = useRouter()
const route = useRoute()
const tweetStore = useTweetStore()
const user = ref<User | null>(null)
const isLoading = ref(true)
// Follow state lives in the store, shared with the profile header and other lists.
const isFollowing = computed(() => tweetStore.isFollowing(props.userId))
const isTogglingFollow = computed(() => tweetStore.isFollowPending(props.userId))

const canShowFollowButton = computed(() => {
  return props.showFollowButton &&
    (!!user.value || isFollowing.value || isTogglingFollow.value) &&
    props.userId !== tweetStore.loginUser?.mid
})

/** Bold name — use username when display name is missing (same as ItemHeader). */
const rowDisplayName = computed(() => {
  const u = user.value
  if (!u) return props.userId
  const name = u.name
  if (name != null && String(name).trim() !== '') return name
  const un = u.username
  if (un != null && String(un).trim() !== '') return un
  return ''
})

// Show cached data immediately if available, otherwise load from server
const cachedUser = tweetStore.getCachedUserForDisplay(props.userId)
if (cachedUser) {
    user.value = cachedUser
    isLoading.value = false
}

onMounted(async () => {
    // A persisted cache copy has no providerIp/client (stripped on write), so it
    // is display data only; getUser() returns at once when a route is already live
    // and otherwise resolves one, which the avatar hint reports as Base IP.
    if (user.value) {
        if (user.value.providerIp && user.value.client) return
        try {
            user.value = await tweetStore.getUser(props.userId) ?? user.value
        } catch (error) {
            console.error('Failed to resolve user route:', error)
        }
        return
    }
    if (tweetStore.sessionBlockedUserIds.has(props.userId)) {
        isLoading.value = false
        if (!canShowFollowButton.value) emit('resolve-failed', props.userId)
        return
    }
    try {
        const userData = await Promise.race([
            tweetStore.getUser(props.userId),
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 15000))
        ])
        user.value = userData || null
    } catch (error) {
        console.error('Failed to load user:', error)
    } finally {
        isLoading.value = false
        // Dropped and blocked for the session, unless kept so it can be unfollowed.
        if (!user.value && !canShowFollowButton.value) {
            tweetStore.sessionBlockedUserIds.add(props.userId)
            emit('resolve-failed', props.userId)
        }
    }
})

function openUserPage(userId: string) {
    useTweetStore().addFollowing(userId)
    router.push(`/author/${userId}`)
}

async function onToggleFollow(event: Event) {
    event.stopPropagation()
    if (isTogglingFollow.value || (!user.value && !isFollowing.value)) return
    if (!requireLoginForWritableAction(!!tweetStore.loginUser, router, route.fullPath)) return

    await tweetStore.toggleFollowing(props.userId)
    // An unresolvable user's row was kept only so it could be unfollowed.
    if (!isFollowing.value && !user.value) emit('resolve-failed', props.userId)
}
</script>
<template>
  <!-- Loading state: a spinner in the avatar and stacked name/username bars, as on
       Android. Bootstrap's bg-light matched the row's own background and hid it. -->
  <div v-if="isLoading" class="tweet-header d-flex align-items-start">
    <div class="avatar me-2">
      <div class="user-row-placeholder-avatar rounded-circle">
        <LoadingSpinner size="sm" />
      </div>
    </div>
    <div class="user-info flex-grow-1">
      <div class="user-row-placeholder-bar rounded" style="height: 16px; width: 120px; margin-bottom: 6px;"></div>
      <div class="user-row-placeholder-bar user-row-placeholder-bar-light rounded" style="height: 14px; width: 80px;"></div>
    </div>
  </div>

  <div v-else-if="user || canShowFollowButton" class="tweet-header d-flex align-items-start" @click.stop="user && openUserPage(user.mid)">
    <div v-if="user" class="avatar me-2">
      <UserAvatar :user="user" :alt="$t('media.userAvatar')" class="rounded-circle" />
    </div>

    <!-- User Info -->
    <div class="user-info flex-grow-1">
      <!-- Username, Alias, and Time -->
      <div class="username-alias-time">
        <span class="username fw-bold">{{ rowDisplayName }}</span>
        <span v-if="user" class="alias text-muted">@{{ user.username }}</span>
        <span v-if="user" class="time text-muted">- {{ formatTimeDifference(user.timestamp as number) }}</span>
      </div>

      <!-- Followers and Friends Links -->
      <div v-if="showDetail && user" class="links mt-1">
        <span class="alias text-muted">{{ user.profile }}</span>
      </div>
    </div>
    <button
      v-if="canShowFollowButton"
      class="follow-btn"
      :class="{ 'is-following': isFollowing }"
      :disabled="isTogglingFollow"
      @click.stop="onToggleFollow"
    >
      {{ isFollowing ? $t('profile.unfollow') : $t('profile.follow') }}
    </button>
  </div>

</template>
<style>
.user-row-placeholder-avatar {
  width: 40px;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--bs-gray-200);
}

.user-row-placeholder-bar {
  background-color: var(--bs-gray-300);
}

.user-row-placeholder-bar-light {
  background-color: var(--bs-gray-200);
}

.tweet-header {
  display: flex;
  align-items: center;
  cursor: pointer;
}

.avatar {
  display: flex;
  align-items: center;
}

.avatar img {
  object-fit: cover;
  width: 40px;
  height: 40px;
  cursor: pointer;
}
.text-muted {
  font-size: 0.9rem;
}
.user-info {
  line-height: 1.2;
  flex-grow: 1;
}

.follow-btn {
  border: 1px solid #0d6efd;
  border-radius: 999px;
  background: transparent;
  color: #0d6efd;
  font-size: 0.9rem;
  font-weight: 500;
  min-width: 92px;
  padding: 6px 14px;
  line-height: 1;
  transition: all 0.2s ease;
}

.follow-btn.is-following {
  border-color: #dc3545;
  color: #dc3545;
}

.follow-btn:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.username-alias-time {
  display: flex;
  align-items: center;
  gap: 5px;
}

.links a {
  color: #3d5563;
  text-decoration: none;
  font-size: 0.9rem;
}

.links a:hover {
  text-decoration: underline;
}
</style>
