import { defineStore } from 'pinia';
import { reactive } from 'vue';
import { useLeitherStore } from './leitherStore';
import { useAlertStore } from './alert.store';
import { createPooledClient } from '@/utils/clientProxy';
import { nodePool } from '@/utils/nodePool';
import { attachmentReferenceId, normalizeMediaType, publicIpAddressBaseUrl, publicIPv4BaseUrl, shouldResyncUser, v4Only } from '@/lib';
import { browserUsableProviderRoutes, resolvedNodeAddress } from '@/utils/browserNetwork';
import {
    cachedSession, discardSession, isSessionInvalid,
    leitherLogin, leitherRegister, loadCredential, rememberSession, storeCredential,
} from '@/utils/userSession';
import i18n from '@/i18n';
import { ed25519 } from '@noble/curves/ed25519.js';

export type TweetReadContext = Partial<Pick<Tweet,
    'provider' | 'author' | 'interactionHostAuthor' | 'parentTweetId' | 'storageFormat'
>> & { storageAuthorId?: MimeiId };

const GUEST_ID = "000000000000000000000000000"
const LOCAL_TWEET_CACHE_TTL = 7 * 24 * 60 * 60 * 1000
const LOCAL_USER_CACHE_TTL = 72 * 60 * 60 * 1000
const HEALTH_CHECK_CACHE_TTL = 5 * 60 * 1000
// HEAD checks are reserved for node-address and share-URL reachability.
// Tweet/user provider races judge routes by their actual data responses.
const HEALTH_PROBE_TIMEOUT_MS = 2500
const HEALTH_PROBE_STRICT_TIMEOUT_MS = 6000
const FETCH_FAILURE_COOLDOWN_MS = 10 * 1000
const LOGIN_USER_STORAGE_KEY = "user"
const TOGGLE_MUTATION_TIMEOUT_MS = 60_000
const RETWEET_COUNT_ATTEMPTS = 2
const SAVED_TWEET_MUTATION_TIMEOUT_MS = 120_000
const UPDATE_FOLLOWING_TWEETS_TIMEOUT_MS = 30_000
const RESYNC_USER_TIMEOUT_MS = 60_000
const UPDATE_TWEET_TIMEOUT_MS = 30_000
const MIGRATION_TIMEOUT_MS = 60_000
// `register` is the heaviest entry the app calls: creating an account costs two MMCreate
// calls, a DHT get_provider_ip lookup for the username uniqueness check, an MMBackup, a
// MiMeiPublish. Measured end-to-end in the entry node's own log it
// ranges from 4s to 25s, so the ordinary budget cuts it off while the server is still
// working — and the server finishes anyway, leaving an account the user was told failed.
const REGISTER_TIMEOUT_MS = 30_000
// Both delete entries outrun the ordinary 15s budget. `delete_tweet` carries the same
// MiMeiPublish tail as a toggle and destroys the tweet on top of
// it: unreferencing every attachment, an MMBackup, a MiMeiUnpublish, a version purge and
// five list removals. `delete_comment` is lighter — no publish — but still opens two
// Mimeis, purges versions, and drops a ref. Those
// distributed operations, not the browser's link, are what a delete waits on: a root node
// answering reads in ~1s was still working when 15s cut it off, and finished the delete
// anyway. 30s matches update_tweet and register rather than the 60s toggles — long enough
// for the publish, short enough not to hang the UI on a node that is genuinely gone.
const DELETE_MUTATION_TIMEOUT_MS = 30_000
const STORAGE_CAPABILITY_TTL_MS = 60_000
const STORAGE_CAPABILITY_TIMEOUT_MS = 5_000
const DATABASE_STORAGE_FORMAT = 'database'
const FILE_STORAGE_FORMAT = 'tweet-file-v1'

type BackendStorageCapabilities = {
    formats: Set<string>
    // health flags beyond storage: userSessions says this node checks the
    // caller's Leither session ("usersid"); commentDelegation says it routes
    // comments through the writer's own root; engagementDelegation says the
    // same for likes, bookmarks and retweet counts. All false on an older
    // backend.
    userSessions: boolean
    commentDelegation: boolean
    engagementDelegation: boolean
    independentSavedTweetWrites: boolean
    tweetEmbedEditing: boolean
    checkedAt: number
}

const storageCapabilitiesCache = new Map<string, BackendStorageCapabilities>()
const storageCapabilitiesInProgress = new Map<string, Promise<BackendStorageCapabilities>>()

type ExpiringLocalCache<T> = {
    cachedAt: number
    value: T
}

// Comment lists are cached under their parent's mid, matching Android's
// `saveCommentsByParent` and iOS's `TweetDetailCommentsCache`. Same store and same
// TTL as every other cached tweet, so they expire with everything else.
function commentsCacheKey(parentTweetId: string): string {
    return `comments_${parentTweetId}`
}

const COMMENT_LISTS_WIPED_KEY = 'commentListsWipedAfterDeletionFix'

/**
 * One-time removal of every cached comment list, for comments deleted before the
 * deletion fix of Dec 2026: a deleted comment stayed in its saved list and painted again
 * on the next visit. Lists refill from the server when their detail page loads.
 */
function wipeCachedCommentListsOnce() {
    if (localStorage.getItem(COMMENT_LISTS_WIPED_KEY)) return
    const prefix = commentsCacheKey('')
    const listKeys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key?.startsWith(prefix)) listKeys.push(key)
    }
    listKeys.forEach(key => localStorage.removeItem(key))
    localStorage.setItem(COMMENT_LISTS_WIPED_KEY, '1')
}
wipeCachedCommentListsOnce()

type SavedListType = 'bookmark_list' | 'favorite_list'

function savedListCacheKey(userId: string, type: SavedListType): string {
    return `saved_tweets_${type}_${userId}`
}

/**
 * Render a boolean for an RPC parameter.
 *
 * The Leither transport carries strings only, so a boolean sent from a client
 * reaches the backend already stringified — which is why handlers compare against
 * "true", and why get_tweet's `fromdetailview` accepts nothing else. Passing the
 * raw boolean happens to work through that coercion, but it leaves the wire format
 * implicit at every call site and invisible to anyone reading the handler. Send the
 * string the backend actually receives. Matches the existing `v4only` / `refresh` /
 * `finished` params, which were always written this way.
 */
function rpcBool(value: boolean): string {
    return value ? 'true' : 'false'
}

function unwrapNestedV2Map(response: any): Record<string, any> | null {
    let current = response
    for (let depth = 0; depth < 3; depth++) {
        if (!current || typeof current !== 'object' || Array.isArray(current)) return null
        if (current.success === false) return null
        if (current.success === true && current.data && typeof current.data === 'object') {
            current = current.data
            continue
        }
        return current
    }
    return current && typeof current === 'object' ? current : null
}

/** The in-flight load of the signed-in user's followings, shared by every screen that asks. */
let loginFollowingsLoad: { mid: MimeiId; promise: Promise<void> } | null = null

/**
 * Comma-separated ids from `VITE_DEFAULT_FOLLOWINGS`: same role as iOS `AppConfig.alphaId` /
 * `Gadget.getAlphaIds()` — guest following seed and post-register auto-follow targets.
 */
function defaultFollowingIdsFromEnv(): string[] {
    const raw = import.meta.env.VITE_DEFAULT_FOLLOWINGS as string | undefined
    if (!raw || !String(raw).trim()) return []
    return String(raw)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
}

/** v2 register response body: { success, data?: { user } } or { success, user } */
function registerResponseBody(ret: any): any {
    if (!ret) return undefined
    const body = ret.data != null && typeof ret.data === 'object' ? ret.data : ret
    return body
}

/** v2 get_tweets_by_user: same as iOS unwrap — body is `data` when present, else top-level. */
function tweetsByUserResponseBody(ret: any): any {
    if (!ret || ret.success !== true) return ret
    if (ret.data != null && typeof ret.data === 'object' && !Array.isArray(ret.data)) {
        return ret.data
    }
    return ret
}

/** Quoted tweets inlined on list rows (originalTweets array often empty). */
function collectNestedOriginalTweetsFromRows(tweetsData: any[] | undefined): any[] {
    const out: any[] = []
    if (!tweetsData) return out
    for (const row of tweetsData) {
        if (row == null) continue
        const nested = row.originalTweet ?? row.original_tweet
        if (nested != null && typeof nested === 'object' && nested.mid) {
            out.push(nested)
        }
    }
    return out
}

/** Remove the deleted tweet and clear embedded copies of that ID. */
function withoutDeletedTweet(
    tweets: Tweet[],
    deletedTweetId: MimeiId,
): { tweets: Tweet[]; removedIds: Set<MimeiId> } {
    const removedIds = new Set<MimeiId>()
    const remaining: Tweet[] = []

    for (const tweet of tweets) {
        if (tweet.mid === deletedTweetId) {
            removedIds.add(tweet.mid)
            continue
        }

        const referencesDeletedTweet = tweet.originalTweetId === deletedTweetId
            || tweet.originalTweet?.mid === deletedTweetId
        let sanitized = tweet
        if (referencesDeletedTweet) {
            sanitized = { ...sanitized, originalTweet: undefined }
        }
        if (sanitized.savedParentTweet?.mid === deletedTweetId) {
            sanitized = { ...sanitized, savedParentTweet: null }
        }
        remaining.push(sanitized)
    }

    return { tweets: remaining, removedIds }
}

/**
 * v2 toggle_followed payload: unwrap nested { success, data } (delegation used to double-wrap).
 * @throws on { success: false } or non-boolean isFollowing
 */
function parseToggleFollowedV2Result(ret: unknown): boolean {
    let cursor: unknown = ret
    for (let depth = 0; depth < 3 && cursor && typeof cursor === "object"; depth++) {
        const o = cursor as { success?: boolean; data?: unknown; message?: string }
        if (o.success === false) {
            throw new Error(typeof o.message === "string" ? o.message : "toggle_followed failed")
        }
        if (o.success === true && "data" in o && o.data !== undefined) {
            cursor = o.data
            continue
        }
        break
    }
    const response = cursor
    if (typeof (response as { isFollowing?: unknown })?.isFollowing === "boolean") {
        return (response as { isFollowing: boolean }).isFollowing
    }
    if (typeof response === "boolean") return response
    throw new Error("Invalid response from toggle_followed")
}

/** host:port (or [v6]:port) for connection pool / WebSocket `ws://…/ws/`. */
type RegisterSuccessUser = {
    mid?: string
    user?: any
}

type AgentToken = {
    version: number
    mimeiId: string
    privateKey: string
    publicKey: string
    createdAt: number
    scope: string[]
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = ""
    for (const byte of bytes) {
        binary += String.fromCharCode(byte)
    }
    return btoa(binary)
}

function utf8ToBase64(value: string): string {
    return bytesToBase64(new TextEncoder().encode(value))
}

function base64UrlToBase64(value: string): string {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/")
    return base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
}

async function createAgentTokenForUser(mimeiId: string, scope: string[] = ["post", "comment"]): Promise<{ tokenString: string, publicKey: string }> {
    let privateKeyBytes: Uint8Array
    let publicKeyBytes: Uint8Array

    if (globalThis.crypto?.subtle) {
        const keyPair = await globalThis.crypto.subtle.generateKey(
            { name: "Ed25519" },
            true,
            ["sign", "verify"]
        )
        if (!("privateKey" in keyPair) || !("publicKey" in keyPair)) {
            throw new Error("Failed to generate agent token keypair")
        }

        const [privateJwk, publicJwk] = await Promise.all([
            globalThis.crypto.subtle.exportKey("jwk", keyPair.privateKey),
            globalThis.crypto.subtle.exportKey("jwk", keyPair.publicKey),
        ])

        if (typeof privateJwk.d !== "string" || typeof publicJwk.x !== "string") {
            throw new Error("Failed to export agent token keypair")
        }

        privateKeyBytes = Uint8Array.from(atob(base64UrlToBase64(privateJwk.d)), c => c.charCodeAt(0))
        publicKeyBytes = Uint8Array.from(atob(base64UrlToBase64(publicJwk.x)), c => c.charCodeAt(0))
    } else {
        // Fallback for non-secure contexts (HTTP): use pure-JS Ed25519 implementation
        privateKeyBytes = ed25519.utils.randomSecretKey()
        publicKeyBytes = ed25519.getPublicKey(privateKeyBytes)
    }

    const token: AgentToken = {
        version: 1,
        mimeiId,
        privateKey: bytesToBase64(privateKeyBytes),
        publicKey: bytesToBase64(publicKeyBytes),
        createdAt: Date.now(),
        scope,
    }

    return {
        tokenString: utf8ToBase64(JSON.stringify(token)),
        publicKey: token.publicKey,
    }
}

function parseRegisterSuccessUser(ret: any): RegisterSuccessUser {
    if (!ret) return {}
    const success = ret.success === true || ret.success === 1
    if (!success) return {}
    const body = registerResponseBody(ret)
    let u = body?.user
    if (typeof u === 'string') {
        try { u = JSON.parse(u) } catch { return {} }
    }
    if (!u || typeof u !== 'object' || typeof u.mid !== 'string' || !u.mid.length) {
        console.debug('[parseRegisterSuccessUser] mid missing, ret=', JSON.stringify(ret))
        return {}
    }
    return { mid: u.mid, user: u }
}

function parseRegisteredUserMid(ret: any): string | undefined {
    return parseRegisterSuccessUser(ret).mid
}

function firstNodePoolIp(mid: unknown): string | undefined {
    if (typeof mid !== 'string' || !mid) return undefined
    return nodePool.getIPForNode(mid) ?? undefined
}

/**
 * Where each user's requests currently go.
 *
 * A route is not a property of a user. It is where the app can reach that user's data
 * right now, and it changes with node health, discovery and writes. Held on the user
 * object it could be rewritten by anything that copies, caches or re-renders a user, so
 * it lives here instead, keyed by user id. The object keeps `providerIp`/`client` as a
 * mirror the rendering code reads; only `applyUserRoute` writes them.
 *
 * Three facts per user, and the precedence between them is the whole rule:
 * - `access` — the ordinary read route (the access node), from discovery, the node pool,
 *   cached tweets and route repair.
 * - `writable` — the resolved root host, refreshed before every mutation. Used for write
 *   clients; on its own it changes nothing about reads.
 * - `readsFromWriteHost` — set when a write succeeds. While it holds, reads go to the
 *   root host, because the access node has not copied that write yet. Any route failure
 *   drops it, which puts the user back on the access route.
 */
interface UserRoute {
    access?: string
    writable?: string
    readsFromWriteHost?: boolean
}

interface RankedProviderAddress {
    address: string
    score: number
}

/**
 * Decode Leither's raw `mmprovsips` value without flattening its outer node
 * groups. The value may be JSON-encoded twice.
 */
function groupedProviderAddresses(rawValue: unknown): RankedProviderAddress[][] {
    let decoded = rawValue
    for (let depth = 0; depth < 2 && typeof decoded === 'string'; depth++) {
        const text = decoded.trim()
        if (!text) return []
        try {
            decoded = JSON.parse(text)
        } catch {
            return []
        }
    }
    if (!Array.isArray(decoded)) return []

    return decoded.map(node => {
        if (!Array.isArray(node)) return []
        const addresses = new Map<string, number>()
        for (const entry of node) {
            if (!Array.isArray(entry) || entry.length < 2) continue
            const baseUrl = publicIpAddressBaseUrl(typeof entry[0] === 'string' ? entry[0] : undefined)
            if (!baseUrl) continue
            const address = new URL(baseUrl).host
            const score = Number(entry[1])
            const normalizedScore = Number.isFinite(score) ? score : Number.POSITIVE_INFINITY
            const previousScore = addresses.get(address)
            if (previousScore === undefined || normalizedScore < previousScore) {
                addresses.set(address, normalizedScore)
            }
        }
        return [...addresses]
            .map(([address, score]) => ({ address, score }))
            .sort((a, b) => a.score - b.score)
    }).filter(node => node.length > 0)
}

const userRoutes = new Map<string, UserRoute>()

function routeEntry(mid: string): UserRoute {
    let entry = userRoutes.get(mid)
    if (!entry) {
        entry = {}
        userRoutes.set(mid, entry)
    }
    return entry
}

/** The route reads should use. */
function effectiveRoute(mid: string | undefined): string | undefined {
    if (!mid) return undefined
    const entry = userRoutes.get(mid)
    if (!entry) return undefined
    return entry.readsFromWriteHost ? (entry.writable ?? entry.access) : entry.access
}

/** Read from the node that just took a write, until that route stops answering. */
function readFromWriteHost(mid: string | undefined) {
    if (!mid) return
    const entry = routeEntry(mid)
    if (entry.writable) entry.readsFromWriteHost = true
}

/** Called when the current route fails, so recovery starts from the access node. */
function stopReadingFromWriteHost(mid: string | undefined) {
    if (!mid) return
    const entry = userRoutes.get(mid)
    if (entry) entry.readsFromWriteHost = false
}

function firstUserRouteFromNodePool(user: any): string | undefined {
    const accessNodeId = user?.hostIds?.[1] ?? user?.hostIds?.[0]
    return firstNodePoolIp(accessNodeId)
}

function userForSessionStorage(user: any): any {
    if (!user || typeof user !== 'object') return user
    const cached = { ...user }
    delete cached.client
    delete cached.providerIp
    delete cached.baseUrl
    delete cached.writableUrl
    delete cached.writableHostIp
    return cached
}

function tweetForSessionStorage(tweet: any): any {
    if (!tweet || typeof tweet !== 'object') return tweet
    const cached = { ...tweet }
    // `provider` is kept deliberately: it is the node that actually served this
    // tweet, which is the only proven routing fact about it. Dropping it forced
    // the read path to re-derive a route from the author's provider list, and
    // provider discovery alone does not prove possession — a node can hold an
    // author's record without holding their tweets, so that guess sent
    // get_comments to a node that answered with nothing. Author routes stay
    // stripped (see userForSessionStorage); those are re-derived from NodePool.
    if (cached.author) {
        cached.author = userForSessionStorage(cached.author)
    }
    if (cached.originalTweet && typeof cached.originalTweet === 'object') {
        cached.originalTweet = { ...cached.originalTweet }
        if (cached.originalTweet.author) {
            cached.originalTweet.author = userForSessionStorage(cached.originalTweet.author)
        }
    }
    // Every comment carries the parent's author here, and resolveTweetStorageAuthor
    // returns it first — ahead of all the re-derivation below it. Left raw, a comment
    // restored from cache would route its mutations through whatever node was correct
    // when it was written. Routes are re-derived from hostIds via NodePool, so
    // stripping them costs nothing.
    if (cached.interactionHostAuthor) {
        cached.interactionHostAuthor = userForSessionStorage(cached.interactionHostAuthor)
    }
    return cached
}

/**
 * A profile's tweet, pinned and saved-list caches in localStorage are keyed by the
 * profile, so every account that signs in on this browser reads them. The like,
 * bookmark and retweet marks are the signed-in viewer's own, so they stay out of
 * those caches; the server's reply fills them in for whoever is viewing.
 */
function withoutViewerFlags(cached: any): any {
    for (const tweet of [cached, cached?.originalTweet]) {
        if (!tweet || typeof tweet !== 'object') continue
        delete tweet.favorites
        delete tweet.favoriteOverride
        delete tweet.bookmarkOverride
        delete tweet.viewerSavedStateAtRoot
    }
    return cached
}

function setLocalCache<T>(key: string, value: T) {
    const payload: ExpiringLocalCache<T> = {
        cachedAt: Date.now(),
        value,
    }
    localStorage.setItem(key, JSON.stringify(payload))
}

function getLocalCache<T>(key: string, ttl: number = LOCAL_TWEET_CACHE_TTL): T | null {
    const raw = localStorage.getItem(key)
    if (!raw) return null

    try {
        const parsed = JSON.parse(raw) as Partial<ExpiringLocalCache<T>>
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            typeof parsed.cachedAt !== 'number' ||
            !('value' in parsed)
        ) {
            localStorage.removeItem(key)
            return null
        }

        if (Date.now() - parsed.cachedAt > ttl) {
            localStorage.removeItem(key)
            return null
        }

        return parsed.value as T
    } catch {
        localStorage.removeItem(key)
        return null
    }
}

function getStoredLoginUser(): any | null {
    localStorage.removeItem(LOGIN_USER_STORAGE_KEY)
    const raw = sessionStorage.getItem(LOGIN_USER_STORAGE_KEY)
    if (!raw) return null

    try {
        const user = JSON.parse(raw)
        if (user && typeof user === 'object') {
            return user
        }
    } catch {
        sessionStorage.removeItem(LOGIN_USER_STORAGE_KEY)
    }
    return null
}

function setStoredLoginUser(user: any) {
    sessionStorage.setItem(LOGIN_USER_STORAGE_KEY, JSON.stringify(userForSessionStorage(user)))
    localStorage.removeItem(LOGIN_USER_STORAGE_KEY)
}

function clearStoredLoginUser() {
    sessionStorage.removeItem(LOGIN_USER_STORAGE_KEY)
    localStorage.removeItem(LOGIN_USER_STORAGE_KEY)
}

function setStoredUser(userId: string, user: any) {
    setLocalCache(userId, userForSessionStorage(user))
}

function getStoredUser(userId: string): any | null {
    return getLocalCache<any>(userId, LOCAL_USER_CACHE_TTL)
}

function clearStoredUser(userId: string) {
    localStorage.removeItem(userId)
    sessionStorage.removeItem(userId)
}

/**
 * Record an access-node route for a user and mirror the route reads should take onto the
 * user object. This is the only place `providerIp`/`client` are written, and it cannot
 * undo a root host adopted after a write: the table ranks that above any access route.
 *
 * Returns true when the user ends up with a usable route and client.
 */
function applyUserRoute(user: any, ip: string | undefined | null, connectionPool: any): boolean {
    if (!user?.mid) return false
    if (ip) routeEntry(user.mid).access = ip
    const route = effectiveRoute(user.mid) ?? ip
    if (!route) return false
    if (user.providerIp !== route || !user.client) {
        user.providerIp = route
        user.client = createPooledClient(route, connectionPool)
    }
    if (user.writableHostIp === undefined) {
        user.writableHostIp = null
    }
    return true
}

function attachNodePoolRoute(user: any, connectionPool: any): boolean {
    return applyUserRoute(user, firstUserRouteFromNodePool(user), connectionPool)
}

/**
 * Swap the host of an already-resolved media URL, keeping its /ipfs/<cid> (or
 * /mm/<mid>) path. Raw ids and non-http values are returned untouched.
 */
