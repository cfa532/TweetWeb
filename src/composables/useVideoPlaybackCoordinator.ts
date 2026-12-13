import { ref } from 'vue'

/**
 * VideoPlaybackCoordinator – manages video playback in the tweet list.
 *
 *  - Tracks all registered video instances. Primary eligibility is measured on
 *    each video's TWEET container (stable card the user is reading), not the
 *    small video tile, with geometry read fresh so a fast scroll can't pick a
 *    stale primary.
 *  - Picks the video closest to the scroll edge (topmost when scrolling
 *    down, bottommost when scrolling up) as the "primary".
 *  - Only one video plays at a time.
 *  - When the primary ends, the next sibling in the same tweet plays,
 *    then advances to the next visible video in the feed.
 *  - After all eligible visible videos finish, starts another playback cycle.
 *  - Coalesces scroll selection without deferring offscreen stops indefinitely.
 *  - Exposes primary health so the media-loading coordinator can defer
 *    offscreen preloads until the primary is buffered enough to play.
 */

/** Callback invoked when a video's primary status changes. */
export type PrimaryChangeCallback = (isPrimary: boolean) => void

/**
 * Reactive bridge to the media-loading coordinator: the off-screen video preload
 * waits until the primary is healthy, unless no primary exists, in which case
 * there is nothing to prioritize and it proceeds.
 *
 * Healthy is earned once the primary has spare bandwidth (the same 10 s buffer
 * the idle image preload waits for) and lost when the primary stalls, drops its
 * media (the player stopping or releasing it) or is replaced. It is not
 * re-measured on every buffer change: a playing primary's buffer drains and
 * refills by a segment at a time, and following that would start and cancel the
 * preload over and over.
 */
export const primaryVideoHealthy = ref(false)
export const hasPrimaryVideo = ref(false)

const PRIMARY_HEALTH_EVENTS = ['progress', 'timeupdate', 'canplay', 'pause'] as const
const PRIMARY_UNHEALTHY_EVENTS = ['waiting', 'emptied'] as const

function earnPrimaryHealth(this: HTMLVideoElement) {
  if (primaryVideo !== this || primaryVideoHealthy.value) return
  if (primaryVideoHasSpareBandwidth()) primaryVideoHealthy.value = true
}

function losePrimaryHealth(this: HTMLVideoElement, event: Event) {
  if (primaryVideo !== this) return
  // 'waiting' also fires on every seek, including the rewind of a looping
  // primary; only a wait during playback is a stall.
  if (event.type === 'waiting' && this.seeking) return
  primaryVideoHealthy.value = false
}

function watchPrimaryHealth(el: HTMLVideoElement) {
  for (const event of PRIMARY_HEALTH_EVENTS) el.addEventListener(event, earnPrimaryHealth)
  for (const event of PRIMARY_UNHEALTHY_EVENTS) el.addEventListener(event, losePrimaryHealth)
}

function unwatchPrimaryHealth(el: HTMLVideoElement) {
  for (const event of PRIMARY_HEALTH_EVENTS) el.removeEventListener(event, earnPrimaryHealth)
  for (const event of PRIMARY_UNHEALTHY_EVENTS) el.removeEventListener(event, losePrimaryHealth)
}

interface VideoEntry {
  /** The <video> element */
  el: HTMLVideoElement
  /** The outer wrapper div used for IntersectionObserver measurements */
  wrapper: HTMLElement
  /** Detail videos measure their media, while feeds measure the tweet card. */
  visibilityElement?: HTMLElement
  /** Whether this instance participates in automatic selection. */
  autoplay: boolean
  /** Observer intersection includes clipping by scrollable ancestors. */
  ratio: number
  /** Optional callback when primary status changes */
  onPrimaryChange?: PrimaryChangeCallback
}

const registry = new Map<HTMLVideoElement, VideoEntry>()
// Videos that played to their end. The player rewinds a finished video to its
// first frame (so a tile doesn't sit on a black last frame), which clears the
// element's `ended` flag — this set, not `el.ended`, is what "already played"
// means here. Cleared when the video is unregistered or promoted for playback.
const finishedVideos = new Set<HTMLVideoElement>()
let primaryVideo: HTMLVideoElement | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let pendingPrimaryVideo: HTMLVideoElement | null = null
let selectionFrame: number | null = null

