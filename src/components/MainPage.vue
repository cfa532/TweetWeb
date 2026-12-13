<script setup lang='ts'>
import { computed, onMounted, onActivated, onDeactivated, ref, onUnmounted, watch } from 'vue';
defineOptions({ name: 'MainPage' })
import { useRouter, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useTweetStore } from '@/stores';
import { AppHeader } from '@/views';
import { LoadingSpinner, PageLayout, TweetList, UserAvatar } from '@/components';
import { isWeChatBrowser } from '@/lib';
import { useScrollRestore } from '@/composables/useScrollRestore';
import { TWEET_PAGE_SIZE, useTweetPagination } from '@/composables/useTweetPagination';
import { useFeedPendingCount } from '@/composables/useFeedPendingCount';
import { consumeMainFeedOpening, startFeedPolling } from '@/composables/useFeedPolling';


const { t } = useI18n();

const tweetStore = useTweetStore();
const router = useRouter();
const route = useRoute();
const {
    feedPendingCount: pendingCount,
    pendingFeedAuthors: pendingAuthors,
    syncFeedDisplayed,
} = useFeedPendingCount();
const pendingCountLabel = computed(() => pendingCount.value > 9 ? '9+' : String(pendingCount.value));
const pendingBannerText = computed(() => t(
    pendingCount.value === 1 ? 'tweet.showNewTweetCapped' : 'tweet.showNewTweetsCapped',
    { count: pendingCountLabel.value },
));
const isLoading = ref(false);
const showLoadMoreSpinner = ref(false);
const retryMessage = ref('');
const initialLoad = ref(true);
const pageNumber = ref(0);
const pageSize = TWEET_PAGE_SIZE;
const hasMoreTweets = ref(true); // Flag to track if more tweets are available
const loadError = ref(''); // Error message to display when loading fails
let lastErrorTime = 0;
let loadMoreSpinnerTimer: ReturnType<typeof setTimeout> | null = null;
const bannerVisible = ref(false);
let bannerHideTimer: ReturnType<typeof setTimeout> | null = null;
let stopFeedPolling: (() => void) | undefined;

function showBanner() {
    bannerVisible.value = true;
    if (bannerHideTimer) clearTimeout(bannerHideTimer);
    bannerHideTimer = setTimeout(() => { bannerVisible.value = false; }, 60000);
}
function hideBanner() {
    bannerVisible.value = false;
    if (bannerHideTimer) { clearTimeout(bannerHideTimer); bannerHideTimer = null; }
}

function handleFeedPollingResult(result: { feedCandidateIds: string[]; followingCandidateIds: string[] }) {
    if (route.name !== 'main') return false;
    if (isAtTop()) {
        appendNewToDisplayed(new Set(result.feedCandidateIds), true);
    } else {
        tweetStore.addFeedPendingCandidates(result.feedCandidateIds);
    }
    tweetStore.addFeedPendingCandidates(result.followingCandidateIds);
    return true;
}

function numericTimestamp(value: string | number | undefined): number | null {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) ? timestamp : null;
}

async function consumeShowNewQuery() {
    if (!route.query.showNew) return false;
    await router.replace({ path: '/' });
    await showPendingTweets(false);
    return true;
}

function startLoadMoreSpinnerDelay() {
    clearLoadMoreSpinnerDelay();
    // Only show spinner if loading takes longer than 1s.
    loadMoreSpinnerTimer = setTimeout(() => {
        if (isLoading.value && !initialLoad.value) {
            showLoadMoreSpinner.value = true;
        }
    }, 1000);
}

function clearLoadMoreSpinnerDelay() {
    if (loadMoreSpinnerTimer) {
        clearTimeout(loadMoreSpinnerTimer);
        loadMoreSpinnerTimer = null;
    }
    showLoadMoreSpinner.value = false;
}

function isAtTop(threshold = 8) {
    return window.scrollY <= threshold;
}

