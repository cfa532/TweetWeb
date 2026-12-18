import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { cachedSession, loadCredential, storeCredential } from '@/utils/userSession'

// storageCapabilities builds its own probe client through createPooledClient;
// pointing it at a stub keeps the health reply under the test's control.
vi.mock('@/utils/clientProxy', () => ({
    createPooledClient: () => probeClient,
}))

const probeClient: any = { timeout: 0, RunMApp: vi.fn() }

import { useTweetStore } from './tweetStore'

// A session is opened only on the account's own root, which the store learns by
// resolving the account's write route.
async function rootAccountAt(store: any, mid: string, ip: string) {
    store.getNodeIp = vi.fn(async () => ip)
    await store.resolveWritableHostIp({ mid, hostIds: ['root-host'] })
}

describe('caller sessions on writes', () => {
    beforeEach(() => {
        ;(window as any).hprose = {
            Client: { create: () => ({ timeout: 0, useService: () => ({}) }) },
        }
        setActivePinia(createPinia())
        sessionStorage.clear()
        probeClient.RunMApp.mockReset()
    })

    afterEach(() => {
        sessionStorage.clear()
    })

    it('maps each write entry to the account it names', () => {
        const store = useTweetStore()
        const tweet = JSON.stringify({ authorId: 'author-1' })
        const user = JSON.stringify({ mid: 'author-1' })

        expect(store._ownedAccountKey('update_tweet', { appuserid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('delete_comment', { appuserid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('toggle_favorite', { appuserid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('retweet_added', { appuserid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('delete_tweet', { userid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('toggle_bookmark', { userid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('toggle_following', { userid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('add_tweet', { tweet })).toBe('author-1')
        expect(store._ownedAccountKey('retweet_comment', { tweet })).toBe('author-1')
        expect(store._ownedAccountKey('add_comment', { comment: tweet })).toBe('author-1')
        expect(store._ownedAccountKey('set_author_core_data', { user })).toBe('author-1')
        // A read of posts acts for the viewer; other reads carry no session.
        expect(store._ownedAccountKey('get_tweet', { appuserid: 'author-1' })).toBe('author-1')
        expect(store._ownedAccountKey('get_tweet_feed', { appuserid: 'author-1' })).toBeNull()
        expect(store._ownedAccountKey('get_tweet', {})).toBeNull()
    })

    it('attaches the session of an account this tab holds a credential for', async () => {
        const store = useTweetStore()
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(), userSessions: true, commentDelegation: false, checkedAt: Date.now(),
        })) as any
        storeCredential('author-1', 'alice', 'pw')

        const client = {
            timeout: 0,
            Login: vi.fn().mockResolvedValue({ Sid: 'sid-1', Uid: 'uid-1' }),
            RunMApp: vi.fn().mockResolvedValue({ success: true }),
        }
        const params: Record<string, any> = { userid: 'author-1' }
        await rootAccountAt(store, 'author-1', '10.0.0.1:8002')
        await store.runWrite(client, '10.0.0.1:8002', 'delete_tweet', params)

        expect(client.Login).toHaveBeenCalledWith('alice', 'pw')
        expect(params.usersid).toBe('sid-1')
        expect(client.RunMApp).toHaveBeenCalledWith('delete_tweet', params)
    })

    it('writes without a session when this tab holds no credential for the account', async () => {
        const store = useTweetStore()
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(), userSessions: true, commentDelegation: false, checkedAt: Date.now(),
        })) as any
        // No storeCredential: an admin acting on another user's data.

        const client = {
            timeout: 0,
            Login: vi.fn(),
            RunMApp: vi.fn().mockResolvedValue({ success: true }),
        }
        const params: Record<string, any> = { appuserid: 'someone-else' }
        await store.runWrite(client, '10.0.0.1:8002', 'update_tweet', params)

        expect(client.Login).not.toHaveBeenCalled()
        expect(params.usersid).toBeUndefined()
    })

    it('does not sign in at a node that is not the account\'s root', async () => {
        const store = useTweetStore()
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(), userSessions: true, commentDelegation: false, checkedAt: Date.now(),
        })) as any
        storeCredential('author-9', 'alice', 'pw')
        await rootAccountAt(store, 'author-9', '10.0.0.9:8002')

        // A like sent in the old form goes to the tweet author's node: the
        // password must not follow it there.
        const client = {
            timeout: 0,
            Login: vi.fn().mockResolvedValue({ Sid: 'sid-x', Uid: 'uid-x' }),
            RunMApp: vi.fn().mockResolvedValue({ success: true }),
        }
        const params: Record<string, any> = { appuserid: 'author-9' }
        await store.runWrite(client, '10.0.0.77:8002', 'toggle_favorite', params)

        expect(client.Login).not.toHaveBeenCalled()
        expect(params.usersid).toBeUndefined()
        expect(client.RunMApp).toHaveBeenCalledWith('toggle_favorite', params)
    })

    it('re-signs-in once when the node dropped the session', async () => {
        const store = useTweetStore()
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(), userSessions: true, commentDelegation: false, checkedAt: Date.now(),
        })) as any
        storeCredential('author-1', 'alice', 'pw')

        const client = {
            timeout: 0,
            Login: vi.fn()
                .mockResolvedValueOnce({ Sid: 'sid-old', Uid: 'uid-1' })
                .mockResolvedValueOnce({ Sid: 'sid-new', Uid: 'uid-1' }),
            RunMApp: vi.fn()
                .mockResolvedValueOnce({ success: false, message: 'Session invalid' })
                .mockResolvedValueOnce({ success: true }),
        }
        const params: Record<string, any> = { userid: 'author-1' }
        await rootAccountAt(store, 'author-1', '10.0.0.2:8002')
        const reply = await store.runWrite(client, '10.0.0.2:8002', 'delete_tweet', params)

        expect(reply).toEqual({ success: true })
        expect(client.Login).toHaveBeenCalledTimes(2)
        expect(params.usersid).toBe('sid-new')
        expect(client.RunMApp).toHaveBeenCalledTimes(2)
    })

    // The login user is rooted at 10.0.0.3 and reads through 10.0.0.4.
    async function postReader(mid: string) {
        const store = useTweetStore() as any
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(['database', 'tweet-file-v1']), userSessions: true, checkedAt: Date.now(),
        }))
        storeCredential(mid, 'alice', 'pw')
        store._user = { mid, hostIds: ['root-host', 'access-host'] }
        await rootAccountAt(store, mid, '10.0.0.3:8002')
        probeClient.Login = vi.fn().mockResolvedValue({ Sid: 'sid-' + mid, Uid: 'uid' })
        probeClient.RunMApp = vi.fn().mockResolvedValue({ success: true, data: [] })
        const params = { userid: mid, appuserid: mid }
        return { store, params, read: (owner: any) => store.readPosts('10.0.0.4:8002', owner, null, 'get_tweets_by_user', params) }
    }

    it('reads the login user\'s own posts from their root with their session', async () => {
        const { store, params, read } = await postReader('reader-1')

        expect((await read(store.loginUser)).ip).toBe('10.0.0.3:8002')
        expect(probeClient.RunMApp).toHaveBeenCalledWith('get_tweets_by_user', { ...params, usersid: 'sid-reader-1' })
        // The caller may send the same params to another server next.
        expect(params).not.toHaveProperty('usersid')
    })

    it('reads other users\' posts from the ordinary route without a session', async () => {
        const { params, read } = await postReader('reader-2')

        expect((await read({ mid: 'someone', hostIds: ['root-host'] })).ip).toBe('10.0.0.4:8002')
        expect(probeClient.Login).not.toHaveBeenCalled()
        expect(probeClient.RunMApp).toHaveBeenCalledWith('get_tweets_by_user', params)
    })

    it('reads own posts from the ordinary route only once the root cannot be reached', async () => {
        const { store, read } = await postReader('reader-3')

        // One failed call: the root still answers, so it is asked again.
        probeClient.RunMApp.mockRejectedValueOnce(new Error('timeout'))
        await expect(read(store.loginUser)).rejects.toThrow('timeout')
        expect((await read(store.loginUser)).ip).toBe('10.0.0.3:8002')

        probeClient.RunMApp.mockRejectedValueOnce(new Error('timeout'))
        store.getNodeIp = vi.fn(async () => null)
        await expect(read(store.loginUser)).rejects.toThrow('timeout')
        expect((await read(store.loginUser)).ip).toBe('10.0.0.4:8002')
    })

    // A legacy account: Leither on its root has no guest for it yet.
    async function legacyLoginStore(bindReply: any, mid = 'legacy-1') {
        const store = useTweetStore()
        store.storageCapabilities = vi.fn(async () => ({
            formats: new Set(), userSessions: true, commentDelegation: false, checkedAt: Date.now(),
        })) as any
        store.lapi.client = { RunMApp: vi.fn().mockResolvedValue(mid) } as any
        store.getUser = vi.fn(async () => ({ mid, providerIp: '10.0.0.5:8002', hostIds: ['root-host'] })) as any
        await rootAccountAt(store, mid, '10.0.0.5:8002')
        store.addFollowing = vi.fn() as any
        probeClient.Login = vi.fn()
            // Neither the account id nor the username is known to Leither.
            .mockRejectedValueOnce(new Error('1102:login info error'))
            .mockRejectedValueOnce(new Error('1102:login info error'))
            .mockResolvedValueOnce({ Sid: 'guest-sid', Uid: 'guest-uid' })
        probeClient.Register = vi.fn().mockResolvedValue('guest-uid')
        probeClient.RunMApp = vi.fn()
            .mockResolvedValueOnce({ success: true, status: 'success' })
            .mockResolvedValueOnce(bindReply)
        return store
    }

    it('registers a Leither guest for a legacy account once its password is verified', async () => {
        const store = await legacyLoginStore({ success: true, status: 'success' })

        await store.login('dom', 'pw')

        expect(probeClient.Register).toHaveBeenCalledWith('dom', 'pw', '')
        const [first, second] = probeClient.RunMApp.mock.calls
        expect(first[1].usersid).toBeUndefined()
        expect(second[0]).toBe('login')
        expect(second[1]).toMatchObject({ username: 'dom', password: 'pw', usersid: 'guest-sid' })
        // Writes from this tab now carry the bound guest's session.
        const client = { timeout: 0, Login: vi.fn(), RunMApp: vi.fn().mockResolvedValue({ success: true }) }
        const params: Record<string, any> = { userid: 'legacy-1' }
        await store.runWrite(client, '10.0.0.5:8002', 'delete_tweet', params)
        expect(client.Login).not.toHaveBeenCalled()
        expect(params.usersid).toBe('guest-sid')
    })

    it('keeps the login when the root refuses to bind the legacy account', async () => {
        const store = await legacyLoginStore({ success: false, message: 'Wrong password' })

        const user = await store.login('dom', 'pw')

        expect(user?.mid).toBe('legacy-1')
        expect(probeClient.RunMApp).toHaveBeenCalledTimes(2)
    })

    it('does not retry the guest sign-in on writes when Leither refused it at login', async () => {
        // Its own account: sessions opened by earlier tests stay in the module.
        const store = await legacyLoginStore(undefined, 'unbindable-1')
        // The name is taken in Leither by someone else: neither sign-in works.
        probeClient.Register = vi.fn().mockRejectedValue(new Error('name exists'))
        probeClient.Login = vi.fn().mockRejectedValue(new Error('1102:login info error'))

        await store.login('gen8', 'pw')

        const client = { timeout: 0, Login: vi.fn(), RunMApp: vi.fn().mockResolvedValue({ success: true }) }
        const params: Record<string, any> = { userid: 'unbindable-1' }
        await store.runWrite(client, '10.0.0.5:8002', 'delete_tweet', params)
        expect(client.Login).not.toHaveBeenCalled()
        expect(params.usersid).toBeUndefined()
    })

    it('does not register a guest when the app login fails', async () => {
        const store = await legacyLoginStore(undefined)
        probeClient.RunMApp = vi.fn().mockResolvedValue({ success: false, message: 'Wrong password' })

        await expect(store.login('dom', 'typo')).rejects.toThrow()

        expect(probeClient.Register).not.toHaveBeenCalled()
    })

    it('reads the session flags out of the node health reply', async () => {
        const store = useTweetStore()
        probeClient.RunMApp.mockResolvedValue({
            success: true,
            userSessions: true,
            commentDelegation: true,
            storageFormats: ['database'],
        })

        const capabilities = await store.storageCapabilities('10.0.0.3:8002')

        expect(capabilities.userSessions).toBe(true)
        expect(capabilities.commentDelegation).toBe(true)
        // An older backend reports neither flag; both default to false.
        probeClient.RunMApp.mockResolvedValue({ success: true, storageFormats: ['database'] })
        const legacy = await store.storageCapabilities('10.0.0.4:8002')
        expect(legacy.userSessions).toBe(false)
        expect(legacy.commentDelegation).toBe(false)
    })
})

