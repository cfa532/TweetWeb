import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { attachmentTimeoutMs, postDeadline, UploadDeadline, UploadTimeoutError } from '@/utils/uploadDeadline'
import { useTweetStore } from './tweetStore'

const mib = 1024 * 1024
const file = (size: number) => ({
    size, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(1) }),
}) as Blob

function setup() {
    const store = useTweetStore()
    store._user = { mid: 'me', username: 'me', hostIds: ['root'] } as any
    vi.spyOn(store, 'resolveWritableHostIp').mockResolvedValue('host')
    const client = { timeout: 123, RunMApp: vi.fn() }
    const pool = store.lapi.connectionPool
    vi.spyOn(pool, 'getConnection').mockResolvedValue(client as any)
    vi.spyOn(pool, 'releaseConnection').mockImplementation(() => {})
    vi.spyOn(pool, 'clearAll').mockImplementation(() => {})
    return { store, client, pool }
}

describe('new post deadlines', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        ;(window as any).hprose = { Client: { create: () => ({ useService: () => ({}) }) } }
        sessionStorage.clear()
        setActivePinia(createPinia())
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it('adds the individual budgets and 60 seconds, including files over 100 MiB', () => {
        expect([1, mib, mib + 1, 5*mib, 5*mib+1, 20*mib, 20*mib+1, 50*mib, 50*mib+1, 100*mib, 4096*mib]
            .map(size => attachmentTimeoutMs(size) / 60000)).toEqual([1,1,2,5,6,6,8,8,10,10,10])
        expect(postDeadline([]) - performance.now()).toBe(60000)
        expect(postDeadline([file(1), file(mib+1)]) - performance.now()).toBe(240000)
    })

    it('charges chunks, retry backoff and finalization to the same deadline', async () => {
        const { store, client } = setup()
        const timeouts: number[] = []
        const offsets: number[] = []
        client.RunMApp.mockImplementation(async (_entry, request) => {
            timeouts.push(client.timeout)
            offsets.push(request.offset)
            await new Promise(resolve => setTimeout(resolve, 2000))
            if (timeouts.length === 2) throw new Error('connection lost')
            return request.finished ? 'cid' : 'fsid'
        })
        const stage = new UploadDeadline(180000)
        const upload = stage.run(() => store.uploadBlobToIpfs(store.loginUser!, file(3*mib), undefined, 'host', stage))
        await vi.advanceTimersByTimeAsync(10000)
        expect(await upload).toBe('cid')
        expect(timeouts).toEqual([180000,178000,175000,173000])
        expect(offsets).toEqual([0,2*mib,2*mib,3*mib])
        expect(client.timeout).toBe(123)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('expires during a chunk and never finalizes or retries a late response', async () => {
        const { store, client, pool } = setup()
        client.RunMApp.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve('fsid'), 61000)))
        const stage = new UploadDeadline(60000)
        const upload = stage.run(() => store.uploadBlobToIpfs(store.loginUser!, file(1), undefined, 'host', stage))
        const failure = expect(upload).rejects.toBeInstanceOf(UploadTimeoutError)
        await vi.advanceTimersByTimeAsync(60000)
        await failure
        expect(stage.signal.aborted).toBe(true)
        expect(pool.releaseConnection).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(10000)
        expect(client.RunMApp).toHaveBeenCalledTimes(1)
        expect(pool.releaseConnection).toHaveBeenCalledOnce()
    })

    it.each([5000, 60000])('prevents late publication when the available JSON time is %i ms', async ms => {
        const { store, client, pool } = setup()
        vi.mocked(pool.getConnection).mockImplementation(async () => {
            await new Promise(resolve => setTimeout(resolve, 61000))
            return client as any
        })
        const end = performance.now() + (ms === 5000 ? ms : 600000)
        const result = store.uploadTweet({ authorId: 'me', clientRequestId: 'stable' }, undefined, undefined, end)
        const failure = expect(result).rejects.toBeInstanceOf(UploadTimeoutError)
        await vi.advanceTimersByTimeAsync(ms)
        await failure
        await vi.advanceTimersByTimeAsync(62000 - ms)
        expect(client.RunMApp).not.toHaveBeenCalled()
        expect(pool.releaseConnection).toHaveBeenCalledOnce()
    })
})