async function loadMoreTweets() {
    if (isLoading.value || !hasMoreTweets.value) return;

    isLoading.value = true;
    if (!initialLoad.value) {
        startLoadMoreSpinnerDelay();
    }
    loadError.value = '';
    const loadedPageNumber = pageNumber.value;
    const feedCandidateIds = new Set<string>();
    const routePageZeroToBanner = loadedPageNumber === 0 && !isAtTop();

    try {
        const user = tweetStore.loginUser;
        if (!user) {
            router.replace(`/author/${tweetStore.followings[0]}`);
            return;
        }
        const shouldUpdateFollowingTweets =
            loadedPageNumber === 0 && consumeMainFeedOpening();
        const tweetsLoaded = await tweetStore.getTweetFeed(user, loadedPageNumber, pageSize, {
            candidateIds: feedCandidateIds,
            knownIds: loadedPageNumber > 0 ? knownIdsAround(loadedPageNumber) : undefined,
        });

        // Render the feed read before waiting for following-account synchronization.
        if (routePageZeroToBanner) {
            tweetStore.addFeedPendingCandidates(feedCandidateIds);
        } else {
            appendNewToDisplayed(feedCandidateIds);
        }

        // Keep the opening sequence ordered like the mobile clients: finish the
        // main feed read before updating the following-tweets state.
        if (shouldUpdateFollowingTweets) {
            try {
                const candidateIds = await tweetStore.updateFollowingTweets({
                    showLoginError: false,
                    pageNumber: 0,
                    pageSize,
                });
                tweetStore.addFeedPendingCandidates(candidateIds);
            } catch (error) {
                console.error('Main-feed opening updateFollowingTweets failed:', error);
            }
        }

        if (tweetsLoaded === null) throw new Error('Tweet feed request failed');
        if (tweetsLoaded > 0) {
            if (tweetsLoaded < pageSize) {
                hasMoreTweets.value = false;
            } else {
                hasMoreTweets.value = true;
            }
            pageNumber.value++;
        } else {
            console.log('No more tweets available from backend.');
            hasMoreTweets.value = false;
        }
    } catch (error) {
        console.error('Error loading more tweets:', error);
        loadError.value = t('tweet.loadMoreError');
        lastErrorTime = Date.now();
    } finally {
        clearLoadMoreSpinnerDelay();
        isLoading.value = false;
    }
}

// Persist & restore the feed's scroll position without the top-then-position
// flash on back-navigation (synchronous, keep-alive DOM) and reload (page in
// content first). See composables/useScrollRestore.ts.
const { restoring: isRestoringFeed, restoreAfterLoad } = useScrollRestore('main', {
    // A failed page stays retryable, but must stop automatic scroll-restoration paging.
    hasMore: () => hasMoreTweets.value && !loadError.value,
    loadMore: loadMoreTweets,
});

// The mid the currently-displayed feed was loaded for. Used by onActivated to
// detect a login-user change while this component is kept alive (<keep-alive>).
const loadedForUser = ref<string | null>(null)

onMounted(async () => {
    // Guest user: redirect to the default user's profile page
    if (!tweetStore.loginUser) {
        router.replace(`/author/${tweetStore.followings[0]}`);
        return;
    }
    const hasShowNewIntent = route.query.showNew != null;
    if (!hasShowNewIntent) {
        tweetStore.clearFeedPendingCandidates();
    }
    loadedForUser.value = tweetStore.loginUser.mid

    // Profile tweets share the store, so their presence says nothing about the feed cache.
    if (displayedTweets.value.length === 0) {
        displayedTweets.value = tweetStore.getCachedFeedTweets(tweetStore.loginUser.mid);
    }
    // Cached rows can already restore the viewport; do not hide them behind RPC retries.
    await restoreAfterLoad(false);

    // Only load tweets if we don't have any yet or if this is a fresh session
    const shouldLoad = tweetStore.tweets.length === 0 || initialLoad.value;

    if (sessionStorage['isBot'] != 'No' && isWeChatBrowser()) {
        if (confirm(t('botVerification'))) {
            sessionStorage['isBot'] = 'No'
            if (shouldLoad) {
                await loadTweetsWithMinimum()
            } else {
                appendNewToDisplayed();
            }
        } else {
            history.go(-1)
            return
        }
    } else {
        // For non-WeChat browsers, automatically pass verification
        if (sessionStorage['isBot'] != 'No') {
            sessionStorage['isBot'] = 'No'
        }
        if (shouldLoad) {
            await loadTweetsWithMinimum()
        } else {
            appendNewToDisplayed();
        }
    }
    await restoreAfterLoad();
    await consumeShowNewQuery();

    // App-wide poll for new following tweets (15 min). Singleton — also started by
    // UserPage, so the banner stays current on either the main feed or a profile.
    stopFeedPolling = startFeedPolling(undefined, handleFeedPollingResult);
    // Scrolling back to the top consumes pending tweets directly and drops the banner.
    window.addEventListener('scroll', onWindowScroll, { passive: true });
});