// A root node holding one account, with Leither's own user table beside it.
function rootWith(account: { password?: string, authUid?: string }, leither: Record<string, { uid: string, password: string }>) {
    const sessions = new Map<string, string>()
    return {
        leither,
        account,
        client: {
            timeout: 0,
            Register: vi.fn(async (name: string, password: string) => {
                if (leither[name]) throw new Error(`5022:name exist：${name}`)
                leither[name] = { uid: `uid-of-${name}`, password }
                return leither[name].uid
            }),
            Login: vi.fn(async (name: string, password: string) => {
                if (leither[name]?.password !== password) throw new Error('1102:login info error')
                const sid = `sid-${sessions.size}`
                sessions.set(sid, leither[name].uid)
                return { Sid: sid, Uid: leither[name].uid }
            }),
            RunMApp: vi.fn(async (_entry: string, params: any) => {
                const refused = (message: string) => ({ success: false, message })
                if (params.usersid) {
                    const uid = sessions.get(params.usersid)
                    if (account.authUid && account.authUid !== uid) return refused('This session does not own account')
                    if (!account.authUid && account.password !== params.password) return refused('Wrong password')
                    account.authUid = uid
                } else if (account.password !== params.password) return refused('Wrong password')
                return { success: true, status: 'success', user: { mid: 'alice-id', authUid: account.authUid } }
            }),
        },
    }
}