function swapMediaHost(url: string | undefined, baseUrl: string): string | undefined {
    if (!url) return url
    if (!/^https?:\/\//i.test(url)) return url
    return url.replace(/^https?:\/\/[^/]+/i, baseUrl)
}

/**
 * Media URLs bake in the provider host at the time they are built, so a tweet
 * restored from localStorage carries whichever node served it days ago. Re-point
 * its attachments at the host this session resolved, otherwise the media renders
 * broken once that old node is gone.
 */
function rewriteAttachmentHosts(tweet: any, providerIp: string | undefined) {
    if (!providerIp || !Array.isArray(tweet?.attachments)) return
    const baseUrl = `http://${providerIp}`
    for (const attachment of tweet.attachments) {
        const next = swapMediaHost(attachment?.mid, baseUrl)
        if (next && next !== attachment.mid) attachment.mid = next
    }
}
const TWEET_COUNT = 5

export const useTweetStore = defineStore('tweetStore', {
    state: () => ({
        tweets: [] as Tweet[],      // tweets
        tweetIndex: new Map<string, Tweet>(),  // O(1) lookup by mid
        interactionOverrides: new Map<string, { favorite?: boolean; bookmark?: boolean }>(),
        optimisticSavedListStates: new Map<string, { favorite?: boolean; bookmark?: boolean }>(),
        savedListTweets: {} as Record<string, Tweet[]>,
        // Mids that belong to the main following feed (loaded by getTweetFeed /
        // updateFollowingTweets). `tweets` is a shared cache that profile and pinned
        // loaders also push into, so the feed banner must count only these — otherwise
        // tweets seen on a profile leak into the main-feed "new tweets" count.
        feedTweetIds: new Set<string>(),
        // Latest page-0 banner-check candidates. The visible banner count is derived
        // from this set, not every cached feed tweet, to match the mobile algorithm.
        feedPendingCandidateIds: new Set<string>(),
        originalTweets: [] as Tweet[],
        originalTweetIndex: new Map<string, Tweet>(),  // O(1) lookup by mid
        users: new Map<MimeiId, User>(),
        _followings: [] as MimeiId[],
        // The signed-in user's own followings, the single source for every Follow button.
        // Unlike `_followings` (guest seed and visited authors), this is the server's list.
        loginFollowingIds: [] as MimeiId[],
        // Follow toggles waiting on the server; their buttons are disabled meanwhile.
        pendingFollowIds: new Set<MimeiId>(),
        // Users a follower or following row gave up on, as on Android and iOS: rows skip
        // them until the page is reloaded instead of waiting 15s again.
        sessionBlockedUserIds: new Set<MimeiId>(),
        lapi: useLeitherStore(),
        // Share/app-link host from check_upgrade, without a scheme. Shared links use https://.
        shareDomain: '',
        appId: import.meta.env.VITE_MIMEI_APPID,
        installApk: import.meta.env.VITE_APP_PKG,
        _user: null as User | null,      // login user data
        healthCheckCache: new Map<string, {isHealthy: boolean, timestamp: number}>(),
        healthCheckInProgress: new Map<string, Promise<boolean>>(),
        _pendingUserFetches: new Map<string, Promise<User | undefined>>(), // Deduplicate concurrent getUser calls
        _resourceFetchFailures: new Map<string, { count: number, cooldownUntil: number }>(), // Per-resource (user/node/media) fetch failure cooldown
        _deletedTweetIds: new Set<string>() // Prevent re-insertion after optimistic delete
    }),
    getters: {
        /**
         * Gets the currently logged in user from state or session storage
         * @returns The logged in user object or null if not logged in
         */
        loginUser: (state): User | null => {
            if (state._user) {
                return state._user
            }
            const storedUser = getStoredLoginUser()
            if (storedUser) {
                let usr = storedUser
                attachNodePoolRoute(usr, state.lapi.connectionPool)
                // Don't trust persisted writableHostIp — re-resolve fresh each session.
                // Matches iOS which explicitly does not encode writableUrl across sessions.
                usr.writableHostIp = null
                // Keep one User object per account. Every refresh updates the login user
                // in place and reaches rows through the object they share with `users`;
                // a restored login user that is not that object leaves the profile header
                // showing the new avatar while its tweet rows keep the old one. Cached
                // tweets may already have registered their author before this first read.
                const known = state.users.get(usr.mid)
                if (known) {
                    Object.assign(known, usr)
                    usr = known
                } else {
                    state.users.set(usr.mid, usr)
                }
                state._user = usr
                // Return the reactive store object, not the plain storage copy:
                // avatar tooltips must track the IP filled in by a later read.
                return state._user
            }
            return null
        },

        /**
         * Gets the list of users that the current user is following
         * @returns Array of user IDs that the current user follows
         */
        followings: (state)=> {
            if (state._followings.length > 0)
                return state._followings
            if (sessionStorage.getItem("followings")) {
                state._followings = JSON.parse(sessionStorage.getItem("followings")!)
            } else {
                state._followings = defaultFollowingIdsFromEnv()
                sessionStorage.setItem("followings", JSON.stringify(state._followings))
            }
            return state._followings
        },

        /** Whether the signed-in user follows [userId], per `loginFollowingIds`. */
        isFollowing: (state) => (userId: MimeiId) => state.loginFollowingIds.includes(userId),

        /** Whether a follow toggle for [userId] is waiting on the server. */
        isFollowPending: (state) => (userId: MimeiId) => state.pendingFollowIds.has(userId),
    },
    actions: {
        /** Query the app itself; an HTTP HEAD only proves that the node is alive. */
        async storageCapabilities(
            ip: string,
            params: Record<string, any> = {}
        ): Promise<BackendStorageCapabilities> {
            const aid = String(params.aid ?? this.appId)
            const version = String(params.ver ?? 'last')
            const key = `${ip}|${aid}|${version}`
            const cached = storageCapabilitiesCache.get(key)
            if (cached && Date.now() - cached.checkedAt < STORAGE_CAPABILITY_TTL_MS) {
                return cached
            }
            const pending = storageCapabilitiesInProgress.get(key)
            if (pending) return await pending

            const request = (async () => {
                const probe = createPooledClient(ip, this.lapi.connectionPool)
                probe.timeout = STORAGE_CAPABILITY_TIMEOUT_MS
                const raw = await probe.RunMApp('health', { aid, ver: version })
                const reply = raw?.success === true && raw?.data?.success === true
                    ? raw.data
                    : raw
                if (!reply || reply.success !== true) {
                    throw new Error("Unable to check this server's storage support")
                }
                let formats: Set<string>
                if ('storageFormats' in reply) {
                    if (!Array.isArray(reply.storageFormats)
                        || reply.storageFormats.some((value: unknown) => typeof value !== 'string')
                        || reply.storageFormats.length === 0
                    ) {
                        throw new Error('Invalid server storage capabilities')
                    }
                    formats = new Set(reply.storageFormats)
                } else {
                    formats = new Set([DATABASE_STORAGE_FORMAT])
                }
                const result: BackendStorageCapabilities = {
                    formats,
                    userSessions: reply.userSessions === true,
                    commentDelegation: reply.commentDelegation === true,
                    engagementDelegation: reply.engagementDelegation === true,
                    independentSavedTweetWrites: reply.independentSavedTweetWrites === true,
                    tweetEmbedEditing: reply.tweetEmbedEditing === true,
                    checkedAt: Date.now(),
                }
                storageCapabilitiesCache.set(key, result)
                return result
            })()
            storageCapabilitiesInProgress.set(key, request)
            try {
                return await request
            } finally {
                storageCapabilitiesInProgress.delete(key)
            }
        },

        /**
         * The account an entry writes to, for the entries where the backend
         * checks that the caller owns it (mirrors the requireOwner call sites
         * in TweetBackendApp; nil for every other entry). An account named
         * through a JSON payload (add_tweet, retweet_comment, add_comment, set_author_core_data)
         * is read out of that payload.
         */
        _ownedAccountKey(entry: string, params: Record<string, any>): string | null {
            const jsonField = (raw: unknown, key: string): string | null => {
                if (typeof raw !== 'string' || !raw) return null
                try {
                    const value = JSON.parse(raw)?.[key]
                    return typeof value === 'string' && value ? value : null
                } catch {
                    return null
                }
            }
            switch (entry) {
                case 'update_tweet':
                case 'toggle_tweet_privacy':
                case 'toggle_pinned_tweet':
                case 'delete_comment':
                case 'toggle_favorite':
                case 'retweet_added':
                case 'retweet_removed':
                    return params.appuserid ?? null
                case 'delete_tweet':
                case 'admin_mutate_tweet':
                case 'toggle_following':
                case 'toggle_bookmark':
                case 'block_user':
                case 'remove_blacklisted_relationship':
                case 'set_user_avatar':
                case 'delete_account':
                case 'message_outgoing':
                case 'message_fetch':
                case 'share_file':
                case 'upload_file':
                    return params.userid ?? null
                case 'add_tweet':
                case 'retweet_comment':
                    return jsonField(params.tweet, 'authorId')
                case 'add_comment':
                    return jsonField(params.comment, 'authorId')
                case 'set_author_core_data':
                    return jsonField(params.user, 'mid')
                default:
                    return null
            }
        },

        /**
         * The Leither session proving to the node at ip that this caller
         * controls accountId. Only an account whose guest credential this tab
         * holds can be signed in.
         */
        async _userSession(accountId: string, ip: string, client: any): Promise<string | null> {
            // Legacy writes can target the other user's node. Only the caller's
            // root can receive their password or reuse their node-local session.
            if (routeEntry(accountId).writable !== ip) return null
            const credential = loadCredential(accountId)
            if (!credential) return null
            const cached = cachedSession(accountId, ip)
            if (cached) return cached
            try {
                const capabilities = await this.storageCapabilities(ip)
                if (!capabilities.userSessions) return null
            } catch {
                return null
            }
            const reply = await leitherLogin(client, credential.username, credential.password)
            if (!reply) return null
            rememberSession(accountId, ip, reply.Sid)
            return reply.Sid
        },

        /**
         * Every write to the signed-in user's own data passes through here:
         * the session is attached when the device holds the account's
         * credential, and a node that dropped the session ("Session invalid")
         * gets one re-signed-in attempt before the failure is returned.
         */
        async runWrite(client: any, ip: string, entry: string, params: Record<string, any>): Promise<any> {
            const owner = this._ownedAccountKey(entry, params)
            // Other owned writes are still accepted without a session, but the backend
            // refuses moderation without one and answers only "Session invalid". Stop
            // before sending and tell the admin how to get a session, as the apps do.
            const requiresSession = entry === 'admin_mutate_tweet'
            const adminSessionRequired = () => new Error(i18n.global.t('errors.adminSessionRequired'))
            if (owner) {
                const sid = await this._userSession(owner, ip, client)
                if (sid) params.usersid = sid
                else if (requiresSession) throw adminSessionRequired()
            }
            let reply = await client.RunMApp(entry, params)
            if (owner && isSessionInvalid(reply)) {
                discardSession(owner, ip)
                const renewed = await this._userSession(owner, ip, client)
                if (renewed) {
                    params.usersid = renewed
                    reply = await client.RunMApp(entry, params)
                } else if (requiresSession) {
                    throw adminSessionRequired()
                }
            }
            return reply
        },

        /**
         * Select a server that can decode this object graph. A Database user can
         * own File tweets, so prefer a dual-format server whenever one is known.
         */
        async storageCompatibleReadRoute(
            ip: string,
            owner?: User | null,
            requiredFormat?: string | null,
            params: Record<string, any> = {}
        ): Promise<{ ip: string, client: any }> {
            const required = requiredFormat ?? owner?.storageFormat ?? DATABASE_STORAGE_FORMAT
            const candidateCapabilities = await this.storageCapabilities(ip, params)
            if (candidateCapabilities.formats.has(FILE_STORAGE_FORMAT)
                && candidateCapabilities.formats.has(required)
            ) {
                return {
                    ip,
                    client: createPooledClient(ip, this.lapi.connectionPool),
                }
            }

            const rootHostId = owner?.hostIds?.[0]
            if (rootHostId) {
                let rootIp: string | null = null
                try {
                    rootIp = await this.resolveWritableHostIp(owner)
                } catch (error) {
                    console.warn(`[storage] Could not resolve root for ${owner.mid}`, error)
                }
                if (rootIp && rootIp !== ip) {
                    const rootCapabilities = await this.storageCapabilities(rootIp, params)
                    if (rootCapabilities.formats.has(FILE_STORAGE_FORMAT)
                        && rootCapabilities.formats.has(required)
                    ) {
                        return {
                            ip: rootIp,
                            client: createPooledClient(rootIp, this.lapi.connectionPool),
                        }
                    }
                }
            }

            if (!candidateCapabilities.formats.has(required)) {
                throw new Error('This server needs an update to access this account or tweet')
            }
            return {
                ip,
                client: createPooledClient(ip, this.lapi.connectionPool),
            }
        },

        /** Validate a fixed mutation/recovery route without redirecting it. */
        async storageCompatibleRequestedClient(
            ip: string,
            owner: User,
            requiredFormat?: string | null,
            params: Record<string, any> = {}
        ): Promise<any> {
            const required = requiredFormat ?? owner.storageFormat ?? DATABASE_STORAGE_FORMAT
            const capabilities = await this.storageCapabilities(ip, params)
            if (!capabilities.formats.has(required)) {
                throw new Error('This server needs an update to access this account or tweet')
            }
            return createPooledClient(ip, this.lapi.connectionPool)
        },

        applyViewerSavedFlags(tweet: Tweet) {
            if (tweet.viewerSavedStateAtRoot !== true || !Array.isArray(tweet.favorites)) return
            const pending = this.optimisticSavedListStates.get(tweet.mid)
            if (pending?.favorite === undefined) this.setInteractionOverride(tweet.mid, 'favorite', tweet.favorites[0] === true)
            if (pending?.bookmark === undefined) this.setInteractionOverride(tweet.mid, 'bookmark', tweet.favorites[1] === true)
        },

        resolvedInteractionFlags(tweet: Tweet): boolean[] {
            const flags = Array.isArray(tweet.favorites)
                ? [...tweet.favorites]
                : [false, false, false]
            while (flags.length < 3) flags.push(false)

            const override = this.interactionOverrides.get(tweet.mid)
            if (override?.favorite !== undefined) flags[0] = override.favorite
            if (override?.bookmark !== undefined) flags[1] = override.bookmark
            return flags
        },

        setInteractionOverride(
            tweetId: string,
            kind: 'favorite' | 'bookmark',
            value: boolean,
        ) {
            const override = this.interactionOverrides.get(tweetId) ?? {}
            this.interactionOverrides.set(tweetId, { ...override, [kind]: value })
        },

        persistLoginUser(user?: User | null) {
            const userToPersist = user ?? this._user
            if (userToPersist) setStoredLoginUser(userToPersist)
        },
        _mergeUserIntoCachedRefs(userId: MimeiId, updates: Partial<User>) {
            const visitedTweets = new WeakSet<Tweet>()
            const mergeUser = (target: User | null | undefined) => {
                if (target?.mid === userId) Object.assign(target, updates)
            }
            const mergeTweetAuthor = (tweet: Tweet | null | undefined) => {
                if (!tweet) return
                if (visitedTweets.has(tweet)) return
                visitedTweets.add(tweet)
                if (tweet.authorId === userId || tweet.author?.mid === userId) {
                    mergeUser(tweet.author)
                }
                for (const comment of tweet.comments ?? []) {
                    mergeTweetAuthor(comment)
                }
                mergeTweetAuthor(tweet.originalTweet)
            }

            mergeUser(this._user)
            const cachedUser = this.users.get(userId)
            if (cachedUser) {
                mergeUser(cachedUser)
            } else if (this._user?.mid === userId) {
                this.users.set(userId, this._user)
            }

            for (const tweet of this.tweets) mergeTweetAuthor(tweet)
            for (const tweet of this.originalTweetIndex.values()) mergeTweetAuthor(tweet)

            const userToStore = this._user?.mid === userId ? this._user : this.users.get(userId)
            if (userToStore) {
                setStoredUser(userId, userToStore)
                if (this._user?.mid === userId) setStoredLoginUser(this._user)
            }
        },
        /**
         * Add a user ID to the following list if not already present
         * @param uid The user ID to add to followings
         */
        addFollowing(uid: string) {
            if (this.followings.indexOf(uid) == -1) {
                this._followings.push(uid)
                sessionStorage.setItem("followings", JSON.stringify(this._followings))
            }
        },
        /**
         * If an userId is given, load tweets of the given user.
         * Otherwise load tweets of login user's followings' tweets.
         * @param authorId 
         * @param pageNumber page number to load (0-based)
         * @param pageSize number of tweets per page
         * @returns the number of tweets received from backend (including null ones)
         */
        async loadTweets(
            authorId: string | undefined = undefined,
            pageNumber: number = 0,
            pageSize: number = TWEET_COUNT
        ): Promise<number | null> {
            if (authorId) {
                return await this.loadTweetsByUser(authorId, pageNumber, pageSize)
            } else {
                // Guest users are redirected to a user profile page, so this is only called for logged-in users.
                return await this.getTweetFeed(this.loginUser!, pageNumber, pageSize)
            }
        },

        /**
         * Clear user/provider caches so next user fetch resolves a fresh provider IP.
         */
        _invalidateUserProviderCache(userId: MimeiId) {
            this.users.delete(userId)
            this._nullifyCachedIp(userId)
        },

        /**
         * Resolve a user for a retry attempt, optionally forcing refresh on first attempt.
         */
        async _getUserForProviderRetryAttempt(
            userId: MimeiId,
            attempt: number,
            refreshOnFirstAttempt: boolean = false
        ): Promise<User | undefined> {
            const shouldRefreshProvider = attempt > 1 || refreshOnFirstAttempt
            if (shouldRefreshProvider) {
                this._invalidateUserProviderCache(userId)
            }
            return this.getUser(userId, shouldRefreshProvider)
        },

        /**
         * Load follower/following IDs with one retry that refreshes provider IP.
         */
        async _loadSortedUserList(
            userId: MimeiId,
            rpcName: "get_followers_sorted" | "get_followings_sorted"
        ): Promise<MimeiId[]> {
            for (let attempt = 1; attempt <= 2; attempt++) {
                const user = await this._getUserForProviderRetryAttempt(userId, attempt)
                if (!user) return []

                try {
                    const currentIp = user.providerIp ?? user.client?.ip
                    if (!currentIp) throw new Error(`Route unavailable for ${userId}`)
                    const params = {
                        aid: this.appId,
                        ver: "last",
                        userid: userId
                    }
                    const route = await this.storageCompatibleReadRoute(
                        currentIp,
                        user,
                        user.storageFormat,
                        params,
                    )
                    applyUserRoute(user, route.ip, this.lapi.connectionPool)
                    const list = await route.client.RunMApp(rpcName, params)
                    return list
                        .sort((a: any, b: any) => b["value"] - a["value"])
                        .slice(0, 200)
                        .map((e: any) => e["field"])
                } catch (error) {
                    console.error(`[${rpcName}] Failed for ${userId} attempt ${attempt}/2:`, error)
                    if (attempt === 1) continue
                }
            }
            return []
        },
        /**
         * Processes and enriches tweet data with author information and media URLs
         * @param tweets Array of tweets to process and add to the store
         */
        async addTweetToStore(
            tweet: Tweet,
            isFeedTweet = false,
        ): Promise<Tweet | undefined> {
            try {
                if (this._deletedTweetIds.has(tweet.mid)) return
                if (tweet.favoriteOverride !== undefined || tweet.bookmarkOverride !== undefined) {
                    this.interactionOverrides.set(tweet.mid, {
                        favorite: tweet.favoriteOverride,
                        bookmark: tweet.bookmarkOverride,
                    })
                }
                this.applyViewerSavedFlags(tweet)
                const existing = this.tweetIndex.get(tweet.mid)
                if (existing) {
                    // Tweet already cached — refresh mutable fields from fresh data.
                    this.refreshCachedTweet(existing, tweet)
                    if (isFeedTweet) this.feedTweetIds.add(tweet.mid)
                    return existing
                }

                // Author lookup enriches a valid tweet; failure must not drop its row.
                let author = tweet.author || await this.getUser(tweet.authorId).catch(() => undefined)

                // Always point tweet.author at the same object that lives in
                // this.users so that Object.assign() in _fetchUser (triggered by
                // handleAvatarError) propagates directly here without needing
                // _rewriteUserMediaHosts to find the tweet by iteration.
                const mapRef = this.users.get(tweet.authorId)
                if (mapRef) {
                    author = mapRef
                } else if (author) {
                    // Register so future getUser() calls share the same reference.
                    this.users.set(tweet.authorId, author)
                }

                tweet.comments = []     // load comments only on detail page
                tweet.author = author
                tweet.provider ??= author?.providerIp
                // Map server field name to web field name
                if (tweet.likeCount === undefined && (tweet as any).favoriteCount !== undefined) {
                    tweet.likeCount = (tweet as any).favoriteCount
                }
                
                if (tweet.attachments) {
                    tweet.attachments = tweet.attachments.map(e => {
                        // Ensure type has a default value to prevent undefined errors
                        let mediaType = e.type || '';
                        // Try to infer type from fileName if type is missing
                        if (!mediaType && e.fileName) {
                            const ext = e.fileName.toLowerCase().split('.').pop();
                            if (ext) {
                                if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
                                    mediaType = 'image/' + ext;
                                } else if (['mp4', 'webm', 'ogg'].includes(ext)) {
                                    mediaType = 'video/' + ext;
                                } else if (ext === 'pdf') {
                                    mediaType = 'application/pdf';
                                }
                            }
                        }
                        
                        // Normalize media type to lowercase for consistent comparison
                        mediaType = normalizeMediaType(mediaType);
                        
                        return {
                            mid: tweet.provider ? this.getMediaUrl(e.mid, `http://${tweet.provider}`) : e.mid,
                            type: mediaType,
                            timestamp: e.timestamp,
                            fileName: e.fileName,
                            downloadable: tweet.downloadable,
                            size: e.size,
                            aspectRatio: e.aspectRatio,
                            // Feed image preview or video poster (contract: previewMid).
                            previewMid: e.previewMid
                        }
                    })
                }

                if (tweet.originalTweetId) {
                    try {
                        const originalTweet = this.originalTweetIndex.get(tweet.originalTweetId)
                        if (originalTweet) {
                            tweet.originalTweet = originalTweet
                        } else {
                            // Try fetching with authorId first
                            console.log(`[addTweetToStore] ⚠️ Original tweet not in cache, attempting to fetch: ${tweet.originalTweetId} (authorId: ${tweet.originalAuthorId})`)
                            tweet.originalTweet = await this.fetchTweet(tweet.originalTweetId, tweet.originalAuthorId)
                            
                            // If that fails, retry without authorId (like getTweet does)
                            if (!tweet.originalTweet) {
                                console.log(`[addTweetToStore] First fetch attempt failed, retrying without authorId for ${tweet.originalTweetId}`)
                                tweet.originalTweet = await this.fetchTweet(tweet.originalTweetId, undefined)
                            }

                            // fetchTweet resolves an outer tweet's author in the
                            // background; wait for it here. This row is cached to
                            // sessionStorage a few lines below, and the reload
                            // repair path re-points the original's media host only
                            // for entries that carry an author.
                            if (tweet.originalTweet && !tweet.originalTweet.author) {
                                const originalAuthor = await this.getUser(tweet.originalTweet.authorId)
                                    .catch(() => undefined)
                                if (originalAuthor) tweet.originalTweet.author = originalAuthor
                            }
                        }
                        
                    } catch (error) {
                        console.warn("[addTweetToStore] Could not load the original", tweet.originalTweetId, error)
                    }
                }

                try {
                    sessionStorage.setItem(tweet.mid, JSON.stringify(tweetForSessionStorage(tweet)))
                } catch (error) {
                    console.error("Error saving tweet to sessionStorage:", error)
                    // Continue even if sessionStorage fails
                }
                
                this.tweets.push(tweet);
                this.tweetIndex.set(tweet.mid, tweet);
                if (isFeedTweet) this.feedTweetIds.add(tweet.mid);
                return tweet
            } catch (error) {
                console.error("Error in getTweetReady for tweet:", tweet.mid, error)
                throw error; // Re-throw to let caller handle it
            }
        },

        /**
         * Merge mutable scalar fields from a fresh server tweet into the cached
         * copy, preserving object refs (author, attachments) so Vue keeps running
         * video players and avatars in place.
         */
        refreshCachedTweet(cached: Tweet, fresh: Tweet) {
            if (fresh.author) cached.author = fresh.author
            const freshLikeCount = fresh.likeCount ?? (fresh as any).favoriteCount
            // Never decrease counts from a background refresh — explicit user actions
            // (toggleFavorite, updateRetweetCount) write the authoritative value via
            // _applyServerTweet; background feed data may lag behind.
            if (freshLikeCount !== undefined && freshLikeCount >= (cached.likeCount ?? 0)) cached.likeCount = freshLikeCount
            if (fresh.commentCount !== undefined && fresh.commentCount >= (cached.commentCount ?? 0)) cached.commentCount = fresh.commentCount
            if (fresh.retweetCount !== undefined && fresh.retweetCount >= (cached.retweetCount ?? 0)) cached.retweetCount = fresh.retweetCount
            if (fresh.bookmarkCount !== undefined && fresh.bookmarkCount >= (cached.bookmarkCount ?? 0)) cached.bookmarkCount = fresh.bookmarkCount
            if (fresh.content !== undefined) cached.content = fresh.content
            if (fresh.isPrivate !== undefined) cached.isPrivate = fresh.isPrivate
            if (fresh.downloadable !== undefined) cached.downloadable = fresh.downloadable
            if (fresh.storageFormat !== undefined) cached.storageFormat = fresh.storageFormat
            if (fresh.timestamp !== undefined) cached.timestamp = fresh.timestamp
            if (fresh.favorites !== undefined) cached.favorites = fresh.favorites
        },

        /**
         * Loads tweets for a specific user by rank/popularity
         * @param userId The user ID whose tweets to load
         * @param pageNumber 0-based page index (same as iOS fetchUserTweets — `pn` is passed through as the page index).
         * @param pageSize number of tweets per page
         * @returns the number of tweets loaded (raw array length from the server, including null slots).
         */
        async loadTweetsByUser(
            userId: string,
            pageNumber: number = 0,
            pageSize: number = 10,
            options: { candidateIds?: Set<string> } = {}
        ): Promise<number | null> {
            const params = {
                aid: this.appId,
                ver: "last",
                version: "v2",
                userid: userId,
                pn: pageNumber,
                ps: pageSize,
                appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
            }

            let lastError: unknown = null
            for (let attempt = 1; attempt <= 2; attempt++) {
                // The first retry should not reuse stale session/provider caches.
                const user = await this._getUserForProviderRetryAttempt(userId, attempt)

                if (!user) {
                    console.warn(`[loadTweetsByUser] No user resolved for ${userId}, attempt ${attempt}/2`)
                    return null
                }

                params.userid = user.mid

                try {
                    const readIp = await this.getUserReadIp(user)
                    if (!readIp) {
                        throw new Error(`Tweets by user unavailable: could not resolve a read host for ${user.mid}`)
                    }
                    const route = await this.storageCompatibleReadRoute(
                        readIp,
                        user,
                        user.storageFormat,
                        params,
                    )
                    applyUserRoute(user, route.ip, this.lapi.connectionPool)
                    const profileClient = route.client
                    const response = await profileClient.RunMApp("get_tweets_by_user", params)

                    // Check success status first
                    const success = response?.success
                    if (success !== true) {
                        const errorMessage = response?.message || "Unknown error occurred"
                        console.error("Tweets loading failed for user", user.mid, ":", errorMessage)
                        console.error("Response:", response)

                        if (attempt === 1) {
                            console.warn(`[loadTweetsByUser] Initial attempt failed for ${user.mid}; retrying with refreshed provider IP`)
                            continue
                        }
                        return null
                    }

                    // Match iOS fetchUserTweets: v2 may nest payload under `data`
                    const payload = tweetsByUserResponseBody(response)
                    const tweetsData = payload.tweets
                    const originalTweetsData = payload.originalTweets

                    // An empty timeline does not invalidate the node that just
                    // served this user. Keep the proven route and user identity.

                    // Check for potential backend issue: retweets without original tweets
                    if (tweetsData && tweetsData.length > 0) {
                        const retweetCount = tweetsData.filter((t: any) => t?.originalTweetId).length
                        const originalTweetsCount = originalTweetsData?.length || 0
                        if (retweetCount > 0 && originalTweetsCount === 0) {
                            console.warn(`[loadTweetsByUser] ⚠️ BACKEND ISSUE DETECTED:
  Backend returned ${retweetCount} retweet(s) but 0 original tweets
  This will cause retweets to be skipped if originals cannot be fetched individually
  User: ${user.mid}, Page: ${pageNumber}`)
                        } else if (retweetCount > originalTweetsCount) {
                            console.warn(`[loadTweetsByUser] ⚠️ Potential backend issue:
  Backend returned ${retweetCount} retweet(s) but only ${originalTweetsCount} original tweet(s)
  Some retweets may be skipped if their originals are missing`)
                        }
                    }

                    // Cache original tweets first (same as getTweetFeed)
                    if (originalTweetsData) {
                        await this.updateOriginalTweets(originalTweetsData, route.ip)
                    }

                    const nestedOrig = collectNestedOriginalTweetsFromRows(tweetsData)
                    if (nestedOrig.length > 0) {
                        await this.updateOriginalTweets(nestedOrig, route.ip)
                    }

                    if (tweetsData) {
                        for (const tweetJson of tweetsData) {
                            if (tweetJson == null) continue
                            const tweet = tweetJson as Tweet
                            if (tweet.authorId === user.mid) {
                                tweet.author = user
                            }
                            const cachedTweet = this.tweetIndex.get(tweet.mid)
                            if (cachedTweet) {
                                this.refreshCachedTweet(cachedTweet, tweet)
                            } else {
                                try {
                                    await this.addTweetToStore(tweet)
                                } catch (error) {
                                    console.error("Error processing tweet:", tweet.mid, error)
                                }
                            }
                            const storedTweet = this.tweetIndex.get(tweet.mid)
                            // A quote tweet whose original is unavailable is stored with
                            // originalTweet === undefined and still renders (quote wrapper
                            // only) — it must count as a candidate, matching the
                            // displayability filter in UserPage, or it lingers as
                            // "pending" and keeps the new-tweets banner up.
                            if (storedTweet && (!storedTweet.originalTweetId || storedTweet.originalTweet !== null)) {
                                options.candidateIds?.add(storedTweet.mid)
                            }
                        }
                    }

                    // Cache this user's tweets to localStorage for instant display on next visit
                    this.cacheUserTweets(userId)

                    // Return 0 for an empty page (end-of-list) so callers can
                    // distinguish it from a real error (null / thrown exception).
                    return tweetsData?.length ?? null
                } catch (e) {
                    lastError = e
                    console.error("Error fetching tweets for user:", user.mid, "attempt:", attempt)
                    console.error("Exception:", e)

                    if (attempt === 1) {
                        console.warn(`[loadTweetsByUser] Initial attempt threw for ${user.mid}; retrying with refreshed provider IP`)
                        continue
                    }
                }
            }

            if (lastError) {
                throw lastError
            }
            return null
        },

        /**
         * Cache a user's tweets to localStorage for instant display on next visit
         */
        cacheUserTweets(userId: string) {
            try {
                const userTweets = this.tweets
                    .filter(t => t.authorId === userId)
                    .map(t => withoutViewerFlags(tweetForSessionStorage(t)))
                    .sort((a, b) => (b.timestamp as number) - (a.timestamp as number))
                setLocalCache(`tweets_${userId}`, userTweets)
            } catch (e) {
                console.warn("Failed to cache user tweets to localStorage:", e)
            }
        },

        cacheUserTweetsByType(
            userId: string,
            type: SavedListType,
            tweets: Tweet[]
        ) {
            try {
                const serializable = tweets.map(tweet => {
                    const cached = withoutViewerFlags(tweetForSessionStorage(tweet))
                    cached.comments = []
                    return cached
                })
                setLocalCache(savedListCacheKey(userId, type), serializable)
            } catch (e) {
                console.warn(`Failed to cache ${type} for ${userId}:`, e)
            }
        },

        loadCachedUserTweetsByType(
            userId: string,
            type: SavedListType
        ): Tweet[] {
            const key = savedListCacheKey(userId, type)
            try {
                const cachedTweets = getLocalCache<Tweet[]>(key) ?? []
                const result: Tweet[] = []
                for (const cachedTweet of cachedTweets) {
                    if (this._deletedTweetIds.has(cachedTweet.mid)) continue
                    if (cachedTweet.savedTweetUnavailable) {
                        result.push(cachedTweet)
                        continue
                    }
                    if (cachedTweet.author) {
                        delete (cachedTweet.author as any).providerIp
                        if (attachNodePoolRoute(cachedTweet.author, this.lapi.connectionPool)) {
                            cachedTweet.provider = cachedTweet.author.providerIp
                        }
                        const sharedAuthor = this.users.get(cachedTweet.authorId)
                        if (sharedAuthor) cachedTweet.author = sharedAuthor
                        else this.users.set(cachedTweet.authorId, cachedTweet.author)
                    }
                    cachedTweet.comments = []

                    const existing = this.tweetIndex.get(cachedTweet.mid)
                    if (existing) {
                        this.refreshCachedTweet(existing, cachedTweet)
                        result.push(existing)
                    } else {
                        if (cachedTweet.author) {
                            this.tweets.push(cachedTweet)
                            this.tweetIndex.set(cachedTweet.mid, cachedTweet)
                        }
                        result.push(cachedTweet)
                    }
                }
                this.savedListTweets[key] = result
                return result
            } catch (e) {
                console.warn(`Failed to load cached ${type} for ${userId}:`, e)
                this.savedListTweets[key] = []
                return []
            }
        },

        getLoadedUserTweetsByType(
            userId: string,
            type: SavedListType
        ): Tweet[] {
            return this.savedListTweets[savedListCacheKey(userId, type)] ?? []
        },

        setLoadedUserTweetsByType(
            userId: string,
            type: SavedListType,
            tweets: Tweet[]
        ) {
            const key = savedListCacheKey(userId, type)
            this.savedListTweets[key] = tweets
            this.cacheUserTweetsByType(userId, type, tweets)
        },

        applyOptimisticSavedTweet(
            tweet: Tweet,
            kind: 'favorite' | 'bookmark',
            desiredState: boolean,
            previousState: boolean,
            phase: 'optimistic' | 'rollback' = 'optimistic',
        ): Tweet {
            const index = kind === 'favorite' ? 0 : 1
            const flags = Array.isArray(tweet.favorites)
                ? [...tweet.favorites]
                : [false, false, false]
            while (flags.length < 3) flags.push(false)
            flags[index] = desiredState

            let updated: Tweet = {
                ...tweet,
                favorites: flags,
                favoriteOverride: kind === 'favorite'
                    ? desiredState
                    : tweet.favoriteOverride,
                bookmarkOverride: kind === 'bookmark'
                    ? desiredState
                    : tweet.bookmarkOverride,
            }
            this.setInteractionOverride(tweet.mid, kind, desiredState)
            const pendingState = this.optimisticSavedListStates.get(tweet.mid) ?? {}
            if (phase === 'optimistic') {
                this.optimisticSavedListStates.set(tweet.mid, {
                    ...pendingState,
                    [kind]: desiredState,
                })
            } else {
                const remainingState = { ...pendingState }
                delete remainingState[kind]
                if (
                    remainingState.favorite === undefined &&
                    remainingState.bookmark === undefined
                ) {
                    this.optimisticSavedListStates.delete(tweet.mid)
                } else {
                    this.optimisticSavedListStates.set(tweet.mid, remainingState)
                }
            }

            const storedTweet = this.tweetIndex.get(tweet.mid)
            if (storedTweet && !tweet.savedTweetUnavailable) {
                Object.assign(storedTweet, updated)
                updated = storedTweet
            }

            const loginUser = this.loginUser
            if (!loginUser) return updated
            if (desiredState !== previousState) {
                if (kind === 'favorite') {
                    loginUser.favoritesCount = Math.max(
                        0,
                        (loginUser.favoritesCount ?? 0) + (desiredState ? 1 : -1)
                    )
                } else {
                    loginUser.bookmarksCount = Math.max(
                        0,
                        (loginUser.bookmarksCount ?? 0) + (desiredState ? 1 : -1)
                    )
                }
            }

            const idField = kind === 'favorite' ? 'favoriteTweets' : 'bookmarkedTweets'
            const savedIds = loginUser[idField] ?? []
            loginUser[idField] = desiredState
                ? [tweet.mid, ...savedIds.filter(id => id !== tweet.mid)]
                : savedIds.filter(id => id !== tweet.mid)
            setStoredLoginUser(loginUser)

            const type: SavedListType = kind === 'favorite'
                ? 'favorite_list'
                : 'bookmark_list'
            const current = this.getLoadedUserTweetsByType(loginUser.mid, type)
            const next = desiredState
                ? [updated, ...current.filter(item => item.mid !== tweet.mid)]
                : current.filter(item => item.mid !== tweet.mid)
            this.setLoadedUserTweetsByType(loginUser.mid, type, next)
            return updated
        },

        cacheFeedTweets(userId?: string) {
            const cacheUserId = userId ?? this.loginUser?.mid
            if (!cacheUserId) return
            try {
                const feedTweets = this.tweets
                    .filter(t => this.feedTweetIds.has(t.mid))
                    .map(t => tweetForSessionStorage(t))
                    .sort((a, b) => (b.timestamp as number) - (a.timestamp as number))
                setLocalCache(`feed_tweets_${cacheUserId}`, feedTweets)
            } catch (e) {
                console.warn("Failed to cache feed tweets to localStorage:", e)
            }
        },

        getCachedFeedTweets(userId: string): Tweet[] {
            try {
                const tweets = getLocalCache<Tweet[]>(`feed_tweets_${userId}`)
                if (!tweets) return []
                const result: Tweet[] = []
                for (const t of tweets) {
                    if (this._deletedTweetIds.has(t.mid)) continue
                    if (t.author) {
                        delete (t.author as any).providerIp
                        if (attachNodePoolRoute(t.author, this.lapi.connectionPool)) {
                            t.provider = t.author.providerIp
                            rewriteAttachmentHosts(t, t.author.providerIp)
                        }
                        const mapRef = this.users.get(t.authorId)
                        if (mapRef) {
                            t.author = mapRef
                        } else {
                            this.users.set(t.authorId, t.author)
                        }
                    }
                    if (t.originalTweet?.author) {
                        delete (t.originalTweet.author as any).providerIp
                        if (attachNodePoolRoute(t.originalTweet.author, this.lapi.connectionPool)) {
                            t.originalTweet.provider = t.originalTweet.author.providerIp
                            rewriteAttachmentHosts(t.originalTweet, t.originalTweet.author.providerIp)
                        }
                        // Align with the users-Map reference like the outer author,
                        // so getUser's later Object.assign of the resolved route
                        // reaches this displayed copy too.
                        const originalMapRef = this.users.get(t.originalTweet.authorId)
                        if (originalMapRef) {
                            t.originalTweet.author = originalMapRef
                        } else {
                            this.users.set(t.originalTweet.authorId, t.originalTweet.author)
                        }
                    }
                    t.comments = []

                    const existing = this.tweetIndex.get(t.mid)
                    if (existing) {
                        this.feedTweetIds.add(existing.mid)
                        result.push(existing)
                    } else {
                        this.tweets.push(t)
                        this.tweetIndex.set(t.mid, t)
                        this.feedTweetIds.add(t.mid)
                        result.push(t)
                    }
                }
                return result
            } catch (e) {
                console.warn("Failed to load cached feed tweets:", e)
                return []
            }
        },

        /**
         * Load cached tweets for a user from localStorage
         * Returns tweets with author.client restored
         */
        getCachedUserTweets(userId: string): Tweet[] {
            try {
                const tweets = getLocalCache<Tweet[]>(`tweets_${userId}`)
                if (!tweets) return []
                for (const t of tweets) {
                    if (t.author) {
                        delete (t.author as any).providerIp
                        if (attachNodePoolRoute(t.author, this.lapi.connectionPool)) {
                            t.provider = t.author.providerIp
                            rewriteAttachmentHosts(t, t.author.providerIp)
                        }
                    }
                    if (t.originalTweet?.author) {
                        delete (t.originalTweet.author as any).providerIp
                        if (attachNodePoolRoute(t.originalTweet.author, this.lapi.connectionPool)) {
                            t.originalTweet.provider = t.originalTweet.author.providerIp
                            rewriteAttachmentHosts(t.originalTweet, t.originalTweet.author.providerIp)
                        }
                        // Align the original's author with the users-Map reference for
                        // the same reason as the outer author below: getUser later
                        // Object.assigns the freshly resolved route onto the map entry,
                        // and this detached copy would never receive a providerIp
                        // (avatar tooltip "Base IP: N/A" for the whole session).
                        const originalMapRef = this.users.get(t.originalTweet.authorId)
                        if (originalMapRef) {
                            t.originalTweet.author = originalMapRef
                        } else {
                            this.users.set(t.originalTweet.authorId, t.originalTweet.author)
                        }
                    }
                    t.comments = []

                    // Align cached tweet.author with the users-Map reference so that
                    // Object.assign() in _fetchUser (triggered by getUserFromRootHost)
                    // propagates the fresh avatar directly into displayedTweets items.
                    if (t.author) {
                        const mapRef = this.users.get(t.authorId)
                        if (mapRef) {
                            t.author = mapRef
                        } else {
                            this.users.set(t.authorId, t.author)
                        }
                    }
                }
                return tweets
            } catch (e) {
                console.warn("Failed to load cached user tweets:", e)
                return []
            }
        },

        /**
         * Cache pinned tweets for a user to localStorage
         */
        cachePinnedTweets(userId: string, tweets: Tweet[]) {
            try {
                const serializable = tweets.map(t => {
                    const cached: any = withoutViewerFlags(tweetForSessionStorage(t))
                    cached.comments = []
                    if (cached.originalTweet) cached.originalTweet.comments = []
                    return cached
                })
                setLocalCache(`pinned_${userId}`, serializable)
            } catch (e) {
                console.warn("Failed to cache pinned tweets:", e)
            }
        },

        /**
         * Load cached pinned tweets from localStorage
         */
        getCachedPinnedTweets(userId: string): Tweet[] {
            try {
                const tweets = getLocalCache<Tweet[]>(`pinned_${userId}`)
                if (!tweets) return []
                for (const t of tweets) {
                    if (t.author) {
                        delete (t.author as any).providerIp
                        if (attachNodePoolRoute(t.author, this.lapi.connectionPool)) {
                            t.provider = t.author.providerIp
                            rewriteAttachmentHosts(t, t.author.providerIp)
                        }
                    }
                    if (t.originalTweet?.author) {
                        delete (t.originalTweet.author as any).providerIp
                        if (attachNodePoolRoute(t.originalTweet.author, this.lapi.connectionPool)) {
                            t.originalTweet.provider = t.originalTweet.author.providerIp
                            rewriteAttachmentHosts(t.originalTweet, t.originalTweet.author.providerIp)
                        }
                        // Align with the users-Map reference like the outer author,
                        // so getUser's later Object.assign of the resolved route
                        // reaches this displayed copy too.
                        const originalMapRef = this.users.get(t.originalTweet.authorId)
                        if (originalMapRef) {
                            t.originalTweet.author = originalMapRef
                        } else {
                            this.users.set(t.originalTweet.authorId, t.originalTweet.author)
                        }
                    }
                    t.comments = []

                    if (t.author) {
                        const mapRef = this.users.get(t.authorId)
                        if (mapRef) {
                            t.author = mapRef
                        } else {
                            this.users.set(t.authorId, t.author)
                        }
                    }
                }
                return tweets
            } catch (e) {
                console.warn("Failed to load cached pinned tweets:", e)
                return []
            }
        },

        async updateOriginalTweets(originalTweetsData: any, providerIp: string) {
            // Pre-fetch all unique authors in parallel
            const newOriginals = originalTweetsData.filter(
                (t: any) => t != null && !this.originalTweetIndex.has(t.mid)
            )
            if (newOriginals.length > 0) {
                const uniqueAuthorIds = [...new Set(newOriginals.map((t: any) => t.authorId))] as string[]
                await Promise.all(uniqueAuthorIds.map(id => this.getUser(id).catch(() => undefined)))
            }

            for (const originalTweetJson of originalTweetsData) {
                if (originalTweetJson != null) {
                    try {
                        const originalTweet = originalTweetJson as Tweet
                        if (!this.originalTweetIndex.has(originalTweet.mid)) {
                            const author = await this.getUser(originalTweet.authorId).catch(() => undefined)
                            if (author) originalTweet.author = author
                            originalTweet.provider = providerIp
                            if (originalTweet.attachments) {
                                originalTweet.attachments.forEach((e: MimeiFileType) => {
                                    e.mid = this.getMediaUrl(e.mid, `http://${providerIp}`)
                                    e.downloadable = originalTweet.downloadable
                                })
                            }
                            this.originalTweets.push(originalTweet)
                            this.originalTweetIndex.set(originalTweet.mid, originalTweet)
                            try {
                                sessionStorage.setItem(originalTweet.mid, JSON.stringify(tweetForSessionStorage(originalTweet)))
                            } catch (e) {
                                console.warn("Failed to cache original tweet to sessionStorage:", originalTweet.mid, e)
                            }
                        }
                    } catch (e) {
                        console.error("Error caching original tweet:", e)
                    }
                }
            }
        },

        /**
         * Loads pinned tweets for a specific user
         * @param userId The user ID whose pinned tweets to load
         * @returns Array of pinned tweets
         */
        async loadPinnedTweets(userId: string): Promise<Tweet[]> {
            const params = {
                aid: this.appId,
                ver: "last",
                version: "v2",  // matches iOS — required for tweet.favorites to be populated per appUser
                userid: userId,
                appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID
            }

            let pinnedTweets = [] as Tweet[]
            let pinned: any[] = []

            for (let attempt = 1; attempt <= 2; attempt++) {
                // Use the cached user on first attempt; only force a fresh
                // provider lookup on retry. Forcing on attempt 1 used to wipe
                // the user record we just loaded (e.g. in the followers list)
                // and triggered a 15s race — making profile loads slow.
                const user = await this._getUserForProviderRetryAttempt(userId, attempt)

                if (!user) {
                    return []
                }

                try {
                    const readIp = await this.getUserReadIp(user)
                    if (!readIp) {
                        throw new Error(`Pinned tweets unavailable: could not resolve a read host for ${user.mid}`)
                    }
                    const route = await this.storageCompatibleReadRoute(
                        readIp,
                        user,
                        user.storageFormat,
                        params,
                    )
                    applyUserRoute(user, route.ip, this.lapi.connectionPool)
                    const profileClient = route.client
                    const raw = await profileClient.RunMApp("get_pinned_tweets", params)

                    // v2 wraps payloads as { success, data, message }. Unwrap.
                    pinned = (raw && typeof raw === 'object' && 'success' in raw)
                        ? (raw.success ? (raw.data ?? []) : [])
                        : raw

                    // Validate that pinned is an array
                    if (!Array.isArray(pinned)) {
                        console.warn("Pinned tweets response is not an array:", typeof pinned, pinned)
                        if (attempt === 1) {
                            console.warn(`[loadPinnedTweets] Initial attempt failed for ${user.mid}; retrying with refreshed provider IP`)
                            continue
                        }
                        return []
                    }
                    break
                } catch (error) {
                    console.error("Error loading pinned tweets for user:", user.mid, "attempt:", attempt, error)
                    if (attempt === 1) {
                        console.warn(`[loadPinnedTweets] Initial attempt threw for ${user.mid}; retrying with refreshed provider IP`)
                        continue
                    }
                    return []
                }
            }

            if (pinned.length > 0) {
                // Create an array to store tweets with their pin timestamps for sorting
                const tweetsWithPinTime: Array<{tweet: Tweet, pinTimestamp: number}> = []

                for (const e of pinned) {
                    try {
                        const tweetObject = e.tweet
                        const pinTimestamp = e.timestamp ? Number(e.timestamp) : 0

                        // Validate tweet object
                        if (!tweetObject || !tweetObject.mid) {
                            console.warn("Invalid tweet object:", tweetObject)
                            continue
                        }

                        // Check if tweet is already in cache
                        let existingTweet = this.tweetIndex.get(tweetObject.mid)
                        if (existingTweet) {
                            this.refreshCachedTweet(existingTweet, tweetObject)

                            const freshAttachments = Array.isArray(tweetObject.attachments)
                                ? tweetObject.attachments as MimeiFileType[]
                                : []
                            const existingAttachments = Array.isArray(existingTweet.attachments)
                                ? existingTweet.attachments
                                : []
                            const referenceId = (mid: string) => {
                                const value = String(mid || '').trim()
                                const separator = value.lastIndexOf('/')
                                return separator >= 0 ? value.substring(separator + 1) : value
                            }
                            const freshIds = freshAttachments.map(attachment => referenceId(attachment.mid))
                            const existingIds = existingAttachments.map(attachment => referenceId(attachment.mid))
                            const attachmentSetChanged = JSON.stringify(freshIds) !== JSON.stringify(existingIds)
                            const mediaHost = existingTweet.provider || existingTweet.author?.providerIp
                            const baseUrl = mediaHost ? `http://${mediaHost}` : window.location.origin
                            const freshUrls = freshIds.map(id => this.getMediaUrl(id, baseUrl))

                            // Pinned tweets can come from a persistent cache that predates an
                            // edit, or that was built against a provider node this session no
                            // longer uses. Rebuild the list only when the media set changed;
                            // otherwise re-point the existing entries at the current host in
                            // place, so an unchanged pinned video keeps its live component
                            // state while its URL still resolves.
                            if (attachmentSetChanged) {
                                existingTweet.attachments = freshAttachments.map((attachment, index) => ({
                                    ...attachment,
                                    mid: freshUrls[index],
                                    downloadable: tweetObject.downloadable ?? attachment.downloadable,
                                }))
                            } else {
                                existingAttachments.forEach((attachment, index) => {
                                    if (freshUrls[index] && attachment.mid !== freshUrls[index]) {
                                        attachment.mid = freshUrls[index]
                                    }
                                    if (tweetObject.downloadable !== undefined) {
                                        attachment.downloadable = tweetObject.downloadable
                                    }
                                })
                            }

                            tweetsWithPinTime.push({tweet: existingTweet, pinTimestamp})
                        } else {
                            // Process through addTweetToStore so media URLs are constructed
                            try {
                                await this.addTweetToStore(tweetObject)
                            } catch (error) {
                                console.error("Error adding pinned tweet to store:", tweetObject.mid, error)
                                continue
                            }
                            // Deleted tweets are not added to the store.
                            const stored = this.tweetIndex.get(tweetObject.mid)
                            if (!stored) {
                                console.warn("Pinned tweet was not added to store:", tweetObject.mid)
                                continue
                            }
                            tweetsWithPinTime.push({tweet: stored, pinTimestamp})
                        }
                    } catch (error) {
                        console.error("Error processing pinned tweet:", e, error)
                        continue
                    }
                }
                
                // Sort by pin timestamp in descending order (most recently pinned first)
                tweetsWithPinTime.sort((a, b) => b.pinTimestamp - a.pinTimestamp)
                
                // Extract just the tweets in the sorted order
                pinnedTweets = tweetsWithPinTime.map(item => item.tweet)
                
                console.log(`Successfully loaded ${pinnedTweets.length} pinned tweets, sorted by pin time`)
            } else {
                console.log("No pinned tweets found")
            }
            return pinnedTweets
        },

        /**
         * Load a user's bookmark / favorite tweet list (matches iOS
         * `getUserTweetsByType` via the get_user_meta RPC). The server
         * returns tweets with the per-appUser `favorites` array populated.
         *
         * The server pages by save rank, newest first, and answers every slot
         * (a tweet or an unavailable-item stub), so a page shorter than
         * `pageSize` is the end of the list. Each page replaces the rows at its
         * ranks in the loaded list, like iOS's saved-list cache: rows of other
         * pages (from an earlier page read or the saved copy) stay until their own
         * page is read, and a short page drops everything after it.
         *
         * @param userId profile being viewed
         * @param type   'bookmark_list' or 'favorite_list'
         * @returns the number of slots the server returned for this page
         */
        async loadUserTweetsByType(
            userId: string,
            type: SavedListType,
            pageNumber: number = 0,
            pageSize: number = 20
        ): Promise<number> {
            const user = await this.getUser(userId)
            if (!user) throw new Error(`User not available for ${type}: ${userId}`)

            const params = {
                aid: this.appId,
                ver: "last",
                version: "v2",
                userid: userId,
                type,
                pn: pageNumber,
                ps: pageSize,
                appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
            }

            let raw: any
            try {
                const readIp = await this.getUserReadIp(user)
                if (!readIp) {
                    throw new Error(`User meta unavailable: could not resolve a read host for ${user.mid}`)
                }
                const route = await this.storageCompatibleReadRoute(
                    readIp,
                    user,
                    user.storageFormat,
                    params,
                )
                applyUserRoute(user, route.ip, this.lapi.connectionPool)
                const profileClient = route.client
                raw = await profileClient.RunMApp("get_user_meta", params)
            } catch (e) {
                console.warn(`[loadUserTweetsByType] ${type} RPC failed for ${userId}:`, e)
                throw e
            }

            const data = (raw && typeof raw === 'object' && 'success' in raw)
                ? (raw.success ? (raw.data ?? []) : [])
                : raw

            if (!Array.isArray(data)) {
                throw new Error(`[loadUserTweetsByType] ${type} response not an array for ${userId}`)
            }

            const previousList = this.getLoadedUserTweetsByType(userId, type)
            const result: Tweet[] = []
            for (const t of data) {
                if (!t || !t.mid) continue
                const pendingState = this.optimisticSavedListStates.get(t.mid)
                const optimisticState = type === 'bookmark_list'
                    ? pendingState?.bookmark
                    : pendingState?.favorite
                if (optimisticState === false) continue
                const ownList = userId === this.loginUser?.mid
                if (t.savedTweetUnavailable === true) {
                    if (ownList) this.setInteractionOverride(t.mid, type === 'bookmark_list' ? 'bookmark' : 'favorite', true)
                    result.push({
                        mid: t.mid, authorId: '', timestamp: 0,
                        savedTweetUnavailable: true,
                        favorites: [ownList && type === 'favorite_list', ownList && type === 'bookmark_list', false],
                    } as Tweet)
                    continue
                }

                if (ownList) {
                    const flags = this.resolvedInteractionFlags(t)
                    const isBookmark = type === 'bookmark_list'
                    flags[isBookmark ? 1 : 0] = optimisticState ?? true
                    t.favorites = flags
                    if (isBookmark) t.bookmarkOverride = flags[1]
                    else t.favoriteOverride = flags[0]
                    this.setInteractionOverride(t.mid, isBookmark ? 'bookmark' : 'favorite', optimisticState ?? true)
                }
                let stored: Tweet | undefined
                try {
                    stored = await this.addTweetToStore(t)
                } catch (e) {
                    console.error(`[loadUserTweetsByType] addTweetToStore failed for`, t.mid, e)
                    continue
                }
                if (stored) {
                    let displayTweet = stored
                    // Saved comments reuse the existing quote presentation, with
                    // their immediate parent embedded. A missing parent leaves the
                    // comment as a normal row rather than dropping it.
                    if (stored.parentTweetId) {
                        const parent = await this.fetchTweet(stored.parentTweetId, undefined)
                        if (parent) {
                            displayTweet = { ...stored, savedParentTweet: parent }
                        }
                    }
                    result.push(displayTweet)
                }
            }

            const resultIds = new Set(result.map(tweet => tweet.mid))
            const optimisticAdditions = pageNumber === 0
                ? previousList.filter(tweet => {
                    const state = this.optimisticSavedListStates.get(tweet.mid)
                    const isSaved = type === 'bookmark_list'
                        ? state?.bookmark
                        : state?.favorite
                    return isSaved === true && !resultIds.has(tweet.mid)
                })
                : []
            const pageRows = [...optimisticAdditions, ...result]
                .filter((tweet, index, tweets) =>
                    tweets.findIndex(candidate => candidate.mid === tweet.mid) === index
                )
            // Read the list again: it may have changed while this page was in flight.
            const currentList = this.getLoadedUserTweetsByType(userId, type)
            const pageIds = new Set(pageRows.map(tweet => tweet.mid))
            const outsidePage = (tweet: Tweet) => !pageIds.has(tweet.mid)
            const start = pageNumber * pageSize
            const before = currentList.slice(0, start).filter(outsidePage)
            const after = data.length < pageSize
                ? []
                : currentList.slice(start + pageSize).filter(outsidePage)
            this.setLoadedUserTweetsByType(userId, type, [...before, ...pageRows, ...after])
            return data.length
        },

        /**
         * Load tweets of appUser and its followings from network.
         * Keep null elements in the response list and preserves their positions.
         * @param user is login user.
         * @param pageNumber page number to load (0-based)
         * @param pageSize number of tweets per page
         * @returns tweets of app user's followings' tweets
         */
        async getTweetFeed(
            user: User,
            pageNumber: number,
            pageSize: number,
            options: { candidateIds?: Set<string>; knownIds?: string[] } = {}
        ): Promise<number | null> {
            let lastError: unknown = null
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                const readIp = await this.getUserReadIp(user, attempt > 1)
                if (!readIp) {
                    throw new Error(`Tweet feed unavailable: could not resolve a read host for ${user.mid}`)
                }
                const params = {
                    aid: this.appId,
                    ver: "last",
                    pn: pageNumber,
                    ps: pageSize,
                    userid: user.mid,
                    appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
                    // Tweets the caller already shows: the server answers their slots
                    // with {mid, known: true} stubs instead of fetching them again.
                    ...(options.knownIds?.length ? { known: JSON.stringify(options.knownIds) } : {}),
                }
                const route = await this.storageCompatibleReadRoute(
                    readIp,
                    user,
                    user.storageFormat,
                    params,
                )
                applyUserRoute(user, route.ip, this.lapi.connectionPool)
                const feedClient = route.client
                const response = await feedClient.RunMApp("get_tweet_feed", params)

                // Check success status first
                const success = response?.success
                if (success !== true) {
                    const errorMessage = response?.message || "Unknown error occurred"
                    console.error("Tweet feed loading failed:", errorMessage)
                    console.error("Response:", response)
                    return null
                }

                // Extract tweets from the new response format
                const tweetsData = response.tweets
                const originalTweetsData = response.originalTweets

                // Check for potential backend issue: retweets without original tweets
                if (tweetsData && tweetsData.length > 0) {
                    const retweetCount = tweetsData.filter((t: any) => t?.originalTweetId).length
                    const originalTweetsCount = originalTweetsData?.length || 0
                    if (retweetCount > 0 && originalTweetsCount === 0) {
                        console.warn(`[getTweetFeed] ⚠️ BACKEND ISSUE DETECTED:
  Backend returned ${retweetCount} retweet(s) but 0 original tweets
  This will cause retweets to be skipped if originals cannot be fetched individually
  Page: ${pageNumber}`)
                    } else if (retweetCount > originalTweetsCount) {
                        console.warn(`[getTweetFeed] ⚠️ Potential backend issue:
  Backend returned ${retweetCount} retweet(s) but only ${originalTweetsCount} original tweet(s)
  Some retweets may be skipped if their originals are missing`)
                    }
                }

                // Cache original tweets first
                if (response.originalTweets) {
                    await this.updateOriginalTweets(response.originalTweets, route.ip)
                }

                const feedNestedOrig = collectNestedOriginalTweetsFromRows(tweetsData)
                if (feedNestedOrig.length > 0) {
                    await this.updateOriginalTweets(feedNestedOrig, route.ip)
                }

                const candidateIds = await this.processFeedTweetRows(tweetsData, "getTweetFeed", route.ip)
                if (options.candidateIds) {
                    candidateIds.forEach(id => options.candidateIds!.add(id))
                }
                this.cacheFeedTweets(user.mid)

                return tweetsData?.length ?? 0
                } catch (e) {
                    lastError = e
                    console.error(`Error fetching tweet feed (attempt ${attempt}/2):`, e)
                    if (attempt === 1) continue
                }
            }
            if (lastError) {
                console.error("Error fetching tweet feed:", lastError)
            }
            return null
        },

        /**
         * Updates following tweets by calling the update_following_tweets endpoint.
         * This function can only be called after user has logged in.
         * Processes tweets exactly like getTweetFeed() and updates state.tweets directly.
         */
        async updateFollowingTweets(options: { candidateIds?: Set<string>; showLoginError?: boolean; pageNumber?: number; pageSize?: number } = {}): Promise<string[]> {
            // Check if user is logged in
            if (!this.loginUser) {
                console.error("updateFollowingTweets: User must be logged in to call this function")
                if (options.showLoginError !== false) {
                    useAlertStore().error("You must be logged in to update following tweets")
                }
                return []
            }
            const loginUser = this.loginUser
            const homeHostId = loginUser.hostIds?.[0]
            const accessHostId = loginUser.hostIds?.[1]

            try {
                const params = {
                    aid: this.appId,
                    ver: "last",
                    pn: options.pageNumber ?? 0,
                    ps: options.pageSize ?? TWEET_COUNT,
                    appuserid: loginUser.mid,
                    hostid: homeHostId
                }

                const writableIp = await this.resolveWritableHostIp(loginUser)
                const updateClient = createPooledClient(writableIp, this.lapi.connectionPool)
                updateClient.timeout = UPDATE_FOLLOWING_TWEETS_TIMEOUT_MS
                const response = await updateClient.RunMApp("update_following_tweets", params)

                // Check success status first
                const success = response?.success
                if (success !== true) {
                    const errorMessage = response?.message || "Unknown error occurred"
                    console.error("Update following tweets failed:", errorMessage)
                    console.error("Response:", response)
                    return []
                }

                // Extract tweets from the response format (same as getTweetFeed)
                const tweetsData = response.tweets
                if (this.loginUser?.mid !== loginUser.mid) return []
                await this.syncFollowingTweetsToAccessHostIfNeeded(tweetsData, params, homeHostId, accessHostId)
                if (this.loginUser?.mid !== loginUser.mid) return []

                // Cache original tweets first (same as getTweetFeed)
                if (response.originalTweets) {
                    await this.updateOriginalTweets(response.originalTweets, writableIp)
                }

                const candidateIds = await this.processFeedTweetRows(tweetsData, "updateFollowingTweets", writableIp)
                if (options.candidateIds) {
                    candidateIds.forEach(id => options.candidateIds!.add(id))
                }
                this.cacheFeedTweets(loginUser.mid)

                console.log(`Successfully updated following tweets: ${tweetsData?.length || 0} tweets processed`)
                return candidateIds
            } catch (e) {
                console.error("Error calling update_following_tweets:", e)
                return []
            }
        },

        async syncFollowingTweetsToAccessHostIfNeeded(
            tweetsData: any[] | undefined,
            params: Record<string, any>,
            homeHostId: string | undefined,
            accessHostId: string | undefined,
        ): Promise<void> {
            const newTweetCount = Array.isArray(tweetsData)
                ? tweetsData.filter(tweet => tweet != null).length
                : 0
            if (newTweetCount === 0) return

            if (!homeHostId || !accessHostId || accessHostId === homeHostId) return

            try {
                // This is an intentional write to the configured access node,
                // so resolve that exact node ID fresh instead of trusting a
                // persisted provider mapping.
                const accessHostIp = await this.getNodeIpByHostId(accessHostId, true)
                if (!accessHostIp) {
                    console.warn(`Could not resolve access host ${accessHostId}; skipping following-tweets sync`)
                    return
                }

                const accessParams = {
                    ...params,
                    homeupdated: rpcBool(true),
                }
                const currentUser = this.loginUser
                if (!currentUser) return
                const accessClient = await this.storageCompatibleRequestedClient(
                    accessHostIp,
                    currentUser,
                    currentUser.storageFormat,
                    accessParams,
                )
                accessClient.timeout = UPDATE_FOLLOWING_TWEETS_TIMEOUT_MS
                const response = await accessClient.RunMApp("update_following_tweets", accessParams)
                if (response?.success !== true) {
                    console.warn("Access-host following-tweets sync failed:", response?.message || response)
                }
            } catch (error) {
                // The home host already completed successfully, so access-host sync is best-effort.
                console.warn("Error syncing following tweets to access host:", error)
            }
        },

        async processFeedTweetRows(tweetsData: any[] | undefined, context: string, providerIp: string): Promise<string[]> {
            const candidateIds: string[] = []
            if (!tweetsData) return candidateIds

            // A known-id stub stands for a tweet the caller already shows; it carries
            // nothing to store.
            const isStub = (t: any) => t?.known === true
            const uniqueAuthorIds = [...new Set(
                tweetsData.filter((t: any) => t != null && !isStub(t)).map((t: any) => t.authorId)
            )] as string[]
            await Promise.all(uniqueAuthorIds.map(id => this.getUser(id).catch(() => undefined)))

            for (const tweetJson of tweetsData) {
                if (tweetJson == null || isStub(tweetJson)) continue
                try {
                    const tweet = tweetJson as Tweet
                    const author = this.users.get(tweet.authorId)
                    if (author) tweet.author = author
                    // Retain the serving node even when this author's profile is unavailable.
                    tweet.provider = providerIp
                    if (tweet.isPrivate) continue

                    const cachedTweet = this.tweetIndex.get(tweet.mid)
                    if (cachedTweet) {
                        this.refreshCachedTweet(cachedTweet, tweet)
                        this.feedTweetIds.add(tweet.mid)
                    } else {
                        await this.addTweetToStore(tweet, true)
                    }

                    const storedTweet = this.tweetIndex.get(tweet.mid)
                    if (storedTweet && (!storedTweet.originalTweetId || storedTweet.originalTweet)) {
                        candidateIds.push(storedTweet.mid)
                    }
                } catch (error) {
                    console.error(`Error processing tweet in ${context}:`, error)
                    continue
                }
            }

            return candidateIds
        },

        async refreshFeedCandidates(pageSize: number = 10): Promise<{ feedCandidateIds: string[]; followingCandidateIds: string[] }> {
            const user = this.loginUser
            if (!user) {
                this.clearFeedPendingCandidates()
                return { feedCandidateIds: [], followingCandidateIds: [] }
            }
            const userId = user.mid

            const candidateIds = new Set<string>()
            await this.getTweetFeed(user, 0, pageSize, {
                candidateIds
            })
            if (this.loginUser?.mid !== userId) {
                return { feedCandidateIds: [], followingCandidateIds: [] }
            }
            const feedCandidateCount = candidateIds.size
            const followingCandidateIds = await this.updateFollowingTweets({
                showLoginError: false,
                pageNumber: 0,
                pageSize
            })
            if (this.loginUser?.mid !== userId) {
                return { feedCandidateIds: [], followingCandidateIds: [] }
            }

            const sortCandidateIds = (ids: Set<string>) => this.tweets
                .filter(tweet => ids.has(tweet.mid))
                .sort((a, b) => (b.timestamp as number) - (a.timestamp as number))
                .map(tweet => tweet.mid)

            const sortedFeedCandidateIds = sortCandidateIds(candidateIds)
            const sortedFollowingCandidateIds = sortCandidateIds(new Set(followingCandidateIds))
            console.log(`[feedPending] Banner check candidates: get_tweet_feed=${feedCandidateCount}, update_following_tweets=${followingCandidateIds.length}`)
            return {
                feedCandidateIds: sortedFeedCandidateIds,
                followingCandidateIds: sortedFollowingCandidateIds
            }
        },

        async refreshFeedPendingCandidates(pageSize: number = 10): Promise<void> {
            const { feedCandidateIds, followingCandidateIds } = await this.refreshFeedCandidates(pageSize)
            this.replaceFeedPendingCandidates([...feedCandidateIds, ...followingCandidateIds])
        },

        addFeedPendingCandidates(candidateIds: Iterable<string>) {
            for (const id of candidateIds) {
                this.feedPendingCandidateIds.add(id)
            }
        },

        replaceFeedPendingCandidates(candidateIds: Iterable<string>) {
            this.feedPendingCandidateIds.clear()
            this.addFeedPendingCandidates(candidateIds)
        },

        clearFeedPendingCandidates() {
            this.feedPendingCandidateIds.clear()
        },

        /**
         * Given only tweet ID, find it full data. Do NOT load comments yet.
         * Wait until user opens detail tweet page.
         * @param tweetId The ID of the tweet to retrieve
         * @param authorId must be used to find the right node for the tweet.
         * @returns a Tweet object short of comments.
         */
        getCachedUserForDisplay(userId: MimeiId): User | undefined {
            return (this.loginUser?.mid === userId ? this.loginUser : undefined)
                ?? this.users.get(userId)
                ?? getStoredUser(userId)
                ?? undefined
        },

        getCachedTweetForDisplay(tweetId: MimeiId): Tweet | null {
            // Row navigation hands off the rendered object, including the node
            // that served a comment. Comments need not be in the feed indexes.
            const handedOff = sessionStorage.getItem('tweetDetail')
            if (handedOff) {
                try {
                    const tweet = JSON.parse(handedOff) as Tweet
                    if (tweet.mid === tweetId && tweet.authorId) return tweet
                } catch {
                    // Continue with the ordinary display caches.
                }
            }
            const inMemory = this.tweetIndex.get(tweetId) ?? this.originalTweetIndex.get(tweetId)
            if (inMemory) return inMemory

            const stored = sessionStorage.getItem(tweetId)
            if (!stored) return null
            try {
                const tweet = JSON.parse(stored) as Tweet
                if (tweet.mid !== tweetId || !tweet.authorId) return null
                if (!tweet.author) {
                    const cachedAuthor = this.getCachedUserForDisplay(tweet.authorId)
                    if (cachedAuthor) tweet.author = cachedAuthor
                }
                return tweet
            } catch {
                return null
            }
        },

        async getTweet(
            tweetId: MimeiId,
            authorId: MimeiId | undefined = undefined,
            forceRefresh: boolean = false,
            fromDetailView: boolean = false
        ): Promise<Tweet | null> {
            let tweet = await this.fetchTweet(tweetId, authorId, forceRefresh, fromDetailView)
            if (!tweet && !fromDetailView) {
                // Author node has not data, try to load the tweet by id alone from some other provider.
                tweet = await this.fetchTweet(tweetId, undefined, forceRefresh, fromDetailView)
                if (!tweet) return null
            }

            // Note: originalTweet is now handled within fetchTweet for v3 API responses
            return tweet
        },

        /**
         * Given tweet ID, get its content. There are 2 steps. First, find a node
         * that serves this tweet. 2nd, retrieve the tweet from it. Assume author
         * data is also available on that node. Get author data too.
         *
         * Detail reads reuse the node that served the feed/comment row. Cold
         * callers resolve the author first because users have more providers.
         * If the selected node cannot serve the tweet, discover tweet providers.
         * @param tweetId The ID of the tweet to fetch
         * @param authorId Author ID; when known it selects the node to read from
         * @param loadMissingOriginalTweet If false, return the outer tweet without separately fetching a missing embedded tweet
         * @param refreshProviderRoute If true, refresh provider discovery without synchronizing tweet data
         * @param readContext Tweet already displayed in a feed or comment list, including its serving node
         * @returns The tweet object or undefined if not found
         */
        async fetchTweet(
            tweetId: MimeiId,
            authorId: MimeiId | undefined = undefined,
            forceRefresh: boolean = false,
            fromDetailView: boolean = false,
            loadMissingOriginalTweet: boolean = true,
            refreshProviderRoute: boolean = false,
            readContext?: TweetReadContext
        ): Promise<Tweet | null> {
            if (this._deletedTweetIds.has(tweetId)) return null

            // check if the tweet has been retrieved
            const cachedTweet = this.tweetIndex.get(tweetId) ?? this.originalTweetIndex.get(tweetId)
            if (!forceRefresh && !fromDetailView && cachedTweet) {
                console.log(`[fetchTweet] ✅ Cache HIT (in-memory): ${tweetId} - No fetch needed!`)
                return cachedTweet
            }

            // Detail views still make a current server read, even when they
            // reuse the serving node from an already-displayed tweet.
            if (!forceRefresh && !fromDetailView && sessionStorage.getItem(tweetId)) {
                console.log(`[fetchTweet] ✅ Cache HIT (sessionStorage): ${tweetId} - No fetch needed!`)
                let t = JSON.parse(sessionStorage.getItem(tweetId)!)
                const cachedAuthorId = t.author?.mid ?? t.authorId
                if (t.author && cachedAuthorId) {
                    // Keep the route that served this cached tweet. Cached content
                    // needs no reachability probe; a real read selects any new route.
                    let authorIp: string | null = null
                    const servedBy = typeof t.provider === 'string' ? t.provider : null
                    if (servedBy) {
                        authorIp = servedBy
                    } else {
                        try {
                            authorIp = (await this.getUser(cachedAuthorId))?.providerIp ?? null
                        } catch (error) {
                            console.warn(`[fetchTweet] User lookup failed for cached tweet ${tweetId} author ${cachedAuthorId}; showing cached content without a live route`, error)
                        }
                    }
                    if (applyUserRoute(t.author, authorIp, this.lapi.connectionPool)) {
                        t.provider = t.author.providerIp
                        if (t.author.avatar) {
                            t.author.avatar = this.normalizeAvatarUrl(t.author.avatar, `http://${t.author.providerIp}`)
                        }

                        const originalAuthorId = t.originalTweet?.author?.mid ?? t.originalTweet?.authorId
                        if (t.originalTweet?.author && originalAuthorId) {
                            // Keep the original's recorded serving route as well.
                            let originalAuthorIp: string | null = null
                            const originalServedBy = typeof t.originalTweet.provider === 'string'
                                ? t.originalTweet.provider
                                : null
                            if (originalServedBy) {
                                originalAuthorIp = originalServedBy
                            } else {
                                try {
                                    originalAuthorIp = (await this.getUser(originalAuthorId))?.providerIp ?? null
                                } catch (error) {
                                    console.warn(`[fetchTweet] User lookup failed for cached original tweet author ${originalAuthorId}; keeping cached content without a live route`, error)
                                }
                            }
                            if (applyUserRoute(t.originalTweet.author, originalAuthorIp, this.lapi.connectionPool)) {
                                t.originalTweet.provider = t.originalTweet.author.providerIp
                                if (t.originalTweet.author.avatar) {
                                    t.originalTweet.author.avatar = this.normalizeAvatarUrl(t.originalTweet.author.avatar, `http://${t.originalTweet.author.providerIp}`)
                                }
                            }
                        }
                    } else {
                        console.log(`[fetchTweet] Cached tweet ${tweetId} author route unavailable; showing cached content read-only`)
                    }
                    return t
                } else {
                    console.log(`[fetchTweet] Cached tweet ${tweetId} missing author, fetching fresh data`)
                    // Remove invalid cache
                    sessionStorage.removeItem(tweetId)
                }
            }

            console.log(`[fetchTweet] ⚠️ Cache MISS: ${tweetId} - Will fetch (authorId: ${authorId})`)
            let providerIp: string | undefined
            let tweetInDB: any
            let commentStorageAuthor = readContext?.interactionHostAuthor ?? cachedTweet?.interactionHostAuthor
            const parentId = readContext?.parentTweetId ?? (cachedTweet?.originalTweetId ? undefined : cachedTweet?.parentTweetId)
            const commentRead = (fromDetailView || forceRefresh) &&
                !!(readContext?.storageAuthorId || commentStorageAuthor || parentId)
            if (commentRead) {
                const parentAuthorId = readContext?.storageAuthorId ?? commentStorageAuthor?.mid
                    ?? (parentId && parentId !== tweetId
                        ? await this.commentParentAuthorId(parentId, readContext?.provider ?? cachedTweet?.provider)
                        : undefined)
                if (!parentAuthorId) throw new Error(i18n.global.t('errors.parentAuthorNotFound'))

                const knownAuthor = commentStorageAuthor?.mid === parentAuthorId
                    ? commentStorageAuthor : this.getCachedUserForDisplay(parentAuthorId)
                commentStorageAuthor = knownAuthor?.hostIds?.[0] ? knownAuthor : await this.getUser(parentAuthorId)
                const root = commentStorageAuthor?.hostIds?.[0]
                if (!root || !commentStorageAuthor) throw new Error(i18n.global.t('errors.parentAuthorNotFound'))
                const ip = await this.getNodeIpByHostId(root, false, false)
                if (!ip) throw new Error(`Could not resolve comment storage root ${root}`)
                const params = {
                    aid: this.lapi.appId, ver: 'last', tweetid: tweetId,
                    appuserid: this.loginUser?.mid ?? GUEST_ID,
                }
                const client = await this.storageCompatibleRequestedClient(
                    ip, commentStorageAuthor, readContext?.storageFormat ?? cachedTweet?.storageFormat, params,
                )
                // This is already the authoritative copy. Web reloads need
                // a new read from this node without kicking off a synchronization.
                const response = await client.RunMApp('get_tweet', params)
                const record = Array.isArray(response) ? response[0] : response
                if (!record || record.mid !== tweetId || !record.authorId) return null
                tweetInDB = response
                providerIp = ip
            } else if (authorId && forceRefresh) {
                // A forced fetch means "read this from a node, not from the cache", and
                // the ordinary read below satisfies that on its own. refresh_tweet is
                // the heavier root-node synchronization, so it stays reserved for the
                // one case that needs it: an author whose read node is not its root
                // node. Everyone else falls through and is served by get_tweet, which
                // the node syncs from root itself via fromdetailview.
                const refreshOwner = await this.getUser(authorId)
                if (refreshOwner?.providerIp && shouldResyncUser(refreshOwner)) {
                    providerIp = refreshOwner.providerIp
                    const refreshParams = {
                        aid: this.lapi.appId,
                        ver: "last",
                        tweetid: tweetId,
                        appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
                        userid: authorId,
                        hostid: refreshOwner.hostIds?.[0],
                    }
                    const providerClient = await this.storageCompatibleRequestedClient(
                        providerIp,
                        refreshOwner,
                        cachedTweet?.storageFormat,
                        refreshParams,
                    )
                    tweetInDB = await providerClient.RunMApp("refresh_tweet", refreshParams)
                    if (!tweetInDB) {
                        console.log('[fetchTweet] Author node returned null for tweet:', tweetId)
                    }
                }
            }

            if (!tweetInDB) {
                // Step 2: ordinary read, or author-based recovery failed — resolve by tweet ID.
                // Use get_tweet WITHOUT version:"v3" here, because v3 requires userid and returns null without it.
                // Pre-v3 get_tweet returns a single object; we normalize it to an array below.

                // Opening a detail view is what brings an access node's copy of a
                // tweet up to date: with fromdetailview set, get_tweet syncs from the
                // root node and starts providing the tweet when this node is not
                // already a provider. User objects propagate on their own; tweet
                // objects still need this nudge on access.
                //
                // authorhostid lets the node skip a get_user_core_data lookup that
                // assumes the author's core data is already synced there — an
                // assumption that fails on exactly the under-synced nodes this path
                // exists to repair. The author can come from the displayed row
                // or the cold detail caller's author lookup.
                const getTweetParams: Record<string, unknown> = {
                    aid: this.lapi.appId,
                    ver: "last",
                    tweetid: tweetId,
                    appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
                    fromdetailview: rpcBool(fromDetailView),
                }
                // A comment's writer is not its storage owner. The parent list
                // supplies both the serving node and the parent author.
                const storageOwner = commentStorageAuthor ?? readContext?.author ?? (authorId
                    ? ((this.loginUser?.mid === authorId ? this.loginUser : undefined)
                        ?? this.users.get(authorId)
                        ?? getStoredUser(authorId))
                    : undefined)
                const knownAuthorHostId = storageOwner?.hostIds?.[0]
                if (knownAuthorHostId) getTweetParams.authorhostid = knownAuthorHostId
                const requiredFormat = readContext?.storageFormat ?? cachedTweet?.storageFormat

                const raceGetTweet = async (ips: string[]) => {
                    // Race each complete read, including its compatibility check.
                    // Waiting for every check first lets an unreachable standby
                    // hold up a healthy provider on a cold detail-page load.
                    const winner = await this.raceProviderIps(ips, async (ip) => {
                        const route = await this.storageCompatibleReadRoute(
                            ip,
                            storageOwner,
                            requiredFormat,
                            getTweetParams,
                        )
                        const result = await route.client.RunMApp("get_tweet", getTweetParams)
                        // A node without this tweet must not win over one that has it.
                        const record = Array.isArray(result) ? result[0] : result
                        if (!record || record.mid !== tweetId || !record.authorId) {
                            throw new Error(`get_tweet returned no usable record from ${route.ip}`)
                        }
                        return { result, ip: route.ip }
                    }, `tweet ${tweetId}`, 3)
                    // Compatibility routing can redirect a read to the root node.
                    // Media and comments must use the node that actually served it.
                    return winner?.result ?? null
                }

                // Prefer the displayed tweet's serving node. A cold detail
                // caller instead supplies a route proven by its author lookup.
                const readProvider = readContext?.provider ?? storageOwner?.providerIp
                let raceResult = readProvider
                    ? await raceGetTweet([readProvider])
                    : null

                if (!raceResult) {
                    // The first read used one remembered route: a feed row's serving
                    // node, a cached author route, or none at all. If that node no
                    // longer serves the tweet, race the entry and author routes next.
                    // A detail view handed a stale row route must not skip this and
                    // go straight to the tweet's own providers, which can be empty
                    // while the author still has a live node. A cold detail load
                    // already resolved the author, so it only tries the entry here.
                    const entryIps = browserUsableProviderRoutes([this.lapi.hostIP], window.location.hostname)
                    const authorIps = authorId && (!fromDetailView || !readProvider || readContext?.provider)
                        ? await this.getProviderIps(authorId, v4Only, refreshProviderRoute)
                        : []
                    raceResult = await raceGetTweet([...new Set([...entryIps, ...authorIps])])
                }

                if (!raceResult) {
                    // A new tweet may not have propagated from the author's root to
                    // the access node that already serves the user. Do not spend a
                    // second lookup on more user providers: discover the much smaller
                    // provider set for the tweet itself and try those nodes once.
                    console.warn(`[fetchTweet] Selected route did not serve ${tweetId}; trying tweet providers`)
                    // Refresh discovery after a failed read; a cached address list
                    // can omit a newly announced provider. Each advertised node gets
                    // a new read even if its earlier author-route read failed.
                    const tweetIps = await this.getProviderIps(tweetId, v4Only, true)
                    if (tweetIps.length > 0) {
                        raceResult = await raceGetTweet(tweetIps)
                        if (!raceResult) {
                            // Real reads failed on these routes. Drop them so an
                            // explicit page retry performs fresh discovery.
                            nodePool.invalidate(tweetId)
                        }
                    } else {
                        console.warn(`[fetchTweet] No provider IPs for tweet ${tweetId} (racing path)`)
                    }
                }

                if (!raceResult) {
                    console.error("[fetchTweet] All provider IPs failed for tweet", tweetId)
                    return null
                }
                tweetInDB = raceResult.result
                providerIp = raceResult.ip
            }
            if (!tweetInDB || !providerIp) {
                console.warn(`[fetchTweet] Provider returned no tweet data for ${tweetId}`)
                return null
            }
            // Normalize to array: refresh_tweet (authorId path) returns array; pre-v3 get_tweet returns single object
            if (!Array.isArray(tweetInDB))
                tweetInDB = [tweetInDB]
            if (tweetInDB.length === 0) {
                console.warn(`[fetchTweet] Provider returned empty array for ${tweetId}`)
                return null
            }

            // Extract tweet data from array response (v3 format)
            const tweetData = tweetInDB[0]
            let originalTweetData = null

            // If tweet has originalTweetId, check for second element in array
            if (tweetData.originalTweetId) {
                if (tweetInDB.length > 1) {
                    // Use the second element as originalTweet
                    originalTweetData = tweetInDB[1]
                } else if (loadMissingOriginalTweet) {
                    // Fallback: fetch original tweet separately
                    originalTweetData = await this.fetchTweet(
                        tweetData.originalTweetId,
                        tweetData.originalAuthorId,
                        false,
                        fromDetailView,
                        false,
                        false,
                        { provider: providerIp },
                    ).catch(() => null)
                    if (!originalTweetData) {
                        console.warn('[fetchTweet] Failed to fetch original tweet as fallback')
                    }
                }
            }

            // convert Tweet App's definition to this app's definition (without waiting for author)
            let tweet: any = {
                mid: tweetData.mid,
                authorId: tweetData.authorId,
                timestamp: tweetData.timestamp,
                author: null, // Will be loaded asynchronously
                title: tweetData.title,
                content: tweetData.content,
                attachments: tweetData.attachments?.map((e: MimeiFileType) => {
                    // Use provider IP for media URLs initially, will be updated when author loads
                    e.mid = this.getMediaUrl(e.mid, "http://" + providerIp)
                    e.downloadable = tweetData.downloadable
                    return e
                }),
                comments: [],
                originalTweetId: tweetData.originalTweetId,
                originalAuthorId: tweetData.originalAuthorId,
                quotedCommentAuthorId: tweetData.quotedCommentAuthorId,
                parentTweetId: parentId ?? tweetData.parentTweetId,
                interactionHostAuthor: commentStorageAuthor,
                provider: providerIp,
                storageFormat: tweetData.storageFormat,
                likeCount: tweetData.favoriteCount ?? tweetData.likeCount,
                bookmarkCount: tweetData.bookmarkCount,
                commentCount: tweetData.commentCount,
                retweetCount: tweetData.retweetCount,
                favorites: tweetData.favorites,
                viewerSavedStateAtRoot: tweetData.viewerSavedStateAtRoot === true,
            }
            this.applyViewerSavedFlags(tweet)

            // Build the originalTweet shell WITHOUT touching attachments yet.
            // Recursive fetchTweet may have already prepended a host onto each
            // attachment URL; calling getMediaUrl on top of that produces a
            // double-wrapped, broken URL. Preserve its serving node when known;
            // only a bundled original needs its author's node resolved.
            if (originalTweetData) {
                tweet.originalTweet = {
                    mid: originalTweetData.mid,
                    authorId: originalTweetData.authorId,
                    timestamp: originalTweetData.timestamp,
                    author: null, // Will be loaded below
                    title: originalTweetData.title,
                    content: originalTweetData.content,
                    // Keep URL construction from mutating a separately cached original.
                    attachments: originalTweetData.attachments?.map((e: MimeiFileType) => ({
                        ...e,
                        downloadable: originalTweetData.downloadable,
                    })),
                    comments: [],
                    originalTweetId: originalTweetData.originalTweetId,
                    originalAuthorId: originalTweetData.originalAuthorId,
                    quotedCommentAuthorId: originalTweetData.quotedCommentAuthorId,
                    parentTweetId: originalTweetData.parentTweetId,
                    provider: providerIp,
                    likeCount: originalTweetData.favoriteCount ?? originalTweetData.likeCount,
                    bookmarkCount: originalTweetData.bookmarkCount,
                    commentCount: originalTweetData.commentCount,
                    retweetCount: originalTweetData.retweetCount,
                    favorites: originalTweetData.favorites,
                }
            }

            // The outer tweet's attachment URLs were already built against
            // providerIp above — the node that just served this tweet, and
            // therefore a node that holds it and its media. Rebuilding them
            // against the author's own providerIp produced the same reachable
            // host, so the outer author no longer gates the return: awaiting it
            // parked first paint behind a whole user lookup (and, on a cold
            // start, that lookup's own route discovery) for a header field the
            // view already renders as a placeholder. DetailHeader and ItemHeader
            // read tweetStore.users by author id, which _fetchUser populates, so
            // the header fills itself in reactively when the user lands.
            //
            // The embedded original is a different case and IS awaited: it came
            // inside this response, so providerIp is the OUTER author's node,
            // which need not serve the original author's media. Its URLs cannot
            // be built before that host is known, and — unlike the header — a
            // late mutation of attachment URLs on a raw object the caller has
            // wrapped in a Vue ref does not reliably re-render.
            // Started before the original author is awaited so the two lookups
            // still overlap, as they did when both were awaited together.
            const authorPromise = this.getUser(tweetData.authorId).catch(error => {
                if (!error.message?.includes('timeout')) {
                    console.warn('[fetchTweet] Failed to load author:', tweetData.authorId, error)
                }
                return undefined
            })

            // An author already in the store costs nothing to attach, and doing it
            // here keeps tweet.author populated for callers that read it straight
            // after the await — refreshDetailTarget's refresh_tweet copy above all,
            // whose result is merged field-by-field over the live tweet.
            const cachedAuthor = (this.loginUser?.mid === tweetData.authorId ? this.loginUser : undefined)
                ?? this.users.get(tweetData.authorId)
            if (cachedAuthor) tweet.author = cachedAuthor

            if (tweet.originalTweet && originalTweetData) {
                const resolvedOriginalAuthor = await this.getUser(originalTweetData.authorId).catch(error => {
                    if (!error.message?.includes('timeout')) {
                        console.warn('[fetchTweet] Failed to load original tweet author:', originalTweetData.authorId, error)
                    }
                    return undefined
                })

                // A separately fetched original already records its serving node.
                // A bundled original has no route of its own, so use its author's node.
                const originalHost =
                    (originalTweetData?.provider as string | undefined) ||
                    resolvedOriginalAuthor?.providerIp ||
                    providerIp
                if (resolvedOriginalAuthor) {
                    tweet.originalTweet.author = resolvedOriginalAuthor
                }
                tweet.originalTweet.provider = originalHost
                if (tweet.originalTweet.attachments) {
                    tweet.originalTweet.attachments.forEach((e: MimeiFileType) => {
                        e.mid = this.getMediaUrl(attachmentReferenceId(e.mid), "http://" + originalHost)
                    })
                }
            }

            // Cache only once the author is known. The sessionStorage read path
            // discards an entry whose author is missing, so writing before this
            // resolves would store something that can never be served from cache.
            void authorPromise.then(resolvedAuthor => {
                if (!resolvedAuthor) return
                tweet.author = resolvedAuthor
                sessionStorage.setItem(tweetData.mid, JSON.stringify(tweetForSessionStorage(tweet)))
            })

            return tweet
        },

        /**
         * Retrieves user data by user ID, caching the result
         * Implements retry mechanism: if first attempt fails, retry once with refreshed providerIP
         * @param userId The user ID to retrieve data for
         * @param forceRefresh If true, bypass cache and fetch fresh data from server (used during login)
         * @returns The user object or undefined if not found
         */
        async getUser(userId: MimeiId, forceRefresh: boolean = false): Promise<User | undefined> {
            const cachedUser = this.loginUser?.mid === userId ? this.loginUser : this.users.get(userId)
            if (!forceRefresh && cachedUser?.providerIp && cachedUser.client) return cachedUser

            // Deduplicate concurrent fetches for the same user.
            // Use separate keys for forced vs normal fetches so a cached (fast)
            // non-refresh promise never satisfies a caller that needs fresh data.
            const pendingKey = forceRefresh ? `${userId}:force` : userId
            const pending = this._pendingUserFetches.get(pendingKey)
            if (pending) return pending

            // A user without a live-session route needs a real get_user read.
            const fetchPromise = this._fetchUser(userId, forceRefresh)
            this._pendingUserFetches.set(pendingKey, fetchPromise)
            try {
                return await fetchPromise
            } finally {
                this._pendingUserFetches.delete(pendingKey)
            }
        },

        /** Reuse the current read route, or establish it with a real user read. */
        async _ensureUserRootHost(user: User): Promise<User> {
            if (user.providerIp && user.client) return user
            return await this.getUser(user.mid) ?? user
        },

        /**
         * Fetch user core data from the user's root host (hostIds[0]).
         * This is used by profile surfaces that must read from source-of-truth.
         */
        async getUserFromRootHost(userId: MimeiId, forceRefresh: boolean = false): Promise<User | undefined> {
            return await this.getUser(userId, forceRefresh)
        },

        /**
         * Explicit profile recovery. Mirrors iOS resyncUser: synchronize the User
         * and its directly referenced Tweets, then merge both into live caches.
         */
        async resyncUser(userId: MimeiId): Promise<{ user: User, tweets: Tweet[] }> {
            const currentUser = await this.getUser(userId)
            if (!currentUser?.client) {
                throw new Error(`Route unavailable for resync user ${userId}`)
            }

            const resyncParams = {
                aid: this.appId,
                ver: "last",
                version: "v3",
                userid: userId,
                appuserid: this.loginUser?.mid ?? GUEST_ID,
            }
            const currentIp = currentUser.providerIp ?? currentUser.client.ip
            const resyncClient = await this.storageCompatibleRequestedClient(
                currentIp,
                currentUser,
                currentUser.storageFormat,
                resyncParams,
            )
            // Profile recovery pulls the user and its tweets before returning.
            resyncClient.timeout = RESYNC_USER_TIMEOUT_MS
            const rawResponse = await resyncClient.RunMApp("resync_user", resyncParams)

            // A failed synchronization is an operation error, not proof that
            // the user's read route or access-node identity should be erased.
            if (!rawResponse) throw new Error(`No response from resync_user for ${userId}`)
            if (rawResponse?.success === false) {
                throw new Error(rawResponse.message || `resync_user failed for ${userId}`)
            }

            const response = rawResponse?.success === true && rawResponse.data != null
                ? rawResponse.data
                : rawResponse
            const userData = response?.user ?? (response?.username ? response : undefined)
            if (!userData || userData.mid !== userId || !userData.username) {
                throw new Error(`Invalid resync_user response for ${userId}`)
            }

            const providerIp = currentUser.providerIp
            const updates = { ...userData } as Partial<User>
            if (providerIp) {
                updates.providerIp = providerIp
                if (updates.avatar) updates.avatar = this.normalizeAvatarUrl(updates.avatar, `http://${providerIp}`)
            }
            updates.client = currentUser.client
            updates.writableHostIp = currentUser.writableHostIp
            this._mergeUserIntoCachedRefs(userId, updates)
            const syncedUser = this.users.get(userId) ?? currentUser

            const tweetRows = Array.isArray(response?.tweets)
                ? response.tweets
                : response?.tweets && typeof response.tweets === 'object'
                    ? [response.tweets]
                    : []
            const syncedTweets: Tweet[] = []
            for (const row of tweetRows) {
                if (!row?.mid || !row?.authorId) continue
                const incoming = { ...row } as Tweet
                if (incoming.authorId === userId) incoming.author = syncedUser
                await this.addTweetToStore(incoming)
                const cached = this.tweetIndex.get(incoming.mid)
                if (cached) syncedTweets.push(cached)
            }

            return { user: syncedUser, tweets: syncedTweets }
        },

        async _fetchUser(userId: MimeiId, forceRefresh: boolean): Promise<User | undefined> {
            if (!forceRefresh) {
                if (this._isFetchCoolingDown(userId)) {
                    const f = this._resourceFetchFailures.get(userId)!
                    console.warn(`[_fetchUser] ${userId} in cooldown (${Math.ceil((f.cooldownUntil - Date.now()) / 1000)}s left, ${f.count} failures), skipping`)
                    return undefined
                }
            }

            // Persistent records supply identity/format hints below. Select a route
            // by fetching the user, rather than attaching a HEAD-selected host to
            // cached data and treating it as a successful read.
            let providerIps: string[]
            try {
                providerIps = await this.getProviderIps(userId, v4Only, forceRefresh)
            } catch (e) {
                console.warn(`[_fetchUser] getProviderIps threw for ${userId}:`, e)
                this._recordFetchFailure(userId, `user:${userId}`)
                return undefined
            }
            if (providerIps.length === 0) {
                console.warn(`[_fetchUser] No provider IPs for user ${userId}`)
                this._recordFetchFailure(userId, `user:${userId}`)
                return undefined
            }

            const knownUser = this.users.get(userId) ?? getStoredUser(userId)
            const raceResult = await this.raceProviderIps(providerIps, async (ip) => {
                const route = await this.storageCompatibleReadRoute(
                    ip,
                    knownUser,
                    knownUser?.storageFormat,
                    { aid: this.appId, ver: 'last' },
                )
                const result = await route.client.RunMApp("get_user", {
                    aid: this.appId,
                    ver: "last",
                    version: "v3",
                    userid: userId,
                })
                // Unwrap v2 response { success, data, message } so a server-side
                // failure throws and the race continues with the other IP.
                let user = result
                if (result && typeof result === 'object' && 'success' in result) {
                    if (result.success !== true) throw new Error(result.message || 'get_user failed')
                    user = result.data
                }
                // An empty or partial record means this node does not carry the
                // user, not that the user does not exist — success:true with a
                // null payload is a normal answer from a node that never hosted
                // them. Judge it here so the race moves on to a node that does;
                // deciding after the race let the first such answer win and fail
                // the whole lookup, which stranded comment authors on "loading".
                if (!user || typeof user !== 'object' || user.mid !== userId || !user.hostIds) {
                    throw new Error(`get_user returned no usable record from ${ip}`)
                }
                return { user, ip: route.ip }
            }, `user ${userId}`, 3)

            if (!raceResult) {
                console.error(`[_fetchUser] No provider served a record for user ${userId}`)
                this._nullifyCachedIp(userId)
                this._recordFetchFailure(userId, `user:${userId}`)
                return undefined
            }

            let user: any = raceResult.result.user
            const providerIp = raceResult.result.ip

            // cache the user data
            applyUserRoute(user, providerIp, this.lapi.connectionPool)
            // Use server's cloudDrivePort if available
            // IMPORTANT: Use nullish coalescing (??) to allow 0 as a valid value (meaning no service)
            // If cloudDrivePort is not set by server, it remains undefined (no backend service)
            user.cloudDrivePort = user.cloudDrivePort ?? user.clouddriveport
            // Persist the display URL, not the raw avatar ID: cached rows render without RPC routing.
            user.avatar = this.normalizeAvatarUrl(user.avatar, `http://${providerIp}`)
            setStoredUser(userId, user)
            this._clearFetchFailure(userId)
            if (this._user?.mid === userId) {
                const previousWritableHostIp = this._user.writableHostIp
                const previousClient = this._user.client
                Object.assign(this._user as any, user as any)
                if (previousWritableHostIp) {
                    this._user.writableHostIp = previousWritableHostIp
                    if (previousClient) this._user.client = previousClient
                }
                this.users.set(userId, this._user)
                setStoredUser(userId, this._user)
                setStoredLoginUser(this._user)
                this._rewriteUserMediaHosts(userId, providerIp)
                return this._user
            }
            const existingUser = this.users.get(userId)
            if (existingUser) {
                // Preserve object identity so existing tweet/header refs receive refreshed fields.
                Object.assign(existingUser as any, user as any)
                this._rewriteUserMediaHosts(userId, providerIp)
                return existingUser
            }
            this.users.set(userId, user)
            this._rewriteUserMediaHosts(userId, providerIp)
            return this.users.get(userId)
        },

        /**
         * After raceProviderIps elects a fresh winner for a user, rewrite the
         * host portion of any cached attachment URLs that were built against an
         * older (now dead) provider IP. Only the host swaps; the /ipfs/<hash>
         * path is preserved. Also refreshes the `provider` field on each tweet
         * and the cached `author.providerIp` / `author.avatar` so subsequent
         * renders use the live host.
         */
        _rewriteUserMediaHosts(userId: MimeiId, newProviderIp: string) {
            const newBase = `http://${newProviderIp}`
            const fixTweet = (t: Tweet | undefined | null) => {
                if (!t) return
                const isOurs = (t.author && t.author.mid === userId) || t.authorId === userId
                if (!isOurs) return
                t.provider = newProviderIp
                // Attach a later successful lookup to rows first stored without a profile.
                const author = this.users.get(userId)
                if (author) t.author = author
                if (t.author) {
                    if (t.author.providerIp !== newProviderIp) t.author.providerIp = newProviderIp
                    t.author.avatar = swapMediaHost(t.author.avatar, newBase) ?? t.author.avatar
                }
                rewriteAttachmentHosts(t, newProviderIp)
            }

            for (const t of this.tweets) {
                fixTweet(t)
                fixTweet(t?.originalTweet as any)
            }
            for (const t of this.originalTweetIndex.values()) fixTweet(t)
        },
        
        /**
         * Remove a user from cache and session storage
         * @param userId The user ID to remove
         */
        removeUser(userId: MimeiId) {
            this._invalidateUserProviderCache(userId)
        },

        /**
         * Given a mimie Id, find IP of its best provider
         * @param mid The Mimei ID to find provider for
         * @returns The IP address of the best provider or null if not found
         */
        /**
         * Check if a server is alive by making a simple HTTP HEAD request
         * Uses caching to avoid redundant checks
         * @param ip The IP address (with optional port) to check
         * @returns True if server responds, false otherwise
         */
        async isServerHealthy(ip: string, timeoutMs: number = 5000, refresh: boolean = false): Promise<boolean> {
            if (!refresh) {
                const cachedStatus = this.getFreshHealthStatus(ip);
                if (cachedStatus !== undefined) return cachedStatus;
            }

            const inProgress = this.healthCheckInProgress.get(ip);
            if (inProgress) return await inProgress;

            const probe = (async () => {
                const controller = new AbortController();
                const tid = setTimeout(() => controller.abort(), timeoutMs);
                let isHealthy = false;
                try {
                    // HEAD probe: no body sent or received — just checks TCP + HTTP reachability.
                    // no-cors is required for cross-origin servers that don't send CORS headers.
                    await fetch(`http://${ip}`, {
                        method: 'HEAD',
                        mode: 'no-cors',
                        cache: 'no-store',
                        signal: controller.signal,
                    });
                    isHealthy = true;
                } catch {
                    isHealthy = false;
                } finally {
                    clearTimeout(tid);
                    this.healthCheckCache.set(ip, { isHealthy, timestamp: Date.now() });
                    this.healthCheckInProgress.delete(ip);
                }
                console.log(`[isServerHealthy] ${ip}: ${isHealthy ? 'healthy' : 'unhealthy'}`);
                return isHealthy;
            })();

            this.healthCheckInProgress.set(ip, probe);
            return probe;
        },

        getFreshHealthStatus(ip: string): boolean | undefined {
            const cached = this.healthCheckCache.get(ip);
            if (!cached) return undefined;
            return (Date.now() - cached.timestamp) < HEALTH_CHECK_CACHE_TTL ? cached.isHealthy : undefined;
        },

        async isServerHealthyWithTimeout(ip: string, timeout: number = 5000, refresh: boolean = false): Promise<boolean> {
            return this.isServerHealthy(ip, timeout, refresh);
        },

        /**
         * Race multiple API calls with different provider IPs, return result from first successful call
         * @param ips Array of IP addresses to try
         * @param apiCall Function that takes an IP and client, returns a promise of the API call
         * @returns Result from the first successful API call, or null if all fail
         */
        async raceProviderIps<T>(
            ips: string[],
            apiCall: (ip: string, client: any) => Promise<T>,
            context?: string,
            maxConcurrent: number = ips.length
        ): Promise<{ result: T, ip: string } | null> {
            if (ips.length === 0) {
                return null;
            }

            const contextLabel = context ? ` for ${context}` : ''
            const batchSize = Math.max(1, Math.min(maxConcurrent, ips.length))
            console.log(`[raceProviderIps] Racing ${ips.length} IP(s) in batches of ${batchSize}${contextLabel}:`, ips);

            for (let batchStart = 0; batchStart < ips.length; batchStart += batchSize) {
                const batch = ips.slice(batchStart, batchStart + batchSize)
                const racePromises = batch.map(async (ip) => {
                    try {
                        // Auto-releasing proxies prevent a provider race from retaining
                        // one connection-pool slot per losing request.
                        const client = createPooledClient(ip, this.lapi.connectionPool);
                        const raceMs = 15000
                        const result = await Promise.race([
                            apiCall(ip, client),
                            new Promise<never>((_, reject) =>
                                setTimeout(() => reject(new Error(`Timeout after ${raceMs}ms for ${ip}`)), raceMs)
                            )
                        ]);

                        console.log(`[raceProviderIps] ✅ Success with IP: ${ip}${contextLabel}`);
                        return { result, ip };
                    } catch (error) {
                        console.warn(`[raceProviderIps] ❌ Failed with IP: ${ip}${contextLabel}`, error);
                        throw error;
                    }
                });

                try {
                    // First valid object response wins this batch. Only when all
                    // three fail does the next advertised batch start.
                    return await Promise.any(racePromises);
                } catch (error) {
                    console.warn(`[raceProviderIps] Batch ${batchStart / batchSize + 1} failed${contextLabel}`, error)
                }
            }

            console.error(`[raceProviderIps] All IPs failed${contextLabel}`);
            return null;
        },

        /**
         * Get a single provider IP for a given mid (returns first available)
         * @param mid The mid to get provider IP for
         * @param v4only Whether to filter out IPv6 addresses (default: v4Only)
         * @returns A single IP address, or null if none found
         */
        async getProviderIp(mid: string, v4only: boolean = v4Only, refresh: boolean = false): Promise<string | null> {
            const ips = await this.getProviderIps(mid, v4only, refresh);
            return ips.length > 0 ? ips[0] : null;
        },

        /** Resolve a public IPv4 with an uncached reachability check for a shared URL. */
        async getPublicProviderIPv4(mid: string): Promise<string | null> {
            const ips = await this._resolveProviderIps(mid, true, true, true);
            return ips[0] ?? null;
        },

        /** Return one reachable public address for each node providing an object. */
        async getProviderNodeAddresses(mid: string): Promise<string[]> {
            try {
                // get_provider_ips flattens this structure and loses node identity.
                // Read the underlying value so each outer array remains one node,
                // matching iOS/Android entry-node route selection.
                const raw = await this.lapi.client.Getvar("", "mmprovsips", mid)
                const groups = groupedProviderAddresses(raw)

                const selected = await Promise.all(groups.map(async group => {
                    for (const candidate of group) {
                        if (await this.isServerHealthyWithTimeout(candidate.address, HEALTH_PROBE_STRICT_TIMEOUT_MS, true)) {
                            return candidate.address
                        }
                    }
                    return null
                }))
                return selected.filter((address): address is string => address !== null)
            } catch (error) {
                console.error(`[getProviderNodeAddresses] Error getting provider nodes for ${mid}:`, error);
                return [];
            }
        },

        /**
         * Nullify the providerIp in the per-tab user cache,
         * so the next fetch won't reuse a stale IP while preserving other cached data.
         */
        _nullifyCachedIp(userId: string) {
            stopReadingFromWriteHost(userId)
            nodePool.invalidate(userId)
            const cached = getStoredUser(userId)
            if (cached) {
                try {
                    const cachedUser = cached
                    const accessNodeId = cachedUser.hostIds?.[1] ?? cachedUser.hostIds?.[0]
                    if (accessNodeId) nodePool.invalidate(accessNodeId)
                    setStoredUser(userId, cachedUser)
                } catch (e) {
                    clearStoredUser(userId)
                }
            }
        },

        _isFetchCoolingDown(resourceId: string): boolean {
            const failure = this._resourceFetchFailures.get(resourceId)
            return !!failure && Date.now() < failure.cooldownUntil
        },

        _recordFetchFailure(resourceId: string, label: string = resourceId) {
            const prev = this._resourceFetchFailures.get(resourceId)
            const count = (prev?.count ?? 0) + 1
            // Allow an immediate retry after the first failure; repeated failures wait 10s.
            if (count >= 2) {
                this._resourceFetchFailures.set(resourceId, { count, cooldownUntil: Date.now() + FETCH_FAILURE_COOLDOWN_MS })
                console.warn(`[fetchFailure] ${label} failed ${count}x; cooling down for ${FETCH_FAILURE_COOLDOWN_MS / 1000}s`)
            } else {
                this._resourceFetchFailures.set(resourceId, { count, cooldownUntil: 0 })
            }
        },

        _clearFetchFailure(resourceId: string) {
            this._resourceFetchFailures.delete(resourceId)
        },

        /**
         * Forget every remembered routing failure for these mids.
         *
         * A user-initiated retry means "try harder". Without this the retry
         * replays the decision that just failed — same pooled route, same cached
         * unhealthy verdict, same cooldown — and so fails again immediately,
         * which reads as a dead button.
         */
        clearRouteFailures(mids: (string | undefined)[]) {
            for (const [ip, status] of this.healthCheckCache) {
                if (!status.isHealthy) this.healthCheckCache.delete(ip)
            }
            for (const mid of mids) {
                if (!mid) continue
                nodePool.invalidate(mid)
                this._clearFetchFailure(mid)
            }
        },

        /**
         * Get provider candidates without probing or ranking their HTTP reachability
         * @param mid The mid to get provider IPs for
         * @param v4only Whether to filter out IPv6 addresses (default: v4Only)
         * @param refresh Bypass TweetWeb's cached and in-flight lookups; Leither still controls announcement freshness
         * @returns All browser-usable provider IPs, or an empty array if none found
         */
        async getProviderIps(mid: string, v4only: boolean = v4Only, refresh: boolean = false): Promise<string[]> {
            // Bypass the local pool and any original in-flight lookup. The backend
            // reads Leither's announcements and has no server-side refresh option.
            if (refresh) {
                const refreshedIps = await this._resolveProviderIps(mid, v4only, true, false, false)
                if (refreshedIps.length > 0) {
                    nodePool.updateNode(mid, refreshedIps)
                } else {
                    nodePool.invalidate(mid)
                }
                return refreshedIps
            }

            const pooledIps = nodePool.getIPs(mid) ?? []
            const candidates = browserUsableProviderRoutes(pooledIps, window.location.hostname)
            if (candidates.length > 0) return candidates
            return nodePool.resolveIPs(mid, () => this._resolveProviderIps(mid, v4only, false, false, false), true);
        },

        async getUserReadIp(user: User, refresh: boolean = false): Promise<string | null> {
            // Reuse the route proven by get_user. A HEAD-selected access node can
            // answer HTTP while its app RPC fails, even after another provider wins.
            const resolvedUser = await this._getUserForProviderRetryAttempt(user.mid, refresh ? 2 : 1)
            return resolvedUser?.providerIp ?? null
        },

        /**
         * @param usePool whether NodePool may serve and record this resolution. The
         * pool caches read-access nodes only, so write-route resolution passes false:
         * no pooled entry is reused and none is written back. Writes are rare next to
         * reads, so resolving hostIds[0] fresh each time costs nothing.
         */
        async getNodeIpByHostId(hostId: string, refresh: boolean = false, usePool: boolean = true): Promise<string | null> {
            if (!refresh && this._isFetchCoolingDown(hostId)) {
                const f = this._resourceFetchFailures.get(hostId)!
                console.warn(`[getNodeIp] ${hostId} in cooldown (${Math.ceil((f.cooldownUntil - Date.now()) / 1000)}s left), skipping`)
                return null
            }
            if (!refresh && usePool) {
                const pooledIp = nodePool.getIPForNode(hostId)
                const usablePooledIp = pooledIp
                    ? browserUsableProviderRoutes([pooledIp], window.location.hostname)[0]
                    : undefined
                if (pooledIp && !usablePooledIp) {
                    nodePool.removeIP(hostId, pooledIp)
                } else if (usablePooledIp) {
                    const cachedStatus = this.getFreshHealthStatus(usablePooledIp)
                    if (cachedStatus === true) return usablePooledIp

                    if (cachedStatus === false) {
                        console.warn(`[getNodeIp] Pooled IP ${usablePooledIp} for node ${hostId} is unhealthy; removing from NodePool`)
                        nodePool.removeIP(hostId, usablePooledIp)
                    } else {
                        console.log(`[getNodeIp] Found pooled IP for node ${hostId}: ${usablePooledIp}, testing health`)
                        const healthy = await this.isServerHealthyWithTimeout(usablePooledIp, HEALTH_PROBE_TIMEOUT_MS)
                        if (healthy) {
                            return usablePooledIp
                        }
                        console.warn(`[getNodeIp] Pooled IP ${usablePooledIp} for node ${hostId} is unhealthy. Removing from NodePool`)
                        nodePool.removeIP(hostId, usablePooledIp)
                    }
                }
            }

            const resolve = async () => {
                const resolved = await this._resolveNodeIps(hostId, refresh, usePool ? undefined : MIGRATION_TIMEOUT_MS)
                // This callback runs once for all callers sharing the NodePool
                // request, so one failed probe produces one cooldown increment.
                if (resolved.length > 0) {
                    this._clearFetchFailure(hostId)
                } else {
                    this._recordFetchFailure(hostId, `node:${hostId}`)
                }
                return resolved
            }

            // resolveIPs stores its result in NodePool, so the write route bypasses it
            // and resolves the node directly instead.
            const ips = usePool
                ? await nodePool.resolveIPs(hostId, resolve, true)
                : await resolve()
            return ips[0] ? resolvedNodeAddress(ips[0]) : null
        },

        async _resolveNodeIps(hostId: string, refresh: boolean = false, timeoutMs?: number): Promise<string[]> {
            try {
                const params: any = {
                    aid: this.lapi.appId, ver: "last", version: "v2",
                    nodeid: hostId,
                };
                if (v4Only) params.v4only = "true";

                // Writes use one discovery endpoint. A failed lookup must not rotate
                // entry nodes or substitute an unverified address.
                const lookupClient = timeoutMs === undefined
                    ? this.lapi.client
                    : createPooledClient(this.lapi.client.ip, this.lapi.connectionPool)
                if (timeoutMs !== undefined) lookupClient.timeout = timeoutMs
                const ipResponse = await lookupClient.RunMApp("get_node_ips", params);
                if (!ipResponse) {
                    console.error(`[getNodeIp] No response for nodeId ${hostId}`);
                    return [];
                }

                let ipList: string[] = [];
                if (Array.isArray(ipResponse)) ipList = ipResponse;
                else if (typeof ipResponse === 'string') ipList = [ipResponse];
                else if (typeof ipResponse === 'object' && Array.isArray(ipResponse.data)) ipList = ipResponse.data;
                else if (typeof ipResponse === 'object' && typeof ipResponse.data === 'string') ipList = [ipResponse.data];
                else {
                    console.error(`[getNodeIp] Invalid response for nodeId ${hostId}:`, ipResponse);
                    return [];
                }

                const ipAddresses = ipList
                    .map(ip => ip.trim())
                    .filter(ip => {
                        if (!ip) return false;
                        if (v4Only && (ip.includes('[') || (ip.match(/:/g) || []).length > 1)) return false;
                        return true;
                    });

                const candidates = browserUsableProviderRoutes(ipAddresses, window.location.hostname);

                if (candidates.length === 0) {
                    console.error(`[getNodeIp] No valid IPs for nodeId ${hostId}`);
                    return [];
                }

                // Match the native clients: exhaust a pair before probing the
                // next pair, and return as soon as either address answers.
                for (let start = 0; start < candidates.length; start += 2) {
                    const pair = candidates.slice(start, start + 2);
                    const winner = await new Promise<string | null>((resolve) => {
                        let settled = 0;
                        for (const ip of pair) {
                            this.isServerHealthyWithTimeout(ip, HEALTH_PROBE_TIMEOUT_MS, refresh).then(healthy => {
                                if (healthy) { resolve(ip); return; }
                                if (++settled === pair.length) resolve(null);
                            }).catch(() => {
                                if (++settled === pair.length) resolve(null);
                            });
                        }
                    });

                    if (winner) {
                        console.log(`[getNodeIp] ✅ First healthy IP for nodeId ${hostId}:`, winner);
                        return [winner];
                    }
                }

                console.warn(`[getNodeIp] No candidate answered the health probe for nodeId ${hostId}`);
                return [];
            } catch (error) {
                console.error(`[getNodeIp] Error for nodeId ${hostId}:`, error);
                return [];
            }
        },

        /** Read Leither's announced provider IPs; refreshHealthCheck bypasses only the local health cache. */
        async _resolveProviderIps(
            mid: string,
            v4only: boolean,
            refreshHealthCheck: boolean,
            publicIPv4Only: boolean = false,
            requireHealthy: boolean = true,
        ): Promise<string[]> {
            try {
                console.log(`[getProviderIps] RPC call for ${mid} (v4only: ${v4only})...`);

                // Call get_provider_ips (plural) to get list of IPs
                const params: any = {
                    aid: this.lapi.appId,
                    ver: "last",
                    version: "v2",
                    mid: mid,
                };

                // Only add v4only parameter if true
                if (v4only) {
                    params.v4only = "true";
                }

                const ipResponse = await this.lapi.client.RunMApp("get_provider_ips", params);

                if (!ipResponse) {
                    console.error("[getProviderIps] No response from get_provider_ips for", mid);
                    return [];
                }

                // Handle the response - could be array or wrapped in data property
                let ipList: string[] = [];

                if (Array.isArray(ipResponse)) {
                    ipList = ipResponse;
                } else if (typeof ipResponse === 'object' && Array.isArray(ipResponse.data)) {
                    ipList = ipResponse.data;
                } else if (typeof ipResponse === 'string') {
                    // Single IP as string
                    ipList = [ipResponse];
                } else if (typeof ipResponse === 'object' && typeof ipResponse.data === 'string') {
                    // Single IP wrapped in data
                    ipList = [ipResponse.data];
                } else {
                    console.error("[getProviderIps] Invalid response format from get_provider_ips:", ipResponse);
                    return [];
                }

                // Filter and trim IP addresses, optionally removing IPv6 addresses
                const ipAddresses = ipList
                    .map(ip => ip.trim())
                    .filter(ip => {
                        if (ip.length === 0) return false;

                        // If v4only is true, filter out IPv6 addresses: they carry
                        // multiple colons whether bracketed or bare, while IPv4
                        // with a port has exactly one.
                        const colonCount = (ip.match(/:/g) || []).length;
                        if (v4only && colonCount > 1) return false;

                        return true;
                    });

                // Discovery prefers public IPs per node, but can return two
                // private/VPN routes for a node with no public IP. Keep those
                // candidates for actual requests; public share URLs stay strict.
                const candidates = publicIPv4Only
                    ? ipAddresses.filter(ip => publicIPv4BaseUrl(ip) !== undefined)
                    : browserUsableProviderRoutes(ipAddresses, window.location.hostname);

                if (candidates.length === 0) {
                    console.error("[getProviderIps] No valid IPs returned for", mid);
                    return [];
                }

                // Reads race the actual object requests across all candidates.
                // Only explicit public share-address selection needs a HEAD probe.
                if (!requireHealthy) return [...new Set(candidates)];
                const probeTimeoutMs = HEALTH_PROBE_STRICT_TIMEOUT_MS;
                const winner = await new Promise<string | null>((resolve) => {
                    let settled = 0;
                    for (const ip of candidates) {
                        this.isServerHealthyWithTimeout(ip, probeTimeoutMs, refreshHealthCheck).then(healthy => {
                            if (healthy) { resolve(ip); return; }
                            if (++settled === candidates.length) resolve(null);
                        }).catch(() => {
                            if (++settled === candidates.length) resolve(null);
                        });
                    }
                });

                if (!winner) {
                    throw new Error(`[getProviderIps] All provider health checks failed for ${mid}`);
                }

                // Share-link callers need one reachable public address.
                const standby = candidates.find(ip =>
                    ip !== winner && this.getFreshHealthStatus(ip) !== false
                );
                console.log(`[getProviderIps] First healthy IP for ${mid}:`, winner, standby ? `(standby ${standby})` : '');
                return standby ? [winner, standby] : [winner];

            } catch (error) {
                if (error instanceof Error && error.message.startsWith('[getProviderIps] All provider health checks failed')) {
                    throw error;
                }
                console.error("[getProviderIps] Error getting provider IPs for", mid, error);
                return [];
            }
        },
        /**
         * Resolve the authors of a freshly loaded comment page and write them onto
         * the reactive entries in tweet.comments.
         *
         * One lookup per distinct AUTHOR, not per comment. The per-comment loops
         * this replaces started every request in the same tick, so their in-memory
         * cache check never saw a result: a page of 20 comments by 3 authors opened
         * 20 concurrent get_user calls against a single node — past the connection
         * pool's 8-per-IP limit, so the surplus queued behind a 15s connect timeout
         * while the rest of the detail page competed for the same slots.
         *
         * Phase 1 is cheap and parallel. Phase 2 forces fresh provider discovery for
         * whoever is still missing and runs one author at a time: that path
         * invalidates the author's NodePool route — shared with the feed, profile and
         * media loading — so escalating every unresolved author at once discarded
         * good routes in a burst and re-probed them all simultaneously.
         */
        _decorateCommentAuthors(tweet: Tweet, comments: any[], tweetProvider: string | undefined) {
            const authorIds = new Set<MimeiId>()
            for (const e of comments) {
                if (!e?.mid || !e.authorId) continue
                authorIds.add(e.authorId as MimeiId)
            }
            if (authorIds.size === 0) return

            // Resolve the target entries at write time rather than capturing them
            // now, so the author lands on whichever proxy tweet.comments currently
            // holds even if the array has been replaced since.
            const setAuthor = (authorId: MimeiId, author: any) => {
                if (!author || !tweet.comments) return
                for (const c of tweet.comments) {
                    if (c.authorId === authorId) c.author = author
                }
            }

            const unresolved: MimeiId[] = []
            const firstPass = Array.from(authorIds).map(authorId => (async () => {
                // 1. In-memory cache — no network, instant.
                const inMemory = (this.loginUser?.mid === authorId ? this.loginUser : undefined)
                    ?? this.users.get(authorId)
                if (inMemory) { setAuthor(authorId, inMemory); return }

                // 2. The tweet's own provider — known-reachable, and it serves the
                //    comments, so it usually carries their authors too.
                if (tweetProvider) {
                    try {
                        const c = createPooledClient(tweetProvider, this.lapi.connectionPool)
                        const result = await c.RunMApp("get_user", {
                            aid: this.appId, ver: "last", version: "v3", userid: authorId,
                        })
                        const ud = (result?.success === true) ? result.data : result
                        if (ud?.mid && ud?.hostIds) {
                            applyUserRoute(ud, tweetProvider, this.lapi.connectionPool)
                            ud.avatar = this.normalizeAvatarUrl(ud.avatar, `http://${ud.providerIp}`)
                            const rooted = await this._ensureUserRootHost(ud as User)
                            this.users.set(authorId, rooted)
                            setAuthor(authorId, rooted)
                            return
                        }
                    } catch (err) {
                        console.warn("[commentAuthors] tweet-provider get_user failed for", authorId, err)
                    }
                }

                // 3. The author's own provider, on its cached route.
                try {
                    const author = await this._getUserForProviderRetryAttempt(authorId, 1)
                    if (author) { setAuthor(authorId, author); return }
                } catch (error: any) {
                    if (!error?.message?.includes('timeout'))
                        console.warn("[commentAuthors] Error loading comment author:", authorId, error)
                }

                unresolved.push(authorId)
            })())

            void (async () => {
                await Promise.allSettled(firstPass)
                // Forced fresh discovery is what rescues an author whose cached
                // route no longer resolves. Without it the header stays on
                // "loading" for the life of the page: nothing else retries, and its
                // only recovery hook is an avatar error handler, which never fires
                // when there is no avatar to render.
                for (const authorId of unresolved) {
                    try {
                        const author = await this._getUserForProviderRetryAttempt(authorId, 2)
                        if (author) setAuthor(authorId, author)
                    } catch (error: any) {
                        if (!error?.message?.includes('timeout'))
                            console.warn("[commentAuthors] Retry failed for comment author:", authorId, error)
                    }
                }
            })()
        },

        /**
         * Load comments of a tweet into its comments attribute.
         * Comments are on the same node with the tweet.
         * @param tweet The tweet to load comments for
         */
        async loadComments(tweet: Tweet): Promise<number> {
            if (!tweet || !tweet.provider) {
                throw new Error('No comments read route')
            }
            console.log('[loadComments] Loading comments for tweet:', tweet.mid, 'provider:', tweet.provider)
            const params = {
                aid: this.lapi.appId,
                ver: "last",
                version: "v2",
                tweetid: tweet.mid,
                appuserid: this.loginUser?.mid ? this.loginUser?.mid : GUEST_ID,
                pn: 0,
                ps: 20
            }
            const route = await this.storageCompatibleReadRoute(
                tweet.provider,
                tweet.interactionHostAuthor ?? tweet.author,
                tweet.storageFormat,
                params,
            )
            // Compatibility routing belongs to this comments read, not the parent.
            const raw = await route.client.RunMApp("get_comments", params) as any

            // Unwrap v2 envelope {success, data} or accept bare array (older server).
            let comments: any[]
            if (Array.isArray(raw)) {
                comments = raw
            } else if (raw && typeof raw === 'object' && 'success' in raw) {
                if (!raw.success || !Array.isArray(raw.data)) throw new Error('Invalid comments response')
                comments = raw.data
            } else {
                throw new Error('Invalid comments response')
            }

            console.log('[loadComments] API returned:', comments?.length ?? 0, 'comments', comments)

            // comment type is a different Tweet type from the definition in this app
            if (comments) {
                // Phase 1: build all comment objects synchronously — no author yet.
                // Building first, then assigning to tweet.comments, then kicking off
                // author lookups, ensures every author write goes through the
                // reactive proxy that Vue creates when an object is placed into
                // store state. (Mutating the raw closure reference would not
                // trigger re-render once the proxy exists.)
                // Use the actual response node even if an author refresh ran meanwhile.
                const tweetProvider = route.ip
                const validComments: any[] = []
                for (const e of comments) {
                    if (!e) continue  // null entry — comment not yet synced to read node, no ID available
                    if (!e.mid) continue
                    // Deleted locally but still on a page read before the delete reached
                    // this node (see CornerMenu): replacing the list must not restore it.
                    if (this._deletedTweetIds.has(e.mid)) continue
                    if (!e.authorId) continue  // has mid but malformed — skip
                    const locallyKnown = this.tweetIndex.get(e.mid)
                    const override = this.interactionOverrides.get(e.mid)
                    const serverFlags = Array.isArray(e.favorites) ? [...e.favorites] : [false, false, false]
                    while (serverFlags.length < 3) serverFlags.push(false)
                    if (override?.favorite !== undefined) serverFlags[0] = override.favorite
                    if (override?.bookmark !== undefined) serverFlags[1] = override.bookmark
                    const comment: any = {
                        mid: e.mid,
                        authorId: e.authorId,
                        author: null as User | null,
                        content: e.content,
                        timestamp: e.timestamp,
                        provider: tweetProvider,
                        likeCount: e.favoriteCount ?? e.likeCount ?? 0,
                        bookmarkCount: e.bookmarkCount ?? 0,
                        commentCount: e.commentCount ?? 0,
                        favorites: serverFlags,
                        parentTweetId: tweet.mid,
                        interactionHostAuthor: tweet.author,
                        favoriteOverride: override?.favorite ?? locallyKnown?.favoriteOverride,
                        bookmarkOverride: override?.bookmark ?? locallyKnown?.bookmarkOverride,
                        comments: [],
                        attachments: e.attachments?.filter((a: MimeiFileType | null) => a !== null && a !== undefined)
                            .map((a: MimeiFileType) => {
                                // Comments are stored on the same node as the parent tweet.
                                if (a.mid && tweetProvider) {
                                    a.mid = this.getMediaUrl(a.mid, "http://" + tweetProvider)
                                }
                                return a
                            }),
                    }
                    validComments.push(comment)
                }

                // Phase 2: atomically replace tweet.comments with fresh server data.
                // Page 0 is authoritative for the span it covers: a held comment it
                // does not return has been deleted. Only when the page is full can an
                // older held comment still exist, on a later page (loadMoreComments).
                const freshMids = new Set(validComments.map(c => c.mid))
                const oldestFresh = Math.min(...validComments.map(c => c.timestamp as number))
                const laterPages = comments.length >= params.ps
                    ? (tweet.comments ?? []).filter(c => !freshMids.has(c.mid) && (c.timestamp as number) < oldestFresh)
                    : []
                tweet.comments = [...validComments, ...laterPages]

                // Phase 3: resolve authors asynchronously and write them onto the
                // proxied entries inside tweet.comments.
                this._decorateCommentAuthors(tweet, comments, tweetProvider)
            }
            tweet.comments?.sort((a, b) => (b.timestamp as number) - (a.timestamp as number))
            this.cacheComments(tweet)
            return comments.length
        },

        /** Persist a tweet's comment list so a reload paints before the network answers. */
        cacheComments(tweet: Tweet) {
            if (!tweet?.mid) return
            try {
                setLocalCache(
                    commentsCacheKey(tweet.mid),
                    (tweet.comments ?? []).map(c => tweetForSessionStorage(c))
                )
            } catch (e) {
                console.warn("Failed to cache comments to localStorage:", e)
            }
        },

        /**
         * Serve the cached comment list for a tweet, if any, so the detail view paints
         * from localStorage before the fetch returns. Mirrors the cache-first page-0
         * path in Android's TweetDetailScreen and iOS's commentFetcher.
         * @returns true when the list was filled from cache (caller should triggerRef)
         */
        hydrateCachedComments(tweet: Tweet | undefined): boolean {
            if (!tweet?.mid || tweet.comments?.length) return false
            const cached = getLocalCache<any[]>(commentsCacheKey(tweet.mid))
            if (!cached?.length) return false
            tweet.comments = cached
            return true
        },

        /**
         * Appends the next page of comments to tweet.comments without replacing existing ones.
         * Mirrors iOS TweetDetailView's paginated commentFetcher (fetchComments page/size).
         * @returns true if there may be more comments (fetched count >= pageSize)
         */
        async loadMoreComments(tweet: Tweet, pageNumber: number, pageSize: number = 20): Promise<boolean> {
            if (!tweet || !tweet.provider) throw new Error('No comments read route')

            const params = {
                aid: this.lapi.appId,
                ver: "last",
                tweetid: tweet.mid,
                appuserid: this.loginUser?.mid ?? GUEST_ID,
                pn: pageNumber,
                ps: pageSize,
            }
            const route = await this.storageCompatibleReadRoute(
                tweet.provider,
                tweet.interactionHostAuthor ?? tweet.author,
                tweet.storageFormat,
                params,
            )
            // Keep pagination on its selected node without rewriting the parent route.
            const tweetProvider = route.ip

            // A failed request is not an exhausted page. Let the caller retain its cursor.
            const rawComments = await route.client.RunMApp("get_comments", params) as any[]
            if (!Array.isArray(rawComments)) throw new Error('Invalid comments response')

            const existingMids = new Set((tweet.comments ?? []).map(c => c.mid))
            const newComments: any[] = []

            for (const e of rawComments) {
                // Skip deleted comments for the same reason as loadComments.
                if (!e || !e.mid || !e.authorId || existingMids.has(e.mid) || this._deletedTweetIds.has(e.mid)) continue
                const locallyKnown = this.tweetIndex.get(e.mid)
                const override = this.interactionOverrides.get(e.mid)
                const serverFlags = Array.isArray(e.favorites) ? [...e.favorites] : [false, false, false]
                while (serverFlags.length < 3) serverFlags.push(false)
                if (override?.favorite !== undefined) serverFlags[0] = override.favorite
                if (override?.bookmark !== undefined) serverFlags[1] = override.bookmark
                newComments.push({
                    mid: e.mid,
                    authorId: e.authorId,
                    author: null as any,
                    content: e.content,
                    timestamp: e.timestamp,
                    provider: tweetProvider,
                    likeCount: e.favoriteCount ?? e.likeCount ?? 0,
                    bookmarkCount: e.bookmarkCount ?? 0,
                    commentCount: e.commentCount ?? 0,
                    favorites: serverFlags,
                    parentTweetId: tweet.mid,
                    interactionHostAuthor: tweet.author,
                    favoriteOverride: override?.favorite ?? locallyKnown?.favoriteOverride,
                    bookmarkOverride: override?.bookmark ?? locallyKnown?.bookmarkOverride,
                    comments: [],
                    attachments: e.attachments
                        ?.filter((a: any) => a != null)
                        .map((a: any) => {
                            if (a.mid && tweetProvider) {
                                a.mid = this.getMediaUrl(a.mid, 'http://' + tweetProvider)
                            }
                            return a
                        }),
                })
            }

            if (newComments.length > 0) {
                tweet.comments = [...(tweet.comments ?? []), ...newComments]
                this.cacheComments(tweet)

                // Load authors asynchronously — same helper as loadComments
                this._decorateCommentAuthors(tweet, rawComments, tweetProvider)
            }

            return rawComments.length >= pageSize
        },

        /**
         * Constructs the full media URL from a media ID and base URL
         * @param mid The media ID
         * @param baseUrl The base URL for the media server
         * @returns The complete media URL
         */
        getMediaUrl(mid: string | undefined, baseUrl: string): string {
            if (!mid) {
                return import.meta.env.VITE_APP_LOGO
            }
            return mid.length > 27 ? baseUrl + "/ipfs/" + mid : baseUrl + "/mm/" + mid
        },

        /**
         * Normalize user avatar to a concrete URL on the given base URL.
         * - If avatar is already a full URL, keep path and only swap host.
         * - If avatar is a raw mimei hash/id, build URL via getMediaUrl.
         */
        normalizeAvatarUrl(avatar: string | undefined, baseUrl: string): string {
            if (!avatar) return import.meta.env.VITE_APP_LOGO
            if (/^https?:\/\//i.test(avatar)) {
                // Only swap host for node-scoped media URLs.
                // Keep static/default avatar URLs (e.g. app CDN/logo) unchanged.
                if (/^https?:\/\/[^/]+\/(?:ipfs|mm)\//i.test(avatar)) {
                    return avatar.replace(/^https?:\/\/[^/]+/i, baseUrl)
                }
                return avatar
            }
            if (avatar.startsWith('/')) {
                return `${baseUrl}${avatar}`
            }
            return this.getMediaUrl(avatar, baseUrl)
        },

        /**
         * Authenticates a user with username and password. Also assign the hostIP
         * to login user.
         * @param username The username to login with
         * @param password The password for authentication
         * @returns The user object if login successful
         */
        async login(username: string, password: string) {
            const maxRetries = 2;
            let lastError: any = null;

            console.log(`[login] Starting login for username: ${username}`);

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    console.log(`[login] Attempt ${attempt + 1}/${maxRetries + 1}`);
                    
                    // given username, get UserId
                    console.log(`[login] Calling get_userid for username: ${username}`);
                    let userId = await this.lapi.client.RunMApp("get_userid", {
                        aid: this.appId, ver: "last", username: username
                    })
                    console.log(`[login] Got userId: ${userId}`)
                    if (!userId) {
                        console.error(`[login] getUserId returned null for username: ${username}`)
                        throw new Error(i18n.global.t('errors.userNotFound'))
                    }
                    
                    console.log(`[login] Calling getUser for userId: ${userId} with forceRefresh=true`);
                    // Bypass local caches and read Leither's announced routes again.
                    // This cannot force Leither to update stale announcements.
                    if (attempt > 0) {
                        this._invalidateUserProviderCache(userId)
                    }
                    let user = await this.getUser(userId, true)
                    console.log(`[login] getUser returned:`, user ? `user with providerIp: ${user.providerIp}` : 'null')
                    if (!user) {
                        // Retry on user fetch failure (could be network issue)
                        if (attempt < maxRetries) {
                            console.warn(`Login attempt ${attempt + 1} failed: Could not fetch user data. Retrying...`)
                            lastError = new Error("Could not fetch user data")
                            await this.delay(1000 * (attempt + 1)) // Exponential backoff: 1s, 2s
                            continue
                        }
                        console.error("Login failed: Could not fetch user data", userId)
                        throw new Error(i18n.global.t('errors.userDataFailed'))
                    }
                    
                    // Both login forms carry the password. Resolve the account's root
                    // before either call, even if the account was read from a replica.
                    const loginIp = await this.resolveWritableHostIp(user)
                    const loginClient = createPooledClient(loginIp, this.lapi.connectionPool)
                    let usersid: string | undefined
                    let sessionsSupported = false
                    try {
                        sessionsSupported = (await this.storageCapabilities(loginIp)).userSessions
                        if (sessionsSupported) {
                            const reply = await leitherLogin(loginClient, username, password)
                            if (reply) {
                                rememberSession(userId, loginIp, reply.Sid)
                                usersid = reply.Sid
                            }
                        }
                    } catch (error) {
                        console.warn('[login] Could not check session support on the account root', error)
                    }
                    console.log(`[login] Calling login API for user: ${username} at ${loginIp}`);
                    // Login can be slower than routine RPC; allow 30s (default RPC is 15s).
                    const originalTimeout = loginClient.timeout
                    loginClient.timeout = 30000
                    const loginParams: Record<string, any> = {
                        aid: this.appId,
                        ver: "last",
                        version: "v2",  // Request v2 format response
                        username: username,
                        password: password,
                    }
                    if (usersid) loginParams.usersid = usersid
                    let ret
                    try {
                        ret = await loginClient.RunMApp("login", loginParams)
                        if (usersid && isSessionInvalid(ret)) {
                            // The node dropped the session between sign-in and login;
                            // one re-signed-in attempt, as with every other write.
                            discardSession(userId, loginIp)
                            const renewed = await leitherLogin(loginClient, username, password)
                            if (renewed) {
                                rememberSession(userId, loginIp, renewed.Sid)
                                loginParams.usersid = renewed.Sid
                                ret = await loginClient.RunMApp("login", loginParams)
                            }
                        }
                        if (sessionsSupported && !usersid && (ret?.success === true || ret?.status === 'success')) {
                            // An account created before sessions keeps its password in
                            // the account and has no guest in Leither. The password was
                            // just verified, so register that guest on the root and log
                            // in once more with its session: the root binds the account
                            // to it (bindAccount). As on Android, a failure leaves this
                            // login as it is, and its writes go out without a session.
                            try {
                                // Fails when Leither already knows the name; the sign-in
                                // settles whether the password matches.
                                await leitherRegister(loginClient, username, password)
                                const guest = await leitherLogin(loginClient, username, password)
                                if (guest) {
                                    const bound = await loginClient.RunMApp("login", { ...loginParams, usersid: guest.Sid })
                                    if (bound?.success === true || bound?.status === 'success') {
                                        rememberSession(userId, loginIp, guest.Sid)
                                    } else {
                                        console.warn('[login] The root did not bind the legacy account', bound)
                                    }
                                }
                            } catch (error) {
                                console.warn('[login] Could not bind the legacy account on its root', error)
                            }
                        }
                    } finally {
                        // Restore original timeout
                        loginClient.timeout = originalTimeout
                    }
                    console.log(`[login] Login API returned:`, ret);
                    if (!ret) {
                        // Retry on authentication failure (could be network issue)
                        if (attempt < maxRetries) {
                            console.warn(`Login attempt ${attempt + 1} failed: Authentication failed. Retrying...`)
                            lastError = new Error("Authentication failed")
                            await this.delay(1000 * (attempt + 1)) // Exponential backoff: 1s, 2s
                            continue
                        }
                        console.error("Login failed: Authentication failed", userId)
                        throw new Error(i18n.global.t('errors.authenticationFailed'))
                    }
                    
                    // Handle v2 format: check success field first, then status field for backward compatibility
                    let loginSuccess = false
                    let failureReason = ""
                    
                    if (ret["success"] !== undefined) {
                        // v2 format response
                        loginSuccess = ret["success"] === true
                        if (!loginSuccess) {
                            failureReason = ret["message"] || "Login failed"
                        }
                    } else if (ret["status"] !== undefined) {
                        // Legacy format response
                        loginSuccess = ret["status"] === 'success'
                        if (!loginSuccess) {
                            failureReason = ret["reason"] || "Login failed"
                        }
                    } else {
                        // Invalid response format
                        console.error("Invalid login response format", ret)
                        failureReason = "Invalid server response"
                    }
                    
                    if (loginSuccess) {
                        console.log(`[login] Login successful for ${username}`);
                        // Use authentication provider IP for login - writable host will be fetched lazily when needed
                        console.log(`[login] Using authentication provider IP: ${user.providerIp}`)

                        if (!user.providerIp) {
                            console.error("Login failed: No provider IP available for user", user)
                            throw new Error(i18n.global.t('errors.noServer'))
                        }

                        // Store user data and create client with auth provider IP
                        setStoredLoginUser(user)
                        // Keep the guest credential for this tab: later writes
                        // re-open Leither sessions with it on the user's root.
                        // Only when this login opened one, as at registration and
                        // on Android: when the root's Leither refuses the guest
                        // (1102), every write would retry that sign-in and fail.
                        if (cachedSession(userId, loginIp)) storeCredential(userId, username, password)
                        user.client = createPooledClient(user.providerIp, this.lapi.connectionPool)
                        this._user = user
                        this.addFollowing(userId)

                        // Resolve the writable host in the background and fix the avatar URL.
                        // The avatar CID was uploaded to the writable host; the providerIp used
                        // during _fetchUser may be a different replica that hasn't replicated it.
                        // When this resolves, _mergeUserIntoCachedRefs triggers the AppHeader
                        // watcher which resets isAccountAvatarBroken and retries the image load.
                        this.resolveWritableHostIp(user).then(writableIp => {
                            if (!writableIp || this._user?.mid !== user.mid) return
                            const current = this._user?.avatar
                            if (!current) return
                            const fixed = this.normalizeAvatarUrl(current, `http://${writableIp}`)
                            if (fixed !== current) this._mergeUserIntoCachedRefs(user.mid, { avatar: fixed })
                        }).catch(() => {})

                        console.log(`[login] Login flow completed successfully for ${username}`);
                        useAlertStore().success(i18n.global.t("auth.loginSuccessful"))
                        return user
                    } else {
                        // Don't retry on authentication errors with reason (likely invalid credentials)
                        console.error("Login failed:", failureReason)
                        throw new Error(failureReason || i18n.global.t('auth.loginFailed'))
                    }
                } catch (error) {
                    lastError = error
                    // Retry on network errors
                    if (attempt < maxRetries) {
                        console.warn(`Login attempt ${attempt + 1} failed due to network error. Retrying...`, error)
                        await this.delay(1000 * (attempt + 1)) // Exponential backoff: 1s, 2s
                        continue
                    }
                    console.error("Login error:", error)
                    // Re-throw to let UserLogin.vue handle the error display
                    throw error
                }
            }

            // If we exhausted all retries
            if (lastError) {
                console.error("Login failed after all retries:", lastError)
                throw new Error(i18n.global.t('errors.loginRetriesFailed'))
            }
        },

        /**
         * Helper function to add delay between retry attempts
         * @param ms Milliseconds to delay
         */
        delay(ms: number): Promise<void> {
            return new Promise(resolve => setTimeout(resolve, ms))
        },
        /**
         * Logs out the current user and clears session storage
         */
        logout() {
            sessionStorage.clear()
            clearStoredLoginUser()
            this._user = null
            this._followings = []
            this.loginFollowingIds = []
            this.tweets = []
            this.tweetIndex.clear()
            this.interactionOverrides.clear()
            this.feedTweetIds.clear()
            this.feedPendingCandidateIds.clear()
            this._deletedTweetIds.clear()
            this.originalTweets = []
            this.originalTweetIndex.clear()
            this.users.clear()
            this.lapi.connectionPool?.clearAll()
        },
        /**
         * Gets the list of followers for a specific user
         * @param userId The user ID to get followers for
         * @returns Array of follower user IDs
         */
        async getFollowers(userId: MimeiId) {
            return await this._loadSortedUserList(userId, "get_followers_sorted")
        },
        /**
         * Gets the list of users that a specific user is following
         * @param userId The user ID to get followings for
         * @returns Array of following user IDs
         */
        async getFollowings(userId: MimeiId) {
            return await this._loadSortedUserList(userId, "get_followings_sorted")
        },

        /**
         * Loads the signed-in user's followings into `loginFollowingIds`. Screens call it
         * when they open, as they each used to fetch their own copy; concurrent calls for
         * the same user share one request.
         */
        async loadLoginFollowings(): Promise<void> {
            const mid = this.loginUser?.mid
            if (!mid) {
                this.loginFollowingIds = []
                return
            }
            if (loginFollowingsLoad?.mid !== mid) {
                const promise = this.getFollowings(mid)
                    .then(ids => {
                        if (this.loginUser?.mid === mid) this.loginFollowingIds = ids
                    })
                    .finally(() => {
                        if (loginFollowingsLoad?.promise === promise) loginFollowingsLoad = null
                    })
                loginFollowingsLoad = { mid, promise }
            }
            await loginFollowingsLoad.promise
        },

        /**
         * Follows or unfollows [followingId] for the signed-in user. The one follow action
         * behind every Follow button: the button flips at once, then takes the server's
         * answer; a failed write rolls it back and names the user in a lasting alert.
         */
        async toggleFollowing(followingId: MimeiId): Promise<void> {
            const loginUser = this.loginUser
            if (!loginUser) {
                throw new Error(i18n.global.t('errors.loginToFollow'))
            }
            if (this.pendingFollowIds.has(followingId)) return

            const wanted = !this.loginFollowingIds.includes(followingId)
            this.pendingFollowIds.add(followingId)
            this._setLoginFollowing(followingId, wanted)

            try {
                const writableIp = await this.resolveWritableHostIp(loginUser)
                const homeClient = createPooledClient(writableIp, this.lapi.connectionPool)
                homeClient.timeout = TOGGLE_MUTATION_TIMEOUT_MS
                const targetRoot = this.getCachedUserForDisplay(followingId)?.hostIds?.[0]
                const ret = await this.runWrite(homeClient, writableIp, "toggle_following", {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    followingid: followingId,
                    ...(targetRoot ? { followingid_hostid: targetRoot } : {}),
                    userid: loginUser.mid,
                    isfollowing: rpcBool(wanted),
                })

                const isFollowing = parseToggleFollowedV2Result(ret)
                this.adoptWriteRouteForReads(loginUser, writableIp)
                this._setLoginFollowing(followingId, isFollowing)

                const targetUser = this.users.get(followingId)

                const followDelta = isFollowing ? 1 : -1
                if (this.loginUser) {
                    this.loginUser.followingCount = Math.max(0, (this.loginUser.followingCount ?? 0) + followDelta)
                    this.users.set(this.loginUser.mid, this.loginUser)
                }
                if (targetUser) {
                    targetUser.followersCount = Math.max(0, (targetUser.followersCount ?? 0) + followDelta)
                    setStoredUser(followingId, targetUser)
                }

                setStoredLoginUser(this.loginUser)
            } catch (error) {
                this._setLoginFollowing(followingId, !wanted)
                console.error('[toggleFollowing] failed:', error, { followingId })
                const target = this.getCachedUserForDisplay(followingId)
                const name = target?.name || target?.username || followingId
                useAlertStore().error(
                    i18n.global.t(wanted ? 'profile.followFailed' : 'profile.unfollowFailed', { name }),
                    { persistent: true },
                )
            } finally {
                this.pendingFollowIds.delete(followingId)
            }
        },

        _setLoginFollowing(userId: MimeiId, following: boolean) {
            const has = this.loginFollowingIds.includes(userId)
            if (following && !has) {
                this.loginFollowingIds = [...this.loginFollowingIds, userId]
            } else if (!following && has) {
                this.loginFollowingIds = this.loginFollowingIds.filter(id => id !== userId)
            }
        },

        /**
         * Deletes a tweet from the system
         * @param tweetId The ID of the tweet to delete
         * @param authorId The ID of the tweet author
         */
        async deleteTweet(tweetId: MimeiId, authorId: MimeiId) {
            const loginUser = this.loginUser
            if (!loginUser || (loginUser.username !== 'admin' && loginUser.mid !== authorId)) {
                throw new Error(i18n.global.t('errors.deleteUnauthorized'))
            }
            const delegated = loginUser.mid !== authorId
            const entry = delegated ? "admin_mutate_tweet" : "delete_tweet"

            console.log('[deleteTweet] Starting delete', {
                tweetId,
                authorId,
                callerId: loginUser.mid,
            })

            const tweetIndex = this.tweets.findIndex(e => e.mid === tweetId)
            const removedTweet = tweetIndex >= 0
                ? this.tweets[tweetIndex]
                : this.tweetIndex.get(tweetId)
            const wasFeedTweet = this.feedTweetIds.has(tweetId)
            const wasPendingCandidate = this.feedPendingCandidateIds.has(tweetId)
            this._deletedTweetIds.add(tweetId)
            this.tweetIndex.delete(tweetId)
            this.feedTweetIds.delete(tweetId)
            this.feedPendingCandidateIds.delete(tweetId)
            if (tweetIndex >= 0) {
                this.tweets.splice(tweetIndex, 1)
                console.log('[deleteTweet] Removed tweet from local cache', {
                    tweetId,
                    tweetIndex,
                    cachedTweets: this.tweets.length,
                })
            } else {
                console.log('[deleteTweet] Tweet was not in local cache before server delete', { tweetId })
            }

            try {
                const writableIp = await this.resolveWritableHostIp(loginUser)
                const deleteClient = createPooledClient(writableIp, this.lapi.connectionPool)
                const originalTimeout = deleteClient.timeout
                deleteClient.timeout = DELETE_MUTATION_TIMEOUT_MS

                const payload: Record<string, any> = {
                    aid: this.appId,
                    ver: "last",
                    version: "v3",
                    appuserid: loginUser.mid,
                    userid: loginUser.mid,
                    tweetid: tweetId,
                    authorid: authorId,
                }
                if (delegated) payload.action = 'delete'

                console.log('[deleteTweet] Calling', entry, { ...payload, writableIp })
                // A tweet the server no longer holds is already in the state the
                // caller asked for, so "Tweet not found" counts as a successful
                // delete and the local copy still has to go.
                const isTweetNotFound = (message: unknown) =>
                    typeof message === "string" && /tweet not found/i.test(message)

                let alreadyGone = false
                let response: any
                try {
                    response = await this.runWrite(deleteClient, writableIp, entry, payload)
                } catch (callError) {
                    if (!isTweetNotFound((callError as any)?.message)) throw callError
                    alreadyGone = true
                } finally {
                    deleteClient.timeout = originalTimeout
                }
                console.log('[deleteTweet] Response', { entry, tweetId, response, alreadyGone })
                for (let depth = 0; depth < 3 && !alreadyGone && response && typeof response === "object"; depth++) {
                    if (response.success === false) {
                        if (isTweetNotFound(response.message)) {
                            alreadyGone = true
                            break
                        }
                        throw new Error(typeof response.message === "string" ? response.message : i18n.global.t('tweet.failedDeleteTweet'))
                    }
                    if (response.success === true && "data" in response && response.data !== undefined) {
                        response = response.data
                        continue
                    }
                    break
                }
                const deletedTweetId = alreadyGone ? tweetId : response?.tweetid
                if (typeof deletedTweetId !== "string" || !deletedTweetId) {
                    throw new Error("Delete tweet failed: server returned success but no tweetid")
                }
                this.adoptWriteRouteForReads(loginUser, writableIp)
                try {
                    this.evictDeletedTweetFromCaches(tweetId)
                } catch (cacheError) {
                    // The server deletion is already authoritative. Never report
                    // it as failed (or restore the deleted row) because browser
                    // storage cleanup encountered an unrelated quota/access error.
                    console.error('[deleteTweet] Server delete succeeded but full cache eviction failed', {
                        tweetId,
                        cacheError,
                    })
                    this._deletedTweetIds.add(tweetId)
                    this.tweetIndex.delete(tweetId)
                    this.originalTweetIndex.delete(tweetId)
                    try {
                        sessionStorage.removeItem(tweetId)
                        localStorage.removeItem(tweetId)
                    } catch (fallbackError) {
                        console.error('[deleteTweet] Basic persisted-cache cleanup also failed', {
                            tweetId,
                            fallbackError,
                        })
                    }
                }
                // Deleting a retweet/quote must unlink it from the original's retweet list,
                // otherwise the original keeps counting a retweet that no longer exists.
                // removedTweet was captured before the local cache was cleared above.
                const originalTweetId = removedTweet?.originalTweetId
                const originalAuthorId = removedTweet?.originalAuthorId
                if (response?.peerUpdateDeferred !== true && originalTweetId && !delegated) {
                    try {
                        const original = await this.getTweet(originalTweetId, originalAuthorId)
                        if (original) {
                            await this.updateRetweetCount(original, tweetId, -1)
                        } else {
                            console.warn('[deleteTweet] Original tweet unavailable — retweetCount not decremented', {
                                tweetId,
                                originalTweetId,
                            })
                        }
                    } catch (retweetCountError) {
                        // The delete itself is already authoritative — never fail it because
                        // the count update could not be applied.
                        console.error('[deleteTweet] Failed to decrement original retweetCount', {
                            tweetId,
                            originalTweetId,
                            retweetCountError,
                        })
                    }
                }

                console.log('[deleteTweet] Delete completed', { tweetId, deletedTweetId })
                return deletedTweetId
            } catch (error) {
                console.error('[deleteTweet] Delete failed', { tweetId, authorId, error })
                this._deletedTweetIds.delete(tweetId)
                if (removedTweet) {
                    if (tweetIndex >= 0) {
                        const restoreIndex = Math.min(tweetIndex, this.tweets.length)
                        this.tweets.splice(restoreIndex, 0, removedTweet)
                    }
                    this.tweetIndex.set(tweetId, removedTweet)
                }
                if (wasFeedTweet) this.feedTweetIds.add(tweetId)
                if (wasPendingCandidate) this.feedPendingCandidateIds.add(tweetId)
                throw error
            }
        },

        /**
         * Purges the deleted tweet from Web caches. Quotes and retweets remain
         * available under their own IDs.
         */
        evictDeletedTweetFromCaches(tweetId: MimeiId) {
            this._deletedTweetIds.add(tweetId)

            const removedIds = new Set<MimeiId>([tweetId])
            const collectRemoved = (ids: Set<MimeiId>) => {
                for (const id of ids) removedIds.add(id)
            }

            const main = withoutDeletedTweet(this.tweets, tweetId)
            this.tweets = main.tweets
            collectRemoved(main.removedIds)

            for (const id of removedIds) {
                this.tweetIndex.delete(id)
                this.feedTweetIds.delete(id)
                this.feedPendingCandidateIds.delete(id)
                this.interactionOverrides.delete(id)
                this.optimisticSavedListStates.delete(id)
            }
            for (const tweet of this.tweets) this.tweetIndex.set(tweet.mid, tweet)

            const originals = withoutDeletedTweet(this.originalTweets, tweetId)
            this.originalTweets = originals.tweets
            collectRemoved(originals.removedIds)
            this.originalTweetIndex.clear()
            for (const tweet of this.originalTweets) {
                this.originalTweetIndex.set(tweet.mid, tweet)
            }

            for (const [key, tweets] of Object.entries(this.savedListTweets)) {
                const sanitized = withoutDeletedTweet(tweets, tweetId)
                this.savedListTweets[key] = sanitized.tweets
                collectRemoved(sanitized.removedIds)
                setLocalCache(key, sanitized.tweets.map(tweetForSessionStorage))
            }

            // Rewrite every persisted tweet-list cache, including profiles that
            // are not currently loaded in memory.
            const listPrefixes = ['feed_tweets_', 'tweets_', 'pinned_', 'saved_tweets_']
            const localKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
                .filter((key): key is string => !!key && listPrefixes.some(prefix => key.startsWith(prefix)))
            for (const key of localKeys) {
                const cached = getLocalCache<Tweet[]>(key)
                if (!cached) continue
                const sanitized = withoutDeletedTweet(cached, tweetId)
                collectRemoved(sanitized.removedIds)
                setLocalCache(key, sanitized.tweets.map(tweetForSessionStorage))
            }

            // Interaction updates can also leave a plain tweet snapshot under
            // its MID in localStorage. Sanitize those separately from expiring
            // list caches so a deleted tweet cannot be restored from either form.
            const localSnapshotKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
                .filter((key): key is string => !!key)
            for (const key of localSnapshotKeys) {
                const raw = localStorage.getItem(key)
                if (!raw) continue
                try {
                    const cached = JSON.parse(raw)
                    if (!cached || cached.mid !== key) continue
                    const sanitized = withoutDeletedTweet([cached as Tweet], tweetId)
                    collectRemoved(sanitized.removedIds)
                    if (sanitized.tweets.length === 0) localStorage.removeItem(key)
                    else localStorage.setItem(key, JSON.stringify(tweetForSessionStorage(sanitized.tweets[0])))
                } catch {
                    // Not a JSON tweet snapshot.
                }
            }

            // Individual tweet snapshots use their MID as the session key.
            const sessionKeys = Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.key(index))
                .filter((key): key is string => !!key)
            for (const key of sessionKeys) {
                const raw = sessionStorage.getItem(key)
                if (!raw) continue
                try {
                    const cached = JSON.parse(raw)
                    if (!cached || cached.mid !== key) continue
                    const sanitized = withoutDeletedTweet([cached as Tweet], tweetId)
                    collectRemoved(sanitized.removedIds)
                    if (sanitized.tweets.length === 0) sessionStorage.removeItem(key)
                    else sessionStorage.setItem(key, JSON.stringify(tweetForSessionStorage(sanitized.tweets[0])))
                } catch {
                    // Not a JSON tweet snapshot.
                }
            }

            for (const id of removedIds) {
                this.tweetIndex.delete(id)
                this.originalTweetIndex.delete(id)
                this.feedTweetIds.delete(id)
                this.feedPendingCandidateIds.delete(id)
                this.interactionOverrides.delete(id)
                this.optimisticSavedListStates.delete(id)
                sessionStorage.removeItem(id)
                localStorage.removeItem(id)
            }

            // Keep the current user's saved-list metadata consistent with the
            // cached lists. This also covers unusable pure-retweet wrappers that
            // were discovered while scanning persisted caches above.
            const loginUser = this.loginUser
            if (loginUser) {
                const favoriteIds = loginUser.favoriteTweets ?? []
                const bookmarkedIds = loginUser.bookmarkedTweets ?? []
                const removedFavoriteCount = favoriteIds.filter(id => removedIds.has(id)).length
                const removedBookmarkCount = bookmarkedIds.filter(id => removedIds.has(id)).length
                loginUser.favoriteTweets = favoriteIds.filter(id => !removedIds.has(id))
                loginUser.bookmarkedTweets = bookmarkedIds.filter(id => !removedIds.has(id))
                if (removedFavoriteCount > 0) {
                    loginUser.favoritesCount = Math.max(0, (loginUser.favoritesCount ?? 0) - removedFavoriteCount)
                }
                if (removedBookmarkCount > 0) {
                    loginUser.bookmarksCount = Math.max(0, (loginUser.bookmarksCount ?? 0) - removedBookmarkCount)
                }
                setStoredLoginUser(loginUser)
            }

            const purgeSessionObject = (key: string) => {
                const raw = sessionStorage.getItem(key)
                if (!raw) return
                try {
                    const cached = JSON.parse(raw)
                    const tweet = key === 'mediaViewerData' ? cached?.tweet : cached
                    if (!tweet?.mid) return
                    const sanitized = withoutDeletedTweet([tweet as Tweet], tweetId)
                    if (sanitized.tweets.length === 0) {
                        sessionStorage.removeItem(key)
                    } else if (key === 'mediaViewerData') {
                        sessionStorage.setItem(key, JSON.stringify({ ...cached, tweet: sanitized.tweets[0] }))
                    } else {
                        sessionStorage.setItem(key, JSON.stringify(sanitized.tweets[0]))
                    }
                } catch {
                    sessionStorage.removeItem(key)
                }
            }
            purgeSessionObject('tweetDetail')
            purgeSessionObject('mediaViewerData')
        },

        /**
         * Deletes a comment from a tweet
         * Can be called by either the comment author or the parent tweet author
         * Uses the parent tweet author's client since comments are stored on the same node as the tweet
         * @param commentId The ID of the comment to delete
         * @param commentAuthorId The ID of the comment author
         * @param parentTweetId The ID of the parent tweet
         * @param parentAuthorId The ID of the parent tweet author
         */
        async deleteComment(commentId: MimeiId, commentAuthorId: MimeiId, parentTweetId: MimeiId, parentAuthorId: MimeiId) {
            // Verify authorization: can be called by comment author or parent tweet author
            if (!this.loginUser || (this.loginUser.username !== 'admin' && this.loginUser.mid !== commentAuthorId && this.loginUser.mid !== parentAuthorId)) {
                throw new Error(i18n.global.t('errors.commentDeleteUnauthorized'))
            }

            // Get parent tweet author (comments are stored on the same node as the tweet).
            // Use loginUser directly when they are the parent tweet author, same as deleteTweet,
            // instead of re-fetching via getUser which races provider IPs and can spuriously
            // report "User not found" / enter cooldown for the caller's own account.
            const parentAuthor = parentAuthorId === this.loginUser.mid
                ? this.loginUser
                : await this.getUser(parentAuthorId)
            if (!parentAuthor) {
                throw new Error("Failed to get parent tweet author for deleting comment")
            }

            if (!parentAuthor.hostIds || !parentAuthor.hostIds[0]) {
                throw new Error("Parent tweet author's hostIds[0] is missing")
            }

            // Resolve a fresh writable IP rather than reusing parentAuthor.client, which may
            // be pinned to a stale/unhealthy IP from a previous race.
            const writableIp = await this.resolveWritableHostIp(parentAuthor)
            // As with add_comment: a backend with commentDelegation takes the
            // request on the deleter's own root, signed by their session, and
            // asks the parent author's node to perform the deletion. The window
            // is wider because the request now makes two hops.
            let deleteIp = writableIp
            let deleteClient = createPooledClient(deleteIp, this.lapi.connectionPool)
            try {
                const capabilities = await this.storageCapabilities(writableIp)
                if (capabilities.commentDelegation) {
                    deleteIp = await this.resolveWritableHostIp(this.loginUser)
                    deleteClient = createPooledClient(deleteIp, this.lapi.connectionPool)
                }
            } catch (error) {
                console.warn('[deleteComment] commentDelegation probe failed; using the old form', error)
            }
            const originalTimeout = deleteClient.timeout
            deleteClient.timeout = DELETE_MUTATION_TIMEOUT_MS

            // Call delete_comment API with proper parameters matching server expectations
            let reply: any
            try {
                reply = await this.runWrite(deleteClient, deleteIp, "delete_comment", {
                    aid: this.appId,
                    ver: "last",
                    appuserid: this.loginUser.mid,  // User requesting deletion (comment author or parent tweet author)
                    tweetid: parentTweetId,         // ID of tweet containing the comment
                    commentid: commentId,            // ID of comment to delete
                    hostid: parentAuthor.hostIds[0]      // Node ID where the tweet is hosted
                })
            } finally {
                deleteClient.timeout = originalTimeout
            }
            // The backend reports a refused or failed deletion as a
            // {success: false, message} reply rather than an RPC error.
            if (!reply?.success) {
                throw new Error(reply?.message || i18n.global.t('tweet.failedDeleteTweet'))
            }
            this.adoptWriteRouteForReads(parentAuthor, writableIp)

            // After successful deletion, remove comment from local cache
            // Helper function to remove comment from a tweet object
            const removeCommentFromTweet = (tweet: Tweet) => {
                if (tweet && tweet.comments) {
                    const commentIndex = tweet.comments.findIndex(c => c.mid === commentId)
                    if (commentIndex !== -1) {
                        // Use Vue reactivity - replace array to trigger update
                        tweet.comments = tweet.comments.filter(c => c.mid !== commentId)
                        // Update comment count if it exists
                        if (tweet.commentCount !== undefined) {
                            tweet.commentCount = Math.max(0, (tweet.commentCount || 0) - 1)
                        }
                        return true
                    }
                }
                return false
            }

            // The saved comment list paints first on the next visit; drop the
            // deleted comment from it too.
            const cachedComments = getLocalCache<any[]>(commentsCacheKey(parentTweetId))
            if (cachedComments) {
                setLocalCache(commentsCacheKey(parentTweetId), cachedComments.filter(c => c?.mid !== commentId))
            }

            // Remove from tweets array
            const parentTweet = this.tweetIndex.get(parentTweetId)
            if (parentTweet) {
                removeCommentFromTweet(parentTweet)
            }

            // Also check originalTweets array in case it's displayed as a retweet
            const originalTweet = this.originalTweetIndex.get(parentTweetId)
            if (originalTweet) {
                removeCommentFromTweet(originalTweet)
            }
        },
        
        /**
         * Open a temp file on target host
         * @returns file's sid
         */
        async openTempFile() {
            const loginUser = this.loginUser
            if (!loginUser) throw new Error(i18n.global.t('errors.notLoggedIn'))
            const writableIp = await this.resolveWritableHostIp(loginUser)
            const client = createPooledClient(writableIp, this.lapi.connectionPool)
            const fsid = await client.RunMApp("open_temp_file", {
                aid: this.appId, ver: "last"
            })
            console.log("Open temp file", fsid, loginUser)
            return fsid
        },

        async commentParentAuthorId(parentId: MimeiId, servingNode?: string): Promise<MimeiId> {
            const cachedParent = this.getCachedTweetForDisplay(parentId)
            if (cachedParent?.authorId) return cachedParent.authorId
            if (!servingNode) throw new Error(i18n.global.t('errors.parentNotFound'))

            const client = createPooledClient(servingNode, this.lapi.connectionPool)
            const response = await client.RunMApp('get_tweet', {
                aid: this.lapi.appId, ver: 'last', tweetid: parentId,
                appuserid: this.loginUser?.mid ?? GUEST_ID,
            })
            const parent = Array.isArray(response) ? response[0] : response
            if (!parent || parent.mid !== parentId || !parent.authorId) {
                throw new Error(i18n.global.t('errors.parentNotFound'))
            }
            return parent.authorId
        },

        async retweetTweet(tweet: Tweet, knownParentId?: MimeiId, knownParentAuthorId?: MimeiId) {
            const user = this.loginUser
            if (!user) throw new Error(i18n.global.t('errors.notLoggedIn'))

            const parentId = knownParentId ?? tweet.savedParentTweet?.mid
                ?? (tweet.originalTweetId ? undefined : tweet.parentTweetId)
            const isComment = !!parentId
            if (parentId === tweet.mid || (!isComment && (knownParentAuthorId || tweet.interactionHostAuthor))) {
                throw new Error(i18n.global.t('errors.parentNotFound'))
            }
            const originalAuthorId = parentId
                ? knownParentAuthorId ?? tweet.savedParentTweet?.authorId ?? tweet.interactionHostAuthor?.mid
                    ?? await this.commentParentAuthorId(parentId, tweet.provider)
                : tweet.authorId
            const original = parentId ? this.getCachedTweetForDisplay(parentId) ?? undefined : tweet
            return this.uploadTweet({
                authorId: user.mid,
                timestamp: Date.now(),
                originalTweetId: parentId ?? tweet.mid,
                originalAuthorId,
                ...(isComment ? {
                    quotedCommentId: tweet.mid,
                    title: tweet.title,
                    content: tweet.content,
                    attachments: tweet.attachments?.map(({ mid, type, size, fileName, timestamp, aspectRatio, previewMid }) => ({
                        mid: attachmentReferenceId(mid), type, size, fileName, timestamp, aspectRatio, previewMid,
                    })),
                } : {}),
            }, undefined, original)
        },

        /**
         * Uploads a tweet or comment to the system
         * @param tweet a Tweet object to be uploaded
         * @param tweetId if none, a new tweet is created, otherwise a comment added to the tweetId
         * @returns a mid of the uploaded object
         */
        async uploadTweet(tweet: any, tweetId?: MimeiId, original?: Tweet) {
            if (!this.loginUser) throw new Error(i18n.global.t('errors.notLoggedIn'))

            // A submission's id names the object deterministically on the node,
            // so a retry after a lost response resolves the same tweet instead
            // of creating a duplicate. Compositions carry one (clientRequestId);
            // a caller that has none gets a fresh id, which only names that
            // single call.
            const requestid = typeof tweet.clientRequestId === 'string' && tweet.clientRequestId
                ? tweet.clientRequestId
                : crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`

            // Leither may be busy after video processing; allow 5 minutes per write.
            const effectiveTimeout = 5 * 60 * 1000

            let ret: any
            try {
                const timeoutPromise = new Promise((_, reject) => {
                    setTimeout(() => reject(new Error(
                        `Tweet upload timeout after ${effectiveTimeout / 60000} minutes. This may be due to extensive video processing on the backend.`
                    )), effectiveTimeout)
                })

                const uploadPromise = (async () => {
                    if (tweetId) {
                        const parentTweet = await this.getTweet(tweetId)
                        if (!parentTweet) throw new Error(i18n.global.t('errors.parentNotFound'))
                        const parentAuthor = parentTweet.author ?? await this.getUser(parentTweet.authorId)
                        if (!parentAuthor) throw new Error(i18n.global.t('errors.parentAuthorNotFound'))
                        const parentAuthorHostId = parentAuthor.hostIds?.[0]
                        if (!parentAuthorHostId) {
                            throw new Error('Parent tweet author has no hostIds[0]')
                        }
                        const parentWritableIp = await this.resolveWritableHostIp(parentAuthor)
                        // A backend with commentDelegation takes add_comment on the
                        // signed-in user's own root, signed by their session; that
                        // node asks the parent author's node to perform the write, so
                        // a guest never needs a session anywhere but their own node.
                        // The parent author's node decides — it is the node that must
                        // accept the write. An older backend still takes the request
                        // on the parent author's node, in the old form.
                        let commentClient = createPooledClient(parentWritableIp, this.lapi.connectionPool)
                        let commentIp = parentWritableIp
                        try {
                            const capabilities = await this.storageCapabilities(parentWritableIp)
                            if (capabilities.commentDelegation) {
                                commentIp = await this.resolveWritableHostIp(this.loginUser!)
                                commentClient = createPooledClient(commentIp, this.lapi.connectionPool)
                            }
                        } catch (error) {
                            console.warn('[uploadTweet] commentDelegation probe failed; using the old form', error)
                        }
                        // Attach the parent on a copy, never on the caller's object:
                        // the editor reuses the same payload to publish the standalone
                        // quote tweet, which sets its own references explicitly.
                        const commentPayload = { ...tweet, parentTweetId: tweetId }
                        const parentOriginalTimeout = commentClient.timeout
                        commentClient.timeout = effectiveTimeout
                        try {
                            const added = await this.runWrite(commentClient, commentIp, 'add_comment', {
                                aid: this.appId, ver: 'last', version: 'v2',
                                tweetid: tweetId,
                                comment: JSON.stringify(commentPayload),
                                tweetauthorid: parentAuthor.mid,
                                hostid: parentAuthorHostId,
                                requestid,
                            })
                            this.adoptWriteRouteForReads(parentAuthor, parentWritableIp)
                            return added
                        } finally {
                            commentClient.timeout = parentOriginalTimeout
                        }
                    }
                    const loginUser = this.loginUser!
                    const writableIp = await this.resolveWritableHostIp(loginUser)
                    const writeClient = createPooledClient(writableIp, this.lapi.connectionPool)
                    const writeOriginalTimeout = writeClient.timeout
                    writeClient.timeout = effectiveTimeout
                    try {
                        const originalHost = tweet.originalAuthorId
                            ? (original?.author?.hostIds?.[0]
                                ?? this.getCachedUserForDisplay(tweet.originalAuthorId)?.hostIds?.[0])
                            : undefined
                        const entry = tweet.quotedCommentId ? 'retweet_comment' : 'add_tweet'
                        const added = await this.runWrite(writeClient, writableIp, entry, {
                            aid: this.appId, ver: 'last',
                            tweet: JSON.stringify(tweet),
                            hostid: loginUser.hostIds?.[0],
                            ...(originalHost ? { originalauthorhostid: originalHost } : {}),
                            requestid,
                        })
                        // The tweet is stored on hostIds[0]; read it back from there
                        // rather than from an access node that has not copied it yet.
                        this.adoptWriteRouteForReads(loginUser, writableIp)
                        return added
                    } finally {
                        writeClient.timeout = writeOriginalTimeout
                    }
                })()

                ret = await Promise.race([uploadPromise, timeoutPromise])
            } catch (error) {
                console.error(`Upload ${tweetId ? 'comment' : 'tweet'} failed:`, error)
                throw error
            }
                
            // Check if the backend returned null, indicating failure
            if (ret === null || ret === undefined || !ret.success) {
                const errorMessage = ret?.message || i18n.global.t('errors.uploadUnknown')
                throw new Error(errorMessage);
            }
            if (!tweetId && this.loginUser) {
                this.loginUser.tweetCount = (this.loginUser.tweetCount ?? 0) + 1
                this.users.set(this.loginUser.mid, this.loginUser)
                setStoredUser(this.loginUser.mid, this.loginUser)
                setStoredLoginUser(this.loginUser)
            }
            const originalId = tweet.originalTweetId
            const originalCount = ret.originalRetweetCount
            if (typeof originalId === 'string' && originalId && typeof originalCount === 'number') {
                for (const cached of [original, this.tweetIndex.get(originalId), this.originalTweetIndex.get(originalId),
                    ...this.tweets.map(tweet => tweet.originalTweet)]) {
                    if (cached && cached.mid === originalId) cached.retweetCount = originalCount
                }
            }
            return ret.mid
        },
        /**
         * Resolves the user whose root node physically stores a tweet object.
         * Top-level tweets live with their author; comments and replies live
         * with their immediate parent's author. Never substitute another user
         * merely because that user's node happens to contain a readable copy.
         */
        async resolveTweetStorageAuthor(tweet: Tweet): Promise<User> {
            if (tweet.interactionHostAuthor) return tweet.interactionHostAuthor

            if (tweet.parentTweetId) {
                if (tweet.parentTweetId === tweet.mid) {
                    throw new Error(`Invalid parent reference for tweet ${tweet.mid}`)
                }
                const parent = this.tweetIndex.get(tweet.parentTweetId)
                    ?? this.originalTweetIndex.get(tweet.parentTweetId)
                    ?? await this.fetchTweet(tweet.parentTweetId, undefined)
                if (!parent) {
                    throw new Error(`Parent tweet unavailable for mutation: ${tweet.parentTweetId}`)
                }
                const parentAuthor = parent.author
                    ?? this.users.get(parent.authorId)
                    ?? await this.getUser(parent.authorId)
                if (!parentAuthor) {
                    throw new Error(`Parent author unavailable for mutation: ${parent.authorId}`)
                }
                tweet.interactionHostAuthor = parentAuthor
                return parentAuthor
            }

            const author = tweet.author
                ?? this.users.get(tweet.authorId)
                ?? await this.getUser(tweet.authorId)
            if (!author) {
                throw new Error(`Tweet author unavailable for mutation: ${tweet.authorId}`)
            }
            return author
        },
        /**
         * Registers or unregisters a retweet/quote on the original object's storage root.
         * Mirrors iOS updateRetweetCount and returns the updated original tweet
         * when the server supplies it.
         *
         * Both entries key the original's retweet list by retweetId (Hset / Hdel), so they are
         * idempotent. retweetCount is derived from that list, and delete_tweet never touches it
         * — the client is what keeps the original's count honest in both directions.
         *
         * @param direction 1 to register the retweet, -1 to remove it.
         */
        async updateRetweetCount(originalTweet: Tweet, retweetId: MimeiId, direction: 1 | -1 = 1): Promise<Tweet | null> {
            try {
                const loginUser = this.loginUser
                if (!loginUser) {
                    console.warn('[updateRetweetCount] No logged-in user')
                    return null
                }
                const storageAuthor = await this.resolveTweetStorageAuthor(originalTweet)
                let writableIp = await this.resolveWritableHostIp(storageAuthor)
                let client = createPooledClient(writableIp, this.lapi.connectionPool)
                // On a delegating backend the retweeter's own root performs the
                // request and the original author's node is only the target of
                // its delegation; the hostid names it.
                const params: Record<string, any> = {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    appuserid: loginUser.mid,
                    retweetid: retweetId,
                    tweetid: originalTweet.mid,
                    authorid: storageAuthor.mid,
                }
                try {
                    if ((await this.storageCapabilities(writableIp)).engagementDelegation) {
                        params.hostid = storageAuthor.hostIds?.[0]
                        writableIp = await this.resolveWritableHostIp(loginUser)
                        client = createPooledClient(writableIp, this.lapi.connectionPool)
                    }
                } catch (error) {
                    console.warn('[updateRetweetCount] engagementDelegation probe failed; using the old form', error)
                }
                client.timeout = TOGGLE_MUTATION_TIMEOUT_MS
                const entry = direction === 1 ? "retweet_added" : "retweet_removed"
                // Both entries key the original's retweet list by retweet id, so they are
                // safe to repeat. Try twice, a second apart, as the apps do: one dropped
                // call would leave the original counting a retweet that no longer exists.
                let tweetDict: any = null
                for (let attempt = 1; attempt <= RETWEET_COUNT_ATTEMPTS; attempt++) {
                    try {
                        tweetDict = unwrapNestedV2Map(await this.runWrite(client, writableIp, entry, { ...params }))
                    } catch (error) {
                        console.warn(`[updateRetweetCount] ${entry} attempt ${attempt}/${RETWEET_COUNT_ATTEMPTS} failed`, error)
                    }
                    if (tweetDict) break
                    if (attempt < RETWEET_COUNT_ATTEMPTS) await new Promise(resolve => setTimeout(resolve, 1000))
                }
                if (!tweetDict) {
                    console.warn('[updateRetweetCount] Server returned invalid tweet data')
                    return null
                }
                this.adoptWriteRouteForReads(storageAuthor, writableIp)
                // Use server count if available, otherwise fall back to the optimistic step
                // (the upload/delete already succeeded) — never below zero.
                const newCount = tweetDict?.retweetCount
                    ?? Math.max(0, (originalTweet.retweetCount ?? 0) + direction)
                const serverFavorites = Array.isArray(tweetDict.favorites)
                    ? tweetDict.favorites
                    : originalTweet.favorites
                const updated = {
                    ...originalTweet,
                    retweetCount: newCount,
                    favorites: serverFavorites,
                }

                // The same original can be held as a top-level tweet, an embedded
                // retweet original, or the action bar's current detail object.
                // Keep every cached reference aligned with the authoritative count.
                const cachedTweets = new Set<Tweet>([
                    originalTweet,
                    this.tweetIndex.get(originalTweet.mid),
                    this.originalTweetIndex.get(originalTweet.mid),
                    ...this.tweets
                        .filter(tweet => tweet.originalTweet?.mid === originalTweet.mid)
                        .map(tweet => tweet.originalTweet),
                ].filter((tweet): tweet is Tweet => !!tweet))
                for (const cachedTweet of cachedTweets) {
                    cachedTweet.retweetCount = newCount
                    if (serverFavorites) cachedTweet.favorites = [...serverFavorites]
                }
                try {
                    sessionStorage.setItem(originalTweet.mid, JSON.stringify(tweetForSessionStorage(updated)))
                } catch (error) {
                    console.warn('[updateRetweetCount] Failed to cache updated original tweet:', error)
                }
                return updated
            } catch (error) {
                console.warn('[updateRetweetCount] Failed to update retweet count:', error)
                return null
            }
        },
        /**
         * Updates an existing tweet's content and, when supplied, its title and
         * complete attachment list. Omitting attachments preserves the server-side list
         * for legacy content-only admin edits.
         */
        async updateTweet(
            tweetId: MimeiId,
            content: string,
            authorId?: MimeiId,
            attachments?: MimeiFileType[],
            options?: { title?: string; downloadable?: boolean; isPrivate?: boolean; embeddedTweet?: Tweet | null },
        ) {
            const loginUser = this.loginUser
            if (!loginUser) {
                throw new Error(i18n.global.t('errors.editUnauthorized'))
            }
            const targetAuthorId = authorId ?? loginUser.mid
            const delegated = targetAuthorId !== loginUser.mid
            if (delegated && loginUser.username !== 'admin') {
                throw new Error(i18n.global.t('errors.editUnauthorized'))
            }
            try {
                console.log('[updateTweet] Starting update', {
                    tweetId,
                    targetAuthorId,
                    callerId: loginUser.mid,
                    contentLength: content.length,
                })
                const targetAuthor = delegated ? await this.getUser(targetAuthorId) : loginUser
                if (delegated) {
                    console.log('[updateTweet] Resolved target author', {
                        tweetId,
                        targetAuthorId,
                        hasAuthor: !!targetAuthor,
                        providerIp: targetAuthor?.providerIp,
                    })
                }
                if (!targetAuthor) {
                    throw new Error(`Could not resolve tweet author ${targetAuthorId}`)
                }

                const authorIp = await this.resolveWritableHostIp(targetAuthor)
                const writableIp = delegated ? await this.resolveWritableHostIp(loginUser) : authorIp
                if (options?.embeddedTweet !== undefined) {
                    const authorCapabilities = await this.storageCapabilities(authorIp)
                    const callerCapabilities = delegated ? await this.storageCapabilities(writableIp) : authorCapabilities
                    if (!authorCapabilities.tweetEmbedEditing || !callerCapabilities.tweetEmbedEditing) {
                        throw new Error(i18n.global.t('editor.embedEditingUnavailable'))
                    }
                }
                const entry = delegated ? "admin_mutate_tweet" : "update_tweet"
                const client = createPooledClient(writableIp, this.lapi.connectionPool)
                client.timeout = UPDATE_TWEET_TIMEOUT_MS
                const attachmentReferences = attachments?.map(attachment => {
                    const mid = String(attachment.mid || '').trim()
                    const separator = mid.lastIndexOf('/')
                    return {
                        ...attachment,
                        mid: separator >= 0 ? mid.substring(separator + 1) : mid,
                    }
                })
                const request: Record<string, unknown> = {
                    aid: this.appId,
                    ver: "last",
                    appuserid: loginUser.mid,
                    userid: loginUser.mid,
                    authorid: targetAuthorId,
                    tweetid: tweetId,
                    content: content,
                }
                if (delegated) request.action = 'update'
                if (attachmentReferences !== undefined) {
                    request.attachments = JSON.stringify(attachmentReferences)
                }
                if (options?.title !== undefined) {
                    request.title = options.title
                }
                if (options?.downloadable !== undefined) {
                    request.downloadable = options.downloadable
                }
                if (options?.isPrivate !== undefined) {
                    request.isPrivate = options.isPrivate
                }
                if (options?.embeddedTweet !== undefined) {
                    request.originalTweetId = options.embeddedTweet?.mid ?? ''
                    request.originalAuthorId = options.embeddedTweet?.authorId ?? ''
                }
                const ret = await this.runWrite(client, writableIp, entry, request)
                console.log('[updateTweet] Response', { entry, tweetId, ret })
                if (!ret || !ret.success) {
                    throw new Error(ret?.message || i18n.global.t('tweet.failedUpdateTweet'))
                }
                this.adoptWriteRouteForReads(loginUser, writableIp)
                // The detail view edits its own fetched copy. Feed rows render the
                // same tweet as a top-level entry, a cached original, or a
                // retweet/quote row's embedded original. Apply the edit to every
                // cached copy so all of those rows show it.
                const cachedTweets = new Set<Tweet>([
                    this.tweetIndex.get(tweetId),
                    this.originalTweetIndex.get(tweetId),
                    ...this.tweets.filter(tweet => tweet.mid === tweetId),
                    ...this.originalTweets.filter(tweet => tweet.mid === tweetId),
                    ...this.tweets
                        .map(tweet => tweet.originalTweet)
                        .filter(original => original?.mid === tweetId),
                ].filter((tweet): tweet is Tweet => !!tweet))
                for (const cachedTweet of cachedTweets) {
                    cachedTweet.content = content
                    if (options?.title !== undefined) {
                        cachedTweet.title = options.title
                    }
                    if (attachmentReferences !== undefined) {
                        cachedTweet.attachments = attachmentReferences.map(attachment => ({
                            ...attachment,
                            mid: this.getMediaUrl(attachment.mid, `http://${authorIp}`),
                            downloadable: options?.downloadable ?? attachment.downloadable,
                        }))
                    }
                    if (options?.downloadable !== undefined) {
                        cachedTweet.downloadable = options.downloadable
                    }
                    if (options?.isPrivate !== undefined) {
                        cachedTweet.isPrivate = options.isPrivate
                    }
                    if (options?.embeddedTweet !== undefined) {
                        cachedTweet.originalTweetId = options.embeddedTweet?.mid
                        cachedTweet.originalAuthorId = options.embeddedTweet?.authorId
                        cachedTweet.originalTweet = options.embeddedTweet
                        // A legacy quote's parent records where its body was
                        // commented; removing the quote must not turn it into a comment.
                        if (!options.embeddedTweet) cachedTweet.parentTweetId = undefined
                    }
                }
                // Rows mounted later read sessionStorage before the network.
                const [updatedCopy] = cachedTweets
                if (updatedCopy && sessionStorage.getItem(tweetId)) {
                    try {
                        sessionStorage.setItem(tweetId, JSON.stringify(tweetForSessionStorage(updatedCopy)))
                    } catch (error) {
                        console.warn('[updateTweet] Failed to cache updated tweet:', error)
                    }
                }
                console.log('[updateTweet] Updated cached tweet copies', { tweetId, copies: cachedTweets.size })
                console.log('[updateTweet] Update completed', { tweetId, returnedMid: ret.mid })
                return ret.mid
            } catch (error) {
                console.error('[updateTweet] Update failed', { tweetId, authorId, error })
                throw error
            }
        },
        /**
         * Upload App upgrade package file.
         * @param cid IPFS id of the install package
         * @param mini If true, upload as mini package
         * @returns MimeiId of the install package
         */
        async uploadPackage(cid: string, mini: boolean = false) {
            const loginUser = this.loginUser
            if (!loginUser) throw new Error(i18n.global.t('errors.notLoggedIn'))
            const writableIp = await this.resolveWritableHostIp(loginUser)
            const client = createPooledClient(writableIp, this.lapi.connectionPool)
            const originalTimeout = client.timeout
            try {
                // Use longer timeout for package upload (10 minutes)
                client.timeout = 10 * 60 * 1000
                
                const params: any = {
                    aid: this.lapi.appId, ver: "last", cid: cid
                }
                if (mini) {
                    params.mini = "mini"
                }
                const mid = await client.RunMApp("upload_package", params)
                return mid
            } finally {
                // Restore original timeout
                client.timeout = originalTimeout
            }
        },
        /**
         * Upload a file to mm database, and add referrence to userId.
         * @param filename 
         * @returns mid of uploaded file
         */
        async uploadFile(cid: string, filename: string) {
            const loginUser = this.loginUser
            if (!loginUser) throw new Error(i18n.global.t('errors.notLoggedIn'))
            const writableIp = await this.resolveWritableHostIp(loginUser)
            const client = createPooledClient(writableIp, this.lapi.connectionPool)
            const originalTimeout = client.timeout
            try {
                // Use longer timeout for file upload (10 minutes)
                client.timeout = 10 * 60 * 1000
                
                const mid = await this.runWrite(client, writableIp, "upload_file", {
                    aid: this.lapi.appId,
                    ver: "last",
                    cid: cid,
                    userid: loginUser.mid,
                })
                return mid
            } finally {
                // Restore original timeout
                client.timeout = originalTimeout
            }
        },
        async toggleFavorite(tweet: Tweet, isFavorite: boolean): Promise<Tweet> {
            return this.toggleSavedTweet(tweet, 'favorite', isFavorite)
        },

        async toggleBookmark(tweet: Tweet, isBookmarked: boolean): Promise<Tweet> {
            return this.toggleSavedTweet(tweet, 'bookmark', isBookmarked)
        },

        async toggleSavedTweet(tweet: Tweet, kind: 'favorite' | 'bookmark', wanted: boolean): Promise<Tweet> {
            const loginUser = this.loginUser
            if (!loginUser) throw new Error(i18n.global.t('errors.notLoggedIn'))
            const userHostId = loginUser.hostIds?.[0]
            if (!userHostId) throw new Error(i18n.global.t('errors.writableHost'))

            const entry = kind === 'favorite' ? 'toggle_favorite' : 'toggle_bookmark'
            const userParam = kind === 'favorite' ? 'appuserid' : 'userid'
            const stateParam = kind === 'favorite' ? 'isfavorite' : 'isbookmarked'
            const params: Record<string, any> = {
                aid: this.appId, ver: "last", version: "v2",
                [userParam]: loginUser.mid,
                tweetid: tweet.mid,
                userhostid: userHostId,
                [stateParam]: rpcBool(wanted),
            }

            const ownerIp = await this.resolveWritableHostIp(loginUser).catch(() => undefined)
            const ownerCapabilities = ownerIp
                ? await this.storageCapabilities(ownerIp).catch(() => undefined)
                : undefined
            let authorRoute: { author: User; ip: string } | undefined
            let writableIp: string
            if (ownerIp && ownerCapabilities?.independentSavedTweetWrites) {
                writableIp = ownerIp
                const storageTweet = tweet.parentTweetId
                    ? this.tweetIndex.get(tweet.parentTweetId) ?? this.originalTweetIndex.get(tweet.parentTweetId)
                    : tweet
                const author = tweet.interactionHostAuthor
                    ?? storageTweet?.author
                    ?? (storageTweet && this.users.get(storageTweet.authorId))
                const authorId = author?.mid ?? storageTweet?.authorId
                if (authorId) params.authorid = authorId
                if (author?.hostIds?.[0]) params.hostid = author.hostIds[0]
            } else {
                try {
                    const author = await this.resolveTweetStorageAuthor(tweet)
                    writableIp = await this.resolveWritableHostIp(author)
                    authorRoute = { author, ip: writableIp }
                } catch (error) {
                    if (wanted) throw error
                    writableIp = ownerIp ?? await this.resolveWritableHostIp(loginUser)
                    const capabilities = ownerCapabilities ?? await this.storageCapabilities(writableIp)
                    if (!capabilities.engagementDelegation) throw error
                }

                if (authorRoute) {
                    const { author, ip } = authorRoute
                    params.authorid = author.mid
                    if (author.hostIds?.[0]) params.hostid = author.hostIds[0]
                    const capabilities = await this.storageCapabilities(ip).catch(error => {
                        console.warn(`[${entry}] engagementDelegation probe failed; using the old form`, error)
                        return null
                    })
                    if (capabilities?.engagementDelegation) {
                        writableIp = ownerIp ?? await this.resolveWritableHostIp(loginUser)
                    }
                }
            }

            const client = createPooledClient(writableIp, this.lapi.connectionPool)
            client.timeout = SAVED_TWEET_MUTATION_TIMEOUT_MS
            const ret = await this.runWrite(client, writableIp, entry, params)
            const updatedTweet = this._applyServerTweet(tweet, ret, kind, wanted)
            const pending = this.optimisticSavedListStates.get(tweet.mid)
            if (pending?.[kind] === wanted) {
                delete pending[kind]
                if (pending.favorite === undefined && pending.bookmark === undefined) {
                    this.optimisticSavedListStates.delete(tweet.mid)
                }
            }
            if (authorRoute) this.adoptWriteRouteForReads(authorRoute.author, authorRoute.ip)
            this.adoptWriteRouteForReads(loginUser, ownerCapabilities?.independentSavedTweetWrites
                ? writableIp
                : await this.loginWritableIpForReadRoute(loginUser))
            return updatedTweet
        },

        _applyServerTweet(tweet: Tweet, ret: any, kind: 'favorite' | 'bookmark', wanted: boolean): Tweet {
            const response = (ret?.success && ret.data) ? ret.data : ret
            if (response?.success && (response.tweet || response.user)) {
                let s = response.tweet
                if (!s) {
                    const favorites = this.resolvedInteractionFlags(tweet)
                    favorites[kind === 'favorite' ? 0 : 1] = typeof response.saved === 'boolean' ? response.saved : wanted
                    s = { favorites }
                }
                const updated = { ...tweet,
                    likeCount: s.favoriteCount ?? tweet.likeCount,
                    bookmarkCount: s.bookmarkCount ?? tweet.bookmarkCount,
                    commentCount: s.commentCount ?? tweet.commentCount,
                    retweetCount: s.retweetCount ?? tweet.retweetCount,
                    // [favorite, bookmark, retweeted] per appUser.
                    favorites: Array.isArray(s.favorites) ? s.favorites : tweet.favorites,
                    favoriteOverride: Array.isArray(s.favorites) ? Boolean(s.favorites[0]) : tweet.favoriteOverride,
                    bookmarkOverride: Array.isArray(s.favorites) ? Boolean(s.favorites[1]) : tweet.bookmarkOverride,
                }
                this.interactionOverrides.set(tweet.mid, {
                    favorite: updated.favoriteOverride,
                    bookmark: updated.bookmarkOverride,
                })
                const idx = this.tweets.findIndex(e => e.mid == tweet.mid)
                if (!tweet.savedTweetUnavailable) {
                    if (idx >= 0) Object.assign(this.tweets[idx], updated)
                    localStorage.setItem(tweet.mid, JSON.stringify(tweetForSessionStorage(updated)))
                }

                // Update login user from server response (like Android's appUser.from)
                if (response.user && this.loginUser) {
                    Object.assign(this.loginUser, response.user)
                    setStoredLoginUser(this.loginUser)
                }

                return updated
            }
            throw new Error('Saved tweet mutation returned invalid data')
        },

        /**
         * Download file and return the data blob to web client.
         * @param url The URL of the file to download
         */
        async downloadBlob(url: string) {
            console.log("Download", url)
            
            // Check if it's a mobile device
            const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
            
            // If URL already ends with .apk, use direct download for both mobile and desktop
            if (url.toLowerCase().endsWith('.apk')) {
                const link = document.createElement('a');
                link.href = url;
                link.download = 'tweet_install.apk';
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                return Promise.resolve();
            }
            
            // For URLs that don't end with .apk (like zip files), fetch and rename
            try {
                const response = await fetch(url);
                if (!response.ok) {
                    throw new Error(i18n.global.t('errors.networkResponse'));
                }
                
                const blob = await response.blob();
                
                // Create a new blob with APK MIME type
                const apkBlob = new Blob([blob], { 
                    type: 'application/vnd.android.package-archive' 
                });
                
                // Create download link
                const link = document.createElement('a');
                link.href = window.URL.createObjectURL(apkBlob);
                link.download = 'tweet_install.apk';
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                
                // Clean up
                window.URL.revokeObjectURL(link.href);
            } catch (error) {
                console.error('Download failed:', error);
                // Fallback: try opening in new window
                window.open(url, '_blank');
            }
        },

        /**
         * Checks if a string is empty or null
         * @param str The string to check
         * @returns True if the string is empty, null, or undefined
         */
        isEmptyString(str?: String) {
            return str == null || str == undefined || str.trim() == '';
        },

        /**
         * Resolves a user's hostIds[0] to an IP via get_node_ips (v2).
         * Returns the first non-local, non-IPv6 (when v4Only is on)
         * address, or null if none are usable.
         */
        async getNodeIp(user: User, refresh: boolean = false, usePool: boolean = true): Promise<string | null> {
            const hostId = user.hostIds?.[0];
            if (!hostId) {
                console.error("[getNodeIp] User has no hostIds[0]");
                return null;
            }
            return await this.getNodeIpByHostId(hostId, refresh, usePool)
        },

        /**
         * Resolves the writable host IP for a user by resolving hostIds[0] to an IP,
         * matching iOS User.resolveWritableUrl(). File uploads must use this host
         * rather than the user's cached providerIp (which may point to a read-only node).
         * Result is exposed on user.writableHostIp for display URLs only.
         *
         * NodePool caches read-access nodes, so this stays out of it in both
         * directions: no pooled entry is consulted and none is recorded. The write
         * route is resolved fresh on every call — writes are rare next to reads, and
         * a write must never inherit a stale route.
         */
        async resolveWritableHostIp(user: User): Promise<string> {
            const hostId = user.hostIds?.[0]

            if (!hostId) {
                throw new Error('Writable host not configured: user has no hostIds[0]')
            }

            const ip = await this.getNodeIp(user, true, false)
            if (!ip) {
                throw new Error(`Upload server not responding: could not resolve hostIds[0]=${hostId}`)
            }

            user.writableHostIp = ip
            routeEntry(user.mid).writable = ip
            return ip
        },

        /**
         * Point a user's reads at the node that just took a write for them.
         *
         * Writes land on hostIds[0] (the root host) while reads are served by the
         * access node hostIds[1], which copies from the root host on its own schedule.
         * A read in that window returns the pre-write state, and the user cannot tell
         * whether their like, comment or tweet went through. Writes are rare, so moving
         * the read route costs little. This is a route hint and nothing more: any later
         * resolution (NodePool, health repair, an access-node change) may replace it.
         *
         * Mirrors iOS HproseInstance.adoptWriteRouteForReads.
         */
        /**
         * The login user's root-host IP for adoptWriteRouteForReads after a saved-list
         * toggle. Those toggles are sent to the tweet author's host, so nothing has
         * resolved the login user's own write host this session (writableHostIp is
         * reset on load) — without this the read route never moves and the saved
         * list is read from the access node before it has synced the write.
         * The write already succeeded, so a failed resolution only skips the route
         * hint, matching iOS adoptWriteRouteForReads (`try? resolveWritableUrl()`).
         */
        async loginWritableIpForReadRoute(loginUser: User): Promise<string | null> {
            if (loginUser.writableHostIp) return loginUser.writableHostIp
            try {
                return await this.resolveWritableHostIp(loginUser)
            } catch (e) {
                console.warn('[adoptWriteRouteForReads] could not resolve login user write host:', e)
                return null
            }
        },

        adoptWriteRouteForReads(user: User | undefined | null, writableIp: string | undefined | null) {
            const writeHostId = user?.hostIds?.[0]
            if (!user?.mid || !writeHostId || !writableIp) return
            // Filed under the write host's own MID — never under the access node, whose
            // entry other users share.
            nodePool.updateNode(writeHostId, [writableIp])
            routeEntry(user.mid).writable = writableIp
            readFromWriteHost(user.mid)
            if (user.providerIp === writableIp) return
            user.providerIp = writableIp
            user.client = createPooledClient(writableIp, this.lapi.connectionPool)
        },

        /**
         * Uploads binary data via chunked upload_ipfs to the user's writable host.
         * Read each slice on demand so large attachments never need a whole-file buffer.
         * Matches iOS MediaProcessor.uploadRegularFile: chunked PUT loop followed
         * by a separate finalization call. Returns the resulting CID.
         * A batch passes the writable IP it already resolved as knownWritableIp so
         * each file does not repeat the lookup; only the first attempt trusts it.
         */
        async uploadBlobToIpfs(
            user: User,
            blob: Blob,
            onProgress?: (percent: number) => void,
            knownWritableIp?: string | null,
        ): Promise<string> {
            const chunkSize = 2 * 1024 * 1024 // 2MB chunks
            const uploadTimeout = 10 * 60 * 1000 // 10 min for large files

            const parseFsid = (response: any): string => {
                if (typeof response === 'string') return response
                if (response && typeof response === 'object') {
                    if (response.success === false) {
                        throw new Error(response.message || 'Upload failed')
                    }
                    if (response.success === true && response.data) return response.data
                }
                throw new Error(`Unexpected upload_ipfs response: ${JSON.stringify(response)}`)
            }

            // Matches iOS uploadRegularFile: 2 attempts. resolveWritableHostIp resolves
            // hostIds[0] fresh every call, so the retry always re-probes the route.
            const maxAttempts = 2
            let lastError: any
            // Keep the server-side temporary file and acknowledged offset across
            // connection retries. Re-sending an unacknowledged chunk at the same
            // offset is safe because MFSetData overwrites those identical bytes.
            let offset = 0
            let fsid: string | null = null
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                const uploadIp = (attempt === 1 && knownWritableIp) || await this.resolveWritableHostIp(user)
                console.log(`[uploadBlobToIpfs] Attempt ${attempt}/${maxAttempts} using IP:`, uploadIp)
                const client = await this.lapi.connectionPool.getConnection(uploadIp)
                const originalTimeout = client.timeout
                client.timeout = uploadTimeout
                let finalizing = false
                try {
                    while (offset < blob.size) {
                        const end = Math.min(offset + chunkSize, blob.size)
                        const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
                        const request: any = { aid: this.appId, ver: 'last', version: 'v2', offset }
                        if (fsid) request.fsid = fsid
                        fsid = parseFsid(await client.RunMApp('upload_ipfs', request, [chunk]))
                        offset = end
                        onProgress?.(Math.max(1, Math.round((offset / blob.size) * 100)))
                    }
                    if (!fsid) throw new Error('upload_ipfs returned no fsid')

                    finalizing = true
                    const finalResponse = await client.RunMApp('upload_ipfs', {
                        aid: this.appId, ver: 'last', version: 'v2',
                        offset, fsid, finished: 'true',
                    })
                    if (finalResponse && typeof finalResponse === 'object' && finalResponse.cid) {
                        return finalResponse.cid
                    }
                    return parseFsid(finalResponse)
                } catch (error) {
                    lastError = error
                    console.error(`[uploadBlobToIpfs] Attempt ${attempt}/${maxAttempts} failed:`, error)
                    // Any failure drops the route, so a later retry or the next file
                    // in a batch resolves again instead of reusing this host.
                    user.writableHostIp = null
                    if (attempt < maxAttempts) {
                        // MFTemp2Ipfs may have consumed the temporary file before
                        // its response was lost, so only that ambiguous final call
                        // restarts from a new temporary file.
                        if (finalizing) {
                            offset = 0
                            fsid = null
                        }
                        this.lapi.connectionPool.clearAll()
                        await new Promise(resolve => setTimeout(resolve, 1000))
                    }
                } finally {
                    client.timeout = originalTimeout
                    this.lapi.connectionPool.releaseConnection(uploadIp, client)
                }
            }
            throw lastError
        },

        /**
         * Registers a new user account (matches iOS registerUser)
         */
        async register(
            username: string,
            password: string,
            alias?: string,
            profile?: string,
            hostId?: string,
            cloudDrivePort: number = 0
        ): Promise<boolean> {
            const userObj: any = {
                mid: "",
                username: username,
                password: password,
                name: alias || "",
                profile: profile || "",
                cloudDrivePort: cloudDrivePort,
                timestamp: Date.now(),
            }
            if (hostId && hostId.trim()) {
                userObj.hostIds = [hostId.trim()]
            }

            // A supplied root ID selects the receiving node, not just account metadata.
            const registrationIp = hostId?.trim()
                ? await this.getNodeIpByHostId(hostId.trim(), true, false)
                : null
            if (hostId?.trim() && !registrationIp) throw new Error(i18n.global.t('errors.writableHost'))
            const registrationClient = registrationIp
                ? createPooledClient(registrationIp, this.lapi.connectionPool)
                : this.lapi.client
            // A backend with userSessions registers the guest with Leither on this
            // node first; the app account is then created with the session and
            // stores no password. An older backend takes the password in the user
            // blob, as before.
            const registrationAddress = registrationIp ?? this.lapi.client.ip
            let usersid: string | undefined
            let payload = userObj
            try {
                if (registrationAddress
                    && (await this.storageCapabilities(registrationAddress)).userSessions) {
                    const uid = await leitherRegister(registrationClient, username, password)
                    if (uid) {
                        const reply = await leitherLogin(registrationClient, username, password)
                        if (reply) {
                            usersid = reply.Sid
                            payload = { ...userObj }
                            delete payload.password
                        } else {
                            // The Leither user exists but no session could be opened;
                            // an app account without one would strand it.
                            throw new Error("Registered with the node, but sign-in failed. Try logging in.")
                        }
                    }
                }
            } catch (error) {
                if (error instanceof Error && error.message.startsWith("Registered with the node")) throw error
                console.warn('[register] Leither registration not attempted; using the old form', error)
            }
            const originalTimeout = registrationClient.timeout
            registrationClient.timeout = REGISTER_TIMEOUT_MS
            let ret
            try {
                // No failover: a register that overruns the timeout is still completed by
                // the node, so a second node would answer "Username is taken" for the
                // account this call just created. One node, one attempt, as on iOS/Android.
                const params: Record<string, any> = {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    user: JSON.stringify(payload)
                }
                if (usersid) params.usersid = usersid
                ret = registrationIp
                    ? await registrationClient.RunMApp("register", params)
                    : await registrationClient.callWithoutFailover("RunMApp", "register", params)
            } finally {
                registrationClient.timeout = originalTimeout
            }

            if (!ret || !ret["success"]) {
                const msg = ret?.["message"] || "Registration failed"
                throw new Error(msg)
            }
            const { mid: registeredMid, user: registeredBlob } = parseRegisterSuccessUser(ret)
            if (registeredMid) {
                // The new account writes with the session just opened for it, and
                // the auto-follow below re-uses it.
                if (usersid && registrationAddress) {
                    rememberSession(registeredMid, registrationAddress, usersid)
                    storeCredential(registeredMid, username, password)
                }
                void this._autoFollowDefaultUsersAfterRegister(
                    registeredMid,
                    registeredBlob,
                )
            } else {
                console.warn("[register] No user.mid in registration response; skipping default followings auto-follow")
            }
            return true
        },

        /**
         * After successful registration, follow `VITE_DEFAULT_FOLLOWINGS` as the new account (same list
         * as iOS `Gadget.getAlphaIds()` after register).
         */
        _autoFollowDefaultUsersAfterRegister(
            registeredUserId: MimeiId,
            registeredUserBlob?: any,
        ) {
            void (async () => {
                const ids = defaultFollowingIdsFromEnv()
                if (ids.length === 0) return

                if (
                    !registeredUserBlob ||
                    typeof registeredUserBlob !== 'object' ||
                    registeredUserBlob.mid !== registeredUserId ||
                    !Array.isArray(registeredUserBlob.hostIds) ||
                    !registeredUserBlob.hostIds[0]
                ) {
                    console.warn("[register:autoFollow] Registration response has no authoritative hostIds[0]; cannot auto-follow")
                    return
                }

                let writableIp: string
                try {
                    writableIp = await this.resolveWritableHostIp(registeredUserBlob as User)
                } catch (error) {
                    console.warn("[register:autoFollow] Could not resolve registered user's hostIds[0]; cannot auto-follow", error)
                    return
                }

                const seeded = { ...registeredUserBlob, mid: registeredUserId }
                delete (seeded as any).password
                delete (seeded as any).client
                setStoredUser(registeredUserId, seeded)

                const followerClient = createPooledClient(writableIp, this.lapi.connectionPool)
                followerClient.timeout = TOGGLE_MUTATION_TIMEOUT_MS

                for (const followingId of ids) {
                    try {
                        const target = await this.getUser(followingId)
                        if (!target) {
                            console.warn(`[register:autoFollow] User not found, skip: ${followingId}`)
                            continue
                        }
                        const targetHostId = target.hostIds?.[0]
                        if (!targetHostId) {
                            console.warn(`[register:autoFollow] User has no root host, skip: ${followingId}`)
                            continue
                        }
                        const toggled = await this.runWrite(followerClient, writableIp, "toggle_following", {
                            aid: this.appId,
                            ver: "last",
                            version: "v2",
                            followingid: followingId,
                            followingid_hostid: targetHostId,
                            isfollowing: rpcBool(true),
                            userid: registeredUserId,
                            userid_hostid: registeredUserBlob?.hostIds?.[0],
                        })
                        const isFollowing = parseToggleFollowedV2Result(toggled)
                        if (isFollowing !== true) {
                            console.warn(`[register:autoFollow] Unexpected toggle result for ${followingId}`, toggled)
                        }
                    } catch (e) {
                        console.warn(`[register:autoFollow] Failed for ${followingId}`, e)
                    }
                }
            })()
        },

        /**
         * Updates the current user's profile data (matches iOS updateUserCore)
         */
        async updateProfile(updates: {
            name?: string,
            profile?: string,
            password?: string,
            hostId?: string,
            cloudDrivePort?: number,
            domainToShare?: string,
        }): Promise<boolean> {
            const user = this.loginUser
            if (!user) throw new Error(i18n.global.t('errors.notLoggedIn'))
            const destinationHost = updates.hostId?.trim()
            const migrating = !!destinationHost

            // Only an explicit root change may use a surviving provider. Resolve
            // the destination before committing ownership on that recovery copy.
            const writableIp = migrating
                ? await this.getNodeIpByHostId(destinationHost!, true, false)
                : await this.resolveWritableHostIp(user)
            if (!writableIp) throw new Error(i18n.global.t('errors.writableHost'))
            const updateIp = migrating ? await this.getProfileMigrationIp(user) : writableIp

            const userObj: any = {
                mid: user.mid,
                username: user.username,
                name: updates.name ?? user.name ?? "",
                profile: updates.profile ?? user.profile ?? "",
                timestamp: typeof user.timestamp === 'number' ? user.timestamp : Date.now(),
                cloudDrivePort: updates.cloudDrivePort ?? user.cloudDrivePort ?? 0,
                // Include cached stats/avatar so the server doesn't need a get_user_core_data
                // round-trip to merge them (avoids a redundant second set_author_core_data call).
                avatar: user.avatar ?? "",
                followingCount: user.followingCount ?? 0,
                followersCount: user.followersCount ?? 0,
                tweetCount: user.tweetCount ?? 0,
                bookmarksCount: user.bookmarksCount ?? 0,
                favoritesCount: user.favoritesCount ?? 0,
                commentsCount: user.commentsCount ?? 0,
                lastLogin: user.lastLogin ?? 0,
            }
            if (updates.password) {
                userObj.password = updates.password
            }
            // hostId: use provided value if non-empty, otherwise preserve existing
            if (updates.hostId !== undefined && updates.hostId.trim()) {
                userObj.hostIds = [updates.hostId.trim()]
            } else {
                userObj.hostIds = user.hostIds || []
            }
            // domainToShare: if explicitly provided (even empty string to clear), use it
            if (updates.domainToShare !== undefined) {
                const trimmed = updates.domainToShare.trim()
                if (trimmed) userObj.domainToShare = trimmed
            }

            const writeClient = createPooledClient(updateIp, this.lapi.connectionPool)
            const originalTimeout = writeClient.timeout
            writeClient.timeout = migrating ? MIGRATION_TIMEOUT_MS : 30000
            let ret
            try {
                ret = await this.runWrite(writeClient, updateIp, "set_author_core_data", {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    migrate: rpcBool(migrating),
                    user: JSON.stringify(userObj)
                })
            } finally {
                writeClient.timeout = originalTimeout
            }

            if (!ret) throw new Error(i18n.global.t('auth.updateFailed'))
            if (ret["success"] === false) {
                throw new Error(ret["message"] || i18n.global.t('auth.updateFailed'))
            }
            if (migrating) {
                if (ret.migrationSaved !== true) {
                    throw new Error('The server did not acknowledge the migration source. Keep this session open and retry with an updated backend.')
                }
                const destinationClient = createPooledClient(writableIp, this.lapi.connectionPool)
                destinationClient.timeout = MIGRATION_TIMEOUT_MS
                const sync = unwrapNestedV2Map(await destinationClient.RunMApp('sync_user', {
                    aid: this.appId, ver: 'last', version: 'v2',
                    mid: user.mid, hostid: destinationHost, migrate: 'true',
                }))
                if (sync?.migrationComplete !== true || sync.user?.mid !== user.mid ||
                    sync.user?.hostIds?.[0] !== destinationHost || sync.user?.hostIds?.[1] !== destinationHost) {
                    throw new Error('The new root did not confirm migration. Keep this session open and retry the same Host ID.')
                }
            }

            // Update local state
            if (updates.name !== undefined) user.name = updates.name
            if (updates.profile !== undefined) user.profile = updates.profile
            if (updates.cloudDrivePort !== undefined) user.cloudDrivePort = updates.cloudDrivePort
            if (updates.hostId !== undefined && updates.hostId.trim()) {
                user.hostIds = [updates.hostId.trim()]
            }
            this.adoptWriteRouteForReads(user, writableIp)
            this._user = user
            this._mergeUserIntoCachedRefs(user.mid, user)

            return true
        },

        /** A resolution failure stops migration; only a failed read permits recovery. */
        async getProfileMigrationIp(user: User): Promise<string> {
            const rootId = user.hostIds?.[0]
            if (!rootId) throw new Error('Current root host is missing')
            const root = await this.getNodeIpByHostId(rootId, true, false)
            if (!root) throw new Error('Cannot resolve the current root IP and port')
            const holdsUser = async (ip: string): Promise<boolean> => {
                const client = createPooledClient(ip, this.lapi.connectionPool)
                client.timeout = MIGRATION_TIMEOUT_MS
                try {
                    const record = unwrapNestedV2Map(await client.RunMApp('get_user_core_data', {
                        aid: this.appId, ver: 'last', version: 'v2', userid: user.mid,
                    }))
                    return record?.mid === user.mid && !!record.hostIds?.[0]
                } catch {
                    return false
                }
            }
            if (await holdsUser(root)) return root
            for (const candidate of await this.getProviderIps(user.mid, v4Only, true)) {
                const ip = resolvedNodeAddress(candidate)
                if (await holdsUser(ip)) return ip
            }
            throw new Error('No surviving account copy is available for migration')
        },

        /**
         * Generates a new agent token locally and stores its public key on the server.
         * Mirrors the iOS flow used for AI agent access.
         */
        async generateAgentToken(): Promise<string> {
            const user = this.loginUser
            if (!user) throw new Error(i18n.global.t('errors.agentLogin'))

            const tokenResult = await createAgentTokenForUser(user.mid, ["post", "comment"])

            const userObj: any = {
                mid: user.mid,
                agentPublicKey: tokenResult.publicKey,
                cloudDrivePort: user.cloudDrivePort ?? 0,
            }
            if (typeof user.domainToShare === "string" && user.domainToShare.trim()) {
                userObj.domainToShare = user.domainToShare.trim()
            }

            // Mutation: route through user's writable host (hostIds[0]).
            const writableIp = await this.resolveWritableHostIp(user)
            const writeClient = createPooledClient(writableIp, this.lapi.connectionPool)
            const originalTimeout = writeClient.timeout
            writeClient.timeout = 30000
            let ret
            try {
                ret = await this.runWrite(writeClient, writableIp, "set_author_core_data", {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    user: JSON.stringify(userObj)
                })
            } finally {
                writeClient.timeout = originalTimeout
            }

            if (!ret) throw new Error(i18n.global.t('errors.agentKeyUpdate'))
            if (ret["success"] === false) {
                throw new Error(ret["message"] || i18n.global.t('errors.agentKeyUpdate'))
            }
            if (ret["status"] && ret["status"] !== "success") {
                throw new Error(ret["reason"] || i18n.global.t('errors.agentKeyUpdate'))
            }
            this.adoptWriteRouteForReads(user, writableIp)

            user.agentPublicKey = tokenResult.publicKey
            this._user = user
            setStoredLoginUser(user)

            return tokenResult.tokenString
        },

        /**
         * Uploads avatar image to IPFS and sets it as user avatar (matches iOS ProfileEditView.swift)
         * @param blob The cropped avatar image blob
         * @returns The confirmed avatar MimeiId
         */
        async setUserAvatar(blob: Blob): Promise<string> {
            const user = this.loginUser
            if (!user) throw new Error(i18n.global.t('errors.notLoggedIn'))

            const cid = await this.uploadBlobToIpfs(user, blob)

            // Mutation: route through user's writable host (hostIds[0]) so the
            // change lands on the writable node directly instead of relying on
            // server-side replication from a read-only host.
            const writableIp = await this.resolveWritableHostIp(user)
            const writeClient = createPooledClient(writableIp, this.lapi.connectionPool)
            const originalTimeout = writeClient.timeout
            writeClient.timeout = 30000
            let ret
            try {
                ret = await this.runWrite(writeClient, writableIp, "set_user_avatar", {
                    aid: this.appId, ver: "last", version: "v2",
                    userid: user.mid, avatar: cid,
                })
            } finally {
                writeClient.timeout = originalTimeout
            }
            // Uploading the image does not confirm that the user's avatar was saved.
            if (ret?.success !== true || typeof ret.data !== 'string' || !ret.data) {
                throw new Error(ret?.message || i18n.global.t('avatar.uploadFailed'))
            }
            const confirmedAvatar = ret.data

            // Use writableIp for display: the CID was just uploaded there and is
            // guaranteed to exist. providerIp (read host) may not have replicated it yet,
            // which would cause a 404 and permanently break the avatar in AppHeader.
            this.adoptWriteRouteForReads(user, writableIp)
            const avatar = this.getMediaUrl(confirmedAvatar, `http://${writableIp}`)
            this._mergeUserIntoCachedRefs(user.mid, { avatar })

            return confirmedAvatar
        },

        /**
         * Fetches the share domain from the backend via check_upgrade and keeps it
         * in `shareDomain`. Uses the entry client so guests get it too; the corner
         * menu shares on this domain. Returns it without protocol prefix.
         */
        async fetchBackendDomain(): Promise<string> {
            try {
                const ret = await this.lapi.client.RunMApp("check_upgrade", {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    entry: "check_upgrade"
                })
                if (!ret) return ""
                let domain = ret["domain"]
                if (!domain && ret["data"]) {
                    domain = ret["data"]["domain"]
                }
                if (!domain) return ""
                // Strip protocol prefix like iOS does for placeholder display
                if (domain.startsWith("https://")) domain = domain.slice(8)
                else if (domain.startsWith("http://")) domain = domain.slice(7)
                this.shareDomain = domain
                return domain
            } catch (e) {
                console.warn("[fetchBackendDomain] Failed:", e)
                return ""
            }
        },

        /**
         * Deletes the current user's account (matches iOS deleteAccount)
         */
        async deleteAccount(): Promise<boolean> {
            const user = this.loginUser
            if (!user) throw new Error(i18n.global.t('errors.notLoggedIn'))

            // Mutation: route through user's writable host (hostIds[0]).
            const writableIp = await this.resolveWritableHostIp(user)
            const writeClient = createPooledClient(writableIp, this.lapi.connectionPool)
            const originalTimeout = writeClient.timeout
            writeClient.timeout = 30000
            let ret
            try {
                ret = await this.runWrite(writeClient, writableIp, "delete_account", {
                    aid: this.appId,
                    ver: "last",
                    version: "v2",
                    userid: user.mid
                })
            } finally {
                writeClient.timeout = originalTimeout
            }

            if (ret && ret["success"] === false) {
                throw new Error(ret["message"] || i18n.global.t('auth.deleteFailed'))
            }

            // Clean up local state same as logout
            this.logout()
            return true
        },

        getIpWithoutPort(address: string): string | null {
            const match = address.match(/^(?:\[([0-9a-fA-F:]+)\]|([0-9.]+))(?::\d+)?$/);
            if (!match) return null;
            return match[1] ? `[${match[1]}]` : match[2];
        },
    },
});