// Kept alive across navigation, so onMounted won't re-run on return. Guard the
// auth-coupled cases: a logged-out user must be redirected, and a changed login
// user must get a fresh feed. The common case (same user returning) does nothing,
// preserving scroll position.
onActivated(() => {
    isPageActive.value = true;
    if (!tweetStore.loginUser) {
        router.replace(`/author/${tweetStore.followings[0]}`);
        return;
    }
    if (loadedForUser.value !== tweetStore.loginUser.mid) {
        loadedForUser.value = tweetStore.loginUser.mid;
        tweetStore.clearFeedPendingCandidates();
        // Login can return to a kept-alive guest page without running onMounted again.
        displayedTweets.value = tweetStore.getCachedFeedTweets(tweetStore.loginUser.mid);
        initialLoad.value = true;
        loadTweetsWithMinimum();
        return;
    }
    // Returning while already at the top: fold pending tweets straight in.
    if (pendingCount.value > 0 && canRenderPendingDirectly()) consumePendingAtTop();
    // Navigated back from another page with the "show new" intent (e.g. UserPage banner tap).
    void consumeShowNewQuery();
});

onUnmounted(() => {
    clearLoadMoreSpinnerDelay();
    window.removeEventListener('scroll', onWindowScroll);
    hideBanner();
    stopFeedPolling?.();
});

// Server reads past the top, as on iOS and Android. The saved feed is already on
// screen, so a page read sends the ids shown around that page as known and the
// server stubs those slots instead of sending the tweets again. When a scroll
// stops, the pages on screen are re-read in full, at most once a minute each, so
// the counts the reader is looking at stay fresh.
const pageFullReadAt = new Map<number, number>();
const MINIMUM_FULL_READ_INTERVAL_MS = 60_000;

function knownIdsAround(page: number): string[] {
    // Shown rows sit behind server slots by the null slots the list does not keep,
    // so the window reaches two pages back.
    return displayedTweets.value
        .slice(Math.max(0, (page - 2) * pageSize), (page + 2) * pageSize)
        .map(tweet => tweet.mid);
}

function visibleRowIndexes(): number[] {
    const rows = feedList.value?.getRows() ?? [];
    let low = 0;
    let high = rows.length - 1;
    let first = rows.length;
    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        if (rows[middle].getBoundingClientRect().bottom > 0) {
            first = middle;
            high = middle - 1;
        } else {
            low = middle + 1;
        }
    }
    const indexes: number[] = [];
    for (let index = first; index < rows.length; index++) {
        if (rows[index].getBoundingClientRect().top >= window.innerHeight) break;
        indexes.push(index);
    }
    return indexes;
}

async function readVisiblePagesFromServer() {
    const user = tweetStore.loginUser;
    if (!user) return;
    const now = Date.now();
    const pages = [...new Set(visibleRowIndexes().map(index => Math.floor(index / pageSize)))]
        // Page 0 is kept fresh by the feed poller.
        .filter(page => page > 0 && now - (pageFullReadAt.get(page) ?? 0) >= MINIMUM_FULL_READ_INTERVAL_MS);
    for (const page of pages) {
        if (tweetStore.loginUser?.mid !== user.mid) return;
        pageFullReadAt.set(page, now);
        // Refresh only: the read updates the shown tweets in place.
        const loaded = await tweetStore.getTweetFeed(user, page, pageSize);
        if (loaded === null) pageFullReadAt.delete(page);
    }
}

async function loadTweetsWithMinimum() {
    if (isLoading.value) return;

    pageFullReadAt.clear();
    pageNumber.value = 0;
    hasMoreTweets.value = true;
    loadError.value = '';

    try {
        await loadMoreTweets();
    } catch (error) {
        console.error('Error in loadTweetsWithMinimum:', error);
    } finally {
        initialLoad.value = false;
    }
}

const displayedTweets = ref<Tweet[]>([]);

// Keep the shared composable in sync so other pages (e.g. UserPage) can read
// the live feed pending count without duplicating the logic.
// Track array length so the watcher fires on push/unshift (array mutations don't
// change the ref's identity, so deep:false would miss them).
watch(
    [() => displayedTweets.value.length, () => initialLoad.value] as const,
    () => syncFeedDisplayed(displayedTweets.value, !initialLoad.value),
    { immediate: true },
);

