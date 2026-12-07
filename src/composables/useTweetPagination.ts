import { onMounted, onUnmounted, watch } from 'vue'

export const TWEET_PAGE_SIZE = 10
export const MINIMUM_PROFILE_TWEETS = 5
const LOAD_MORE_TRIGGER_ROWS = 5

interface TweetPaginationOptions {
    key: () => string | undefined
    enabled: () => boolean
    loading: () => boolean
    canLoadMore: () => boolean
    regularCount: () => number
    rows: () => HTMLElement[]
    loadMore: () => Promise<void>
    profile?: boolean
    /** Called when a user scroll comes to rest. */
    onScrollStop?: () => void
}

/** Matches iOS TweetTableViewController's row runway and single-page loading policy. */
export function useTweetPagination(options: TweetPaginationOptions) {
    let gestureLoads = 0
    let interacting = false
    let velocity = 0
    let lastY = 0
    let lastSampleTime = 0
    let frame: number | null = null
    let idleTimer: ReturnType<typeof setTimeout> | undefined

    function check(userDriven: boolean) {
        if (!options.enabled() || options.loading() || !options.canLoadMore()) return
        if (options.profile && !userDriven && options.regularCount() >= MINIMUM_PROFILE_TWEETS) return

        const rows = options.rows()
        // Rows are in document order. Find the last row intersecting the viewport
        // without measuring every tweet in a long feed on each scroll frame.
        let low = 0
        let high = rows.length - 1
        let lastVisible = -1
        while (low <= high) {
            const middle = Math.floor((low + high) / 2)
            if (rows[middle].getBoundingClientRect().top < window.innerHeight) {
                lastVisible = middle
                low = middle + 1
            } else {
                high = middle - 1
            }
        }
        if (lastVisible < 0 || rows[lastVisible].getBoundingClientRect().bottom <= 0) return

        const speed = Math.abs(velocity)
        const triggerRows = speed > 300
            ? Math.max(LOAD_MORE_TRIGGER_ROWS, Math.min(Math.ceil(speed / 250 * 1.2), 10))
            : LOAD_MORE_TRIGGER_ROWS
        if (rows.length - 1 - lastVisible >= triggerRows) return

        if (userDriven) {
            if (gestureLoads >= 2) return
            gestureLoads += 1
        }
        // Web restores the entire cached list while server paging starts at 0.
        // A full page already in that cache must still advance pagination;
        // response length in the caller decides whether another page exists.
        void options.loadMore()
    }

    function scheduleCheck() {
        if (frame !== null) return
        frame = requestAnimationFrame(() => {
            frame = null
            check(false)
        })
    }

    function endScroll() {
        interacting = false
        velocity = 0
        lastSampleTime = 0
        if (idleTimer) clearTimeout(idleTimer)
    }

    // A user scroll came to rest (scrollend, or 200 ms without scroll events).
    function scrollStopped() {
        if (!interacting) return
        endScroll()
        if (options.enabled()) options.onScrollStop?.()
    }

    function onScroll() {
        if (!options.enabled()) return
        // The scroll itself starts the burst. Requiring an earlier input event
        // misses touch/scrollbar scrolling and input that precedes loading.
        if (!interacting) {
            gestureLoads = 0
        }
        interacting = true
        const now = performance.now()
        if (lastSampleTime > 0 && now > lastSampleTime) {
            velocity = (window.scrollY - lastY) / ((now - lastSampleTime) / 1000)
        }
        lastY = window.scrollY
        lastSampleTime = now
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(scrollStopped, 200)
        check(true)
    }

    watch(options.key, () => {
        endScroll()
        gestureLoads = 0
    }, { flush: 'sync' })
    watch(
        [options.enabled, options.loading, options.canLoadMore, options.regularCount, () => options.rows().length],
        scheduleCheck,
        { flush: 'post' },
    )

    onMounted(() => {
        window.addEventListener('scroll', onScroll, { passive: true })
        window.addEventListener('scrollend', scrollStopped)
        window.addEventListener('resize', scheduleCheck)
        scheduleCheck()
    })
    onUnmounted(() => {
        endScroll()
        if (frame !== null) cancelAnimationFrame(frame)
        window.removeEventListener('scroll', onScroll)
        window.removeEventListener('scrollend', scrollStopped)
        window.removeEventListener('resize', scheduleCheck)
    })
}