// New candidates need 50%; retain the active primary down to 40% to avoid boundary churn.
const START_VISIBLE_RATIO = 0.5
const KEEP_VISIBLE_RATIO = 0.4
const DEBOUNCE_MS = 200

// Track scroll direction so selectPrimary can pick the video the user is
// scrolling toward: topmost when scrolling down, bottommost when scrolling up.
let scrollDirection: 'down' | 'up' = 'down'
let lastScrollY = 0
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => {
    const y = window.scrollY
    if (y !== lastScrollY) scrollDirection = y > lastScrollY ? 'down' : 'up'
    lastScrollY = y
    // Re-evaluate primary on scroll so the visibility threshold (measured
    // fresh) actually take effect as the user scrolls, not only at IO thresholds.
    scheduleSelection()
  }, { passive: true })
}

/** Register a video with the coordinator. Call from onMounted. */
export function registerVideo(
  el: HTMLVideoElement,
  wrapper: HTMLElement,
  onPrimaryChange?: PrimaryChangeCallback,
  options: { visibilityElement?: HTMLElement; autoplay?: boolean } = {},
) {
  registry.set(el, {
    el, wrapper, onPrimaryChange, ratio: 0,
    visibilityElement: options.visibilityElement,
    autoplay: options.autoplay ?? true,
  })
  setupObserver(el, wrapper)
  // Consider this video immediately — embedded/quote-tweet videos mount late
  // (after the quoted tweet resolves) and would otherwise wait for an
  // IntersectionObserver tick before they can be picked, so a fully-visible
  // one wouldn't autoplay right away.
  scheduleSelection()
}

/** Unregister a video. Call from onUnmounted. */
export function unregisterVideo(el: HTMLVideoElement) {
  const entry = registry.get(el)
  if (entry) {
    if (pendingPrimaryVideo === el) {
      cancelPendingSelection()
      scheduleSelection()
    }
    const obs = observers.get(el)
    if (obs) {
      obs.disconnect()
      observers.delete(el)
    }
    registry.delete(el)
    finishedVideos.delete(el)
    if (primaryVideo === el) {
      el.removeEventListener('ended', handlePrimaryEnded)
      unwatchPrimaryHealth(el)
      primaryVideo = null
      hasPrimaryVideo.value = false
      primaryVideoHealthy.value = false
      scheduleSelection()
    }
  }
}

/** Mark a video as played to its end until it is promoted for playback again.
 *  Called by the player from its own 'ended' handler, which rewinds the element
 *  and therefore clears `el.ended` before the coordinator could read it. */
export function markVideoFinished(el: HTMLVideoElement) {
  if (registry.has(el)) finishedVideos.add(el)
}

/** Seconds of buffer the playing primary must have ahead of its playhead before
 *  the idle media preload may take bandwidth. iOS waits for 30 s, but the Web feed
 *  player only buffers 15 s ahead on mobile (hls.js maxBufferLength), so a 30 s
 *  gate would never open there. */
const PRIMARY_SPARE_BUFFER_SECONDS = 10

/** Whether the feed primary leaves bandwidth to spare for idle preloads: there is
 *  no primary, it is paused with data (not starving), or it is playing with enough
 *  buffered ahead (or buffered through its end). Read fresh from the element, so
 *  callers poll it rather than watch it. */
export function primaryVideoHasSpareBandwidth(): boolean {
  const el = primaryVideo
  if (!el) return true
  if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || el.seeking) return false
  if (el.paused) return true
  const time = el.currentTime
  for (let i = 0; i < el.buffered.length; i += 1) {
    const start = el.buffered.start(i)
    const end = el.buffered.end(i)
    if (time < start - 0.1 || time > end) continue
    return end - time >= PRIMARY_SPARE_BUFFER_SECONDS
      || (Number.isFinite(el.duration) && end >= el.duration - 0.25)
  }
  return false
}

/** Call when a user explicitly taps play on a specific video. */
export function requestPlay(el: HTMLVideoElement) {
  setPrimary(el)
}