// New tweets render directly (no banner) while the feed is already at the top;
// the banner is only for a viewport somewhere in the middle of the list, where
// a direct prepend would shift the content under the reader.
function canRenderPendingDirectly() {
    return isPageActive.value && !isRestoringFeed.value && isAtTop();
}
function consumePendingAtTop() {
    hideBanner();
    const candidateIds = new Set(tweetStore.feedPendingCandidateIds);
    appendNewToDisplayed(candidateIds, true);
    tweetStore.clearFeedPendingCandidates();
}
function onWindowScroll() {
    if (pendingCount.value > 0 && canRenderPendingDirectly()) consumePendingAtTop();
}
// Keep-alive: the pendingCount watch also fires while this page is deactivated
// (the poller keeps filling the store). isPageActive stops it from reading
// another page's scroll position and appending into a hidden list.
const isPageActive = ref(true);
onDeactivated(() => { isPageActive.value = false; });

watch(pendingCount, (count, prev) => {
    if (count === 0) { hideBanner(); return; }
    if (canRenderPendingDirectly()) { consumePendingAtTop(); return; }
    if (prev === 0 || !bannerVisible.value) showBanner();
});

// Prepend newer tweets (and append older ones) from the store into the displayed list.
// Direct prepends only happen while the feed is already at the top; otherwise page-0
// refreshes are routed through the banner so the viewport is not shifted.
function appendNewToDisplayed(candidateIds?: Set<string>, newerOnly = false) {
    const existingIds = new Set(displayedTweets.value.map(t => t.mid));
    const topTimestamp = displayedTweets.value.length > 0
        ? (displayedTweets.value[0].timestamp as number)
        : Infinity;

    const newTweets = tweetStore.tweets
        .filter(e => {
            if (existingIds.has(e.mid)) return false;
            if (candidateIds) {
                if (!candidateIds.has(e.mid)) return false;
                const timestamp = numericTimestamp(e.timestamp);
                if (newerOnly && topTimestamp !== Infinity && (timestamp === null || timestamp <= topTimestamp)) return false;
            } else if (!tweetStore.feedTweetIds.has(e.mid)) {
                return false;
            }
            return !e.isPrivate && (!e.originalTweetId || e.originalTweet !== null);
        })
        .sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

    if (newTweets.length === 0) return;

    const newer = newTweets.filter(t => (t.timestamp as number) > topTimestamp);
    const older = newTweets.filter(t => (t.timestamp as number) <= topTimestamp);
    if (newer.length > 0) displayedTweets.value.unshift(...newer);
    if (older.length > 0) displayedTweets.value.push(...older);
}

