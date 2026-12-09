import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch, type InjectionKey, type Ref } from 'vue'
import { isImageType, isVideoType, normalizeMediaType } from '@/lib'
import { hasPrimaryVideo, primaryVideoHasSpareBandwidth, primaryVideoHealthy } from './useVideoPlaybackCoordinator'

export type MediaLoadState = 'idle' | 'preload' | 'visible'
export const TWEET_MEDIA_PRELOAD_STALE_EVENT = 'tweet-media-preload-stale'
export const TWEET_MEDIA_COORDINATOR_TWEET_ID_KEY: InjectionKey<Readonly<Ref<string>>> = Symbol('tweet-media-coordinator-tweet-id')
export type TweetMediaElementRegistrar = (
  registrationId: symbol,
  tweetId: string,
  media: MimeiFileType,
  element: Element | null,
) => void
export const TWEET_MEDIA_ELEMENT_REGISTRY_KEY: InjectionKey<TweetMediaElementRegistrar> = Symbol('tweet-media-element-registry')

interface TweetEntry {
  tweet: Tweet
  element: HTMLElement
  ratio: number
  top: number
}

interface MediaEntry {
  key: string
  tweetId: string
  media: MimeiFileType
  element: HTMLElement
  ratio: number
  top: number
  visible: boolean
}

const TWEET_VISIBLE_THRESHOLD = 0.01
const DIRECTIONAL_VIDEOS = 1
// Bound idle image work to the same directional window as the native clients.
const IDLE_DIRECTIONAL_ROWS = 10
const IDLE_OPPOSITE_ROWS = 2
const IDLE_PRELOAD_CONCURRENCY = 2
const IDLE_GATE_POLL_MS = 500
const SCROLL_SETTLE_PRELOAD_DELAY_MS = 180
const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '])

function isImageMedia(media: MimeiFileType): boolean {
  const type = normalizeMediaType(media.type)
  return isImageType(type) || type.includes('image')
}

function isVideoMedia(media: MimeiFileType): boolean {
  const type = normalizeMediaType(media.type)
  return isVideoType(type) || type.includes('video')
}

function mediaItems(tweet: Tweet): MimeiFileType[] {
  return tweet.attachments || []
}

/** The <img> inside a media root has finished (loaded or failed) for its current source. */
function isImageSettled(element: HTMLElement): boolean {
  const img = element.querySelector('img')
  return !!img && !!img.getAttribute('src') && img.complete
}

/** Resolves when an <img> inside `element` loads or fails, or when `signal` aborts.
 *  load/error do not bubble, so listen in the capture phase. */
function waitForImageSettled(element: HTMLElement, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      element.removeEventListener('load', onEvent, true)
      element.removeEventListener('error', onEvent, true)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const onEvent = (event: Event) => {
      if (event.target instanceof HTMLImageElement) finish()
    }
    if (signal.aborted) return resolve()
    element.addEventListener('load', onEvent, true)
    element.addEventListener('error', onEvent, true)
    signal.addEventListener('abort', finish)
  })
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = window.setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { window.clearTimeout(timer); resolve() }, { once: true })
  })
}

function visibilityForElement(element: HTMLElement): { ratio: number; top: number; visible: boolean } {
  if (typeof window === 'undefined') return { ratio: 0, top: 0, visible: false }
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return { ratio: 0, top: rect.top, visible: false }
  const visibleLeft = Math.max(rect.left, 0)
  const visibleRight = Math.min(rect.right, window.innerWidth)
  const visibleTop = Math.max(rect.top, 0)
  const visibleBottom = Math.min(rect.bottom, window.innerHeight)
  const visibleWidth = Math.max(0, visibleRight - visibleLeft)
  const visibleHeight = Math.max(0, visibleBottom - visibleTop)
  const visibleArea = visibleWidth * visibleHeight
  return {
    ratio: visibleArea / (rect.width * rect.height),
    top: rect.top,
    visible: visibleArea > 0,
  }
}

function mediaKey(tweetId: string, media: MimeiFileType): string {
  return `${tweetId}\n${media.mid}`
}