/** Restart the unchanged primary after the page was hidden. Hiding stops every
 *  player, and selection never re-promotes an element that is already primary,
 *  so without this the visible primary stays stopped until the user scrolls. */
export function resumePrimary(el: HTMLVideoElement) {
  if (finishedVideos.has(el)) return
  autoplayElement(el)
}

/** True if this element is the single feed primary (avoids stale HLS/autoplay callbacks starting a demoted video). */
export function isCoordinatorPrimary(el: HTMLVideoElement): boolean {
  return primaryVideo === el
}

// --- internals ---

const observers = new Map<HTMLVideoElement, IntersectionObserver>()

function setupObserver(el: HTMLVideoElement, wrapper: HTMLElement) {
  const observer = new IntersectionObserver(
    (entries) => {
      const current = registry.get(el)
      if (current) {
        for (const entry of entries) current.ratio = entry.intersectionRatio
      }
      scheduleSelection()
    },
    { threshold: [0, 0.25, KEEP_VISIBLE_RATIO, START_VISIBLE_RATIO, 0.75, 1.0] }
  )
  observer.observe(wrapper)
  observers.set(el, observer)
}

function cancelPendingSelection() {
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  debounceTimer = null
  pendingPrimaryVideo = null
}

function scheduleSelection() {
  // Coalesce layout reads per frame; only candidate promotion waits for the debounce.
  if (selectionFrame !== null) return
  selectionFrame = requestAnimationFrame(() => {
    selectionFrame = null
    selectPrimary()
  })
}

/** Detail uses its media wrapper; feeds use their stable tweet container. */
function getTweetContainer(entry: VideoEntry): HTMLElement | null {
  return entry.visibilityElement ?? (entry.wrapper.closest('.tweet-container') as HTMLElement | null)
}

/** Fresh viewport intersection ratio (0-1) for an element, straight from layout.
 *  Avoids relying on IntersectionObserver's threshold-stepped cache, which goes
 *  stale between crossings and made primary selection lag behind a fast scroll. */
function viewportRatioFor(element: HTMLElement | null): number {
  if (!element || typeof window === 'undefined') return 0
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0) return 0
  const visibleTop = Math.max(rect.top, 0)
  const visibleBottom = Math.min(rect.bottom, window.innerHeight)
  const visibleHeight = Math.max(0, visibleBottom - visibleTop)
  return Math.max(0, visibleHeight / rect.height)
}

/** Live viewport ratio + top of a video's tweet container (null if no container). */
function tweetVisibility(entry: VideoEntry): { container: HTMLElement; ratio: number; top: number } | null {
  const container = getTweetContainer(entry)
  if (!container) return null
  return { container, ratio: viewportRatioFor(container), top: container.getBoundingClientRect().top }
}

/** Earlier in DOM / reading order wins when geometry is ambiguous (subpixel ties). */
function isBeforeInDocumentOrder(a: VideoEntry, b: VideoEntry): boolean {
  const pos = a.wrapper.compareDocumentPosition(b.wrapper)
  return Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING)
}

/** Use the same visibility rules and ordering for scroll selection and replay. */
function visibleCandidates(): VideoEntry[] {
  const candidates: { entry: VideoEntry; container: HTMLElement; top: number; ratio: number }[] = []
  for (const entry of registry.values()) {
    // Hard guard: the video's own wrapper must still intersect the viewport,
    // otherwise a tall tweet that is in view but whose media grid scrolled past
    // could be promoted.
    if (!entry.autoplay || entry.ratio <= 0 || viewportRatioFor(entry.wrapper) <= 0) continue
    const info = tweetVisibility(entry)
    if (!info) continue
    if (info.ratio < START_VISIBLE_RATIO) continue
    candidates.push({ entry, ...info })
  }

  return candidates.sort((a, b) => {
    if (a.entry === b.entry) return 0
    // Keep siblings in DOM order, regardless of scroll direction.
    if (a.container !== b.container) {
      if (Math.abs(a.top - b.top) > 1e-3) {
        return scrollDirection === 'down' ? a.top - b.top : b.top - a.top
      }
      if (a.ratio !== b.ratio) return b.ratio - a.ratio
    }
    return isBeforeInDocumentOrder(a.entry, b.entry) ? -1 : 1
  }).map(candidate => candidate.entry)
}