async function showPendingTweets(loadIfEmpty = true) {
    hideBanner();
    const candidateIds = new Set(tweetStore.feedPendingCandidateIds);
    const before = displayedTweets.value.length;
    appendNewToDisplayed(candidateIds, true);
    tweetStore.clearFeedPendingCandidates();
    if (loadIfEmpty && displayedTweets.value.length === before) {
        pageNumber.value = 0;
        hasMoreTweets.value = true;
        await loadMoreTweets();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Remove deleted tweets from the feed immediately. (Additions are reflected by
// the pendingCount computed, so they don't need handling here.)
watch(() => tweetStore.tweets.length, (newLen, oldLen) => {
    if (newLen < oldLen) {
        const storeIds = new Set(tweetStore.tweets.map(t => t.mid));
        displayedTweets.value = displayedTweets.value.filter(t => storeIds.has(t.mid));
    }
});

const feedList = ref<InstanceType<typeof TweetList> | null>(null);
useTweetPagination({
    key: () => tweetStore.loginUser?.mid,
    enabled: () => isPageActive.value && route.name === 'main' && !initialLoad.value && !isRestoringFeed.value,
    loading: () => isLoading.value,
    canLoadMore: () => hasMoreTweets.value && (!lastErrorTime || Date.now() - lastErrorTime >= 2000),
    regularCount: () => displayedTweets.value.length,
    rows: () => feedList.value?.getRows() ?? [],
    loadMore: loadMoreTweets,
    onScrollStop: () => { void readVisiblePagesFromServer(); },
});
</script>

<template>
    <PageLayout>
        <AppHeader @refresh="showPendingTweets" />
        <div v-if="isRestoringFeed" class="feed-restoring-overlay" aria-live="polite">
            <LoadingSpinner />
        </div>
        <Transition name="tweet-banner">
            <div v-if="pendingCount > 0 && bannerVisible" class="new-tweets-banner" @click="showPendingTweets(false)">
                <svg class="banner-arrow" viewBox="0 0 12 14" width="11" height="13" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M6 13V1M6 1L1 6M6 1L11 6" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
                <div v-if="pendingAuthors.length > 0" class="banner-avatars">
                    <UserAvatar v-for="(author, i) in pendingAuthors" :key="author.mid"
                         :user="author"
                         class="banner-avatar"
                         :style="{ marginLeft: i > 0 ? '-8px' : '0', zIndex: 3 - i }"/>
                </div>
                <span class="banner-text">{{ pendingBannerText }}</span>
            </div>
        </Transition>
        <div :class="{ 'feed-restoring': isRestoringFeed }">
            <TweetList ref="feedList" :tweets="displayedTweets" />
        </div>
        <div v-if='showLoadMoreSpinner && isLoading && !initialLoad' class='tweet-feed-loading-fixed'>
            <LoadingSpinner size="sm" />
            <span v-if="!retryMessage" class="small" style="color: #8899a6;">{{ $t('common.loading') }}</span>
            <div v-else class="small text-muted">{{ retryMessage }}</div>
        </div>
        <div v-else-if='isLoading' class='d-flex flex-column align-items-center justify-content-center gap-2 my-4 py-3 tweet-list-load-more'>
            <LoadingSpinner />
            <span v-if="!retryMessage" class="small" style="color: #8899a6;">{{ $t('common.loading') }}</span>
            <div v-if='retryMessage' class='text-muted small'>
                {{ retryMessage }}
            </div>
        </div>
        <div v-if='!isLoading && loadError && hasMoreTweets' class='text-center my-3 small' style='color: #8899a6;'>
            {{ loadError }}
        </div>
        <div v-if='!isLoading && !hasMoreTweets && displayedTweets.length > 0' class='text-center text-muted my-4 small'>
            {{ $t('tweet.noMorePosts') }}
        </div>
    </PageLayout>
</template>

<style scoped>
.new-tweets-banner {
    position: fixed;
    top: calc(12px + env(safe-area-inset-top));
    left: 50%;
    z-index: 2147482999;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 7px;
    height: 38px;
    padding: 0 14px 0 12px;
    background: rgba(29, 155, 240, 0.86);
    border-radius: 19px;
    border: none;
    box-shadow: 0 3px 8px rgba(0, 0, 0, 0.12);
    cursor: pointer;
    white-space: nowrap;
    max-width: calc(100vw - 40px);
    user-select: none;
}
.new-tweets-banner:active {
    background: rgba(29, 155, 240, 0.96);
}
.banner-arrow {
    flex-shrink: 0;
}
.banner-avatars {
    display: flex;
    align-items: center;
    flex-shrink: 0;
}
.banner-avatar {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 1.5px solid rgba(255, 255, 255, 0.5);
    object-fit: cover;
    position: relative;
}
.banner-text {
    color: white;
    font-size: 15px;
    font-weight: 400;
    line-height: 1;
}
.tweet-banner-enter-active {
    transition: opacity 0.22s ease-out, transform 0.22s ease-out;
}
.tweet-banner-leave-active {
    transition: opacity 0.15s ease-in, transform 0.15s ease-in;
}
.tweet-banner-enter-from {
    opacity: 0;
    transform: translateX(-50%) translateY(-10px);
}
.tweet-banner-leave-to {
    opacity: 0;
    transform: translateX(-50%) translateY(-10px);
}

/* While paging in content to reach a saved scroll offset (deep reload), keep the
   feed's layout for measurement but hide it so the top of the list never flashes. */
.feed-restoring {
    visibility: hidden;
}

.feed-restoring-overlay {
    position: fixed;
    inset: 0;
    z-index: 1030;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.8);
}

.tweet-feed-loading-fixed {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 1040;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0.65rem 1rem;
    background: rgba(255, 255, 255, 0.92);
    border-top: 1px solid #e6ecf0;
    box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.06);
}
</style>
