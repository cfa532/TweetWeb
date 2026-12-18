import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UploadDeadline, UploadTimeoutError } from './uploadDeadline'
import { uploadVideo } from './uploadUtils'

const tus = vi.hoisted(() => ({ abort: vi.fn(), finish: false }))
vi.mock('tus-js-client', () => ({
  Upload: class {
    url = 'http://video/upload/fixture'
    constructor(_file: File, readonly options: { onSuccess: () => void }) {}
    async findPreviousUploads() { return [] }
    start() { if (tus.finish) this.options.onSuccess() }
    async abort() { tus.abort() }
  },
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function submit(stage: UploadDeadline) {
  const video = new File(['video'], 'test.mp4', { type: 'video/mp4' })
  return stage.run(() => uploadVideo(video, 'http://video', '80', undefined, false, false, 'tester', stage))
}

it('aborts an unfinished resumable upload without handing it off', async () => {
  tus.finish = false
  const failed = expect(submit(new UploadDeadline(60000))).rejects.toBeInstanceOf(UploadTimeoutError)
  await vi.advanceTimersByTimeAsync(60000)
  await failed
  expect(tus.abort).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
})

it('stops polling when the attachment budget expires after handoff', async () => {
  tus.finish = true
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true, json: async () => ({ success: true, jobId: 'fixture' }),
  } as Response).mockResolvedValue({
    ok: true, json: async () => ({ status: 'running', progress: 10 }),
  } as Response)
  const failed = expect(submit(new UploadDeadline(6000))).rejects.toBeInstanceOf(UploadTimeoutError)
  await vi.advanceTimersByTimeAsync(6000)
  await failed
  expect(fetch).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(60000)
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})