function selectPrimary() {
  if (primaryVideo) {
    const current = registry.get(primaryVideo)
    if (current && !finishedVideos.has(current.el)) {
      const tweetRatio = tweetVisibility(current)?.ratio ?? 0
      if (tweetRatio >= KEEP_VISIBLE_RATIO && current.ratio > 0 && viewportRatioFor(current.wrapper) > 0) {
        cancelPendingSelection()
        return // retain the primary even when no new video is 50% visible
      }
    }
    // Stop an outgoing primary on the geometry pass; only its replacement is debounced.
    primaryVideo.pause()
    primaryVideo.removeEventListener('ended', handlePrimaryEnded)
    unwatchPrimaryHealth(primaryVideo)
    primaryVideo = null
    hasPrimaryVideo.value = false
    primaryVideoHealthy.value = false
    current?.onPrimaryChange?.(false)
  }

  const best = visibleCandidates()[0]
  if (!best) {
    cancelPendingSelection()
    return
  }
  // Repeated scroll/observer samples must not postpone the same candidate forever.
  if (pendingPrimaryVideo === best.el) return
  cancelPendingSelection()
  pendingPrimaryVideo = best.el
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    pendingPrimaryVideo = null
    if (visibleCandidates()[0]?.el !== best.el) {
      scheduleSelection()
      return
    }
    setPrimary(best.el)
  }, DEBOUNCE_MS)
}

/** Try to autoplay a video element (muted for browser autoplay policy) */
function autoplayElement(el: HTMLVideoElement) {
  if (primaryVideo !== el || !el.paused || el.ended) return
  if (el.readyState >= 1) {
    el.play().catch(() => {
      // A rejected play promise can settle after scrolling selected another video.
      if (primaryVideo !== el) return
      el.muted = true
      el.play().catch(() => {})
    })
  } else {
    el.addEventListener('loadedmetadata', () => autoplayElement(el), { once: true })
  }
}

/** When the primary ends, advance within its tweet or to the next visible video. */
function handlePrimaryEnded() {
  if (!primaryVideo) return
  const candidates = visibleCandidates()
  if (candidates.length === 0) {
    selectPrimary()
    return
  }

  // Advance in current viewport order and wrap, including a lone video. If the
  // finished video has left the eligible set, start from the first candidate.
  const currentIndex = candidates.findIndex(entry => entry.el === primaryVideo)
  setPrimary(candidates[(currentIndex + 1) % candidates.length].el)
}

function setPrimary(el: HTMLVideoElement) {
  cancelPendingSelection()
  const replay = finishedVideos.has(el)
  if (primaryVideo === el && !replay) return

  // Clean up ended listener on old primary
  if (primaryVideo) {
    primaryVideo.removeEventListener('ended', handlePrimaryEnded)
    unwatchPrimaryHealth(primaryVideo)
  }

  primaryVideo = el
  // Promotion is either a fresh candidate or an explicit user tap on a video
  // that already played — either way it is allowed to play again.
  finishedVideos.delete(el)
  // A replay must seek even when the player could not retain the opening frame
  // in its buffer. This also restarts a lone video that is still the primary.
  if (replay) el.currentTime = 0
  hasPrimaryVideo.value = true
  // A newly promoted primary must earn healthy status before preloads resume.
  primaryVideoHealthy.value = false
  watchPrimaryHealth(el)

  // Pause and deactivate every other video
  for (const entry of registry.values()) {
    if (entry.el !== el) {
      if (!entry.el.paused) {
        entry.el.pause()
      }
      entry.onPrimaryChange?.(false)
    }
  }

  // Notify and start the new primary
  const newEntry = registry.get(el)
  newEntry?.onPrimaryChange?.(true)
  autoplayElement(el)
  // A video promoted fully buffered may fire none of the health events. Checked
  // after autoplay starts: while still paused it would count as idle and pass.
  earnPrimaryHealth.call(el)

  // When this video ends, advance to the next sibling in the same tweet
  el.addEventListener('ended', handlePrimaryEnded, { once: true })
}