async function logIn(root: ReturnType<typeof rootWith>, password: string) {
    const store = useTweetStore() as any
    Object.assign(probeClient, root.client)
    store.lapi.client = { RunMApp: vi.fn(async () => 'alice-id') }
    store.getUser = vi.fn(async () => ({ mid: 'alice-id', username: 'alice', providerIp: '10.0.0.1:8002' }))
    store.resolveWritableHostIp = vi.fn(async () => '10.0.0.1:8002')
    store.storageCapabilities = vi.fn(async () => ({ formats: new Set(), userSessions: true }))
    store.addFollowing = vi.fn()
    store.delay = vi.fn(async () => {})
    return store.login('alice', password).catch(() => null)
}

describe('linking an account to a Leither user at login', () => {
    beforeEach(() => {
        ;(window as any).hprose = {
            Client: { create: () => ({ timeout: 0, useService: () => ({}) }) },
        }
        setActivePinia(createPinia())
        sessionStorage.clear()
    })

    it('uses the username when Leither does not know it', async () => {
        const root = rootWith({ password: 'pw' }, {})
        await logIn(root, 'pw')
        expect(root.account.authUid).toBe('uid-of-alice')
        expect(loadCredential('alice-id')).toEqual({ username: 'alice', password: 'pw' })
    })

    it('uses the account id when the username is taken, and signs in with it afterwards', async () => {
        const root = rootWith({ password: 'pw' }, { alice: { uid: 'someone-else', password: 'other' } })
        await logIn(root, 'pw')
        expect(root.account.authUid).toBe('uid-of-alice-id')
        expect(loadCredential('alice-id')).toEqual({ username: 'alice-id', password: 'pw' })

        // The other user's password becoming the same must not change who signs in.
        root.leither.alice.password = 'pw'
        root.client.Register.mockClear()
        sessionStorage.clear()
        await logIn(root, 'pw')
        expect(loadCredential('alice-id')).toEqual({ username: 'alice-id', password: 'pw' })
        expect(root.client.Register).not.toHaveBeenCalled()
    })

    it('claims no name for a wrong password', async () => {
        const root = rootWith({ password: 'pw' }, {})
        await logIn(root, 'mistyped')
        expect(root.client.Register).not.toHaveBeenCalled()
        expect(loadCredential('alice-id')).toBeNull()
    })

    it('claims no name for an account that already has its Leither user', async () => {
        // The password was changed in Leither; the account still stores the old one.
        const root = rootWith({ password: 'old', authUid: 'uid-1' }, { alice: { uid: 'uid-1', password: 'new' } })
        await logIn(root, 'old')
        expect(root.client.Register).not.toHaveBeenCalled()
        await logIn(root, 'new')
        expect(loadCredential('alice-id')).toEqual({ username: 'alice', password: 'new' })
    })
})