function debugMediaPlan(message: string, payload: Record<string, unknown>) {
  if (!import.meta.env.DEV) return
  console.debug(`[MEDIA COORD] ${message}`, payload)
}

export function useTweetMediaLoadingCoordinator(tweets: Ref<Tweet[]>) {
  const entries = new Map<string, TweetEntry>()
  // The same tweet can appear in several quote/retweet cards at once. Track
  // each rendered instance separately so their template refs cannot replace
  // one another and trigger a reactive update loop.
  const mediaEntries = new Map<symbol, MediaEntry>()
  const version = ref(0)
  const scrollDirection = ref<'down' | 'up'>('down')
  const canPreloadIdleMedia = ref(true)
  // Image keys (tweetId + media mid) the idle pass has released for loading.
  const idlePreloadKeys = reactive(new Set<string>())
  let idlePass: AbortController | null = null
  // False while the list's page is kept alive but not shown.
  let isListActive = true
  let observer: IntersectionObserver | null = null
  let lastScrollY = typeof window !== 'undefined' ? window.scrollY : 0
  let scrollFrame: number | null = null
  let scrollSettleTimer: number | null = null
  let lastPlanKey = ''

  function bump() {
    version.value += 1
  }

  function sortedEntries(): TweetEntry[] {
    version.value
    return tweets.value
      .map(tweet => entries.get(tweet.mid))
      .filter((entry): entry is TweetEntry => Boolean(entry))
      .sort((a, b) => a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
  }

  function lastIndexBeforeViewport(entries: TweetEntry[]): number {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index].top < 0) return index
    }
    return entries.length - 1
  }

  function visibleMediaKeys(): Set<string> {
    version.value
    const keys = new Set<string>()
    for (const entry of mediaEntries.values()) {
      if (entry.visible) keys.add(entry.key)
    }
    return keys
  }

  // The off-screen video preload (one video ahead in the scroll direction, with
  // its player) only runs once scroll has settled AND the primary video is
  // buffered enough to play without stalling. When there is no primary video
  // there is nothing to prioritize, so it proceeds. Off-screen images are the
  // idle pass's job (runIdlePreload below).
  const preloadAllowed = computed(() =>
    canPreloadIdleMedia.value && (!hasPrimaryVideo.value || primaryVideoHealthy.value)
  )

  const loadingPlan = computed(() => {
    const ordered = sortedEntries()
    const visibleMediaIds = visibleMediaKeys()
    const visibleTweetIds = new Set<string>()
    const preloadVideoIds = new Set<string>()

    for (const entry of ordered) {
      if (entry.ratio >= TWEET_VISIBLE_THRESHOLD) {
        visibleTweetIds.add(entry.tweet.mid)
      }
    }

    const visibleIndexes = ordered
      .map((entry, index) => entry.ratio >= TWEET_VISIBLE_THRESHOLD ? index : -1)
      .filter(index => index >= 0)

    if (ordered.length > 0 && preloadAllowed.value) {
      const direction = scrollDirection.value
      const startIndex = direction === 'down'
        ? (visibleIndexes.length ? Math.max(...visibleIndexes) + 1 : ordered.findIndex(entry => entry.top > 0))
        : (visibleIndexes.length ? Math.min(...visibleIndexes) - 1 : lastIndexBeforeViewport(ordered))

      const directionalIndexes: number[] = []
      if (direction === 'down') {
        for (let i = Math.max(0, startIndex); i < ordered.length; i += 1) {
          directionalIndexes.push(i)
        }
      } else {
        for (let i = Math.min(ordered.length - 1, startIndex); i >= 0; i -= 1) {
          directionalIndexes.push(i)
        }
      }

      let videoCount = 0
      for (const index of directionalIndexes) {
        const entry = ordered[index]
        if (!entry || visibleTweetIds.has(entry.tweet.mid)) continue
        for (const media of mediaItems(entry.tweet)) {
          if (!isVideoMedia(media)) continue
          preloadVideoIds.add(media.mid)
          videoCount += 1
          if (videoCount >= DIRECTIONAL_VIDEOS) break
        }
        if (videoCount >= DIRECTIONAL_VIDEOS) break
      }
    }

    return { visibleMediaIds, visibleTweetIds, preloadVideoIds }
  })

  watch(loadingPlan, (plan) => {
    const visibleMedia = [...plan.visibleMediaIds]
    const visible = [...plan.visibleTweetIds]
    const preloadVideos = [...plan.preloadVideoIds]
    const key = [
      scrollDirection.value,
      canPreloadIdleMedia.value ? 'settled' : 'scrolling',
      visibleMedia.join(','),
      visible.join(','),
      preloadVideos.join(','),
    ].join('|')
    if (key === lastPlanKey) return
    lastPlanKey = key
    debugMediaPlan('plan', {
      direction: scrollDirection.value,
      preloadEnabled: canPreloadIdleMedia.value,
      visibleMedia,
      visibleTweets: visible,
      preloadVideos,
    })
  }, { flush: 'post' })

  function getMediaLoadState(tweetId: string, media: MimeiFileType): MediaLoadState {
    const plan = loadingPlan.value
    if (plan.visibleMediaIds.has(mediaKey(tweetId, media))) return 'visible'
    if (isImageMedia(media) && idlePreloadKeys.has(mediaKey(tweetId, media))) return 'preload'
    if (isVideoMedia(media) && plan.preloadVideoIds.has(media.mid)) return 'preload'
    return 'idle'
  }

  // --- Idle image preload ---------------------------------------------------
  // Matches iOS's idle media preload. Once the list rests and the media on screen
  // has loaded, the feed-size preview of every image in the loaded rows below the
  // viewport is loaded, then the rows one page above it, nearest first, two at a
  // time. Each image is loaded by its own <img> (Image.vue) when the pass marks
  // it 'preload', so the bytes stay with the element that will show them.
  //
  // Videos are not part of the pass: a video head fetched without a player is
  // never reused here, because the media nodes send no Cache-Control and stamp
  // Last-Modified with the request time, so the player's own requests always go
  // back to the network. The one-video-ahead player preload above stays.

  /** Nearest image rows in the scroll direction first, then the smaller reverse window. */
  function idlePreloadKeysInOrder(): string[] {
    const ordered = sortedEntries()
    const visibleIndexes = ordered
      .map((entry, index) => entry.ratio >= TWEET_VISIBLE_THRESHOLD ? index : -1)
      .filter(index => index >= 0)
    if (!visibleIndexes.length) return []
    const first = visibleIndexes[0]
    const last = visibleIndexes[visibleIndexes.length - 1]
    const backward = scrollDirection.value === 'up'
    const belowCount = backward ? IDLE_OPPOSITE_ROWS : IDLE_DIRECTIONAL_ROWS
    const aboveCount = backward ? IDLE_DIRECTIONAL_ROWS : IDLE_OPPOSITE_ROWS
    const below = ordered.slice(last + 1, last + 1 + belowCount)
    const above = ordered.slice(Math.max(0, first - aboveCount), first).reverse()
    const rows = backward ? [...above, ...below] : [...below, ...above]

    // Media roots in document order, grouped by the row that registered them
    // (a pure retweet registers the original's media under the row's ID).
    const mediaByRow = new Map<string, MediaEntry[]>()
    for (const entry of mediaEntries.values()) {
      if (!isImageMedia(entry.media)) continue
      const list = mediaByRow.get(entry.tweetId) ?? []
      list.push(entry)
      mediaByRow.set(entry.tweetId, list)
    }

    const seen = visibleMediaKeys()
    const keys: string[] = []
    for (const row of rows) {
      const media = (mediaByRow.get(row.tweet.mid) ?? []).sort((a, b) =>
        a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
      for (const entry of media) {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        keys.push(entry.key)
      }
    }
    return keys
  }

  function mediaElementForKey(key: string): HTMLElement | null {
    for (const entry of mediaEntries.values()) {
      if (entry.key === key) return entry.element
    }
    return null
  }

  function isOnScreenImageStillLoading(): boolean {
    for (const entry of mediaEntries.values()) {
      if (entry.visible && isImageMedia(entry.media) && !isImageSettled(entry.element)) return true
    }
    return false
  }

  /** Waits until the next image may start. False when the pass should end instead:
   *  it was stopped (scroll, hidden tab, page left or a newer pass). */
  async function waitForIdleWindow(signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      if (primaryVideoHasSpareBandwidth() && !isOnScreenImageStillLoading()) return true
      await sleep(IDLE_GATE_POLL_MS, signal)
    }
    return false
  }

  async function preloadImage(key: string, signal: AbortSignal) {
    const element = mediaElementForKey(key)
    if (!element || isImageSettled(element)) return
    const settled = waitForImageSettled(element, signal)
    idlePreloadKeys.add(key)
    await settled
  }

  async function runIdlePreload(signal: AbortSignal) {
    const keys = idlePreloadKeysInOrder()
    if (!keys.length) return
    const inFlight = new Set<Promise<void>>()
    let started = 0
    for (const key of keys) {
      if (inFlight.size >= IDLE_PRELOAD_CONCURRENCY) await Promise.race(inFlight)
      if (!(await waitForIdleWindow(signal))) break
      const element = mediaElementForKey(key)
      if (!element || isImageSettled(element)) continue
      const task: Promise<void> = preloadImage(key, signal).finally(() => inFlight.delete(task))
      inFlight.add(task)
      started += 1
    }
    await Promise.all(inFlight)
    debugMediaPlan('idle preload', {
      started,
      candidates: keys.length,
      stoppedEarly: signal.aborted,
    })
  }

  function stopIdlePreload() {
    idlePass?.abort()
    idlePass = null
    // Unfinished preloads go back to 'idle', which aborts them; finished ones keep
    // their image (Image.vue keeps a completed source).
    idlePreloadKeys.clear()
  }

  /** Restart the pass from the current viewport: at every scroll stop, and after
   *  list changes at rest. Images an earlier pass loaded are skipped cheaply. */
  function startIdlePreload() {
    stopIdlePreload()
    if (!isListActive || !canPreloadIdleMedia.value || document.hidden) return
    const pass = new AbortController()
    idlePass = pass
    void runIdlePreload(pass.signal)
  }

  function setTweetElement(tweet: Tweet, element: Element | null) {
    const existing = entries.get(tweet.mid)
    if (existing && existing.element === element) {
      existing.tweet = tweet
      return
    }

    if (existing && existing.element !== element) {
      observer?.unobserve(existing.element)
      entries.delete(tweet.mid)
    }

    if (element instanceof HTMLElement) {
      const initialVisibility = visibilityForElement(element)
      entries.set(tweet.mid, {
        tweet,
        element,
        ratio: initialVisibility.ratio,
        top: initialVisibility.top,
      })
      observer?.observe(element)
    }
    bump()
  }

  function setMediaElement(
    registrationId: symbol,
    tweetId: string,
    media: MimeiFileType,
    element: Element | null,
  ) {
    const key = mediaKey(tweetId, media)
    const existing = mediaEntries.get(registrationId)
    if (existing && existing.element === element) {
      const keyChanged = existing.key !== key
      existing.key = key
      existing.tweetId = tweetId
      existing.media = media
      if (keyChanged) bump()
      return
    }

    if (existing && existing.element !== element) {
      observer?.unobserve(existing.element)
      mediaEntries.delete(registrationId)
    }

    if (element instanceof HTMLElement) {
      const visibility = visibilityForElement(element)
      mediaEntries.set(registrationId, {
        key,
        tweetId,
        media,
        element,
        ratio: visibility.ratio,
        top: visibility.top,
        visible: visibility.visible,
      })
      observer?.observe(element)
    }
    if (existing || element instanceof HTMLElement) bump()
  }

  function updateViewportState() {
    if (scrollFrame != null) return
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = null
      const y = window.scrollY
      if (y !== lastScrollY) {
        scrollDirection.value = y > lastScrollY ? 'down' : 'up'
        lastScrollY = y
      }
      for (const entry of entries.values()) {
        const visibility = visibilityForElement(entry.element)
        entry.ratio = visibility.ratio
        entry.top = visibility.top
      }
      for (const entry of mediaEntries.values()) {
        const visibility = visibilityForElement(entry.element)
        entry.ratio = visibility.ratio
        entry.top = visibility.top
        entry.visible = visibility.visible
      }
      bump()
    })
  }

  function markScrollActive() {
    if (canPreloadIdleMedia.value) {
      canPreloadIdleMedia.value = false
      stopIdlePreload()
      window.dispatchEvent(new CustomEvent(TWEET_MEDIA_PRELOAD_STALE_EVENT))
    }
    if (scrollSettleTimer != null) {
      window.clearTimeout(scrollSettleTimer)
    }
    scrollSettleTimer = window.setTimeout(() => {
      scrollSettleTimer = null
      canPreloadIdleMedia.value = true
      updateViewportState()
      // Let the viewport measurement land before ordering the rows.
      window.requestAnimationFrame(startIdlePreload)
    }, SCROLL_SETTLE_PRELOAD_DELAY_MS)
  }

  function handleScrollIntent(event?: Event) {
    if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) return
    markScrollActive()
    updateViewportState()
  }

  function handleScroll() {
    markScrollActive()
    updateViewportState()
  }

  function handleVisibilityChange() {
    if (document.hidden) stopIdlePreload()
    else startIdlePreload()
  }

  // Pages appended (or rows replaced) while the list rests get preloaded too.
  watch(() => tweets.value.length, () => {
    if (canPreloadIdleMedia.value) window.requestAnimationFrame(startIdlePreload)
  }, { flush: 'post' })

  onActivated(() => {
    isListActive = true
    window.requestAnimationFrame(startIdlePreload)
  })
  onDeactivated(() => {
    isListActive = false
    stopIdlePreload()
  })

  onMounted(() => {
    observer = new IntersectionObserver((observedEntries) => {
      for (const observed of observedEntries) {
        let matched = false
        for (const entry of entries.values()) {
          if (entry.element !== observed.target) continue
          entry.ratio = observed.intersectionRatio
          entry.top = observed.boundingClientRect.top
          matched = true
          break
        }
        if (matched) continue
        for (const entry of mediaEntries.values()) {
          if (entry.element !== observed.target) continue
          const visibility = visibilityForElement(entry.element)
          entry.ratio = visibility.ratio
          entry.top = visibility.top
          entry.visible = visibility.visible
          break
        }
      }
      bump()
    }, { threshold: [0, 0.01, 0.25, 0.5, 0.75, 1] })

    for (const entry of entries.values()) {
      observer.observe(entry.element)
    }
    for (const entry of mediaEntries.values()) {
      observer.observe(entry.element)
    }

    window.addEventListener('scroll', handleScroll, { passive: true })
    window.addEventListener('resize', handleScroll, { passive: true })
    window.addEventListener('wheel', handleScrollIntent, { passive: true, capture: true })
    window.addEventListener('touchmove', handleScrollIntent, { passive: true, capture: true })
    window.addEventListener('keydown', handleScrollIntent, { capture: true })
    document.addEventListener('visibilitychange', handleVisibilityChange)
    updateViewportState()
    window.requestAnimationFrame(startIdlePreload)
  })

  onBeforeUnmount(() => {
    stopIdlePreload()
    if (scrollFrame != null) {
      window.cancelAnimationFrame(scrollFrame)
      scrollFrame = null
    }
    if (scrollSettleTimer != null) {
      window.clearTimeout(scrollSettleTimer)
      scrollSettleTimer = null
    }
    window.removeEventListener('scroll', handleScroll)
    window.removeEventListener('resize', handleScroll)
    window.removeEventListener('wheel', handleScrollIntent, { capture: true })
    window.removeEventListener('touchmove', handleScrollIntent, { capture: true })
    window.removeEventListener('keydown', handleScrollIntent, { capture: true })
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    observer?.disconnect()
    observer = null
    entries.clear()
    mediaEntries.clear()
  })

  return {
    setTweetElement,
    setMediaElement,
    getMediaLoadState,
  }
}