describe('registering an account', () => {
    beforeEach(() => {
        ;(window as any).hprose = {
            Client: { create: () => ({ timeout: 0, useService: () => ({}) }) },
        }
        setActivePinia(createPinia())
        sessionStorage.clear()
    })

    function registeringStore(leither: Parameters<typeof rootWith>[1]) {
        const root = rootWith({}, leither)
        root.client.RunMApp = vi.fn(async (entry: string) => {
            if (entry === 'register') return { success: true, user: { mid: 'new-id', hostIds: ['root-host'] } }
            if (entry === 'get_userid') return 'admin-id'
            if (entry === 'toggle_following') return { success: true, data: { isFollowing: true } }
            throw new Error('Unexpected registration call ' + entry)
        }) as any
        Object.assign(probeClient, root.client)
        const store = useTweetStore() as any
        // The entry client walks to another node on an error; only its address is used.
        store.lapi.client = { ip: '10.0.0.9:8002', RunMApp: vi.fn(), Register: vi.fn(), Login: vi.fn() }
        return { store, root }
    }

    it('creates the account with its session and sends Tweet no password', async () => {
        const { store, root } = registeringStore({})
        await store.register('alice', 'secret-pw')
        const [entry, params] = (root.client.RunMApp as any).mock.calls[0]
        expect(entry).toBe('register')
        expect(params.usersid).toMatch(/^sid-/)
        expect(JSON.stringify(params)).not.toContain('secret-pw')
        expect(cachedSession('new-id', '10.0.0.9:8002')).toBe(params.usersid)
        expect(store.lapi.client.Register).not.toHaveBeenCalled()
    })

    it.each([
        ['', ['admin-id']],
        ['extra,admin-id,extra,new-id', ['admin-id', 'extra']],
    ] as const)('follows the app admin once with configured defaults "%s"', async (defaults, expected) => {
        vi.stubEnv('VITE_DEFAULT_FOLLOWINGS', defaults)
        try {
            const { store, root } = registeringStore({})
            await store.register('alice', 'secret-pw')
            const calls = root.client.RunMApp.mock.calls
            expect(calls[1]).toEqual(['get_userid', expect.objectContaining({ username: 'admin' })])
            expect(calls.slice(2)).toEqual(expected.map(id => [
                'toggle_following', expect.objectContaining({
                    followingid: id, isfollowing: 'true', userid: 'new-id',
                    userid_hostid: 'root-host', usersid: calls[0][1].usersid,
                }),
            ]))
            expect(store.lapi.client.RunMApp).not.toHaveBeenCalled()
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('creates no account when the name belongs to someone else in Leither', async () => {
        const { store, root } = registeringStore({ alice: { uid: 'someone-else', password: 'other' } })
        await expect(store.register('alice', 'secret-pw')).rejects.toThrow()
        expect(root.client.RunMApp).not.toHaveBeenCalled()
    })
})
